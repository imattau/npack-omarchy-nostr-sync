// Safe bundling for custom Omarchy themes, non-npack user plugins, and
// allow-listed selective dotfiles (~/.config/hypr/bindings.conf, terminals, starship, nvim).

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { homeDir } from "./state.mjs";

const MAX_DOTFILE_BYTES = 128 * 1024;
const MAX_BUNDLE_BYTES = 16 * 1024 * 1024;
const MAX_BUNDLE_FILES = 400;
const SKIP_DIRS = new Set([".git", "node_modules", "__pycache__", ".cache", "build", "dist", "package-output"]);

export function xdgConfigDir(home = homeDir()) {
  return process.env.XDG_CONFIG_HOME || join(home, ".config");
}

// Paths that must never be synced as "dotfiles" however they are requested.
const DENIED_SEGMENTS = new Set([".ssh", ".gnupg", ".aws", ".password-store", ".kube", ".docker", "gcloud", "1Password", "op", "keyrings", "nostr-sync", "NCC Browser"]);
const DENIED_NAME = /(secret|token|credential|passw|\.key$|\.pem$|id_rsa|id_ed25519|nsec|\.kdbx$)/i;

/** Validate user-defined targets: `{ id, path: "~/.config/...", group? }`. Returns only the safe ones. */
export function sanitizeExtraTargets(extra, home = homeDir()) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(extra) ? extra : []) {
    const id = String(item?.id || "");
    const raw = String(item?.path || "");
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(id) || seen.has(id)) continue;
    if (!raw.startsWith("~/") || raw.includes("\0")) continue;
    const parts = raw.slice(2).split("/");
    if (parts.some((p) => !p || p === "." || p === "..")) continue;
    if (parts.some((p) => DENIED_SEGMENTS.has(p))) continue;
    if (DENIED_NAME.test(parts[parts.length - 1])) continue;
    seen.add(id);
    out.push({ id, group: "extra", path: join(home, ...parts) });
  }
  return out;
}

export function dotfileTargets(home = homeDir(), extra = []) {
  const cfg = xdgConfigDir(home);
  const builtin = dotfileTargetsBuiltin(cfg);
  const taken = new Set(builtin.map((t) => t.id));
  return [...builtin, ...sanitizeExtraTargets(extra, home).filter((t) => !taken.has(t.id))];
}

function dotfileTargetsBuiltin(cfg) {
  return [
    { id: "hypr-bindings", group: "hyprBindings", path: join(cfg, "hypr", "bindings.conf") },
    { id: "alacritty-toml", group: "terminals", path: join(cfg, "alacritty", "alacritty.toml") },
    { id: "kitty-conf", group: "terminals", path: join(cfg, "kitty", "kitty.conf") },
    { id: "ghostty-config", group: "terminals", path: join(cfg, "ghostty", "config") },
    { id: "starship-toml", group: "promptAndEditor", path: join(cfg, "starship.toml") },
    { id: "nvim-init-lua", group: "promptAndEditor", path: join(cfg, "nvim", "init.lua") },
  ];
}

function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

function isSafeRelPath(rel) {
  if (!rel || typeof rel !== "string") return false;
  if (rel.startsWith("/") || rel.includes("\0")) return false;
  const parts = rel.split("/");
  return !parts.some((p) => !p || p === "." || p === "..");
}

export async function packDirectoryBundle(rootDir, { maxBytes = MAX_BUNDLE_BYTES, maxFiles = MAX_BUNDLE_FILES } = {}) {
  const info = await lstat(rootDir).catch(() => null);
  if (!info || !info.isDirectory() || info.isSymbolicLink()) return null;

  const files = [];
  let totalSize = 0;

  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (files.length >= maxFiles) break;
      if (entry.isSymbolicLink()) continue;
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const st = await stat(full).catch(() => null);
        if (!st || totalSize + st.size > maxBytes) continue;
        const content = await readFile(full);
        totalSize += content.length;
        const rel = relative(rootDir, full).split(sep).join("/");
        if (!isSafeRelPath(rel)) continue;
        files.push({
          path: rel,
          mode: st.mode & 0o777,
          base64: content.toString("base64"),
        });
      }
    }
  }

  await walk(rootDir);
  if (files.length === 0) return null;
  files.sort((a, b) => a.path.localeCompare(b.path));
  const payload = JSON.stringify({ v: 1, files });
  const gzipped = gzipSync(Buffer.from(payload, "utf8"));
  const digest = sha256(payload);
  return { gzipped, digest, fileCount: files.length, size: totalSize };
}

