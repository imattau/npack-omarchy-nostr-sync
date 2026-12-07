// Minimal Nostr primitives for Omarchy Nostr Sync.
//
// secp256k1 (BIP340 Schnorr), NIP-19 bech32, NIP-44 v2 encryption, and event
// id/sign/verify. Everything used on the wire is implemented here so the
// daemon has no runtime dependencies beyond Node's standard library.
//
// The implementation follows BIP 340 and NIP 44 v2 exactly; the test suite
// pins it against published vectors and against @noble/curves.

import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;

const utf8 = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

export function hexToBytes(hex) {
  if (typeof hex !== "string" || hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) {
    throw new Error("invalid hex");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToBigInt(bytes) {
  let value = 0n;
  for (let i = 0; i < bytes.length; i++) value = (value << 8n) | BigInt(bytes[i]);
  return value;
}

function bigIntToBytes(value, length = 32) {
  if (value < 0n) throw new Error("negative");
  let hex = value.toString(16);
  if (hex.length > length * 2) throw new Error("too large");
  hex = hex.padStart(length * 2, "0");
  return hexToBytes(hex);
}

function mod(a, m = P) {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

function powMod(base, exponent, m = P) {
  let result = 1n;
  base = mod(base, m);
  while (exponent > 0n) {
    if (exponent & 1n) result = (result * base) % m;
    base = (base * base) % m;
    exponent >>= 1n;
  }
  return result;
}

const SQRT_EXP = (P + 1n) / 4n; // (p+1)/4: square root of a quadratic residue

// ---------------------------------------------------------------- secp256k1

// Jacobian point arithmetic. Infinity is (0, 1, 0).
const INF = [0n, 1n, 0n];

function jDouble(point) {
  const [x, y, z] = point;
  if (z === 0n || y === 0n) return INF;
  const yy = mod(y * y);
  const s = mod(4n * x * yy);
  const m = mod(3n * x * x);
  const x3 = mod(m * m - 2n * s);
  const y3 = mod(m * (s - x3) - 8n * yy * yy);
  const z3 = mod(2n * y * z);
  return [x3, y3, z3];
}

function jAdd(a, b) {
  const [x1, y1, z1] = a;
  const [x2, y2, z2] = b;
  if (z1 === 0n) return b;
  if (z2 === 0n) return a;
  const z1z1 = mod(z1 * z1);
  const z2z2 = mod(z2 * z2);
  const u1 = mod(x1 * z2z2);
  const u2 = mod(x2 * z1z1);
  const s1 = mod(y1 * z2 * z2z2);
  const s2 = mod(y2 * z1 * z1z1);
  const h = mod(u2 - u1);
  const r = mod(s2 - s1);
  if (h === 0n) return r === 0n ? jDouble(a) : INF;
  const hh = mod(h * h);
  const hhh = mod(h * hh);
  const v = mod(u1 * hh);
  const x3 = mod(r * r - hhh - 2n * v);
  const y3 = mod(r * (v - x3) - s1 * hhh);
  const z3 = mod(z1 * z2 * h);
  return [x3, y3, z3];
}

function jMultiply(point, scalar) {
  let k = mod(scalar, N);
  let result = INF;
  let addend = point;
  while (k > 0n) {
    if (k & 1n) result = jAdd(result, addend);
    addend = jDouble(addend);
    k >>= 1n;
  }
  return result;
}

function jToAffine(point) {
  const [x, y, z] = point;
  if (z === 0n) throw new Error("point at infinity");
  const zinv = powMod(z, P - 2n);
  const zinv2 = mod(zinv * zinv);
  return [mod(x * zinv2), mod(y * zinv2 * zinv)];
}

function affineToJacobian([x, y]) {
  return [x, y, 1n];
}

// x-only lift_x per BIP 340: the point with even y for this x.
function liftX(x) {
  if (x <= 0n || x >= P) throw new Error("invalid x-only public key");
  const c = mod(x * x * x + 7n);
  let y = powMod(c, SQRT_EXP);
  if (mod(y * y) !== c) throw new Error("invalid x-only public key");
  if (y & 1n) y = P - y;
  return [x, y];
}

export function getPublicKey(secret) {
  const d = typeof secret === "string" ? bytesToBigInt(hexToBytes(secret)) : bytesToBigInt(secret);
  if (d <= 0n || d >= N) throw new Error("invalid secret key");
  const [x] = jToAffine(jMultiply(affineToJacobian([GX, GY]), d));
  return bytesToHex(bigIntToBytes(x));
}

function taggedHash(tag, ...parts) {
  const tagHash = createHash("sha256").update(tag).digest();
  const hash = createHash("sha256").update(tagHash).update(tagHash);
  for (const part of parts) hash.update(part);
  return hash.digest();
}

/**
 * BIP 340 Schnorr signature over a 32-byte message.
 * @param {Uint8Array|string} message 32 bytes or hex
 * @param {Uint8Array|string} secret 32 bytes or hex
 * @param {Uint8Array} [aux] 32 bytes of auxiliary randomness
 * @returns {string} 64-byte signature as hex
 */
export function schnorrSign(message, secret, aux = randomBytes(32)) {
  const msg = typeof message === "string" ? hexToBytes(message) : message;
  if (msg.length !== 32) throw new Error("message must be 32 bytes");
  if (aux.length !== 32) throw new Error("aux must be 32 bytes");

  const d0 = typeof secret === "string" ? bytesToBigInt(hexToBytes(secret)) : bytesToBigInt(secret);
  if (d0 <= 0n || d0 >= N) throw new Error("invalid secret key");
  const pubPoint = jToAffine(jMultiply(affineToJacobian([GX, GY]), d0));
  const d = pubPoint[1] & 1n ? N - d0 : d0;
  const px = bigIntToBytes(pubPoint[0]);

  const auxHash = taggedHash("BIP0340/aux", aux);
  const dBytes = bigIntToBytes(d);
  const t = Uint8Array.from(dBytes, (byte, index) => byte ^ auxHash[index]);
  const k0 = mod(bytesToBigInt(taggedHash("BIP0340/nonce", t, px, msg)), N);
  if (k0 === 0n) throw new Error("invalid nonce");
  const rPoint = jToAffine(jMultiply(affineToJacobian([GX, GY]), k0));
  const k = rPoint[1] & 1n ? N - k0 : k0;
  const rx = bigIntToBytes(rPoint[0]);
  const e = mod(bytesToBigInt(taggedHash("BIP0340/challenge", rx, px, msg)), N);
  const s = mod(k + e * d, N);
  return bytesToHex(rx) + bytesToHex(bigIntToBytes(s));
}

export function schnorrVerify(message, signature, pubkey) {
  try {
    const msg = typeof message === "string" ? hexToBytes(message) : message;
    const sig = typeof signature === "string" ? hexToBytes(signature) : signature;
    const pk = typeof pubkey === "string" ? hexToBytes(pubkey) : pubkey;
    if (msg.length !== 32 || sig.length !== 64 || pk.length !== 32) return false;
    const r = bytesToBigInt(sig.subarray(0, 32));
    const s = bytesToBigInt(sig.subarray(32, 64));
    if (r >= P || s >= N) return false;
    const point = liftX(bytesToBigInt(pk));
    const e = mod(bytesToBigInt(taggedHash("BIP0340/challenge", sig.subarray(0, 32), pk, msg)), N);
    // R = s*G - e*P
    const rPoint = jAdd(
      jMultiply(affineToJacobian([GX, GY]), s),
      jMultiply(affineToJacobian(point), mod(N - e, N)),
    );
    if (rPoint[2] === 0n) return false;
    const [rx, ry] = jToAffine(rPoint);
    if (ry & 1n) return false;
    return rx === r;
  } catch {
    return false;
  }
}

// x coordinate of d*P, which is what NIP-44 uses as the ECDH input.
export function ecdhX(secret, pubkey) {
  const d = typeof secret === "string" ? bytesToBigInt(hexToBytes(secret)) : bytesToBigInt(secret);
  const pk = typeof pubkey === "string" ? hexToBytes(pubkey) : pubkey;
  if (d <= 0n || d >= N || pk.length !== 32) throw new Error("invalid ECDH input");
  const point = jToAffine(jMultiply(affineToJacobian(liftX(bytesToBigInt(pk))), d));
  return bigIntToBytes(point[0]);
}

// ---------------------------------------------------------------- bech32

const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32_GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function bech32Polymod(values) {
  let chk = 1;
  for (const value of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ value;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= BECH32_GENERATOR[i];
  }
  return chk;
}

function bech32HrpExpand(hrp) {
  const out = [];
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) >>> 5);
  out.push(0);
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) & 31);
  return out;
}

