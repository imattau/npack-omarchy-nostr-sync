// Folder sync over git, carried by the plugin's own GRASP git server.
//
// Each folder is an ordinary git work tree. Pushes are WIP snapshots on a
// per-desktop ref (`refs/heads/nostr-sync/<device>`), built from a temporary
// index so the user's working tree, index, and branch are never touched by the
// upload. Pulls merge peer snapshots into the current branch when it is clean.
//
// The repository owner is the sync group identity (the default identity in the
// vault). The git data lives on a GRASP server that runs beside the LAN relay
// (see grasp.mjs); NIP-98 proves a paired desktop to it. Nothing is uploaded
// to a public GRASP server unless a folder is explicitly pointed at one.

import { execFile } from "node:child_process";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, sep } from "node:path";
import { homedir } from "node:os";
import { buildNip98Header } from "./blossom.mjs";
import { aiCommitMessage, aiResolveGitFile } from "./aiconflict.mjs";

export const FOLDER_VERSION = 1;
export const FOLDER_MODES = ["two-way", "push", "pull"];
export const DEFAULT_EXCLUDES = ["node_modules/", ".venv/", "__pycache__/", ".DS_Store", "*.swp"];

const IDENTIFIER = /^[a-z0-9][a-z0-9-]{0,60}$/;
const MAX_EXCLUDES = 60;
const EXCLUDE_BEGIN = "# >>> omarchy-nostr-sync folders";
const EXCLUDE_END = "# <<< omarchy-nostr-sync folders";

// A folder sync must never carry the keys, the vault, or the plugin's own
// state. These are checked as path segments under $HOME.
const DENIED_SEGMENTS = new Set([
  ".ssh", ".gnupg", ".aws", ".password-store", ".kube", ".docker", ".config",
  "nostr-sync", "NCC Browser", "1Password", "op", "keyrings", ".local",
]);
const DENIED_NAME = /(secret|token|credential|passw|\.key$|\.pem$|id_rsa|id_ed25519|nsec|\.kdbx$)/i;

function home() {
  return process.env.HOME || homedir();
}

/** Absolute under $HOME -> "~/relative"; anything else is rejected. */
export function toPortablePath(absolute, homeDir = home()) {
  const value = String(absolute || "").trim().replace(/\/+$/, "");
  if (!value) return "";
  if (value === homeDir) return "~";
  if (!value.startsWith(homeDir + sep)) return "";
  return "~/" + value.slice(homeDir.length + 1).split(sep).join("/");
}

/** "~/relative" -> absolute. Rejects traversal and the vault/keys. */
export function fromPortablePath(portable, homeDir = home()) {
  const raw = String(portable || "").trim();
  if (raw === "~") return "";
  if (!raw.startsWith("~/") || raw.includes("\0")) return "";
  const parts = raw.slice(2).split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return "";
  if (parts.some((part) => DENIED_SEGMENTS.has(part))) return "";
  if (DENIED_NAME.test(parts[parts.length - 1])) return "";
  return join(homeDir, ...parts);
}

/** Resolve a synced folder's portable path for this desktop. */
export function resolvePortablePath(portable, homeDir = home()) {
  return fromPortablePath(portable, typeof homeDir === "string" ? homeDir : home());
}

/** Accepts "~/Work/x" or an absolute path under $HOME; returns "~/Work/x" or "". */
export function sanitizeFolderPath(value, homeDir = home()) {
  const raw = String(value || "").trim();
  if (!raw || raw === "~") return "";
  const portable = raw.startsWith("~/") || raw === "~"
    ? raw
    : toPortablePath(raw, homeDir);
  if (!portable || portable === "~") return "";
  return fromPortablePath(portable, homeDir) ? portable : "";
}

export function sanitizeExcludes(value) {
  const list = Array.isArray(value) ? value : String(value || "").split(/[\n,]+/);
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const pattern = String(item || "").trim();
    if (!pattern || pattern.length > 120 || /[\r\n\0]/.test(pattern)) continue;
    if (pattern.startsWith("#")) continue;
    if (seen.has(pattern)) continue;
    seen.add(pattern);
    out.push(pattern);
    if (out.length >= MAX_EXCLUDES) break;
  }
  return out;
}

export function slug(value, fallback = "folder") {
  const text = String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return text || fallback;
}

