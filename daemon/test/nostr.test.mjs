import test from "node:test";
import assert from "node:assert/strict";

import {
  getPublicKey,
  schnorrSign,
  schnorrVerify,
  encodeNpub,
  encodeNsec,
  decodeNsec,
  decodeNpub,
  nip44ConversationKey,
  nip44Encrypt,
  nip44Decrypt,
  finalizeEvent,
  verifyEvent,
} from "../nostr.mjs";

// Cross-checked with @noble/curves' BIP 340 implementation and nostr-tools'
// NIP-44 v2 before being pinned here. Keeping the vectors means the tests run
// without node_modules.
const pubkeyVector = {
  secret: "1b766535d5f09a0ae742b1738fbb2354ae8c09dd4ea81e94e253ea68ec52e5fb",
  pubkey: "d5da81371931ac87f2e233992722868ad100c389ec011556cb9bd7f946ccf2ab",
  message: "66f3b9318fd2844d12d0cda869613bc537bc8c66140b2c7635c1c47c7aacf477",
  aux: "78b9e613e1e11600eb27cdce6dbffb335b04300ed876b481f434d759420d2a9b",
  signature: "5cc2dd5d48f613cb8bce677d09517ed2e4b65a4cdf4d003168d112c9cb3638f501772b64c69ff02aa44346d0efaebfb88cdad544f7c472c35687f76e17d5ebaa",
  npub: "npub16hdgzdcexxkg0uhzxwvjwg5x3tgspsufasq324ktn0tlj3kv724sjsujjg",
  nsec: "nsec1rdmx2dw47zdq4e6zk9eclwer2jhgczwaf65pa98z204x3mzjuhasslrmq0",
};

const nip44Vector = {
  secret: "1b766535d5f09a0ae742b1738fbb2354ae8c09dd4ea81e94e253ea68ec52e5fb",
  peerPubkey: "9408c1221d7e8509d9441865cfa55a41443d23a5bff0b35ca6cca329f78f2845",
  conversationKey: "153d218a94fb3871c57f53bc422be0e2f015ff3dc98dddd84461b1c029632bee",
  nonce: "ad2a0647d1ce8f5cf62dfb473aed5604b2ec74a0585bec74fdd822e2169dcb6c",
  plaintext: "{\"type\":\"identity\",\"payload\":{\"label\":\"Test key\",\"nsec\":\"nsec1rdmx2dw47zdq4e6zk9eclwer2jhgczwaf65pa98z204x3mzjuhasslrmq0\"}}",
  payload: "Aq0qBkfRzo9c9i37RzrtVgSy7HSgWFvsdP3YIuIWnctsGh4ezrgg7kodQCKfLxf2rcGtHMsLoxXLykg/0rrSAPW6aubF/ohSUJ/2xu/VJLt+UPB9cIehg1tjyqjZcPbb5dBtdRQmhWzYJ1cMZ67fDls4VQvaG7HgCvqi5UAEzykTpjuzUmzGFg2ijRFp2xQGyTctZ6IOQMt+JUKhHetVtZRVp8nRrJClCLhdoKu9pGSEEmjXFCopUWXQChAFxkrsQFgY",
};

test("public key, nsec, and npub", () => {
  assert.equal(getPublicKey(pubkeyVector.secret), pubkeyVector.pubkey);
  assert.equal(encodeNpub(pubkeyVector.pubkey), pubkeyVector.npub);
  assert.equal(encodeNsec(pubkeyVector.secret), pubkeyVector.nsec);
  assert.equal(decodeNsec(pubkeyVector.nsec), pubkeyVector.secret);
  assert.equal(decodeNpub(pubkeyVector.npub), pubkeyVector.pubkey);
  assert.equal(decodeNsec(pubkeyVector.secret), pubkeyVector.secret);
});

test("BIP 340 signature matches the vector and verifies", () => {
  const signature = schnorrSign(pubkeyVector.message, pubkeyVector.secret, Uint8Array.from(Buffer.from(pubkeyVector.aux, "hex")));
  assert.equal(signature, pubkeyVector.signature);
  assert.equal(schnorrVerify(pubkeyVector.message, signature, pubkeyVector.pubkey), true);
  const tampered = signature.slice(0, -2) + (signature.endsWith("aa") ? "ab" : "aa");
  assert.equal(schnorrVerify(pubkeyVector.message, tampered, pubkeyVector.pubkey), false);
});

test("NIP-44 v2 matches the vector in both directions", () => {
  const conversationKey = nip44ConversationKey(nip44Vector.secret, nip44Vector.peerPubkey);
  assert.equal(Buffer.from(conversationKey).toString("hex"), nip44Vector.conversationKey);
  const nonce = Uint8Array.from(Buffer.from(nip44Vector.nonce, "hex"));
  const payload = nip44Encrypt(nip44Vector.plaintext, conversationKey, nonce);
  assert.equal(payload, nip44Vector.payload);
  assert.equal(nip44Decrypt(nip44Vector.payload, conversationKey), nip44Vector.plaintext);
});

test("NIP-44 rejects a modified MAC", () => {
  const conversationKey = nip44ConversationKey(nip44Vector.secret, nip44Vector.peerPubkey);
  const bytes = Buffer.from(nip44Vector.payload, "base64");
  bytes[bytes.length - 1] ^= 1;
  assert.throws(() => nip44Decrypt(bytes.toString("base64"), conversationKey), /MAC/);
});

test("signed events verify and tampering is rejected", () => {
  const event = finalizeEvent(
    { kind: 30078, created_at: 1700000000, tags: [["d", "omarchy-sync:1:test"]], content: "ciphertext" },
    pubkeyVector.secret,
  );
  assert.equal(event.pubkey, pubkeyVector.pubkey);
  assert.equal(verifyEvent(event), true);

  const changed = { ...event, content: "other" };
  assert.equal(verifyEvent(changed), false);

  const wrongTag = { ...event, tags: [["d", "different"]] };
  assert.equal(verifyEvent(wrongTag), false);
});

test("input validation rejects malformed keys", () => {
  assert.throws(() => getPublicKey("00"));
  assert.throws(() => decodeNsec("nsec1invalid"));
  assert.throws(() => nip44Decrypt("not base64", Buffer.alloc(32)));
});