function convertBits(data, from, to, pad) {
  let acc = 0;
  let bits = 0;
  const out = [];
  const maxv = (1 << to) - 1;
  for (const value of data) {
    if (value < 0 || value >> from !== 0) throw new Error("invalid data");
    acc = (acc << from) | value;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & maxv);
    }
  }
  if (pad) {
    if (bits > 0) out.push((acc << (to - bits)) & maxv);
  } else if (bits >= from || ((acc << (to - bits)) & maxv)) {
    throw new Error("invalid padding");
  }
  return out;
}

export function bech32Encode(prefix, bytes) {
  const data = convertBits(Array.from(bytes), 8, 5, true);
  const values = [...bech32HrpExpand(prefix), ...data, 0, 0, 0, 0, 0, 0];
  const polymod = bech32Polymod(values) ^ 1;
  const checksum = [];
  for (let i = 0; i < 6; i++) checksum.push((polymod >>> (5 * (5 - i))) & 31);
  let out = prefix + "1";
  for (const value of [...data, ...checksum]) out += BECH32_CHARSET[value];
  return out;
}

export function bech32Decode(value) {
  if (typeof value !== "string") throw new Error("invalid bech32");
  const lower = value.toLowerCase();
  if (value !== lower && value !== value.toUpperCase()) throw new Error("mixed case bech32");
  const separator = lower.lastIndexOf("1");
  if (separator < 1 || separator + 7 > lower.length) throw new Error("invalid bech32");
  const prefix = lower.slice(0, separator);
  const data = [];
  for (const char of lower.slice(separator + 1)) {
    const index = BECH32_CHARSET.indexOf(char);
    if (index === -1) throw new Error("invalid bech32 character");
    data.push(index);
  }
  if (bech32Polymod([...bech32HrpExpand(prefix), ...data]) !== 1) throw new Error("invalid bech32 checksum");
  return { prefix, bytes: Uint8Array.from(convertBits(data.slice(0, -6), 5, 8, false)) };
}

