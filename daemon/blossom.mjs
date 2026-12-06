// Bundled Blossom-compatible HTTP blob store (BUD-01/02) with NIP-98 auth
// and client-side AES-256-GCM encryption.
//
// Runs on the same HTTP server as the Nostr WebSocket relay (default :7777) so
// peers on the LAN need no extra firewall rule or mDNS service.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { dirname, extname, join } from "node:path";
import { finalizeEvent, verifyEvent } from "./nostr.mjs";

export const DEFAULT_MAX_BYTES = 512 * 1024 * 1024; // 512 MiB
export const MAX_BLOB_BYTES = 64 * 1024 * 1024;     // 64 MiB per blob
const NIP98_WINDOW_SEC = 120;

const MIME_BY_EXT = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".tar": "application/x-tar",
  ".gz": "application/gzip",
};

const EXT_BY_MIME = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/avif": ".avif",
  "image/gif": ".gif",
  "image/svg+xml": ".svg",
  "application/json": ".json",
  "application/x-tar": ".tar",
  "application/gzip": ".gz",
};

export function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

export function mimeForPath(filePath, fallback = "application/octet-stream") {
  const ext = extname(String(filePath || "")).toLowerCase();
  return MIME_BY_EXT[ext] || fallback;
}

export function extForMime(mime, fallback = ".bin") {
  const clean = String(mime || "").split(";")[0].trim().toLowerCase();
  return EXT_BY_MIME[clean] || fallback;
}

export function deriveBlossomUrl(relayWsUrl) {
  if (typeof relayWsUrl !== "string" || !relayWsUrl) return "";
  try {
    const parsed = new URL(relayWsUrl);
    if (parsed.protocol === "ws:") parsed.protocol = "http:";
    else if (parsed.protocol === "wss:") parsed.protocol = "https:";
    else if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    parsed.pathname = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return "";
  }
}

export function encryptBlob(plaintext) {
  const data = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext);
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    ciphertext,
    ciphertextSha256: sha256Hex(ciphertext),
    plaintextSha256: sha256Hex(data),
    keyHex: key.toString("hex"),
    ivHex: iv.toString("hex"),
    tagHex: tag.toString("hex"),
    size: data.length,
  };
}

export function decryptBlob(ciphertext, { keyHex, ivHex, tagHex }) {
  const key = Buffer.from(keyHex, "hex");
  const iv = Buffer.from(ivHex, "hex");
  const tag = Buffer.from(tagHex, "hex");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function buildNip98Header({ url, method, secret, payloadHash = "" }) {
  const tags = [
    ["u", String(url)],
    ["method", String(method || "GET").toUpperCase()],
  ];
  if (payloadHash) tags.push(["payload", payloadHash]);
  const event = finalizeEvent({
    kind: 27235,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: "",
  }, secret);
  return `Nostr ${Buffer.from(JSON.stringify(event), "utf8").toString("base64")}`;
}

function tagValue(event, name) {
  const tag = (event.tags || []).find((entry) => Array.isArray(entry) && entry[0] === name);
  return tag && typeof tag[1] === "string" ? tag[1] : "";
}

export function verifyNip98Header(authHeader, { method, pathname, allowedPubkeys, payloadHash = "" }) {
  if (typeof authHeader !== "string" || !authHeader.startsWith("Nostr ")) {
    return { ok: false, status: 401, error: "NIP-98 Authorization header required" };
  }
  let event;
  try {
    const raw = Buffer.from(authHeader.slice(6).trim(), "base64").toString("utf8");
    event = JSON.parse(raw);
  } catch {
    return { ok: false, status: 401, error: "Malformed NIP-98 token" };
  }
  if (!event || event.kind !== 27235 || !verifyEvent(event)) {
    return { ok: false, status: 401, error: "Invalid NIP-98 signature" };
  }
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(event.created_at || 0)) > NIP98_WINDOW_SEC) {
    return { ok: false, status: 401, error: "Expired NIP-98 token" };
  }
  const expectedMethod = String(method || "GET").toUpperCase();
  if (tagValue(event, "method").toUpperCase() !== expectedMethod) {
    return { ok: false, status: 401, error: "NIP-98 method mismatch" };
  }
  const uTag = tagValue(event, "u");
  if (!uTag) return { ok: false, status: 401, error: "NIP-98 missing u tag" };
  try {
    const parsed = new URL(uTag);
    if (parsed.pathname !== pathname) {
      return { ok: false, status: 401, error: "NIP-98 URL path mismatch" };
    }
  } catch {
    return { ok: false, status: 401, error: "NIP-98 invalid u tag" };
  }
  const tokenPayload = tagValue(event, "payload");
  if (payloadHash && tokenPayload && tokenPayload !== payloadHash) {
    return { ok: false, status: 401, error: "NIP-98 payload hash mismatch" };
  }
  if (allowedPubkeys && !allowedPubkeys.has(event.pubkey)) {
    return { ok: false, status: 403, error: "Pubkey not authorized for this sync group" };
  }
  return { ok: true, pubkey: event.pubkey };
}

