import test from "node:test";
import assert from "node:assert/strict";
import {
  getPublicKey, schnorrSign, schnorrVerify, encodeNsec, encodeNpub, decodeNsec, decodeNpub,
  nip44ConversationKey, nip44Encrypt, nip44Decrypt, finalizeEvent, verifyEvent, randomSecret, hexToBytes,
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