export function encodeNsec(secretHex) {
  return bech32Encode("nsec", hexToBytes(secretHex));
}

export function encodeNpub(pubkeyHex) {
  return bech32Encode("npub", hexToBytes(pubkeyHex));
}

export function decodeNsec(value) {
  const input = String(value || "").trim();
  if (/^[0-9a-f]{64}$/i.test(input)) return input.toLowerCase();
  const decoded = bech32Decode(input);
  if (decoded.prefix !== "nsec" || decoded.bytes.length !== 32) throw new Error("not an nsec");
  return bytesToHex(decoded.bytes);
}

export function decodeNpub(value) {
  const input = String(value || "").trim();
  if (/^[0-9a-f]{64}$/i.test(input)) return input.toLowerCase();
  const decoded = bech32Decode(input);
  if (decoded.prefix !== "npub" || decoded.bytes.length !== 32) throw new Error("not an npub");
  return bytesToHex(decoded.bytes);
}

// ---------------------------------------------------------------- NIP-44 v2

function sha256(...parts) {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest();
}

function hmacSha256(key, ...parts) {
  const hmac = createHmac("sha256", key);
  for (const part of parts) hmac.update(part);
  return hmac.digest();
}

function hkdfExtract(salt, ikm) {
  return hmacSha256(salt, ikm);
}