export async function unpackDirectoryBundle(targetDir, gzipped, expectedDigest = "", { backupExisting = false } = {}) {
  const raw = gunzipSync(gzipped).toString("utf8");
  const digest = sha256(raw);
  if (expectedDigest && digest !== expectedDigest) {
    return { ok: false, error: "Bundle digest mismatch." };
  }
  const parsed = JSON.parse(raw);
  const files = Array.isArray(parsed?.files) ? parsed.files : [];
  if (files.length === 0) return { ok: false, error: "Bundle has no files." };

  for (const file of files) {
    if (!isSafeRelPath(file?.path) || typeof file.base64 !== "string") {
      return { ok: false, error: `Unsafe path in bundle: ${String(file?.path || "")}` };
    }
  }

  const parent = dirname(targetDir);
  await mkdir(parent, { recursive: true });
  const stage = join(parent, `.stage-${process.pid}-${Date.now()}`);
  try {
    await mkdir(stage, { recursive: true });
    for (const file of files) {
      const dest = join(stage, ...file.path.split("/"));
      await mkdir(dirname(dest), { recursive: true });
      const data = Buffer.from(file.base64, "base64");
      await writeFile(dest, data, { mode: Number(file.mode) || 0o644 });
    }
    if (backupExisting && existsSync(targetDir)) {
      const bak = `${targetDir}.sync-bak`;
      await rm(bak, { recursive: true, force: true }).catch(() => {});
      await rename(targetDir, bak).catch(() => {});
    } else if (existsSync(targetDir)) {
      await rm(targetDir, { recursive: true, force: true });
    }
    await rename(stage, targetDir);
    return { ok: true, digest, fileCount: files.length };
  } catch (error) {
    await rm(stage, { recursive: true, force: true }).catch(() => {});
    return { ok: false, error: error.message };
  }
}

export function customThemeDir(slug, home = homeDir()) {
  const clean = String(slug || "").trim();
  if (!clean || !/^[a-zA-Z0-9._-]+$/.test(clean)) return "";
  return join(xdgConfigDir(home), "omarchy", "themes", clean);
}

export async function captureCustomTheme(slug, home = homeDir()) {
  const dir = customThemeDir(slug, home);
  if (!dir || !existsSync(dir)) return null;
  return packDirectoryBundle(dir);
}

export async function applyCustomTheme(slug, gzipped, expectedDigest = "", home = homeDir()) {
  const dir = customThemeDir(slug, home);
  if (!dir) return { ok: false, error: "Invalid theme slug." };
  return unpackDirectoryBundle(dir, gzipped, expectedDigest, { backupExisting: true });
}

export async function captureCustomPlugins(home = homeDir()) {
  const pluginsDir = join(xdgConfigDir(home), "omarchy", "plugins");
  const entries = await readdir(pluginsDir, { withFileTypes: true }).catch(() => []);
  const results = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    if (entry.name === "lostcause.nostr-sync") continue;
    const dir = join(pluginsDir, entry.name);
    if (existsSync(join(dir, ".npack-managed"))) continue;
    const bundle = await packDirectoryBundle(dir);
    if (bundle) results.push({ id: entry.name, ...bundle });
  }
  return results;
}

export async function applyCustomPlugin(id, gzipped, expectedDigest = "", home = homeDir()) {
  const clean = String(id || "").trim();
  if (!clean || !/^[a-zA-Z0-9._-]+$/.test(clean) || clean === "lostcause.nostr-sync") {
    return { ok: false, error: "Invalid plugin id." };
  }
  const dir = join(xdgConfigDir(home), "omarchy", "plugins", clean);
  return unpackDirectoryBundle(dir, gzipped, expectedDigest, { backupExisting: true });
}

export async function readPortableDotfiles(groupOptions = {}, home = homeDir()) {
  const results = [];
  for (const target of dotfileTargets(home, groupOptions.extra)) {
    if (groupOptions[target.group] === false) continue;
    const st = await lstat(target.path).catch(() => null);
    if (!st || !st.isFile() || st.isSymbolicLink() || st.size > MAX_DOTFILE_BYTES) continue;
    const content = await readFile(target.path, "utf8");
    results.push({
      id: target.id,
      group: target.group,
      content,
      digest: sha256(content),
      size: Buffer.byteLength(content, "utf8"),
      updatedAt: Math.floor(st.mtimeMs),
    });
  }
  return results;
}

export async function applyPortableDotfile(item, home = homeDir(), extra = []) {
  const target = dotfileTargets(home, extra).find((t) => t.id === item?.id);
  if (!target) return { ok: false, error: `Unknown dotfile target: ${item?.id}` };
  if (typeof item.content !== "string") return { ok: false, error: "Dotfile content must be text." };
  if (Buffer.byteLength(item.content, "utf8") > MAX_DOTFILE_BYTES) {
    return { ok: false, error: "Dotfile exceeds size limit." };
  }
  await mkdir(dirname(target.path), { recursive: true });
  if (existsSync(target.path)) {
    await writeFile(`${target.path}.sync-bak`, await readFile(target.path), { mode: 0o600 }).catch(() => {});
  }
  const tmp = `${target.path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, item.content, { mode: 0o600 });
  await chmod(tmp, 0o600).catch(() => {});
  await rename(tmp, target.path);
  return { ok: true, id: target.id, path: target.path };
}
