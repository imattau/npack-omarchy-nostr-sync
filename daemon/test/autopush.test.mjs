import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { LockWatcher, parsePrepareForSleep, watchSleep } from "../autopush.mjs";
import { notifyWithActions } from "../notify.mjs";

test("parses logind sleep signals", () => {
  assert.equal(parsePrepareForSleep("/org/freedesktop/login1: org.freedesktop.login1.Manager.PrepareForSleep (true,)"), true);
  assert.equal(parsePrepareForSleep("... PrepareForSleep (false,)"), false);
  assert.equal(parsePrepareForSleep("... SessionNew ('3', ...)"), null);
});

test("lock watcher fires on transitions only", async () => {
  let locked = false, now = 1_000_000; const events = [];
  const w = new LockWatcher({ isLocked: async () => locked, now: () => now, onLock: () => events.push("lock"), onUnlock: () => events.push("unlock") });
  assert.equal(await w.tick(), "");
  locked = true; assert.equal(await w.tick(), "lock");
  assert.equal(await w.tick(), "");                // still locked: nothing
  locked = false; assert.equal(await w.tick(), "unlock");
  assert.deepEqual(events, ["lock", "unlock"]);
});

test("rapid re-lock inside the minimum gap does not push again", async () => {
  let locked = false, now = 0; const events = [];
  const w = new LockWatcher({ isLocked: async () => locked, now: () => now, minGapMs: 60000, onLock: () => events.push("lock"), onUnlock: () => events.push("unlock") });
  locked = true; await w.tick(); locked = false; await w.tick();
  now = 5000; locked = true; assert.equal(await w.tick(), ""); // suppressed
  locked = false; await w.tick();
  now = 120000; locked = true; assert.equal(await w.tick(), "lock");
  assert.deepEqual(events, ["lock", "unlock", "unlock", "lock"]);
});

test("sleep watcher forwards signals from the gdbus stream and stops cleanly", () => {
  const child = new EventEmitter(); child.stdout = new EventEmitter(); let killed = false; child.kill = () => { killed = true; };
  const got = [];
  const w = watchSleep({ spawnImpl: () => child, onSleep: () => got.push("sleep"), onWake: () => got.push("wake") });
  child.stdout.emit("data", "noise\n...PrepareForSleep (tr");
  child.stdout.emit("data", "ue,)\n...PrepareForSleep (false,)\n");
  w.stop();
  assert.deepEqual(got, ["sleep", "wake"]);
  assert.equal(killed, true);
});

test("notifyWithActions builds safe args and returns the chosen action", async () => {
  let seen;
  const choice = await notifyWithActions(
    { title: "Continue?", body: "from laptop", actions: [{ id: "continue", label: "Continue" }, { id: "bad id;rm", label: "x" }] },
    { execFileImpl: (cmd, args, opts, cb) => { seen = [cmd, args]; cb(null, "continue\n"); } },
  );
  assert.equal(choice, "continue");
  assert.equal(seen[0], "notify-send");
  assert.ok(seen[1].includes("continue=Continue"));
  assert.ok(!seen[1].some((a) => a.includes("bad id")));
  assert.equal(await notifyWithActions({ title: "x" }, { execFileImpl: (c, a, o, cb) => cb(new Error("no")) }), "");
});
