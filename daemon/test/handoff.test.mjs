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