function hkdfExpand(prk, info, length) {
  const out = Buffer.alloc(length);
  let previous = Buffer.alloc(0);
  let offset = 0;
  let counter = 1;
  while (offset < length) {
    previous = hmacSha256(prk, previous, info, Buffer.from([counter]));
    previous.copy(out, offset);
    offset += previous.length;
    counter += 1;
  }
  return out;
}

function equalBytes(a, b) {
  return a.length === b.length && timingSafeEqual(a, b);
}

function calcPaddedLen(length) {
  if (!Number.isSafeInteger(length) || length < 1) throw new Error("invalid plaintext length");
  if (length <= 32) return 32;
  const nextPower = 2 ** (Math.floor(Math.log2(length - 1)) + 1);
  const chunk = nextPower <= 256 ? 32 : nextPower / 8;
  return chunk * (Math.floor((length - 1) / chunk) + 1);
}

function padPlaintext(text) {
  const unpadded = Buffer.from(utf8.encode(text));
  // NIP-44's extended (32-bit) length prefix is only needed above 64 KiB; sync
  // documents are far smaller, and rejecting keeps the reader unambiguous.
  if (unpadded.length < 1 || unpadded.length > 65535) throw new Error("invalid plaintext length");
  const prefix = Buffer.alloc(2);
  prefix.writeUInt16BE(unpadded.length, 0);
  // The length prefix sits outside the padded region; the padding is sized
  // from the unpadded text length.
  const padded = Buffer.alloc(2 + calcPaddedLen(unpadded.length));
  prefix.copy(padded, 0);
  unpadded.copy(padded, 2);
  return padded;
}

function unpadPlaintext(padded) {
  if (padded.length < 32) throw new Error("invalid padding");
  const length = padded.readUInt16BE(0);
  if (length < 1 || length > 65535 || padded.length !== 2 + calcPaddedLen(length)) {
    throw new Error("invalid padding");
  }
  return utf8Decoder.decode(padded.subarray(2, 2 + length));
}

// ChaCha20 (RFC 8439), 12-byte nonce, counter starting at zero. NIP-44 uses
// raw ChaCha20 with a separate HMAC rather than an AEAD construction.
function chacha20Block(key, nonce, counter) {
  const state = new Uint32Array(16);
  state[0] = 0x61707865;
  state[1] = 0x3320646e;
  state[2] = 0x79622d32;
  state[3] = 0x6b206574;
  for (let i = 0; i < 8; i++) state[4 + i] = key.readUInt32LE(i * 4);
  state[12] = counter >>> 0;
  state[13] = nonce.readUInt32LE(0);
  state[14] = nonce.readUInt32LE(4);
  state[15] = nonce.readUInt32LE(8);

  const working = state.slice();
  const quarter = (a, b, c, d) => {
    working[a] = (working[a] + working[b]) >>> 0;
    working[d] ^= working[a];
    working[d] = ((working[d] << 16) | (working[d] >>> 16)) >>> 0;
    working[c] = (working[c] + working[d]) >>> 0;
    working[b] ^= working[c];
    working[b] = ((working[b] << 12) | (working[b] >>> 20)) >>> 0;
    working[a] = (working[a] + working[b]) >>> 0;
    working[d] ^= working[a];
    working[d] = ((working[d] << 8) | (working[d] >>> 24)) >>> 0;
    working[c] = (working[c] + working[d]) >>> 0;
    working[b] ^= working[c];
    working[b] = ((working[b] << 7) | (working[b] >>> 25)) >>> 0;
  };

  for (let i = 0; i < 10; i++) {
    quarter(0, 4, 8, 12);
    quarter(1, 5, 9, 13);
    quarter(2, 6, 10, 14);
    quarter(3, 7, 11, 15);
    quarter(0, 5, 10, 15);
    quarter(1, 6, 11, 12);
    quarter(2, 7, 8, 13);
    quarter(3, 4, 9, 14);
  }

  const out = Buffer.alloc(64);
  for (let i = 0; i < 16; i++) out.writeUInt32LE((working[i] + state[i]) >>> 0, i * 4);
  return out;
}

