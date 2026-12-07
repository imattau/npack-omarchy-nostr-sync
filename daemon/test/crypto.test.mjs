import test from "node:test";
import assert from "node:assert/strict";
import {
  getPublicKey, schnorrSign, schnorrVerify, encodeNsec, encodeNpub, decodeNsec, decodeNpub,
  nip44ConversationKey, nip44Encrypt, nip44Decrypt, finalizeEvent, verifyEvent, randomSecret, hexToBytes,
  createRumor, giftWrap, giftUnwrap,
} from "../nostr.mjs";

const hex = (n) => n.toString(16).padStart(64, "0");

test("BIP-340 vector 0: pubkey and signature", () => {
  const sk = hex(3);
  assert.equal(getPublicKey(sk), "f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9");
  const msg = "00".repeat(32);
  const sig = schnorrSign(hexToBytes(msg), sk, hexToBytes("00".repeat(32)));
  const sigHex = typeof sig === "string" ? sig : Buffer.from(sig).toString("hex");
  assert.equal(sigHex, "e907831f80848d1069a5371b402410364bdf1c5f8307b0084c55f1ce2dca821525f66a4a85ea8b71e482a74f382d2ce5ebeee8fdb2172f477df4900d310536c0");
  assert.equal(schnorrVerify(hexToBytes(msg), sigHex, getPublicKey(sk)), true);
});

test("BIP-340 rejects a tampered message and signature", () => {
  const sk = randomSecret(); const pk = getPublicKey(sk);
  const msg = hexToBytes("11".repeat(32));
  const sig = schnorrSign(msg, sk);
  const sigHex = typeof sig === "string" ? sig : Buffer.from(sig).toString("hex");
  assert.equal(schnorrVerify(msg, sigHex, pk), true);
  assert.equal(schnorrVerify(hexToBytes("12".repeat(32)), sigHex, pk), false);
  const bad = (sigHex[0] === "0" ? "1" : "0") + sigHex.slice(1);
  assert.equal(schnorrVerify(msg, bad, pk), false);
});

test("NIP-19 vectors", () => {
  const nsec = "nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5";
  const sk = "67dea2ed018072d675f5415ecfaed7d2597555e202d85b3d65ea4e58d2d92ffa";
  assert.equal(encodeNsec(sk), nsec);
  assert.equal(decodeNsec(nsec), sk);
  const npub = "npub10elfcs4fr0l0r8af98jlmgdh9c8tcxjvz9qkw038js35mp4dma8qzvjptg";
  const pk = "7e7e9c42a91bfef19fa929e5fda1b72e0ebc1a4c1141673e2794234d86addf4e";
  assert.equal(encodeNpub(pk), npub);
  assert.equal(decodeNpub(npub), pk);
  assert.throws(() => decodeNsec(npub));
});

test("NIP-44: both sides derive the same key; round trip; tampering fails", () => {
  const a = randomSecret(), b = randomSecret();
  const kAB = nip44ConversationKey(a, getPublicKey(b));
  const kBA = nip44ConversationKey(b, getPublicKey(a));
  assert.deepEqual(Buffer.from(kAB), Buffer.from(kBA));
  for (const text of ["x", "hello", "héllo wörld ✓", "a".repeat(5000)]) {
    const payload = nip44Encrypt(text, kAB);
    assert.equal(nip44Decrypt(payload, kBA), text);
  }
  const payload = nip44Encrypt("secret", kAB);
  const raw = Buffer.from(payload, "base64"); raw[raw.length - 5] ^= 1;
  assert.throws(() => nip44Decrypt(raw.toString("base64"), kAB));
  const stranger = nip44ConversationKey(randomSecret(), getPublicKey(b));
  assert.throws(() => nip44Decrypt(payload, stranger));
  // a fixed nonce gives a fixed ciphertext, and a fresh one does not
  const n = hexToBytes("01".repeat(32));
  assert.equal(nip44Encrypt("same", kAB, n), nip44Encrypt("same", kAB, n));
  assert.notEqual(nip44Encrypt("same", kAB), nip44Encrypt("same", kAB));
});

test("events verify, and any edit breaks the signature", () => {
  const sk = randomSecret();
  const ev = finalizeEvent({ kind: 30078, created_at: 1700000000, tags: [["d", "x"]], content: "hi" }, sk);
  assert.equal(verifyEvent(ev), true);
  assert.equal(ev.pubkey, getPublicKey(sk));
  assert.equal(verifyEvent({ ...ev, content: "hI" }), false);
  assert.equal(verifyEvent({ ...ev, created_at: ev.created_at + 1 }), false);
});

test("NIP-59 giftWrap / giftUnwrap round-trip, ephemeral key, and impersonation check", () => {
  const sender = randomSecret();
  const senderPk = getPublicKey(sender);
  const recipient = randomSecret();
  const recipientPk = getPublicKey(recipient);
  const stranger = randomSecret();

  const rumor = createRumor({
    pubkey: senderPk,
    kind: 30078,
    tags: [["d", "omarchy-sync:1:store:theme"]],
    content: JSON.stringify({ v: 1, docId: "store:theme", updatedAt: 1700000000, payload: { value: "nord" } }),
  });
  const wrap = giftWrap({ senderNsec: sender, recipientPubkey: recipientPk, rumor });
  assert.equal(wrap.kind, 1059);
  assert.equal(verifyEvent(wrap), true);
  assert.notEqual(wrap.pubkey, senderPk);
  assert.deepEqual(wrap.tags, [["p", recipientPk]]);

  const unwrapped = giftUnwrap({ event: wrap, recipientNsec: recipient });
  assert.ok(unwrapped);
  assert.equal(unwrapped.senderPubkey, senderPk);
  assert.equal(unwrapped.rumor.content, rumor.content);
  assert.equal(giftUnwrap({ event: wrap, recipientNsec: stranger }), null);

  // Impersonation: rumor.pubkey !== seal.pubkey must be rejected
  const fakeRumor = createRumor({ pubkey: getPublicKey(stranger), kind: 14, content: "spoof" });
  assert.throws(() => giftWrap({ senderNsec: sender, recipientPubkey: recipientPk, rumor: fakeRumor }));
  const spoofSeal = finalizeEvent({
    kind: 13,
    created_at: 1700000000,
    tags: [],
    content: nip44Encrypt(JSON.stringify(fakeRumor), nip44ConversationKey(sender, recipientPk)),
  }, sender);
  const eph = randomSecret();
  const spoofWrap = finalizeEvent({
    kind: 1059,
    created_at: 1700000000,
    tags: [["p", recipientPk]],
    content: nip44Encrypt(JSON.stringify(spoofSeal), nip44ConversationKey(eph, recipientPk)),
  }, eph);
  assert.equal(giftUnwrap({ event: spoofWrap, recipientNsec: recipient }), null);
});
