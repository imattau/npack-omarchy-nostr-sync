import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Relay } from "../relay.mjs";
import { createWebSocketServer } from "../ws.mjs";
import { RelayMirror, isMirrorUrl } from "../mirror.mjs";
import { Outbox } from "../outbox.mjs";
import { finalizeEvent, randomSecret } from "../nostr.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await f()) return true; await sleep(30); } return false; };

test("mirror url validation", () => {
  assert.equal(isMirrorUrl("wss://relay.example"), true);
  assert.equal(isMirrorUrl("ws://10.0.0.5:7777"), true);
  assert.equal(isMirrorUrl("https://x"), false);
  assert.equal(isMirrorUrl("wss://u:p@x"), false);
});

test("outbox keeps one newest event per document, per target, and drains only on success", () => {
  const o = new Outbox("", { max: 3 });
  o.add("a", "doc1", { id: "1", created_at: 1 });
  o.add("a", "doc1", { id: "2", created_at: 2 });
  o.add("a", "doc1", { id: "0", created_at: 1 }); // older: ignored
  o.add("b", "doc1", { id: "3", created_at: 2 });
  assert.equal(o.count("a"), 1);
  const sent = [];
  assert.equal(o.drain("a", (e) => (sent.push(e.id), false)), 0); // send failed: stays queued
  assert.equal(o.count("a"), 1);
  assert.equal(o.drain("a", (e) => true), 1);
  assert.deepEqual(sent, ["2"]);
  assert.equal(o.count("b"), 1);
});

test("a mirror that is down reconnects, delivers the queued event, and receives events from the relay", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mirror-"));
  const relay = new Relay({ path: join(dir, "e.json") });
  await relay.load();
  // reserve a port, then leave it closed
  const probe = await createWebSocketServer({ port: 0, host: "127.0.0.1", onConnection() {} });
  const port = probe.port;
  await probe.close();

  const got = [];
  const sk = randomSecret();
  const queued = finalizeEvent({ kind: 30078, created_at: Math.floor(Date.now() / 1000), tags: [["d", "x"]], content: "hi" }, sk);
  const outbox = new Outbox("");
  const url = `ws://127.0.0.1:${port}`;
  outbox.add(url, "x", queued);
  const mirror = new RelayMirror({
    url, filter: () => ({ kinds: [30078] }), onEvent: (e) => got.push(e.id),
    onConnected: (m) => outbox.drain(url, (e) => m.send(e)),
  });
  mirror.delay = 100;
  mirror.start();
  await sleep(300);
  assert.equal(mirror.connected, false);
  assert.equal(outbox.count(url), 1);

  const server = await createWebSocketServer({ port, host: "127.0.0.1", onConnection: (c) => relay.attach(c) });
  assert.ok(await until(() => mirror.connected, 8000), "mirror should connect once the relay appears");
  assert.ok(await until(() => outbox.count(url) === 0), "queued event drained");
  // the relay stored it: a second mirror's subscription gets it back
  const got2 = [];
  const m2 = new RelayMirror({ url, filter: () => ({ kinds: [30078] }), onEvent: (e) => got2.push(e.id) });
  m2.start();
  assert.ok(await until(() => got2.includes(queued.id)), "relay delivered the stored event");
  mirror.stop(); m2.stop(); await server.close();
});
