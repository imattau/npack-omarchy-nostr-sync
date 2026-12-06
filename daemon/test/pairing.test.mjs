import test from "node:test";
import assert from "node:assert/strict";
import { buildPairEvent, openPairEvent, isAuthorized, parseNpub, npubOf } from "../pairing.mjs";
import { randomSecret, getPublicKey, finalizeEvent } from "../nostr.mjs";

const host = randomSecret(), hostPk = getPublicKey(host);
const dev = randomSecret(), devPk = getPublicKey(dev);
const group = { nsec: randomSecret(), label: "Home" };

test("the new desktop opens a wrap from its host and gets the group key", () => {
  const ev = buildPairEvent({ hostNsec: host, devicePubkey: devPk, identity: group, hostDevice: "laptop" });
  assert.equal(ev.content.includes(group.nsec), false, "secret must not appear in clear text");
  const got = openPairEvent({ event: ev, myNsec: dev, hostPubkey: hostPk });
  assert.equal(got.identity.nsec, group.nsec);
  assert.equal(got.device, "laptop");
});

test("wraps from the wrong host, for another device, or tampered are refused", () => {
  const ev = buildPairEvent({ hostNsec: host, devicePubkey: devPk, identity: group });
  const stranger = randomSecret();
  const forged = buildPairEvent({ hostNsec: stranger, devicePubkey: devPk, identity: group });
  assert.equal(openPairEvent({ event: forged, myNsec: dev, hostPubkey: hostPk }), null);
  assert.equal(openPairEvent({ event: ev, myNsec: randomSecret(), hostPubkey: hostPk }), null);
  assert.equal(openPairEvent({ event: { ...ev, content: ev.content.slice(0, -4) + "AAAA" }, myNsec: dev, hostPubkey: hostPk }), null);
  const wrongKind = finalizeEvent({ kind: 1, tags: ev.tags, content: ev.content }, host);
  assert.equal(openPairEvent({ event: wrongKind, myNsec: dev, hostPubkey: hostPk }), null);
});

test("npub parsing", () => {
  assert.equal(parseNpub(npubOf(devPk)), devPk);
  assert.equal(parseNpub("npub1nonsense"), "");
  assert.equal(parseNpub(""), "");
});

test("relay authorisation: paired devices in, revoked out, enforcement closes the legacy group key", () => {
  const config = { machine: { pubkey: hostPk }, identities: [{ pubkey: "g".repeat(64) }], pairing: { devices: { [devPk]: { name: "d" } }, enforce: false } };
  assert.equal(isAuthorized(config, devPk), true);
  assert.equal(isAuthorized(config, "g".repeat(64)), true);
  assert.equal(isAuthorized(config, "z".repeat(64)), false);
  config.pairing.enforce = true;
  assert.equal(isAuthorized(config, "g".repeat(64)), false);
  assert.equal(isAuthorized(config, hostPk), true);
  delete config.pairing.devices[devPk];
  assert.equal(isAuthorized(config, devPk), false);
});
