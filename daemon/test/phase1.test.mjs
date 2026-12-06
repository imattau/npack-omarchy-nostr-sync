import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BlossomStore } from "../blossom.mjs";
import { saveSnapshot, listSnapshots, readSnapshot, MAX_SNAPSHOTS_PER_CATEGORY } from "../snapshots.mjs";

test("BlossomStore evicts unpinned blobs before pinned blobs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nostr-sync-pin-"));
  try {
    const store = new BlossomStore({
      dir,
      enabled: true,
      maxBytes: 220,
      allowedPubkeys: () => new Set(),
    });
    await store.load();

    const pinnedEntry = await store.putBuffer(Buffer.alloc(100, 1));
    store.setPinned(new Set([pinnedEntry.sha256]));

    // Make unpinnedEntry newer than pinnedEntry to verify pinning overrides recency
    await new Promise((r) => setTimeout(r, 10));
    const unpinnedEntry = await store.putBuffer(Buffer.alloc(100, 2));
    await new Promise((r) => setTimeout(r, 10));
    const newestEntry = await store.putBuffer(Buffer.alloc(100, 3));

    assert.equal(store.has(pinnedEntry.sha256), true, "pinned blob should be retained");
    assert.equal(store.has(unpinnedEntry.sha256), false, "unpinned blob should be evicted first");
    assert.equal(store.has(newestEntry.sha256), true, "newest blob should be retained");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("snapshots save, list, read, and trim to MAX_SNAPSHOTS_PER_CATEGORY", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nostr-sync-snap-"));
  try {
    const createdIds = [];
    for (let i = 0; i < MAX_SNAPSHOTS_PER_CATEGORY + 2; i += 1) {
      const meta = await saveSnapshot(dir, "look", { theme: `theme-${i}` }, `theme-${i}`);
      createdIds.push(meta.id);
      await new Promise((r) => setTimeout(r, 5));
    }

    const list = await listSnapshots(dir, "look");
    assert.equal(list.length, MAX_SNAPSHOTS_PER_CATEGORY);
    assert.equal(list[0].label, `theme-${MAX_SNAPSHOTS_PER_CATEGORY + 1}`);

    const loaded = await readSnapshot(dir, "look", list[0].id);
    assert.deepEqual(loaded.data, { theme: `theme-${MAX_SNAPSHOTS_PER_CATEGORY + 1}` });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