function chacha20(key, nonce, data) {
  const out = Buffer.alloc(data.length);
  for (let offset = 0, counter = 0; offset < data.length; offset += 64, counter++) {
    const block = chacha20Block(key, nonce, counter);
    const length = Math.min(64, data.length - offset);
    for (let i = 0; i < length; i++) out[offset + i] = data[offset + i] ^ block[i];
  }
  return out;
}

export function nip44ConversationKey(secret, pubkey) {
  const shared = ecdhX(secret, pubkey);
  return hkdfExtract(Buffer.from("nip44-v2", "utf8"), Buffer.from(shared));
}

function nip44MessageKeys(conversationKey, nonce) {
  const keys = hkdfExpand(conversationKey, Buffer.from(nonce), 76);
  return {
    chachaKey: keys.subarray(0, 32),
    chachaNonce: keys.subarray(32, 44),
    hmacKey: keys.subarray(44, 76),
  };
}

export function nip44Encrypt(plaintext, conversationKey, nonce = randomBytes(32)) {
  if (nonce.length !== 32) throw new Error("nonce must be 32 bytes");
  if (nonce.every((byte) => byte === 0)) throw new Error("nonce must not be all zero");
  const { chachaKey, chachaNonce, hmacKey } = nip44MessageKeys(conversationKey, nonce);
  const padded = padPlaintext(plaintext);
  const ciphertext = chacha20(chachaKey, chachaNonce, padded);
  const mac = hmacSha256(hmacKey, nonce, ciphertext);
  return Buffer.concat([Buffer.from([2]), nonce, ciphertext, mac]).toString("base64");
}

export function nip44Decrypt(payload, conversationKey) {
  const data = Buffer.from(String(payload), "base64");
  if (data.length < 99 || data[0] !== 2) throw new Error("unsupported NIP-44 payload");
  const nonce = data.subarray(1, 33);
  const ciphertext = data.subarray(33, -32);
  const mac = data.subarray(-32);
  const { chachaKey, chachaNonce, hmacKey } = nip44MessageKeys(conversationKey, nonce);
  const expected = hmacSha256(hmacKey, nonce, ciphertext);
  if (!equalBytes(expected, mac)) throw new Error("invalid NIP-44 MAC");
  return unpadPlaintext(chacha20(chachaKey, chachaNonce, ciphertext));
}

// ---------------------------------------------------------------- events

export function eventId(event) {
  const serialized = JSON.stringify([
    0,
    event.pubkey,
    event.created_at,
    event.kind,
    event.tags,
    event.content,
  ]);
  return bytesToHex(sha256(Buffer.from(serialized, "utf8")));
}

export function finalizeEvent(event, secret) {
  const withoutId = {
    pubkey: getPublicKey(secret),
    created_at: Number(event.created_at) || Math.floor(Date.now() / 1000),
    kind: Number(event.kind),
    tags: Array.isArray(event.tags) ? event.tags : [],
    content: String(event.content ?? ""),
  };
  const id = eventId(withoutId);
  const sig = schnorrSign(id, secret);
  return { ...withoutId, id, sig };
}

export function verifyEvent(event) {
  try {
    if (!event || typeof event !== "object") return false;
    if (typeof event.pubkey !== "string" || !/^[0-9a-f]{64}$/.test(event.pubkey)) return false;
    if (typeof event.id !== "string" || !/^[0-9a-f]{64}$/.test(event.id)) return false;
    if (typeof event.sig !== "string" || !/^[0-9a-f]{128}$/.test(event.sig)) return false;
    if (!Number.isSafeInteger(event.created_at) || event.created_at < 0) return false;
    if (!Number.isSafeInteger(event.kind) || event.kind < 0 || event.kind > 65535) return false;
    if (!Array.isArray(event.tags)) return false;
    if (typeof event.content !== "string" || event.content.length > 1_000_000) return false;
    return eventId(event) === event.id && schnorrVerify(event.id, event.sig, event.pubkey);
  } catch {
    return false;
  }
}

