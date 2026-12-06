import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureGitHandoff, applyGitHandoff } from "../handoff.mjs";

const sh = (cwd, ...a) => execFileSync("git", ["-C", cwd, ...a], { encoding: "utf8" });
function repo() {
  const d = mkdtempSync(join(tmpdir(), "ho-"));
  sh(d, "init", "-q"); sh(d, "config", "user.email", "t@t"); sh(d, "config", "user.name", "t");
  writeFileSync(join(d, "a.txt"), "one\n");
  writeFileSync(join(d, "b.bin"), Buffer.from([0, 1, 2, 3]));
  sh(d, "add", "-A"); sh(d, "commit", "-qm", "init");
  return d;
}

test("handoff carries binary changes and untracked files", async () => {
  const src = repo(), dst = repo();
  // make dst identical history by cloning src instead
  const clone = mkdtempSync(join(tmpdir(), "ho-c-"));
  execFileSync("git", ["clone", "-q", src, clone]);
  writeFileSync(join(src, "b.bin"), Buffer.from([9, 8, 7, 0, 255]));
  writeFileSync(join(src, "a.txt"), "two\n");
  writeFileSync(join(src, "new.txt"), "hi\n");
  const cap = await captureGitHandoff(src, "n");
  const res = await applyGitHandoff(clone, cap.gzipped, cap.digest);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.baseMismatch, false);
  assert.deepEqual([...readFileSync(join(clone, "b.bin"))], [9, 8, 7, 0, 255]);
  assert.equal(readFileSync(join(clone, "a.txt"), "utf8"), "two\n");
  assert.equal(readFileSync(join(clone, "new.txt"), "utf8"), "hi\n");
});

test("handoff reports base mismatch when patch cannot apply", async () => {
  const src = repo(), other = repo();
  writeFileSync(join(src, "a.txt"), "two\n");
  const cap = await captureGitHandoff(src);
  writeFileSync(join(other, "a.txt"), "different\n");
  const res = await applyGitHandoff(other, cap.gzipped, cap.digest);
  assert.equal(res.ok, false);
  assert.match(res.error, /does not apply/);
});

function remotePair() {
  const origin = mkdtempSync(join(tmpdir(), "ho-origin-"));
  execFileSync("git", ["init", "-q", "--bare", origin]);
  const mk = () => {
    const d = mkdtempSync(join(tmpdir(), "ho-w-"));
    execFileSync("git", ["clone", "-q", origin, d], { stdio: "ignore" });
    sh(d, "config", "user.email", "t@t"); sh(d, "config", "user.name", "t");
    return d;
  };
  const seed = mk();
  writeFileSync(join(seed, "a.txt"), "one\n"); writeFileSync(join(seed, "b.txt"), "bee\n");
  sh(seed, "add", "-A"); sh(seed, "commit", "-qm", "init"); sh(seed, "push", "-q", "origin", "HEAD");
  const branch = sh(seed, "rev-parse", "--abbrev-ref", "HEAD").trim();
  const src = mk(), dst = mk();
  for (const d of [src, dst]) { sh(d, "checkout", "-q", branch); sh(d, "branch", "-q", "--set-upstream-to", `origin/${branch}`); }
  return { src, dst };
}

test("handoff carries unpushed commits, restores staged vs unstaged", async () => {
  const { src, dst } = remotePair();
  writeFileSync(join(src, "a.txt"), "one\nlocal commit\n");
  sh(src, "commit", "-qam", "unpushed work");
  writeFileSync(join(src, "b.txt"), "bee\nstaged\n"); sh(src, "add", "b.txt");
  writeFileSync(join(src, "a.txt"), "one\nlocal commit\nunstaged\n");

  const cap = await captureGitHandoff(src);
  assert.equal(cap.unpushedCommits, 1);
  const res = await applyGitHandoff(dst, cap.gzipped, cap.digest);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.commits.applied, true);
  assert.equal(res.commits.fastForwarded, true);
  assert.equal(sh(dst, "rev-parse", "HEAD"), sh(src, "rev-parse", "HEAD"));
  assert.equal(res.baseMismatch, false);
  assert.equal(res.stagedRestored, true);
  assert.equal(sh(dst, "diff", "--cached", "--name-only").trim(), "b.txt");
  assert.equal(sh(dst, "diff", "--name-only").trim(), "a.txt");
  assert.equal(readFileSync(join(dst, "a.txt"), "utf8"), "one\nlocal commit\nunstaged\n");
});

test("a diverged checkout keeps the commits on a ref instead of rewriting", async () => {
  const { src, dst } = remotePair();
  writeFileSync(join(src, "a.txt"), "src\n"); sh(src, "commit", "-qam", "src work");
  writeFileSync(join(dst, "b.txt"), "dst\n"); sh(dst, "commit", "-qam", "dst work");
  const headBefore = sh(dst, "rev-parse", "HEAD");
  const cap = await captureGitHandoff(src);
  const res = await applyGitHandoff(dst, cap.gzipped, cap.digest);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.commits.fastForwarded, false);
  assert.equal(sh(dst, "rev-parse", "HEAD"), headBefore);
  assert.match(sh(dst, "for-each-ref", "refs/nostr-sync"), /handoff-/);
});

test("clean tree with no unpushed commits is still refused", async () => {
  const { src } = remotePair();
  await assert.rejects(captureGitHandoff(src), /clean/);
});
