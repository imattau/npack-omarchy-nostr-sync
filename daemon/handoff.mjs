// Git WIP patch & untracked file handoff bundled as gzipped JSON for Blossom transport.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";

const MAX_HANDOFF_BYTES = 8 * 1024 * 1024;
export const MAX_HANDOFF_HISTORY = 10;

function git(repoPath, args, { maxBuffer = 8 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", repoPath, ...args], { maxBuffer, timeout: 10000 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(stderr?.trim() || error.message));
        return;
      }
      resolve(stdout);
    });
  });
}

function isSafeRelPath(rel) {
  if (!rel || typeof rel !== "string" || rel.startsWith("/") || rel.includes("\0")) return false;
  return !rel.split("/").some((part) => !part || part === "." || part === "..");
}

export async function captureGitHandoff(repoPath, note = "") {
  const root = (await git(repoPath, ["rev-parse", "--show-toplevel"])).trim();
  const branch = (await git(root, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  const head = (await git(root, ["rev-parse", "--short", "HEAD"]).catch(() => "")).trim();
  const headFull = (await git(root, ["rev-parse", "HEAD"]).catch(() => "")).trim();
  // --binary keeps binary file changes; without it git emits "Binary files differ" and apply fails.
  const patch = await git(root, ["diff", "--binary", "HEAD"]).catch(() => git(root, ["diff", "--binary"]));

  const untrackedOut = await git(root, ["ls-files", "--others", "--exclude-standard"]);
  const untrackedNames = untrackedOut.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const untracked = [];
  let totalBytes = Buffer.byteLength(patch, "utf8");

  for (const rel of untrackedNames) {
    if (!isSafeRelPath(rel)) continue;
    const full = join(root, ...rel.split("/"));
    const st = await stat(full).catch(() => null);
    if (!st || !st.isFile() || totalBytes + st.size > MAX_HANDOFF_BYTES) continue;
    const buf = await readFile(full);
    totalBytes += buf.length;
    untracked.push({ path: rel, base64: buf.toString("base64") });
  }

  if (!patch && untracked.length === 0) {
    throw new Error("Working tree is clean; nothing to hand off.");
  }

  const bundleObj = {
    v: 1,
    repoName: basename(root),
    branch,
    head,
    headFull,
    note: String(note || "").slice(0, 240),
    patch,
    untracked,
  };
  const json = JSON.stringify(bundleObj);
  const gzipped = gzipSync(Buffer.from(json, "utf8"));
  const digest = createHash("sha256").update(json).digest("hex");

  return {
    repoName: bundleObj.repoName,
    branch,
    head,
    note: bundleObj.note,
    untrackedCount: untracked.length,
    patchBytes: Buffer.byteLength(patch, "utf8"),
    digest,
    gzipped,
  };
}

export async function applyGitHandoff(repoPath, gzipped, expectedDigest = "") {
  const root = (await git(repoPath, ["rev-parse", "--show-toplevel"])).trim();
  const json = gunzipSync(gzipped).toString("utf8");
  const digest = createHash("sha256").update(json).digest("hex");
  if (expectedDigest && digest !== expectedDigest) {
    return { ok: false, error: "Handoff digest mismatch." };
  }
  const bundle = JSON.parse(json);
  const untracked = Array.isArray(bundle?.untracked) ? bundle.untracked : [];
  for (const item of untracked) {
    if (!isSafeRelPath(item?.path) || typeof item.base64 !== "string") {
      return { ok: false, error: `Unsafe path in handoff: ${String(item?.path || "")}` };
    }
  }

  // The patch is relative to the sender's HEAD; warn if this checkout is on a different commit.
  const localHead = (await git(root, ["rev-parse", "HEAD"]).catch(() => "")).trim();
  const baseMismatch = !!(bundle.headFull && localHead && bundle.headFull !== localHead);
  let usedThreeWay = false;

  if (bundle.patch) {
    const patchFile = join(tmpdir(), `nostr-sync-handoff-${process.pid}-${Date.now()}.patch`);
    await writeFile(patchFile, bundle.patch, { mode: 0o600 });
    try {
      try {
        await git(root, ["apply", "--check", "--binary", patchFile]);
        await git(root, ["apply", "--binary", patchFile]);
      } catch (error) {
        // Fall back to a 3-way merge, which tolerates a drifted base when blobs are available locally.
        try {
          await git(root, ["apply", "--3way", "--binary", patchFile]);
          usedThreeWay = true;
        } catch {
          return {
            ok: false,
            error: `Patch does not apply${baseMismatch ? ` (sender was on ${bundle.head}; this checkout is on ${localHead.slice(0, 7)})` : ""}: ${error.message}`,
            baseMismatch,
          };
        }
      }
    } finally {
      await unlink(patchFile).catch(() => {});
    }
  }

  for (const item of untracked) {
    const dest = join(root, ...item.path.split("/"));
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, Buffer.from(item.base64, "base64"), { mode: 0o644 });
  }

  return {
    ok: true,
    repoName: bundle.repoName,
    branch: bundle.branch,
    untrackedApplied: untracked.length,
    patchApplied: !!bundle.patch,
    baseMismatch,
    usedThreeWay,
  };
}
