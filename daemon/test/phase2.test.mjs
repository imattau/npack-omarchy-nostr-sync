import test from "node:test";
import assert from "node:assert/strict";

import { sanitizeDropFilename, pruneDropHistory, MAX_DROP_HISTORY, DROP_TTL_MS } from "../drop.mjs";

test("sanitizeDropFilename strips paths and control characters", () => {
  assert.equal(sanitizeDropFilename("../../etc/passwd"), "passwd");
  assert.equal(sanitizeDropFilename("foo\nbar.txt"), "foo_bar.txt");
  assert.equal(sanitizeDropFilename(".."), "drop.bin");
});

test("pruneDropHistory drops expired items, deduplicates, and caps length", () => {
  const now = 1_700_000_000_000;
  const items = [
    { id: "expired", createdAt: now - DROP_TTL_MS - 1000 },
    { id: "dup", createdAt: now - 5 },
    { id: "dup", createdAt: now - 200 },
  ];
  for (let i = 0; i < MAX_DROP_HISTORY + 3; i += 1) {
    items.push({ id: `item-${i}`, createdAt: now - i * 10 });
  }
  const pruned = pruneDropHistory(items, now);
  assert.equal(pruned.length, MAX_DROP_HISTORY);
  assert.equal(pruned.some((x) => x.id === "expired"), false);
  assert.equal(pruned.filter((x) => x.id === "dup").length, 1);
});