export function folderIdentifier(name, id) {
  const base = slug(name, "folder");
  const suffix = String(id || "").replace(/[^a-z0-9]/gi, "").slice(-6).toLowerCase() || "000000";
  return `${base}-${suffix}`.slice(0, 61);
}

/** A portable WIP ref name; the machine id suffix keeps two same-named desktops apart. */
export function snapshotRef(deviceName, deviceId) {
  return `nostr-sync/${slug(deviceName, "desktop")}-${String(deviceId || "").slice(0, 6)}`;
}

export function folderRepoUrl(baseUrl, npub, identifier) {
  return `${String(baseUrl || "").replace(/\/+$/, "")}/${encodeURIComponent(npub)}/${encodeURIComponent(identifier)}.git`;
}

/** Validate a synced folder entry. Returns null when it could never be safe. */
export function sanitizeFolderEntry(entry, { homeDir = home(), groupPubkey = "", npub = "" } = {}) {
  if (!entry || typeof entry !== "object") return null;
  const id = String(entry.id || "");
  if (!/^f-[a-z0-9]{4,24}$/.test(id)) return null;
  const path = sanitizeFolderPath(entry.path, homeDir);
  if (!path) return null;
  const name = String(entry.name || "").trim().slice(0, 60) || path.split("/").pop() || "Folder";
  const mode = FOLDER_MODES.includes(entry.mode) ? entry.mode : "two-way";
  const deviceList = Array.isArray(entry.devices)
    ? entry.devices.map(String).filter((key) => /^[0-9a-f]{64}$/.test(key)).slice(0, 64)
    : [];
  const repo = entry.repo && typeof entry.repo === "object" ? entry.repo : {};
  const identifier = IDENTIFIER.test(repo.identifier) ? repo.identifier : folderIdentifier(name, id);
  return {
    v: FOLDER_VERSION,
    id,
    name,
    path,
    mode,
    auto: entry.auto !== false,
    excludes: sanitizeExcludes(entry.excludes),
    devices: [...new Set(deviceList)],
    repo: {
      npub: /^npub1[02-9ac-hj-np-z]{20,120}$/.test(String(repo.npub || npub)) ? String(repo.npub || npub) : String(npub || ""),
      owner: /^[0-9a-f]{64}$/.test(String(repo.owner || groupPubkey)) ? String(repo.owner || groupPubkey) : String(groupPubkey || ""),
      identifier,
    },
    deleted: entry.deleted === true,
    updatedAt: Number(entry.updatedAt) || Date.now(),
  };
}

