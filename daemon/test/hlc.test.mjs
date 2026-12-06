import test from "node:test";
import assert from "node:assert/strict";
import { HybridClock, judgeStoreWrite, MAX_FUTURE_MS } from "../hlc.mjs";

test("ticks are strictly increasing even when the wall clock stalls or goes backwards", () => {
  let wall = 1000;
  const c = new HybridClock({ now: () => wall });
  const a = c.tick(), b = c.tick();
  assert.ok(b > a);
  wall = 500; // clock stepped back
  assert.ok(c.tick() > b);
});

test("an edit made after seeing a remote edit orders after it, even if the local wall clock is behind", () => {
  let wall = 10_000;
  const c = new HybridClock({ now: () => wall });
  assert.equal(c.observe(10_500), true); // peer is 500 ms ahead
  assert.ok(c.tick() > 10_500);
});

test("a wildly skewed peer is ignored instead of dragging the clock into the future", () => {
  const wall = 1_000_000;
  const c = new HybridClock({ now: () => wall });
  assert.equal(c.observe(wall + MAX_FUTURE_MS + 1), false);
  assert.ok(c.tick() < wall + 10);
  assert.equal(c.observe(NaN), false);
  assert.equal(c.observe(-5), false);
});

test("a persisted clock survives a restart", () => {
  const c = new HybridClock({ now: () => 100, last: 5000 });
  assert.ok(c.tick() > 5000);
});

test("store writes: new key, duplicate, ordinary update, stale", () => {
  const e = { value: "a", updatedAt: 100 };
  assert.deepEqual(judgeStoreWrite(undefined, { value: "x", updatedAt: 1, parent: 0 }), { accept: true, conflict: false });
  assert.deepEqual(judgeStoreWrite(e, { value: "a", updatedAt: 100, parent: 0 }), { accept: false, conflict: false });
  assert.deepEqual(judgeStoreWrite(e, { value: "b", updatedAt: 200, parent: 100 }), { accept: true, conflict: false });
  assert.deepEqual(judgeStoreWrite(e, { value: "old", updatedAt: 50, parent: 100 }), { accept: false, conflict: false });
});

test("concurrent edits are flagged; agreeing values and old clients are not", () => {
  const e = { value: "mine", updatedAt: 300 };
  // both edited from version 100: theirs is newer, so it wins, but it is a conflict
  assert.deepEqual(judgeStoreWrite(e, { value: "theirs", updatedAt: 400, parent: 100 }), { accept: true, conflict: true });
  // theirs is older: we keep ours, still a conflict worth surfacing
  assert.deepEqual(judgeStoreWrite(e, { value: "theirs", updatedAt: 250, parent: 100 }), { accept: false, conflict: true });
  // same value reached independently: nothing to resolve
  assert.deepEqual(judgeStoreWrite(e, { value: "mine", updatedAt: 400, parent: 100 }), { accept: true, conflict: false });
  // an old client sends no parent: plain last-write-wins, no conflict claims
  assert.deepEqual(judgeStoreWrite(e, { value: "theirs", updatedAt: 400 }), { accept: true, conflict: false });
});
