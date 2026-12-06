// A small GRASP server (GRASP-01 core, NIP-98 access) that runs beside the
// LAN Nostr relay and serves the git data for synced folders.
//
// It is deliberately not a forge: repositories are registered by the Nostr
// Sync folder list (or by a signed NIP-34 announcement from an authorised
// desktop), every Git request needs a NIP-98 credential, and `git
// http-backend` does the wire protocol work. Data stays on the LAN unless an
// operator publishes announcements to another server.

import { execFile, spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { verifyEvent } from "./nostr.mjs";

const NIP98_WINDOW_SEC = 60;
const REPO_PATH = /^\/([0-9a-f]{64}|npub1[02-9ac-hj-np-z]{20,120})\/([A-Za-z0-9._~-]{1,120})\.git(\/.*)?$/;
const IDENTIFIER = /^[a-z0-9][a-z0-9-]{0,60}$/;

function tagValues(event, name) {
  return (event.tags || []).filter((tag) => Array.isArray(tag) && tag[0] === name)
    .map((tag) => String(tag[1] || "")).filter(Boolean);
}

function tagValue(event, name) {
  return tagValues(event, name)[0] || "";
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Git-Protocol",
};

function sendText(response, status, text, headers = {}) {
  const body = Buffer.from(String(text), "utf8");
  response.writeHead(status, {
    ...CORS,
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": body.length,
    ...headers,
  });
  response.end(body);
}

function sendJson(response, status, value, headers = {}) {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  response.writeHead(status, {
    ...CORS,
    "Content-Type": "application/json",
    "Content-Length": body.length,
    ...headers,
  });
  response.end(body);
}

/** NIP-98 for GRASP-08: one credential per repository, reused for GET and POST. */
export function verifyGraspAuth(header, { pathname, method, allowed, now = Math.floor(Date.now() / 1000) }) {
  if (typeof header !== "string" || !header.startsWith("Nostr ")) {
    return { ok: false, status: 401, error: "NIP-98 Authorization header required" };
  }
  let event;
  try {
    event = JSON.parse(Buffer.from(header.slice(6).trim(), "base64").toString("utf8"));
  } catch {
    return { ok: false, status: 401, error: "Malformed NIP-98 token" };
  }
  if (!event || event.kind !== 27235 || !verifyEvent(event)) {
    return { ok: false, status: 401, error: "Invalid NIP-98 signature" };
  }
  if (Math.abs(now - Number(event.created_at || 0)) > NIP98_WINDOW_SEC) {
    return { ok: false, status: 401, error: "Expired NIP-98 token" };
  }
  const credentialMethod = tagValue(event, "method").toUpperCase();
  if (credentialMethod !== "GET" && credentialMethod !== String(method || "GET").toUpperCase()) {
    return { ok: false, status: 401, error: "NIP-98 method mismatch" };
  }
  let uPath = "";
  try {
    uPath = new URL(tagValue(event, "u")).pathname;
  } catch {
    return { ok: false, status: 401, error: "NIP-98 invalid u tag" };
  }
  if (uPath !== pathname) {
    return { ok: false, status: 401, error: "NIP-98 repository mismatch" };
  }
  if (allowed && !allowed.has(event.pubkey)) {
    return { ok: false, status: 403, error: "Pubkey is not a member of this sync group" };
  }
  return { ok: true, pubkey: event.pubkey, event };
}

export class Grasp {
  constructor({ root, log = () => {}, allowedPubkeys = () => new Set(), lookupFolder = () => null, nip11 = {}, onRepoChange = () => {} }) {
    this.root = root;
    this.log = log;
    this.allowedPubkeys = allowedPubkeys;
    this.lookupFolder = lookupFolder;
    this.nip11 = nip11;
    this.onRepoChange = onRepoChange;
    this.repos = new Set();
    this.initialising = new Map();
    // One bare repository per folder. `owner` is the group's npub, so the
    // directory is the same bech32 string clients put in nostr:// URLs.
    this.active = new Map();
  }

  repoDir(owner, identifier) {
    return join(this.root, owner, `${identifier}.git`);
  }

  /** Create a bare repository for a folder if it is missing. Returns its path. */
  async ensureRepo(owner, identifier) {
    if (!/^([0-9a-f]{64}|npub1[02-9ac-hj-np-z]{20,120})$/.test(owner)) throw new Error("invalid repository owner");
    if (!IDENTIFIER.test(identifier)) throw new Error("invalid repository identifier");
    const dir = this.repoDir(owner, identifier);
    const key = `${owner}/${identifier}`;
    if (existsSync(join(dir, "HEAD"))) {
      this.repos.add(key);
      return dir;
    }
    // Concurrent folder events (sync, announcement, first request) must not
    // each run `git init` in the same directory.
    if (this.initialising.has(key)) return this.initialising.get(key);
    const pending = (async () => {
      await mkdir(join(this.root, owner), { recursive: true });
      await new Promise((resolve, reject) => {
        execFile("git", ["init", "--bare", "-q", dir], { timeout: 20000 }, (error) => {
          if (error) reject(new Error(error.message));
          else resolve();
        });
      });
      await new Promise((resolve) => {
        execFile("git", ["--git-dir", dir, "config", "http.receivepack", "true"], { timeout: 5000 }, () => resolve());
      });
      await new Promise((resolve) => {
        execFile("git", ["--git-dir", dir, "symbolic-ref", "HEAD", "refs/heads/main"], { timeout: 5000 }, () => resolve());
      });
      this.repos.add(key);
      this.log(`grasp: created ${key}.git`);
      return dir;
    })();
    this.initialising.set(key, pending);
    try {
      return await pending;
    } finally {
      this.initialising.delete(key);
    }
  }

  /** A signed NIP-34 announcement or state event, observed on the relay. */
  async observeEvent(event) {
    if (!event || typeof event !== "object") return;
    if (event.kind !== 30617 && event.kind !== 30618) return;
    const allowed = this.allowedPubkeys();
    if (!allowed.has(event.pubkey)) return;
    const identifier = tagValue(event, "d");
    if (!IDENTIFIER.test(identifier)) return;
    if (event.kind === 30617) {
      const owner = this.ownerFromAnnouncement(event);
      if (!owner) return;
      await this.ensureRepo(owner, identifier).catch((error) => this.log(`grasp: ${error.message}`));
      return;
    }
    // Repository state: set HEAD to the branch the maintainer names.
    const owner = this.ownerFromAnnouncement(event) || tagValue(event, "owner");
    if (!owner) return;
    const head = tagValue(event, "HEAD").replace(/^ref:\s*/, "");
    const refs = (event.tags || [])
      .filter((tag) => Array.isArray(tag) && /^refs\/(heads|tags)\//.test(String(tag[0] || "")))
      .map((tag) => String(tag[0]));
    const main = refs.find((ref) => ref.startsWith("refs/heads/") && !ref.startsWith("refs/heads/nostr-sync/")) || "";
    const branch = head && head.startsWith("refs/heads/")
      ? head.slice("refs/heads/".length)
      : main ? main.slice("refs/heads/".length) : "";
    if (!branch) return;
    const dir = this.repoDir(owner, identifier);
    if (!existsSync(join(dir, "HEAD"))) return;
    await new Promise((resolve) => {
      execFile("git", ["--git-dir", dir, "symbolic-ref", "HEAD", `refs/heads/${branch}`], { timeout: 5000 }, () => resolve());
    });
  }

  ownerFromAnnouncement(event) {
    // Prefer an explicit nostr-sync tag; otherwise use the announcement's
    // npub when it names this server's clone URL.
    const explicit = tagValue(event, "owner");
    if (/^npub1[02-9ac-hj-np-z]{20,120}$/.test(explicit)) return explicit;
    const clones = tagValues(event, "clone");
    for (const clone of clones) {
      try {
        const parsed = new URL(clone);
        const match = parsed.pathname.match(/^\/(npub1[02-9ac-hj-np-z]{20,120})\//);
        if (match) return match[1];
      } catch {
        // Not a URL: ignore.
      }
    }
    return "";
  }

  accepts(request) {
    const path = String(request.url || "/").split("?")[0];
    if (path === "/" && String(request.headers.accept || "").includes("application/nostr+json")) return true;
    return REPO_PATH.test(path);
  }

  async handleRequest(request, response) {
    const parsed = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
    const pathname = parsed.pathname;
    const method = String(request.method || "GET").toUpperCase();
    response.setHeader("Access-Control-Allow-Origin", "*");

    if (method === "OPTIONS") {
      response.writeHead(204, CORS);
      response.end();
      return true;
    }

    if (pathname === "/" && String(request.headers.accept || "").includes("application/nostr+json")) {
      sendJson(response, 200, {
        name: "Omarchy Nostr Sync GRASP",
        description: "Private git hosting for folders synced by the Omarchy Nostr Sync plugin.",
        supported_grasps: ["GRASP-01"],
        repo_acceptance_criteria: "Only repositories registered by a paired desktop in this sync group.",
        software: "omarchy-nostr-sync",
        ...this.nip11,
      }, { "Content-Type": "application/nostr+json" });
      return true;
    }

    const match = pathname.match(REPO_PATH);
    if (!match) return false;

    const owner = match[1];
    let identifier;
    try {
      identifier = decodeURIComponent(match[2]);
    } catch {
      sendText(response, 400, "invalid repository identifier");
      return true;
    }
    const rest = match[3] || "";
    const repoPathname = `/${owner}/${encodeURIComponent(identifier)}.git`;
    const folder = this.lookupFolder(owner, identifier);
    if (!folder) {
      sendText(response, 404, "repository not hosted here");
      return true;
    }

    const auth = verifyGraspAuth(request.headers.authorization, {
      pathname: repoPathname,
      method,
      allowed: this.allowedPubkeys(),
    });
    if (!auth.ok) {
      sendText(response, auth.status === 403 ? 403 : 401, auth.error, {
        "WWW-Authenticate": 'Nostr method="GET"',
      });
      return true;
    }
    // Per-desktop opt-in is also enforced here: a desktop the folder is not
    // enabled on cannot read or write that repository.
    const allowedDevices = Array.isArray(folder.devices) ? folder.devices : [];
    if (allowedDevices.length > 0 && !allowedDevices.includes(auth.pubkey)) {
      sendText(response, 403, "folder is not enabled for this desktop");
      return true;
    }

    const dir = await this.ensureRepo(owner, identifier).catch((error) => {
      this.log(`grasp: ${error.message}`);
      return "";
    });
    if (!dir) {
      sendText(response, 500, "could not create repository");
      return true;
    }

    if (!rest && method === "GET") {
      const html = Buffer.from(`<!doctype html><meta charset="utf-8"><title>${identifier}</title>`
        + `<h1>${identifier}</h1><p>git repository hosted by Omarchy Nostr Sync.</p>`
        + `<pre>git clone ${repoPathname}</pre>`, "utf8");
      response.writeHead(200, {
        ...CORS,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": html.length,
      });
      response.end(html);
      return true;
    }

    this.backend(request, response, { owner, identifier, pathname, search: parsed.search, method });
    return true;
  }

  backend(request, response, { owner, identifier, pathname, search, method }) {
    const gitProtocol = String(request.headers["git-protocol"] || "");
    const child = spawn("git", ["http-backend"], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: this.root,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: pathname,
        QUERY_STRING: search.startsWith("?") ? search.slice(1) : search,
        REQUEST_METHOD: method,
        CONTENT_TYPE: String(request.headers["content-type"] || ""),
        CONTENT_LENGTH: String(request.headers["content-length"] || ""),
        HTTP_GIT_PROTOCOL: gitProtocol,
        REMOTE_ADDR: String(request.socket.remoteAddress || ""),
        SERVER_PROTOCOL: "HTTP/1.1",
        SERVER_SOFTWARE: "omarchy-nostr-sync",
        GATEWAY_INTERFACE: "CGI/1.1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let headerBuffer = Buffer.alloc(0);
    let headersSent = false;
    let stderr = "";

    const fail = (message) => {
      if (!headersSent) {
        sendText(response, 502, `git server error: ${message}`);
        headersSent = true;
      } else {
        response.destroy();
      }
    };

    child.stdout.on("data", (chunk) => {
      if (headersSent) {
        response.write(chunk);
        return;
      }
      headerBuffer = Buffer.concat([headerBuffer, chunk]);
      const split = headerBuffer.indexOf("\r\n\r\n");
      if (split === -1) return;
      const head = headerBuffer.slice(0, split).toString("utf8");
      const body = headerBuffer.slice(split + 4);
      let status = 200;
      const headers = { ...CORS };
      for (const line of head.split("\r\n")) {
        if (!line) continue;
        if (/^Status:\s*/i.test(line)) {
          const code = Number(line.replace(/^Status:\s*/i, "").split(" ")[0]);
          if (Number.isInteger(code)) status = code;
          continue;
        }
        const colon = line.indexOf(":");
        if (colon <= 0) continue;
        const name = line.slice(0, colon).trim();
        const value = line.slice(colon + 1).trim();
        if (!name || /[\r\n]/.test(value)) continue;
        headers[name] = value;
      }
      response.writeHead(status, headers);
      headersSent = true;
      if (body.length) response.write(body);
    });

    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", (error) => fail(error.message));
    child.on("close", () => {
      if (!headersSent) {
        fail(stderr.trim() || "git http-backend produced no output");
        return;
      }
      response.end();
      if (method === "POST" && /git-receive-pack/.test(pathname)) {
        try {
          const pending = this.onRepoChange(owner, identifier);
          if (pending && typeof pending.catch === "function") pending.catch(() => {});
        } catch {
          // State publishing must not affect the git response.
        }
      }
    });

    if (method === "POST") request.pipe(child.stdin);
    else child.stdin.end();
  }
}