export function newFolder({ path, name, id, groupPubkey = "", npub = "" }, options = {}) {
  const clean = sanitizeFolderPath(path, options.homeDir || home());
  if (!clean) return null;
  const folderId = id || `f-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const label = String(name || "").trim() || clean.split("/").pop() || "Folder";
  const now = Date.now();
  return sanitizeFolderEntry({
    id: folderId,
    name: label,
    path: clean,
    mode: "two-way",
    auto: true,
    excludes: DEFAULT_EXCLUDES,
    devices: [],
    repo: { npub, owner: groupPubkey, identifier: folderIdentifier(label, folderId) },
    updatedAt: now,
  }, options);
}

// -------------------------------------------------------------------- git

function gitEnv(extra = {}) {
  return {
    ...process.env,
    // Never let a system-wide prompt or credential helper block a sync.
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "true",
    ...extra,
  };
}

export function git(repoPath, args, { env = {}, timeout = 30000, maxBuffer = 16 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", repoPath, ...args], {
      env: gitEnv(env),
      timeout,
      maxBuffer,
      encoding: "utf8",
    }, (error, stdout, stderr) => {
      if (error) {
        const stderrText = String(stderr || "").trim();
        const timedOut = Boolean(error.killed && error.signal === "SIGTERM" && timeout > 0 && !stderrText);
        const cmd = args[0] ? `git ${args[0]}` : "git";
        const duration = timeout >= 1000 ? `${Math.round(timeout / 1000)}s` : `${timeout}ms`;
        const message = timedOut
          ? `${cmd} timed out after ${duration}${args[0] === "add" ? "; exclude large directories or build artifacts" : ""}`
          : String(stderrText || stdout || error.message).trim().split("\n").slice(-4).join(" ");
        reject(Object.assign(new Error(message || "git failed"), { code: error.code, stdout, stderr }));
        return;
      }
      resolve(stdout);
    });
  });
}

async function gitOrEmpty(repoPath, args, options = {}) {
  try {
    return await git(repoPath, args, options);
  } catch {
    return "";
  }
}

async function gitDir(repoPath) {
  const out = (await git(repoPath, ["rev-parse", "--git-dir"])).trim();
  return out.startsWith("/") ? out : join(repoPath, out);
}

export async function isGitRepo(repoPath) {
  return existsSync(join(repoPath, ".git"));
}

export async function ensureGitRepo(repoPath, { deviceName = "Desktop" } = {}) {
  if (!existsSync(repoPath)) await mkdir(repoPath, { recursive: true });
  if (!(await isGitRepo(repoPath))) {
    await git(repoPath, ["init", "-q", "-b", "main"]);
  }
  const head = await gitOrEmpty(repoPath, ["symbolic-ref", "--short", "HEAD"]);
  if (!head.trim()) await git(repoPath, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  // Merge needs an identity; only fill it in when the repository has none, so
  // a configured author is never overwritten.
  const name = await gitOrEmpty(repoPath, ["config", "--get", "user.name"]);
  if (!name.trim()) await git(repoPath, ["config", "user.name", String(deviceName || "Omarchy")]);
  const email = await gitOrEmpty(repoPath, ["config", "--get", "user.email"]);
  if (!email.trim()) await git(repoPath, ["config", "user.email", "nostr-sync@localhost"]);
  return true;
}

/** Write the managed exclude block, preserving lines the user added. */
export async function writeExcludes(repoPath, excludes) {
  const dir = await gitDir(repoPath);
  const file = join(dir, "info", "exclude");
  let existing = "";
  try { existing = await readFile(file, "utf8"); } catch { /* no exclude file yet */ }
  const lines = [];
  let inside = false;
  for (const line of existing.split(/\r?\n/)) {
    if (line === EXCLUDE_BEGIN) { inside = true; continue; }
    if (line === EXCLUDE_END) { inside = false; continue; }
    if (!inside) lines.push(line);
  }
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  const block = [EXCLUDE_BEGIN, ...sanitizeExcludes(excludes), EXCLUDE_END];
  await mkdir(join(dir, "info"), { recursive: true });
  await writeFile(file, [...lines, "", ...block, ""].join("\n"), { mode: 0o644 });
}

/**
 * Build a commit containing the current work tree without changing the user's
 * index or branch, then point the per-desktop snapshot ref at it.
 * Returns { commit, changed } — changed is false when the tree matches HEAD.
 */
export async function snapshotWorktree(repoPath, { deviceName = "Desktop", deviceId = "", refName = "" } = {}) {
  const dir = await gitDir(repoPath);
  const head = (await gitOrEmpty(repoPath, ["rev-parse", "--verify", "HEAD"])).trim();
  const indexFile = join(dir, `nostr-sync-index-${process.pid}`);
  const env = { GIT_INDEX_FILE: indexFile };
  try {
    if (head) await git(repoPath, ["read-tree", head], { env });
    else await git(repoPath, ["read-tree", "--empty"], { env });
    await git(repoPath, ["add", "-A", "--ignore-errors"], { env, timeout: 120000 });
    const tree = (await git(repoPath, ["write-tree"], { env })).trim();
    const headTree = head
      ? (await gitOrEmpty(repoPath, ["rev-parse", `${head}^{tree}`])).trim()
      : "";
    const ref = `refs/heads/${refName || snapshotRef(deviceName, deviceId)}`;
    if (head && tree === headTree) {
      await git(repoPath, ["update-ref", ref, head]).catch(() => {});
      return { commit: head, changed: false, ref, hadHead: true };
    }
    const stamp = new Date().toISOString();
    const commit = (await git(repoPath, [
      "commit-tree", tree,
      ...(head ? ["-p", head] : []),
      "-m", `nostr-sync: ${deviceName} ${stamp}`,
    ], {
      env: {
        ...env,
        GIT_AUTHOR_NAME: deviceName || "Omarchy",
        GIT_AUTHOR_EMAIL: "nostr-sync@localhost",
        GIT_COMMITTER_NAME: deviceName || "Omarchy",
        GIT_COMMITTER_EMAIL: "nostr-sync@localhost",
      },
    })).trim();
    await git(repoPath, ["update-ref", ref, commit]);
    return { commit, changed: tree !== headTree, ref, hadHead: !!head };
  } finally {
    // The temp index is an implementation detail; a stale one is harmless but
    // the refs are the real state, so remove it (and any leftover lock) to keep .git tidy.
    try { await unlink(indexFile); } catch { /* absent */ }
    try { await unlink(`${indexFile}.lock`); } catch { /* absent */ }
  }
}

function authHeader(repoRootUrl, secret) {
  return buildNip98Header({ url: repoRootUrl, method: "GET", secret });
}

export async function pushSnapshot(repoPath, { url, repoRootUrl, secret, ref, timeout = 600000 }) {
  const header = authHeader(repoRootUrl, secret);
  return git(repoPath, [
    "-c", `http.extraHeader=Authorization: ${header}`,
    "push", "--force", "--no-verify", url, `${ref}:${ref}`,
  ], { timeout });
}

export async function fetchPeers(repoPath, { url, repoRootUrl, secret, timeout = 600000 }) {
  const header = authHeader(repoRootUrl, secret);
  return git(repoPath, [
    "-c", `http.extraHeader=Authorization: ${header}`,
    "fetch", "--prune", "--no-tags", url,
    "+refs/heads/nostr-sync/*:refs/remotes/nostr-sync/*",
  ], { timeout });
}

/** Names of peer refs currently fetched, e.g. ["nostr-sync/work-ab12cd"]. */
export async function listPeerRefs(repoPath, ownRef) {
  // Ask for the full ref name: %(refname:short) may render a remote ref as
  // "remotes/nostr-sync/..." and slicing that produces a broken name.
  const out = await gitOrEmpty(repoPath, ["for-each-ref", "--format=%(refname)", "refs/remotes/nostr-sync"]);
  const prefix = "refs/remotes/nostr-sync/";
  return out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length))
    .filter((name) => name && name !== String(ownRef || "").replace(/^nostr-sync\//, ""));
}

export function peerLabel(refName) {
  // "work-ab12cd" -> "work"
  return String(refName || "").replace(/^nostr-sync\//, "").replace(/-[0-9a-f]{6}$/i, "") || "desktop";
}

export async function untrackedCollisions(repoPath, ref) {
  const untracked = (await gitOrEmpty(repoPath, ["ls-files", "--others", "--exclude-standard"]))
    .split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (untracked.length === 0) return [];
  const peer = new Set((await gitOrEmpty(repoPath, ["ls-tree", "-r", "--name-only", ref]))
    .split(/\r?\n/).map((line) => line.trim()).filter(Boolean));
  return untracked.filter((path) => peer.has(path)).slice(0, 50);
}

export async function autoCommitWorktree(repoPath, { deviceName = "Desktop", timeout = 120000, aiCommits = false, agent = "default", aiCommitFn = aiCommitMessage } = {}) {
  const status = (await gitOrEmpty(repoPath, ["status", "--porcelain", "--untracked-files=normal"])).trim();
  if (!status) return { ok: true, committed: false };
  await git(repoPath, ["add", "-A", "--ignore-errors"], { timeout });
  const staged = (await gitOrEmpty(repoPath, ["status", "--porcelain", "--untracked-files=no"])).trim();
  if (!staged) return { ok: true, committed: false };
  const name = (await gitOrEmpty(repoPath, ["config", "--get", "user.name"])).trim() || String(deviceName || "Omarchy").slice(0, 60);
  const email = (await gitOrEmpty(repoPath, ["config", "--get", "user.email"])).trim() || "nostr-sync@localhost";
  let message = `nostr-sync: auto-commit (${name})`;
  if (aiCommits) {
    const files = (await gitOrEmpty(repoPath, ["diff", "--cached", "--name-only"])).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const diff = await gitOrEmpty(repoPath, ["diff", "--cached", "--unified=2"]);
    const aiRes = await aiCommitFn({ diff, files, deviceName: name, choice: agent }).catch(() => null);
    if (aiRes?.ok && aiRes.message) message = aiRes.message;
  }
  await git(
    repoPath,
    ["-c", `user.name=${name}`, "-c", `user.email=${email}`, "commit", "-m", message, "--no-verify", "--no-gpg-sign"],
    { timeout },
  );
  return { ok: true, committed: true, message };
}

export async function mergePeerWithAi(repoPath, remoteRef, { agent = "default", timeout = 120000, autoCommit = true, aiCommits = false, deviceName = "Desktop", aiResolveFn = aiResolveGitFile } = {}) {
  const ref = `refs/remotes/nostr-sync/${remoteRef}`;
  const head = (await gitOrEmpty(repoPath, ["rev-parse", "--verify", "HEAD"])).trim();
  if (!head) return mergePeer(repoPath, remoteRef, { timeout, autoCommit, deviceName });

  let dirty = (await gitOrEmpty(repoPath, ["status", "--porcelain", "--untracked-files=no"])).trim();
  let collisions = await untrackedCollisions(repoPath, ref);
  if (autoCommit && (dirty || collisions.length)) {
    await autoCommitWorktree(repoPath, { deviceName, timeout, aiCommits, agent });
    dirty = (await gitOrEmpty(repoPath, ["status", "--porcelain", "--untracked-files=no"])).trim();
    collisions = await untrackedCollisions(repoPath, ref);
  }
  if (dirty) return { ok: false, dirty: true, files: [] };
  if (collisions.length) return { ok: false, untracked: collisions, files: collisions };

  const alreadyMerged = await new Promise((resolve) => {
    execFile("git", ["-C", repoPath, "merge-base", "--is-ancestor", ref, "HEAD"], { env: gitEnv() }, (error) => resolve(!error));
  });
  if (alreadyMerged) return { ok: true, already: true, files: [] };

  const name = (await gitOrEmpty(repoPath, ["config", "--get", "user.name"])).trim() || String(deviceName || "Omarchy").slice(0, 60);
  const email = (await gitOrEmpty(repoPath, ["config", "--get", "user.email"])).trim() || "nostr-sync@localhost";
  try {
    await git(repoPath, ["-c", `user.name=${name}`, "-c", `user.email=${email}`, "merge", "--no-edit", "--no-ff", "--allow-unrelated-histories", ref], { timeout });
    return { ok: true, files: [] };
  } catch {
    const files = (await gitOrEmpty(repoPath, ["diff", "--name-only", "--diff-filter=U"])).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!files.length) {
      await git(repoPath, ["merge", "--abort"]).catch(() => {});
      return { ok: false, conflicts: [], files: [], error: "Merge failed." };
    }
    for (const file of files) {
      const base = await gitOrEmpty(repoPath, ["show", `:1:${file}`]);
      const local = await gitOrEmpty(repoPath, ["show", `:2:${file}`]);
      const incoming = await gitOrEmpty(repoPath, ["show", `:3:${file}`]);
      const res = await aiResolveFn({ path: file, base, local, incoming, choice: agent }).catch((e) => ({ ok: false, reason: e.message }));
      if (!res?.ok || typeof res.content !== "string") {
        await git(repoPath, ["merge", "--abort"]).catch(() => {});
        return { ok: false, conflicts: files, files, error: res?.reason || `AI could not resolve ${file}` };
      }
      await writeFile(join(repoPath, file), res.content, "utf8");
      await git(repoPath, ["add", file], { timeout });
    }
    await git(repoPath, ["-c", `user.name=${name}`, "-c", `user.email=${email}`, "commit", "--no-edit", "--no-verify", "--no-gpg-sign"], { timeout });
    return { ok: true, aiResolved: files, files: [] };
  }
}

export async function mergePeer(repoPath, remoteRef, { strategy = "", timeout = 120000, autoCommit = true, deviceName = "Desktop" } = {}) {
  const ref = `refs/remotes/nostr-sync/${remoteRef}`;
  const head = (await gitOrEmpty(repoPath, ["rev-parse", "--verify", "HEAD"])).trim();
  const harvest = async () => {
    const files = await gitOrEmpty(repoPath, ["diff", "--name-only", "--diff-filter=U"]);
    return files.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  };
  if (!head) {
    // A fresh, empty folder on this desktop: adopt the peer snapshot as the
    // initial branch. There is no local history to lose.
    const branch = (await gitOrEmpty(repoPath, ["symbolic-ref", "--short", "HEAD"])).trim() || "main";
    await git(repoPath, ["checkout", "-B", branch, ref], { timeout });
    return { ok: true, adopted: true, files: [] };
  }
  let dirty = (await gitOrEmpty(repoPath, ["status", "--porcelain", "--untracked-files=no"])).trim();
  let collisions = await untrackedCollisions(repoPath, ref);
  if (autoCommit && (dirty || collisions.length)) {
    await autoCommitWorktree(repoPath, { deviceName, timeout });
    dirty = (await gitOrEmpty(repoPath, ["status", "--porcelain", "--untracked-files=no"])).trim();
    collisions = await untrackedCollisions(repoPath, ref);
  }
  if (dirty) return { ok: false, dirty: true, files: [] };
  // is-ancestor reports through its exit code, so run it directly instead of
  // through gitOrEmpty, which would hide both answers.
  const alreadyMerged = await new Promise((resolve) => {
    execFile("git", ["-C", repoPath, "merge-base", "--is-ancestor", ref, "HEAD"], { env: gitEnv() }, (error) => resolve(!error));
  });
  if (alreadyMerged) return { ok: true, already: true, files: [] };
  // Git refuses to overwrite an untracked file with a merge. Report the
  // collision instead of surfacing git's raw fatal error.
  if (collisions.length) return { ok: false, untracked: collisions, files: collisions };
  const args = ["merge", "--no-edit", "--no-ff", "--allow-unrelated-histories"];
  if (strategy) args.push("-X", strategy);
  args.push(ref);
  try {
    await git(repoPath, args, { timeout });
    return { ok: true, files: [] };
  } catch (error) {
    const files = await harvest();
    await git(repoPath, ["merge", "--abort"]).catch(() => {});
    return { ok: false, conflicts: files, files, error: error.message };
  }
}

/** Remove the managed exclude block, leaving lines the user added. */
export async function clearExcludes(repoPath) {
  if (!existsSync(repoPath) || !(await isGitRepo(repoPath))) return false;
  const dir = await gitDir(repoPath);
  const file = join(dir, "info", "exclude");
  let existing = "";
  try { existing = await readFile(file, "utf8"); } catch { return false; }
  const lines = [];
  let inside = false;
  for (const line of existing.split(/\r?\n/)) {
    if (line === EXCLUDE_BEGIN) { inside = true; continue; }
    if (line === EXCLUDE_END) { inside = false; continue; }
    if (!inside) lines.push(line);
  }
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  await writeFile(file, lines.length ? [...lines, ""].join("\n") : "", { mode: 0o644 });
  return true;
}

export async function folderStatus(repoPath) {
  if (!existsSync(repoPath)) return { exists: false, isRepo: false };
  if (!(await isGitRepo(repoPath))) return { exists: true, isRepo: false };
  const branch = (await gitOrEmpty(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  const head = (await gitOrEmpty(repoPath, ["rev-parse", "--short", "HEAD"])).trim();
  const commits = Number((await gitOrEmpty(repoPath, ["rev-list", "--count", "HEAD"])).trim()) || 0;
  const dirty = (await gitOrEmpty(repoPath, ["status", "--porcelain", "--untracked-files=no"]))
    .split(/\r?\n/).filter(Boolean).length;
  const untracked = (await gitOrEmpty(repoPath, ["status", "--porcelain", "--untracked-files=normal"]))
    .split(/\r?\n/).filter((line) => line.startsWith("??")).length;
  const peers = (await gitOrEmpty(repoPath, ["for-each-ref", "--format=%(refname:short)", "refs/remotes/nostr-sync"]))
    .split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return { exists: true, isRepo: true, branch, head, commits, dirty, untracked, peers: peers.length };
}

export async function openFolder(repoPath) {
  if (!existsSync(repoPath)) return { ok: false, error: "Folder is not on this desktop." };
  return new Promise((resolve) => {
    execFile("omarchy-launch-file-manager", [repoPath], { timeout: 5000 }, (error) => {
      if (!error) { resolve({ ok: true }); return; }
      execFile("xdg-open", [repoPath], (fallbackError) => {
        resolve(fallbackError ? { ok: false, error: fallbackError.message } : { ok: true });
      });
    });
  });
}