function sendJson(response, status, body, extraHeaders = {}) {
  const json = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(json),
    ...extraHeaders,
  });
  response.end(json);
}

function readRequestBody(request, maxBytes = MAX_BLOB_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    request.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error("Payload too large"), { status: 413 }));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

export class BlossomStore {
  constructor({
    dir,
    enabled = true,
    maxBytes = DEFAULT_MAX_BYTES,
    allowedPubkeys = () => new Set(),
    log = () => {},
  }) {
    this.dir = dir;
    this.blobsDir = join(dir, "blobs");
    this.indexPath = join(dir, "index.json");
    this.enabled = !!enabled;
    this.maxBytes = maxBytes;
    this.allowedPubkeys = allowedPubkeys;
    this.log = log;
    this.entries = new Map(); // sha256 -> { sha256, size, type, pubkey, uploaded, lastAccess }
    this.pinned = new Set();
    this.saveTimer = null;
  }

  setPinned(shaSet) {
    this.pinned = new Set(
      [...(shaSet || [])].filter((s) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s)),
    );
  }

  setEnabled(enabled) {
    this.enabled = !!enabled;
  }

  async load() {
    await mkdir(this.blobsDir, { recursive: true });
    try {
      const parsed = JSON.parse(await readFile(this.indexPath, "utf8"));
      const list = Array.isArray(parsed.blobs) ? parsed.blobs : [];
      for (const entry of list) {
        if (!entry || !/^[0-9a-f]{64}$/.test(entry.sha256)) continue;
        if (!existsSync(this.blobPath(entry.sha256))) continue;
        this.entries.set(entry.sha256, entry);
      }
    } catch (error) {
      if (error.code !== "ENOENT") this.log(`blossom index unreadable: ${error.message}`);
    }
  }

  blobPath(sha256) {
    return join(this.blobsDir, sha256);
  }

  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveNow().catch((error) => this.log(`blossom index save failed: ${error.message}`));
    }, 300);
    this.saveTimer.unref?.();
  }

  async saveNow() {
    await mkdir(dirname(this.indexPath), { recursive: true });
    const tmp = `${this.indexPath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    await writeFile(tmp, JSON.stringify({ version: 1, blobs: [...this.entries.values()] }), { mode: 0o600 });
    await rename(tmp, this.indexPath);
  }

  stats() {
    let bytes = 0;
    for (const entry of this.entries.values()) bytes += Number(entry.size) || 0;
    return {
      enabled: this.enabled,
      count: this.entries.size,
      bytes,
      maxBytes: this.maxBytes,
    };
  }

  has(sha256) {
    return /^[0-9a-f]{64}$/.test(sha256) && this.entries.has(sha256) && existsSync(this.blobPath(sha256));
  }

  async getBuffer(sha256) {
    if (!this.has(sha256)) return null;
    const entry = this.entries.get(sha256);
    entry.lastAccess = Date.now();
    this.scheduleSave();
    return readFile(this.blobPath(sha256));
  }

  async putBuffer(buffer, { type = "application/octet-stream", pubkey = "" } = {}) {
    const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    if (data.length > MAX_BLOB_BYTES) throw Object.assign(new Error("Blob too large"), { status: 413 });
    await mkdir(this.blobsDir, { recursive: true });
    const sha256 = sha256Hex(data);
    const target = this.blobPath(sha256);
    if (!existsSync(target)) {
      const tmp = `${target}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
      await writeFile(tmp, data, { mode: 0o600 });
      await rename(tmp, target);
    }
    const now = Date.now();
    const existing = this.entries.get(sha256);
    const entry = {
      sha256,
      size: data.length,
      type: String(type || "application/octet-stream").slice(0, 120),
      pubkey: pubkey || (existing ? existing.pubkey : ""),
      uploaded: existing ? existing.uploaded : Math.floor(now / 1000),
      lastAccess: now,
    };
    this.entries.set(sha256, entry);
    await this.evictIfNeeded(sha256);
    this.scheduleSave();
    return entry;
  }

  async deleteBlob(sha256) {
    if (!/^[0-9a-f]{64}$/.test(sha256)) return false;
    const existed = this.entries.delete(sha256);
    try {
      await unlink(this.blobPath(sha256));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (existed) this.scheduleSave();
    return existed;
  }

  async clear() {
    for (const sha256 of [...this.entries.keys()]) {
      await unlink(this.blobPath(sha256)).catch(() => {});
    }
    this.entries.clear();
    await this.saveNow();
  }

  async evictIfNeeded(keepSha256 = "") {
    let total = 0;
    for (const entry of this.entries.values()) total += entry.size;
    if (total <= this.maxBytes) return;
    // Evict unpinned blobs before pinned ones, oldest access first within each tier.
    const ordered = [...this.entries.values()]
      .filter((entry) => entry.sha256 !== keepSha256)
      .sort((a, b) => {
        const aPinned = this.pinned.has(a.sha256) ? 1 : 0;
        const bPinned = this.pinned.has(b.sha256) ? 1 : 0;
        if (aPinned !== bPinned) return aPinned - bPinned;
        return (a.lastAccess || 0) - (b.lastAccess || 0);
      });
    for (const entry of ordered) {
      if (total <= this.maxBytes) break;
      this.entries.delete(entry.sha256);
      await unlink(this.blobPath(entry.sha256)).catch(() => {});
      total -= entry.size;
    }
  }

  descriptor(entry, baseUrl = "") {
    return {
      url: baseUrl ? `${baseUrl}/${entry.sha256}` : `/${entry.sha256}`,
      sha256: entry.sha256,
      size: entry.size,
      type: entry.type,
      uploaded: entry.uploaded,
    };
  }

  async handleRequest(request, response) {
    const parsed = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
    const pathname = parsed.pathname;
    const method = String(request.method || "GET").toUpperCase();

    if (method === "GET" && (pathname === "/" || pathname === "/health")) {
      sendJson(response, 200, {
        ok: true,
        service: "omarchy-nostr-sync",
        blossom: this.stats(),
      });
      return;
    }

    if (!this.enabled) {
      sendJson(response, 404, { error: "Blossom server is disabled" }, { "X-Reason": "blossom-disabled" });
      return;
    }

    const allowed = this.allowedPubkeys();
    const baseUrl = request.headers.host ? `http://${request.headers.host}` : "";

    if (method === "PUT" && pathname === "/upload") {
      let body;
      try {
        body = await readRequestBody(request);
      } catch (error) {
        sendJson(response, error.status || 400, { error: error.message });
        return;
      }
      const actualSha = sha256Hex(body);
      const headerSha = String(request.headers["x-sha-256"] || "").toLowerCase();
      if (headerSha && headerSha !== actualSha) {
        sendJson(response, 400, { error: "X-SHA-256 does not match body" });
        return;
      }
      const auth = verifyNip98Header(request.headers.authorization, {
        method,
        pathname,
        allowedPubkeys: allowed,
        payloadHash: actualSha,
      });
      if (!auth.ok) {
        sendJson(response, auth.status, { error: auth.error }, { "X-Reason": auth.error });
        return;
      }
      const type = String(request.headers["content-type"] || "application/octet-stream");
      const entry = await this.putBuffer(body, { type, pubkey: auth.pubkey });
      sendJson(response, 200, this.descriptor(entry, baseUrl));
      return;
    }

    const listMatch = pathname.match(/^\/list\/([0-9a-f]{64})$/);
    if (method === "GET" && listMatch) {
      const auth = verifyNip98Header(request.headers.authorization, {
        method,
        pathname,
        allowedPubkeys: allowed,
      });
      if (!auth.ok) {
        sendJson(response, auth.status, { error: auth.error }, { "X-Reason": auth.error });
        return;
      }
      const targetPubkey = listMatch[1];
      const items = [...this.entries.values()]
        .filter((entry) => !targetPubkey || entry.pubkey === targetPubkey || allowed.has(entry.pubkey))
        .sort((a, b) => (b.uploaded || 0) - (a.uploaded || 0))
        .map((entry) => this.descriptor(entry, baseUrl));
      sendJson(response, 200, items);
      return;
    }

    const blobMatch = pathname.match(/^\/([0-9a-f]{64})(?:\.[a-z0-9]{1,10})?$/i);
    if (blobMatch) {
      const sha256 = blobMatch[1].toLowerCase();
      const auth = verifyNip98Header(request.headers.authorization, {
        method,
        pathname,
        allowedPubkeys: allowed,
      });
      if (!auth.ok) {
        sendJson(response, auth.status, { error: auth.error }, { "X-Reason": auth.error });
        return;
      }

      if (method === "DELETE") {
        const deleted = await this.deleteBlob(sha256);
        if (!deleted) {
          sendJson(response, 404, { error: "Blob not found" });
          return;
        }
        sendJson(response, 200, { ok: true, sha256 });
        return;
      }

      if (method === "GET" || method === "HEAD") {
        if (!this.has(sha256)) {
          sendJson(response, 404, { error: "Blob not found" });
          return;
        }
        const entry = this.entries.get(sha256);
        const fileStat = await stat(this.blobPath(sha256)).catch(() => null);
        if (!fileStat) {
          sendJson(response, 404, { error: "Blob not found" });
          return;
        }
        const headers = {
          "Content-Type": entry.type || "application/octet-stream",
          "Content-Length": String(fileStat.size),
          ETag: `"${sha256}"`,
          "Cache-Control": "public, max-age=31536000, immutable",
        };
        if (method === "HEAD") {
          response.writeHead(200, headers);
          response.end();
          return;
        }
        const data = await this.getBuffer(sha256);
        response.writeHead(200, headers);
        response.end(data);
        return;
      }
    }

    sendJson(response, 404, { error: "Not found" });
  }
}

