import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { randomSecret, getPublicKey } from "../nostr.mjs";
import { createWebSocketServer } from "../ws.mjs";
import {
  BlossomStore,
  buildNip98Header,
  decryptBlob,
  deriveBlossomUrl,
  downloadBlob,
  encryptBlob,
  sha256Hex,
  uploadBlob,
} from "../blossom.mjs";

function rawRequest(urlString, { method = "GET", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(urlString, { method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("blossom store serves NIP-98 authenticated upload, get, head, list, delete on shared WS port", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nostr-sync-blossom-"));
  const allowedSecret = randomSecret();
  const allowedPubkey = getPublicKey(allowedSecret);
  const strangerSecret = randomSecret();

  const blossom = new BlossomStore({
    dir,
    enabled: true,
    allowedPubkeys: () => new Set([allowedPubkey]),
  });
  await blossom.load();

  const server = await createWebSocketServer({
    port: 0,
    host: "127.0.0.1",
    onConnection: () => {},
    onRequest: (req, res) => blossom.handleRequest(req, res),
  });

  const baseUrl = deriveBlossomUrl(`ws://127.0.0.1:${server.port}`);
  try {
    const payload = Buffer.from("hello-blossom-wallpaper", "utf8");
    const expectedSha = sha256Hex(payload);

    // Unauthenticated upload is rejected with 401
    const unauth = await rawRequest(`${baseUrl}/upload`, { method: "PUT" });
    assert.equal(unauth.status, 401);

    // Wrong pubkey is rejected with 403
    await assert.rejects(
      () => uploadBlob({ baseUrl, buffer: payload, mime: "image/png", secret: strangerSecret }),
      /403/,
    );

    // Authorized upload succeeds
    const desc = await uploadBlob({ baseUrl, buffer: payload, mime: "image/png", secret: allowedSecret });
    assert.equal(desc.sha256, expectedSha);
    assert.equal(desc.size, payload.length);
    assert.equal(desc.type, "image/png");

    // HEAD works with NIP-98
    const headAuth = buildNip98Header({ url: `${baseUrl}/${expectedSha}`, method: "HEAD", secret: allowedSecret });
    const headRes = await rawRequest(`${baseUrl}/${expectedSha}`, {
      method: "HEAD",
      headers: { Authorization: headAuth },
    });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers["content-type"], "image/png");
    assert.equal(Number(headRes.headers["content-length"]), payload.length);

    // GET /<sha256> downloads and verifies sha256
    const downloaded = await downloadBlob({ baseUrl, sha256: expectedSha, secret: allowedSecret });
    assert.deepEqual(downloaded, payload);

    // GET /list/<pubkey> returns descriptor
    const listAuth = buildNip98Header({
      url: `${baseUrl}/list/${allowedPubkey}`,
      method: "GET",
      secret: allowedSecret,
    });
    const listRes = await rawRequest(`${baseUrl}/list/${allowedPubkey}`, {
      method: "GET",
      headers: { Authorization: listAuth },
    });
    assert.equal(listRes.status, 200);
    const items = JSON.parse(listRes.body.toString("utf8"));
    assert.equal(items.length, 1);
    assert.equal(items[0].sha256, expectedSha);

    // Turning Blossom off disables blob endpoints cleanly
    blossom.setEnabled(false);
    const offRes = await rawRequest(`${baseUrl}/${expectedSha}`, {
      method: "GET",
      headers: { Authorization: buildNip98Header({ url: `${baseUrl}/${expectedSha}`, method: "GET", secret: allowedSecret }) },
    });
    assert.equal(offRes.status, 404);

    // Turning it back on allows DELETE
    blossom.setEnabled(true);
    const delAuth = buildNip98Header({ url: `${baseUrl}/${expectedSha}`, method: "DELETE", secret: allowedSecret });
    const delRes = await rawRequest(`${baseUrl}/${expectedSha}`, {
      method: "DELETE",
      headers: { Authorization: delAuth },
    });
    assert.equal(delRes.status, 200);
    assert.equal(blossom.has(expectedSha), false);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("encryptBlob and decryptBlob round-trip and detect tampering", () => {
  const plaintext = Buffer.from("secret-wallpaper-bytes-12345", "utf8");
  const enc = encryptBlob(plaintext);
  assert.notDeepEqual(enc.ciphertext, plaintext);

  const dec = decryptBlob(enc.ciphertext, {
    keyHex: enc.keyHex,
    ivHex: enc.ivHex,
    tagHex: enc.tagHex,
  });
  assert.deepEqual(dec, plaintext);

  const tampered = Buffer.from(enc.ciphertext);
  tampered[0] ^= 0xff;
  assert.throws(() => decryptBlob(tampered, {
    keyHex: enc.keyHex,
    ivHex: enc.ivHex,
    tagHex: enc.tagHex,
  }));
});

test("blossom store evicts oldest blobs when maxBytes is exceeded", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nostr-sync-blossom-lru-"));
  try {
    const blossom = new BlossomStore({ dir, enabled: true, maxBytes: 15 });
    await blossom.load();

    const a = await blossom.putBuffer(Buffer.from("12345678"), { pubkey: "a".repeat(64) }); // 8 bytes
    await new Promise((r) => setTimeout(r, 10));
    const b = await blossom.putBuffer(Buffer.from("abcdefgh"), { pubkey: "a".repeat(64) }); // 8 bytes -> total 16 > 15, evicts a

    assert.equal(blossom.has(a.sha256), false);
    assert.equal(blossom.has(b.sha256), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
