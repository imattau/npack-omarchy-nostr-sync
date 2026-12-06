import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SyncEngine } from "../engine.mjs";

function engine() {
  const dir = mkdtempSync(join(tmpdir(), "store-"));
  const config = { deviceName: "laptop", store: {}, storeConflicts: {}, clock: 0, identities: [], defaultIdentity: "", sync: { store: true }, notify: {} };
  return new SyncEngine({ config, paths: { store: join(dir, "store.json") }, saveConfig() {}, log() {} });
}

test("an update built on our version is accepted silently", () => {
  const e = engine();
  e.setStore("ns", "k", "v1");
  const v1 = e.config.store["ns/k"].updatedAt;
  e.applyRemote("store:ns/k", { value: "v2", parent: v1 }, v1 + 50, "pk", "desktop");
  assert.equal(e.config.store["ns/k"].value, "v2");
  assert.deepEqual(e.config.storeConflicts, {});
});

test("concurrent edits are both kept, the newer wins, and the user can resolve either way", () => {
  const e = engine();
  e.setStore("ns", "k", "mine");
  const mine = e.config.store["ns/k"];
  // the other desktop edited from "nothing" (parent 0) without seeing our write
  e.applyRemote("store:ns/k", { value: "theirs", parent: 0 }, mine.updatedAt + 100, "pk", "desktop");
  assert.equal(e.config.store["ns/k"].value, "theirs");
  const c = e.config.storeConflicts["ns/k"];
  assert.equal(c.winner, "remote"); assert.equal(c.local.value, "mine"); assert.equal(c.remote.device, "desktop");

  const before = e.config.store["ns/k"].updatedAt;
  assert.equal(e.resolveStoreConflict("ns/k", "local").ok, true);
  assert.equal(e.config.store["ns/k"].value, "mine");
  assert.ok(e.config.store["ns/k"].updatedAt > before, "the resolution is a fresh edit so everyone converges on it");
  assert.deepEqual(e.config.storeConflicts, {});
  assert.equal(e.resolveStoreConflict("ns/k", "local").ok, false);
});

test("an older concurrent write loses but is still recorded", () => {
  const e = engine();
  e.setStore("ns", "k", "mine");
  const t = e.config.store["ns/k"].updatedAt;
  e.applyRemote("store:ns/k", { value: "theirs", parent: 0 }, t - 10, "pk", "desktop");
  assert.equal(e.config.store["ns/k"].value, "mine");
  assert.equal(e.config.storeConflicts["ns/k"].winner, "local");
  assert.equal(e.resolveStoreConflict("ns/k", "remote").ok, true);
  assert.equal(e.config.store["ns/k"].value, "theirs");
});

test("old clients without a parent field still sync by plain last-write-wins", () => {
  const e = engine();
  e.setStore("ns", "k", "mine");
  const t = e.config.store["ns/k"].updatedAt;
  e.applyRemote("store:ns/k", { value: "legacy" }, t + 5, "pk", "old-desktop");
  assert.equal(e.config.store["ns/k"].value, "legacy");
  assert.deepEqual(e.config.storeConflicts, {});
});

test("local writes after seeing a remote edit order after it, even with a stale wall clock", () => {
  const e = engine();
  const far = Date.now() + 60_000; // peer is a minute ahead
  e.applyRemote("store:ns/k", { value: "remote", parent: 0 }, far, "pk", "desktop");
  e.setStore("ns", "k", "after");
  assert.ok(e.config.store["ns/k"].updatedAt > far);
});