export function randomSecret() {
  for (let attempt = 0; attempt < 10; attempt++) {
    const candidate = randomBytes(32);
    const value = bytesToBigInt(candidate);
    if (value > 0n && value < N) return bytesToHex(candidate);
  }
  throw new Error("could not generate a key");
}

// ---------------------------------------------------------------- NIP-59 Gift Wrap

const TWO_DAYS_SEC = 2 * 24 * 60 * 60;

export function randomPastTimestamp(maxSkewSec = TWO_DAYS_SEC) {
  const skew = Math.max(0, Math.floor(Number(maxSkewSec) || 0));
  return Math.floor(Date.now() / 1000) - (skew > 0 ? randomInt(0, skew + 1) : 0);
}

/**
 * Create an unsigned NIP-59 rumor event with a deterministic event id.
 */
export function createRumor({ pubkey, kind, tags = [], content = "", created_at }) {
  const withoutId = {
    pubkey,
    created_at: Number(created_at) || Math.floor(Date.now() / 1000),
    kind: Number(kind),
    tags: Array.isArray(tags) ? tags : [],
    content: String(content ?? ""),
  };
  return { ...withoutId, id: eventId(withoutId) };
}

/**
 * NIP-59: seal a rumor (kind 13) with senderNsec and gift-wrap (kind 1059)
 * with a one-time ephemeral key addressed to recipientPubkey.
 */
export function giftWrap({ senderNsec, recipientPubkey, rumor, maxSkewSec = TWO_DAYS_SEC }) {
  const senderPubkey = getPublicKey(senderNsec);
  if (rumor?.pubkey && rumor.pubkey !== senderPubkey) {
    throw new Error("rumor pubkey must match sender");
  }
  const cleanRumor = rumor && rumor.id
    ? rumor
    : createRumor({
      pubkey: senderPubkey,
      kind: rumor?.kind ?? 14,
      tags: rumor?.tags ?? [],
      content: rumor?.content ?? "",
      created_at: rumor?.created_at,
    });
  const sealKey = nip44ConversationKey(senderNsec, recipientPubkey);
  const seal = finalizeEvent(
    {
      kind: 13,
      created_at: randomPastTimestamp(maxSkewSec),
      tags: [],
      content: nip44Encrypt(JSON.stringify(cleanRumor), sealKey),
    },
    senderNsec,
  );
  const ephemeralNsec = randomSecret();
  const wrapKey = nip44ConversationKey(ephemeralNsec, recipientPubkey);
  return finalizeEvent(
    {
      kind: 1059,
      created_at: randomPastTimestamp(maxSkewSec),
      tags: [["p", recipientPubkey]],
      content: nip44Encrypt(JSON.stringify(seal), wrapKey),
    },
    ephemeralNsec,
  );
}

/**
 * NIP-59: unwrap a kind 1059 gift wrap addressed to recipientNsec.
 * Returns { rumor, senderPubkey, wrapId } or null if invalid/unreadable.
 */
export function giftUnwrap({ event, recipientNsec }) {
  try {
    if (!event || event.kind !== 1059 || !verifyEvent(event)) return null;
    const wrapKey = nip44ConversationKey(recipientNsec, event.pubkey);
    const seal = JSON.parse(nip44Decrypt(event.content, wrapKey));
    if (!seal || seal.kind !== 13 || !verifyEvent(seal)) return null;
    const sealKey = nip44ConversationKey(recipientNsec, seal.pubkey);
    const rumor = JSON.parse(nip44Decrypt(seal.content, sealKey));
    if (!rumor || typeof rumor !== "object" || rumor.pubkey !== seal.pubkey) return null;
    if (rumor.id && eventId(rumor) !== rumor.id) return null;
    return { rumor, senderPubkey: seal.pubkey, wrapId: event.id };
  } catch {
    return null;
  }
}
