// Opt-in live clipboard sync.
//
// A clipboard is where passwords and tokens pass through, so the defaults are
// strict: both directions are off, only short plain text is ever sent, and
// anything that looks like a secret or comes from a password manager is
// skipped. Skipping is silent by design (a notice would itself disclose that
// something sensitive was copied).

import { spawn, execFile } from "node:child_process";
import { looksSensitive } from "./aiconflict.mjs";

export const MAX_CLIP_BYTES = 4096;
export const FRESH_MS = 30_000;

/** A lone token mixing letter cases, digits or symbols reads like a password. */
export function looksLikePassword(text) {
  const t = text.trim();
  if (/^https?:\/\/[^\s]+$/i.test(t)) return false; // links are routine; secrets inside them are caught by looksSensitive
  if (/\s/.test(t) || t.length < 8 || t.length > 128) return false;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((re) => re.test(t)).length;
  return classes >= 3;
}

/** Why this clipboard content must not be sent, or "" when it may be. */
export function refusal(text, mimeTypes = []) {
  if (typeof text !== "string" || !text.trim()) return "empty";
  if (Buffer.byteLength(text) > MAX_CLIP_BYTES) return "too large";
  if (mimeTypes.some((t) => /passwordmanagerhint|x-kde-passwordManagerHint/i.test(t))) return "password manager";
  if (looksSensitive(text) || /\b(?:pass(?:word|wd)?|pwd|secret|token|api[_-]?key)\b\s*[:=]/i.test(text)) return "looks like a secret";
  if (looksLikePassword(text)) return "looks like a password";
  if (/^-----BEGIN [A-Z ]*PRIVATE KEY/.test(text.trim())) return "private key";
  return "";
}

/** Whether an incoming clip should be written to this clipboard. */
export function shouldApply({ payload, now = Date.now(), selfDevice, lastText }) {
  if (!payload || typeof payload.text !== "string" || (payload.deviceId || payload.device) === selfDevice) return false;
  if (!Number.isFinite(payload.at) || now - payload.at > FRESH_MS || payload.at - now > 60_000) return false;
  if (payload.text === lastText) return false;
  return refusal(payload.text) === "";
}

function exec(cmd, args, input) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout: 4000, maxBuffer: 1 << 20 }, (error, stdout) => resolve({ ok: !error, stdout: String(stdout || "") }));
    if (input !== undefined) child.stdin.end(input);
  });
}

export const writeClipboard = (text) => exec("wl-copy", ["--type", "text/plain"], text);
export const listTypes = async () => (await exec("wl-paste", ["--list-types"])).stdout.split("\n").filter(Boolean);

/** Calls onText(text, types) for each distinct text clipboard change. */
export class ClipboardWatcher {
  constructor({ onText, log = () => {}, spawnFn = spawn, typesFn = listTypes }) {
    this.onText = onText;
    this.log = log;
    this.spawnFn = spawnFn;
    this.typesFn = typesFn;
    this.child = null;
    this.buffer = "";
    this.last = "";
    this.stopped = true;
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    // Each change runs the command with the clipboard on stdin; base64 keeps newlines intact on one line.
    this.child = this.spawnFn("wl-paste", ["--type", "text", "--watch", "sh", "-c", "base64 -w0; echo"], { stdio: ["ignore", "pipe", "ignore"] });
    this.child.on("error", (e) => this.log(`clipboard watcher: ${e.message}`));
    this.child.on("close", () => {
      this.child = null;
      if (!this.stopped) setTimeout(() => { this.stopped = true; this.start(); }, 5000).unref?.();
    });
    this.child.stdout.on("data", (chunk) => {
      this.buffer += chunk;
      let i;
      while ((i = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, i).trim();
        this.buffer = this.buffer.slice(i + 1);
        if (!line) continue;
        const text = Buffer.from(line, "base64").toString("utf8");
        if (text === this.last) continue;
        this.last = text;
        this.typesFn().then((types) => this.onText(text, types)).catch(() => {});
      }
    });
  }

  /** Remember text we wrote ourselves so it is not echoed back out. */
  noteWritten(text) {
    this.last = text;
  }

  stop() {
    this.stopped = true;
    try { this.child?.kill(); } catch { /* gone */ }
    this.child = null;
  }
}
