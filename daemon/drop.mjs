// LAN clipboard & file/screenshot drop helpers backed by Blossom + NIP-44 events.

import { execFile, spawn } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { homeDir } from "./state.mjs";

export const MAX_DROP_HISTORY = 10;
export const DROP_TTL_MS = 24 * 60 * 60 * 1000;
export const INLINE_TEXT_MAX = 16 * 1024;

function execFileBuffer(cmd, args, { maxBuffer = 16 * 1024 * 1024, timeout = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: "buffer", maxBuffer, timeout }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(stderr?.toString("utf8").trim() || error.message));
        return;
      }
      resolve(stdout);
    });
  });
}

export function sanitizeDropFilename(name, fallback = "drop.bin") {
  const base = basename(String(name || "")).replace(/[\x00-\x1f/\\]/g, "_").trim();
  if (!base || base === "." || base === "..") return fallback;
  return base.slice(0, 140);
}

export function pruneDropHistory(history, now = Date.now()) {
  if (!Array.isArray(history)) return [];
  const seen = new Set();
  return history
    .filter((item) => item && typeof item.id === "string" && now - (Number(item.createdAt) || 0) <= DROP_TTL_MS)
    .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))
    .filter((item) => {
      if (seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    })
    .slice(0, MAX_DROP_HISTORY);
}

export async function captureClipboard() {
  let types = "";
  try {
    const out = await execFileBuffer("wl-paste", ["--list-types"]);
    types = out.toString("utf8");
  } catch (error) {
    throw new Error(`Clipboard unavailable (wl-paste): ${error.message}`);
  }
  const typeList = types.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (typeList.includes("image/png")) {
    const buffer = await execFileBuffer("wl-paste", ["--type", "image/png"]);
    if (buffer.length > 0) {
      return {
        kind: "image",
        mime: "image/png",
        name: "clipboard.png",
        buffer,
        size: buffer.length,
      };
    }
  }
  const textBuf = await execFileBuffer("wl-paste", ["--no-newline"]).catch(async () => {
    return execFileBuffer("wl-paste", []);
  });
  const text = textBuf.toString("utf8");
  if (!text) throw new Error("Clipboard is empty.");
  return {
    kind: "text",
    mime: "text/plain",
    name: "clipboard.txt",
    text,
    buffer: Buffer.from(text, "utf8"),
    size: Buffer.byteLength(text, "utf8"),
  };
}

export function writeClipboard({ mime = "text/plain", buffer = null, text = "" }) {
  return new Promise((resolve, reject) => {
    const args = mime && mime.startsWith("image/") ? ["--type", mime] : [];
    const child = spawn("wl-copy", args, { stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.on("error", (error) => reject(new Error(`wl-copy failed: ${error.message}`)));
    child.on("close", (code) => {
      if (code === 0) resolve(true);
      else reject(new Error(stderr.trim() || `wl-copy exited with ${code}`));
    });
    child.stdin.end(buffer ? buffer : Buffer.from(String(text || ""), "utf8"));
  });
}

export async function findLatestScreenshot(home = homeDir()) {
  const picturesDir = process.env.XDG_PICTURES_DIR || join(home, "Pictures");
  const screenshotsDir = join(picturesDir, "Screenshots");
  const entries = await readdir(screenshotsDir).catch(() => []);
  const imageExts = new Set([".png", ".jpg", ".jpeg", ".webp"]);
  let newest = null;
  for (const name of entries) {
    if (!imageExts.has(extname(name).toLowerCase())) continue;
    const full = join(screenshotsDir, name);
    const info = await stat(full).catch(() => null);
    if (!info || !info.isFile()) continue;
    if (!newest || info.mtimeMs > newest.mtimeMs) {
      newest = { path: full, name, mtimeMs: info.mtimeMs };
    }
  }
  if (!newest) throw new Error(`No screenshots found in ${screenshotsDir}`);
  return newest.path;
}
