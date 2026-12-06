// Git-backed history of synced config (never secrets). Gives unlimited undo,
// diffs, and the merge base that turns "both machines edited while apart" into
// a three-way merge instead of last-write-wins.
//
// The repository is private to this machine under the state directory. Only
// text the user already syncs as portable config is recorded here.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

function git(dir, args, { input } = {}) {
  return new Promise((resolve) => {
    const child = execFile("git", ["-C", dir, ...args], { maxBuffer: 16 * 1024 * 1024, timeout: 15000 }, (error, stdout, stderr) => {
      resolve({ ok: !error, code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

export function safeKey(key) {
  const clean = String(key || "").replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_");
  if (!clean) throw new Error("empty history key");
  return clean.slice(0, 120);
}

export class ConfigHistory {
  constructor(dir) {
    this.dir = dir;
    this.ready = null;
  }

  async init() {
    if (!this.ready) {
      this.ready = (async () => {
        await mkdir(this.dir, { recursive: true });
        if (!existsSync(join(this.dir, ".git"))) {
          const res = await git(this.dir, ["init", "-q"]);
          if (!res.ok) throw new Error(`git init failed: ${res.stderr.trim()}`);
        }
        await git(this.dir, ["config", "user.name", "omarchy-nostr-sync"]);
        await git(this.dir, ["config", "user.email", "nostr-sync@localhost"]);
        await git(this.dir, ["config", "commit.gpgsign", "false"]);
      })();
    }
    return this.ready;
  }

  path(key) {
    return join(this.dir, "files", safeKey(key));
  }

  /** Record content for `key`. Returns the commit hash, or "" when nothing changed. */
  async record(key, content, message = "") {
    await this.init();
    const file = this.path(key);
    await mkdir(dirname(file), { recursive: true });
    const previous = existsSync(file) ? await readFile(file, "utf8") : null;
    if (previous === content) return "";
    await writeFile(file, content, { mode: 0o600 });
    const rel = join("files", safeKey(key));
    await git(this.dir, ["add", "--", rel]);
    const commit = await git(this.dir, ["commit", "-q", "-m", `${safeKey(key)}: ${String(message || "update").slice(0, 120)}`, "--", rel]);
    if (!commit.ok) throw new Error(`history commit failed: ${commit.stderr.trim() || commit.stdout.trim()}`);
    return (await git(this.dir, ["rev-parse", "HEAD"])).stdout.trim();
  }

  /** Latest recorded content, or null. */
  async last(key) {
    await this.init();
    const file = this.path(key);
    return existsSync(file) ? readFile(file, "utf8") : null;
  }

  async log(key, limit = 20) {
    await this.init();
    const res = await git(this.dir, ["log", `-n${Math.max(1, Math.min(200, limit))}`, "--format=%H%x1f%ct%x1f%s", "--", join("files", safeKey(key))]);
    if (!res.ok) return [];
    return res.stdout.split("\n").filter(Boolean).map((line) => {
      const [hash, at, subject] = line.split("\x1f");
      return { hash, at: Number(at) * 1000, message: subject };
    });
  }

  async read(key, hash) {
    await this.init();
    if (!/^[0-9a-f]{7,40}$/.test(hash)) throw new Error("invalid commit id");
    const res = await git(this.dir, ["show", `${hash}:${join("files", safeKey(key))}`]);
    if (!res.ok) throw new Error(`no such revision of ${key}`);
    return res.stdout;
  }

  /** Unified diff between two strings, for previews. */
  async diff(a, b) {
    const dir = await mkdtemp(join(tmpdir(), "nostr-sync-diff-"));
    try {
      await writeFile(join(dir, "a"), a ?? "");
      await writeFile(join(dir, "b"), b ?? "");
      const res = await git(dir, ["diff", "--no-index", "--no-color", "--", "a", "b"]);
      // git diff exits 1 when the files differ; that is the normal case.
      return res.stdout.replace(/^diff --git .*\n(?:index .*\n)?/, "").replace(/^--- a\//m, "--- current").replace(/^\+\+\+ b\//m, "+++ incoming");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

/**
 * Three-way merge of text. `base` is the last common version, `ours` the local
 * file and `theirs` the incoming one. Returns { merged, conflict }.
 */
export async function merge3(base, ours, theirs) {
  const dir = await mkdtemp(join(tmpdir(), "nostr-sync-merge-"));
  try {
    await writeFile(join(dir, "ours"), ours);
    await writeFile(join(dir, "base"), base);
    await writeFile(join(dir, "theirs"), theirs);
    // -p prints the result; the exit status is the number of conflicts.
    const res = await git(dir, ["merge-file", "-p", "-L", "local", "-L", "base", "-L", "incoming", "ours", "base", "theirs"]);
    if (res.code < 0 || res.code > 127) throw new Error(`merge failed: ${res.stderr.trim()}`);
    return { merged: res.stdout, conflict: res.code > 0 };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

