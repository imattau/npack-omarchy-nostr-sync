import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { refusal, shouldApply, looksLikePassword, ClipboardWatcher, MAX_CLIP_BYTES } from "../clipboard.mjs";

test("ordinary text passes; secrets, passwords, managers, keys and big blobs are refused", () => {
  assert.equal(refusal("meet at 3pm, room 4"), "");
  assert.equal(refusal("https://example.com/a?b=1"), "");
  assert.equal(refusal(""), "empty");
  assert.equal(refusal("x".repeat(MAX_CLIP_BYTES + 1)), "too large");
  assert.equal(refusal("hello", ["text/plain", "x-kde-passwordManagerHint"]), "password manager");
  assert.equal(refusal("ghp_" + "a".repeat(36)), "looks like a secret");
  assert.equal(refusal("password: Tr0ub4dor&3xyz99"), "looks like a secret");
  assert.equal(refusal("Tr0ub4dor&3"), "looks like a password");
  assert.notEqual(refusal("-----BEGIN OPENSSH PRIVATE KEY-----\nabc"), "");
  assert.equal(looksLikePassword("two words here"), false);
});

test("incoming clips: fresh, foreign, new and safe only", () => {
  const now = 1_000_000;
  const ok = { text: "hello there", at: now - 1000, device: "laptop" };
  assert.equal(shouldApply({ payload: ok, now, selfDevice: "desktop", lastText: "" }), true);
  assert.equal(shouldApply({ payload: ok, now, selfDevice: "laptop", lastText: "" }), false, "own echo");
  assert.equal(shouldApply({ payload: { ...ok, at: now - 40_000 }, now, selfDevice: "d", lastText: "" }), false, "stale");
  assert.equal(shouldApply({ payload: ok, now, selfDevice: "d", lastText: "hello there" }), false, "unchanged");
  assert.equal(shouldApply({ payload: { ...ok, text: "ghp_" + "a".repeat(36) }, now, selfDevice: "d", lastText: "" }), false, "secret");
  assert.equal(shouldApply({ payload: { ...ok, at: now + 120_000 }, now, selfDevice: "d", lastText: "" }), false, "from the future");
});

test("watcher decodes changes, skips repeats and our own writes", async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.kill = () => {};
  const seen = [];
  const w = new ClipboardWatcher({ spawnFn: () => child, typesFn: async () => ["text/plain"], onText: (t) => seen.push(t) });
  w.start();
  const b64 = (s) => Buffer.from(s).toString("base64");
  child.stdout.write(b64("one\nline two") + "\n" + b64("one\nline two") + "\n" + b64("three") + "\n");
  await new Promise((r) => setTimeout(r, 30));
  w.noteWritten("written by us");
  child.stdout.write(b64("written by us") + "\n");
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(seen, ["one\nline two", "three"]);
  w.stop();
});
