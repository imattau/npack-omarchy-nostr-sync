// Capture, bundle, and apply portable AI agent configs and custom skills
// across Omarchy desktops (.agents, .claude, .codex, .gemini).
//
// Machine-local runtime state (sessions, history, sqlite, caches, auth tokens,
// 127.0.0.1 MCP endpoints, and symlinked system/plugin skills) is never synced.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { homeDir } from "./state.mjs";

const MAX_CONFIG_BYTES = 48 * 1024;
const MAX_SKILL_BYTES = 8 * 1024 * 1024;
const MAX_SKILL_FILES = 100;
const INLINE_GZIP_LIMIT = 40 * 1024;

export function aiConfigTargets(home = homeDir()) {
  const xdgConfig = process.env.XDG_CONFIG_HOME || join(home, ".config");
  return [
    { id: "agents-md", path: join(home, ".agents", "AGENTS.md"), format: "text" },
    { id: "claude-settings", path: join(home, ".claude", "settings.json"), format: "json" },
    { id: "gemini-config", path: join(home, ".gemini", "config", "config.json"), format: "json" },
    { id: "omarchy-agents-md", path: join(xdgConfig, "omarchy", "AGENTS.md"), format: "text" },
  ];
}

export function aiSkillRoots(home = homeDir()) {
  return [
    { scope: "agents", dir: join(home, ".agents", "skills") },
    { scope: "claude", dir: join(home, ".claude", "skills") },
    { scope: "codex", dir: join(home, ".codex", "skills") },
    { scope: "gemini", dir: join(home, ".gemini", "skills") },
    { scope: "gemini-config", dir: join(home, ".gemini", "config", "skills") },
  ];
}

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function validName(name) {
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(name) && name !== "synced";
}

export async function readPortableAiConfigs(home = homeDir()) {
  const out = [];
  for (const target of aiConfigTargets(home)) {
    if (!existsSync(target.path)) continue;
    try {
      const info = await stat(target.path);
      if (!info.isFile() || info.size === 0 || info.size > MAX_CONFIG_BYTES) continue;
      const content = await readFile(target.path, "utf8");
      if (target.format === "json") JSON.parse(content);
      out.push({
        id: target.id,
        format: target.format,
        content,
        digest: sha256Hex(Buffer.from(content, "utf8")),
        updatedAt: Math.floor(info.mtimeMs) || Date.now(),
      });
    } catch {
      // skip unreadable or invalid JSON config
    }
  }
  return out;
}

export async function applyPortableAiConfig(doc, home = homeDir()) {
  if (!doc || typeof doc.id !== "string" || typeof doc.content !== "string") {
    return { ok: false, error: "Invalid AI config payload" };
  }
  if (Buffer.byteLength(doc.content, "utf8") > MAX_CONFIG_BYTES) {
    return { ok: false, error: "AI config too large" };
  }
  const target = aiConfigTargets(home).find((entry) => entry.id === doc.id);
  if (!target) return { ok: false, error: `Unknown AI config target: ${doc.id}` };

  if (target.format === "json") {
    try {
      JSON.parse(doc.content);
    } catch {
      return { ok: false, error: `Invalid JSON for ${doc.id}` };
    }
  }

  if (existsSync(target.path)) {
    try {
      const current = await readFile(target.path, "utf8");
      if (current === doc.content) return { ok: true, changed: false };
      await writeFile(`${target.path}.sync-bak`, current, { mode: 0o600 }).catch(() => {});
    } catch {
      // proceed with write
    }
  }

  await mkdir(dirname(target.path), { recursive: true });
  const tmp = `${target.path}.tmp-${process.pid}`;
  await writeFile(tmp, doc.content, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, target.path);
  return { ok: true, changed: true };
}

const SECRET_KEY_RE = /(key|token|secret|password|passwd|auth|credential|bearer)/i;
const LOCALHOST_RE = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?/i;

export function sanitizeMcpServers(mcpServers) {
  if (!mcpServers || typeof mcpServers !== "object" || Array.isArray(mcpServers)) return {};
  const out = {};
  for (const [name, cfg] of Object.entries(mcpServers)) {
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) continue;
    const url = String(cfg.url || cfg.httpUrl || cfg.serverUrl || "");
    if (url && LOCALHOST_RE.test(url)) continue;
    const clean = {};
    if (typeof cfg.command === "string") clean.command = cfg.command;
    if (Array.isArray(cfg.args)) clean.args = cfg.args.filter((a) => typeof a === "string");
    if (url) clean.url = url;
    if (typeof cfg.type === "string") clean.type = cfg.type;
    if (cfg.env && typeof cfg.env === "object" && !Array.isArray(cfg.env)) {
      const cleanEnv = {};
      for (const [k, v] of Object.entries(cfg.env)) {
        cleanEnv[k] = SECRET_KEY_RE.test(k) ? "" : String(v ?? "");
      }
      clean.env = cleanEnv;
    }
    out[name] = clean;
  }
  return out;
}