function httpRequest(urlString, { method = "GET", headers = {}, body = null, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlString);
    const transport = parsed.protocol === "https:" ? https : http;
    const req = transport.request(parsed, { method, headers, timeout: timeoutMs }, (res) => {
      const chunks = [];
      let total = 0;
      res.on("data", (chunk) => {
        total += chunk.length;
        if (total > MAX_BLOB_BYTES + 1024) {
          req.destroy(new Error("Blossom response too large"));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        resolve({
          status: res.statusCode || 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on("timeout", () => req.destroy(new Error("Blossom request timed out")));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

export async function uploadBlob({ baseUrl, buffer, mime = "application/octet-stream", secret, timeoutMs = 15000 }) {
  const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const url = `${baseUrl.replace(/\/$/, "")}/upload`;
  const payloadHash = sha256Hex(data);
  const auth = buildNip98Header({ url, method: "PUT", secret, payloadHash });
  const response = await httpRequest(url, {
    method: "PUT",
    headers: {
      Authorization: auth,
      "Content-Type": mime,
      "Content-Length": String(data.length),
      "X-SHA-256": payloadHash,
    },
    body: data,
    timeoutMs,
  });
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`Blossom upload failed (${response.status}): ${response.body.toString("utf8").slice(0, 200)}`);
  }
  return JSON.parse(response.body.toString("utf8"));
}

export async function downloadBlob({ baseUrl, sha256, secret, timeoutMs = 15000 }) {
  const url = `${baseUrl.replace(/\/$/, "")}/${sha256}`;
  const auth = buildNip98Header({ url, method: "GET", secret });
  const response = await httpRequest(url, {
    method: "GET",
    headers: { Authorization: auth },
    timeoutMs,
  });
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`Blossom download failed (${response.status}): ${response.body.toString("utf8").slice(0, 200)}`);
  }
  const actual = sha256Hex(response.body);
  if (actual !== sha256) throw new Error("Blossom integrity check failed (sha256 mismatch)");
  return response.body;
}

export async function listBlobs({ baseUrl, pubkey, secret, timeoutMs = 15000 }) {
  const url = `${baseUrl.replace(/\/$/, "")}/list/${pubkey}`;
  const auth = buildNip98Header({ url, method: "GET", secret });
  const response = await httpRequest(url, {
    method: "GET",
    headers: { Authorization: auth },
    timeoutMs,
  });
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`Blossom list failed (${response.status}): ${response.body.toString("utf8").slice(0, 200)}`);
  }
  return JSON.parse(response.body.toString("utf8"));
}
