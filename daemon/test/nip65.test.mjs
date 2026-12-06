import test from "node:test";
import assert from "node:assert/strict";

import {
  normalizeRelayUrl,
  sanitizeNip65Relays,
  nip65TagsFromRelays,
  parseNip65Event,
  migrateConfig,
  newIdentity,
} from "../state.mjs";
import { finalizeEvent, verifyEvent } from "../nostr.mjs";

test("normalizeRelayUrl and sanitizeNip65Relays deduplicate and validate", () => {
  assert.equal(normalizeRelayUrl("wss://relay.damus.io/"), "wss://relay.damus.io");
  assert.equal(normalizeRelayUrl("ws://192.168.1.20:7777"), "ws://192.168.1.20:7777");
  assert.equal(normalizeRelayUrl("https://not-a-relay.example"), "");

  const list = sanitizeNip65Relays([
    { url: "wss://relay.damus.io/", read: true, write: false },
    { url: "wss://relay.damus.io", read: false, write: true },
    { url: "wss://nos.lol", read: false, write: true },
    { url: "http://bad.example", read: true, write: true },
  ]);

  assert.deepEqual(list, [
    { url: "wss://relay.damus.io", read: true, write: true },
    { url: "wss://nos.lol", read: false, write: true },
  ]);
});

test("NIP-65 kind:10002 tags and event round-trip", () => {
  const id = newIdentity("NIP65 Tester");
  const relays = [
    { url: "wss://relay.damus.io", read: true, write: true },
    { url: "wss://nos.lol", read: false, write: true },
    { url: "wss://relay.primal.net", read: true, write: false },
  ];

  const tags = nip65TagsFromRelays(relays);
  assert.deepEqual(tags, [
    ["r", "wss://relay.damus.io"],
    ["r", "wss://nos.lol", "write"],
    ["r", "wss://relay.primal.net", "read"],
  ]);

  const event = finalizeEvent({
    kind: 10002,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: "",
  }, id.nsec);

  assert.equal(verifyEvent(event), true);
  assert.deepEqual(parseNip65Event(event), relays);
});

test("migrateConfig sanitizes per-signer nip65 map", () => {
  const id = newIdentity("Work");
  const migrated = migrateConfig({
    identities: [id],
    defaultIdentity: id.pubkey,
    nip65: {
      [id.pubkey]: {
        relays: [{ url: "wss://nos.lol/", read: true, write: true }],
        updatedAt: 12345,
        eventId: "abc",
      },
      "invalid-pubkey": {
        relays: [{ url: "wss://evil.example", read: true, write: true }],
      },
    },
  });

  assert.ok(migrated.nip65[id.pubkey]);
  assert.equal(migrated.nip65[id.pubkey].relays[0].url, "wss://nos.lol");
  assert.equal(migrated.nip65["invalid-pubkey"], undefined);
});