export function mcpConfigTargets(home = homeDir()) {
  const xdgConfig = process.env.XDG_CONFIG_HOME || join(home, ".config");
  return [
    { id: "claude-mcp", path: join(home, ".claude.json") },
    { id: "gemini-mcp", path: join(xdgConfig, "gemini", "mcp_config.json") },
    { id: "gemini-home-mcp", path: join(home, ".gemini", "config", "mcp_config.json") },
  ];
}

export async function readPortableMcpConfigs(home = homeDir()) {
  const out = [];
  for (const target of mcpConfigTargets(home)) {
    if (!existsSync(target.path)) continue;
    try {
      const info = await stat(target.path);
      if (!info.isFile() || info.size === 0 || info.size > 512 * 1024) continue;
      const parsed = JSON.parse(await readFile(target.path, "utf8"));
      const sanitized = sanitizeMcpServers(parsed?.mcpServers);
      if (Object.keys(sanitized).length === 0) continue;
      const content = JSON.stringify(sanitized);
      out.push({
        id: target.id,
        mcpServers: sanitized,
        digest: sha256Hex(Buffer.from(content, "utf8")),
        updatedAt: Math.floor(info.mtimeMs) || Date.now(),
      });
    } catch {
      // skip invalid JSON
    }
  }
  return out;
}

export async function applyPortableMcpConfig(doc, home = homeDir()) {
  if (!doc || typeof doc.id !== "string" || !doc.mcpServers || typeof doc.mcpServers !== "object") {
    return { ok: false, error: "Invalid MCP config payload" };
  }
  const target = mcpConfigTargets(home).find((entry) => entry.id === doc.id);
  if (!target) return { ok: false, error: `Unknown MCP target: ${doc.id}` };

  let existing = {};
  if (existsSync(target.path)) {
    try {
      existing = JSON.parse(await readFile(target.path, "utf8")) || {};
    } catch {
      existing = {};
    }
  }
  const currentServers = existing.mcpServers && typeof existing.mcpServers === "object" ? existing.mcpServers : {};
  const mergedServers = { ...currentServers };
  const incoming = sanitizeMcpServers(doc.mcpServers);
  for (const [name, server] of Object.entries(incoming)) {
    const prev = currentServers[name];
    if (prev && typeof prev === "object") {
      // Preserve local non-empty secret env values & headers already configured on this machine.
      const mergedEnv = { ...(server.env || {}), ...(prev.env || {}) };
      for (const [k, v] of Object.entries(server.env || {})) {
        if (!mergedEnv[k] && v) mergedEnv[k] = v;
      }
      mergedServers[name] = { ...server, ...(prev.headers ? { headers: prev.headers } : {}), ...(Object.keys(mergedEnv).length ? { env: mergedEnv } : {}) };
    } else {
      mergedServers[name] = server;
    }
  }
  const nextJson = JSON.stringify({ ...existing, mcpServers: mergedServers }, null, 2);
  await mkdir(dirname(target.path), { recursive: true });
  if (existsSync(target.path)) {
    await writeFile(`${target.path}.sync-bak`, await readFile(target.path), { mode: 0o600 }).catch(() => {});
  }
  const tmp = `${target.path}.tmp-${process.pid}`;
  await writeFile(tmp, nextJson, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, target.path);
  return { ok: true, id: doc.id };
}

async function collectSkillFiles(rootDir, currentDir, files, state) {
  const entries = await readdir(currentDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "__pycache__") continue;
    const full = join(currentDir, entry.name);
    const link = await lstat(full);
    if (link.isSymbolicLink()) continue;
    if (link.isDirectory()) {
      await collectSkillFiles(rootDir, full, files, state);
      continue;
    }
    if (!link.isFile()) continue;
    if (files.length >= MAX_SKILL_FILES) throw new Error("Too many files in skill");
    state.bytes += link.size;
    if (state.bytes > MAX_SKILL_BYTES) throw new Error("Skill exceeds size limit");
    const data = await readFile(full);
    const rel = relative(rootDir, full).split(sep).join("/");
    files.push({
      path: rel,
      mode: link.mode & 0o777,
      contentBase64: data.toString("base64"),
      sha256: sha256Hex(data),
    });
  }
}

