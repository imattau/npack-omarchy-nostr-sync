// Git WIP patch & untracked file handoff bundled as gzipped JSON for Blossom transport.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";

const MAX_HANDOFF_BYTES = 8 * 1024 * 1024;
const MAX_BUNDLE_BYTES = 8 * 1024 * 1024;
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

function gitBuffer(repoPath, args) {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", repoPath, ...args], { encoding: "buffer", maxBuffer: 2 * MAX_BUNDLE_BYTES, timeout: 20000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(String(stderr || error.message).trim()));
      else resolve(stdout);
    });
  });
}

export async function captureGitHandoff(repoPath, note = "") {
  const root = (await git(repoPath, ["rev-parse", "--show-toplevel"])).trim();
  const branch = (await git(root, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  const head = (await git(root, ["rev-parse", "--short", "HEAD"]).catch(() => "")).trim();
  const headFull = (await git(root, ["rev-parse", "HEAD"]).catch(() => "")).trim();
  // --binary keeps binary file changes; without it git emits "Binary files differ" and apply fails.
  const patch = await git(root, ["diff", "--binary", "HEAD"]).catch(() => git(root, ["diff", "--binary"]));

  // Keep the index separate so staged work comes back staged.
  const stagedPatch = await git(root, ["diff", "--cached", "--binary"]).catch(() => "");

  // Unpushed commits travel as a git bundle (base64 inside the JSON bundle).
  let commitBundle = "";
  let unpushedCommits = 0;
  try {
    const count = Number((await git(root, ["rev-list", "--count", "@{upstream}..HEAD"])).trim()) || 0;
    if (count > 0) {
      const raw = await gitBuffer(root, ["bundle", "create", "-", "@{upstream}..HEAD"]);
      if (raw.length <= MAX_BUNDLE_BYTES) {
        commitBundle = raw.toString("base64");
        unpushedCommits = count;
      }
    }
  } catch {
    // No upstream (or nothing to bundle): commits are not carried.
  }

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

  if (!patch && untracked.length === 0 && !commitBundle) {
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
    stagedPatch,
    commitBundle,
    unpushedCommits,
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
    unpushedCommits,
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
  let bundleResult = null;
  if (bundle.commitBundle) bundleResult = await applyCommitBundle(root, bundle);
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

  let stagedRestored = false;
  if (bundle.stagedPatch) {
    const stagedFile = join(tmpdir(), `nostr-sync-handoff-staged-${process.pid}-${Date.now()}.patch`);
    await writeFile(stagedFile, bundle.stagedPatch, { mode: 0o600 });
    try {
      await git(root, ["apply", "--cached", "--binary", stagedFile]);
      stagedRestored = true;
    } catch {
      // The working tree has the changes; they just stay unstaged.
    } finally {
      await unlink(stagedFile).catch(() => {});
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
    stagedRestored,
    commits: bundleResult,
  };
}

/**
 * Bring the sender's unpushed commits here. If this checkout is an ancestor of
 * the bundle tip it fast-forwards; otherwise the commits are kept on a ref so
 * nothing is lost and nothing is rewritten.
 */
async function applyCommitBundle(root, bundle) {
  const file = join(tmpdir(), `nostr-sync-handoff-${process.pid}-${Date.now()}.bundle`);
  await writeFile(file, Buffer.from(bundle.commitBundle, "base64"), { mode: 0o600 });
  try {
    try {
      await git(root, ["bundle", "verify", file]);
    } catch (error) {
      return { applied: false, reason: `bundle prerequisites missing here: ${error.message.split("\n")[0]}` };
    }
    const ref = `refs/nostr-sync/handoff-${String(bundle.headFull || "tip").slice(0, 12)}`;
    await git(root, ["fetch", "--quiet", file, `HEAD:${ref}`]);
    try {
      await git(root, ["merge-base", "--is-ancestor", "HEAD", ref]);
      await git(root, ["merge", "--ff-only", "--quiet", ref]);
      return { applied: true, fastForwarded: true, ref, count: bundle.unpushedCommits || 0 };
    } catch {
      return { applied: true, fastForwarded: false, ref, count: bundle.unpushedCommits || 0 };
    }
  } finally {
    await unlink(file).catch(() => {});
  }
}