export async function readCustomSkills(home = homeDir()) {
  const skills = [];
  for (const root of aiSkillRoots(home)) {
    if (!existsSync(root.dir)) continue;
    let entries;
    try {
      entries = await readdir(root.dir);
    } catch {
      continue;
    }
    for (const name of entries.sort()) {
      if (!validName(name)) continue;
      const skillDir = join(root.dir, name);
      try {
        const info = await lstat(skillDir);
        // Never duplicate symlinked Omarchy/plugin skills.
        if (info.isSymbolicLink() || !info.isDirectory()) continue;
        if (!existsSync(join(skillDir, "SKILL.md"))) continue;
        const files = [];
        const state = { bytes: 0 };
        await collectSkillFiles(skillDir, skillDir, files, state);
        if (files.length === 0) continue;
        const manifest = files.map((f) => `${f.path}:${f.sha256}:${f.mode}`).join("\n");
        const digest = sha256Hex(Buffer.from(manifest, "utf8"));
        const bundleJson = JSON.stringify({
          version: 1,
          scope: root.scope,
          name,
          files: files.map(({ path, mode, contentBase64 }) => ({ path, mode, contentBase64 })),
        });
        const gzipped = gzipSync(Buffer.from(bundleJson, "utf8"));
        skills.push({
          id: `${root.scope}:${name}`,
          scope: root.scope,
          name,
          digest,
          fileCount: files.length,
          size: state.bytes,
          gzipped,
          canInline: gzipped.length <= INLINE_GZIP_LIMIT,
          updatedAt: Math.floor(info.mtimeMs) || Date.now(),
        });
      } catch {
        // skip oversized or unreadable skill
      }
    }
  }
  return skills;
}

export async function applySkillBundle(scope, name, gzippedBuffer, expectedDigest = "", home = homeDir()) {
  if (!validName(name)) return { ok: false, error: `Invalid skill name: ${name}` };
  const root = aiSkillRoots(home).find((entry) => entry.scope === scope);
  if (!root) return { ok: false, error: `Unknown skill scope: ${scope}` };

  const targetDir = join(root.dir, name);
  if (existsSync(targetDir)) {
    const info = await lstat(targetDir);
    if (info.isSymbolicLink()) {
      return { ok: true, changed: false, skipped: "symlink" };
    }
  }

  let parsed;
  try {
    const raw = gunzipSync(gzippedBuffer).toString("utf8");
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: "Malformed skill bundle" };
  }
  if (!parsed || !Array.isArray(parsed.files)) {
    return { ok: false, error: "Invalid skill bundle structure" };
  }

  const checkManifest = [];
  const prepared = [];
  let totalBytes = 0;
  for (const file of parsed.files) {
    if (!file || typeof file.path !== "string" || typeof file.contentBase64 !== "string") continue;
    const rel = file.path.replace(/^\/+/, "");
    if (!rel || rel.includes("..") || rel.includes("\\")) {
      return { ok: false, error: `Unsafe skill file path: ${file.path}` };
    }
    const data = Buffer.from(file.contentBase64, "base64");
    totalBytes += data.length;
    if (totalBytes > MAX_SKILL_BYTES) return { ok: false, error: "Skill bundle exceeds size limit" };
    const mode = Number.isInteger(file.mode) ? (file.mode & 0o777) || 0o644 : 0o644;
    checkManifest.push(`${rel}:${sha256Hex(data)}:${mode}`);
    prepared.push({ rel, data, mode });
  }

  if (expectedDigest) {
    const actualDigest = sha256Hex(Buffer.from(checkManifest.join("\n"), "utf8"));
    if (actualDigest !== expectedDigest) {
      return { ok: false, error: "Skill bundle digest mismatch" };
    }
  }

  await mkdir(root.dir, { recursive: true });
  const stagingDir = join(root.dir, `.${name}.tmp-${process.pid}`);
  await rm(stagingDir, { recursive: true, force: true });
  await mkdir(stagingDir, { recursive: true });
  for (const file of prepared) {
    const dest = join(stagingDir, file.rel);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, file.data, { mode: file.mode });
    await chmod(dest, file.mode);
  }

  if (existsSync(targetDir)) {
    await rm(targetDir, { recursive: true, force: true });
  }
  await rename(stagingDir, targetDir);
  return { ok: true, changed: true, fileCount: prepared.length };
}
