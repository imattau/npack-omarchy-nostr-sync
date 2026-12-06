import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Relay } from "../relay.mjs";
import { createWebSocketServer, connectWebSocket } from "../ws.mjs";
import { finalizeEvent, randomSecret } from "../nostr.mjs";

async function harness(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "relay-"));
  const relay = new Relay({ path: join(dir, "events.json"), ...opts });
  await relay.load();
  const server = await createWebSocketServer({ port: 0, host: "127.0.0.1", onConnection: (c) => relay.attach(c) });
  const url = `ws://127.0.0.1:${server.port}`;
  const open = async () => {
    const ws = await connectWebSocket(url);
    const inbox = [];
    ws.on("message", (m) => inbox.push(JSON.parse(m)));
    const waitFor = async (pred, ms = 2000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) { const hit = inbox.find(pred); if (hit) return hit; await new Promise((r) => setTimeout(r, 20)); }
      throw new Error("timeout waiting; got " + JSON.stringify(inbox));
    };
    return { ws, inbox, waitFor };
  };
  return { relay, server, open, close: async () => { await server.close(); } };
}
// Frame order differs between legacy and NIP-01; tests read it through this.
const evOf = (m, standard) => (standard ? m[2] : m[1]);
const ev = (sk, extra = {}) => finalizeEvent({ kind: 30078, created_at: Math.floor(Date.now() / 1000), tags: [["d", "doc"]], content: "c", ...extra }, sk);

test("stores a valid event, serves it to a new subscriber, rejects a forged one", async () => {
  const h = await harness();
  try {
    const sk = randomSecret(); const c = await h.open();
    const good = ev(sk);
    c.ws.send(JSON.stringify(["EVENT", good]));
    assert.equal((await c.waitFor((m) => m[0] === "OK" && m[1] === good.id))[2], true);

    const forged = { ...ev(sk, { content: "other" }), content: "tampered" };
    c.ws.send(JSON.stringify(["EVENT", forged]));
    assert.equal((await c.waitFor((m) => m[0] === "OK" && m[1] === forged.id))[2], false);

    const late = await h.open();
    late.ws.send(JSON.stringify(["REQ", "s1", { kinds: [30078] }]));
    await late.waitFor((m) => m[0] === "EOSE" && m[1] === "s1");
    const got = late.inbox.filter((m) => m[0] === "EVENT").map((m) => evOf(m, false).id);
    assert.deepEqual(got, [good.id]);
  } finally { await h.close(); }
});

test("a replaceable document keeps only its newest version", async () => {
  const h = await harness();
  try {
    const sk = randomSecret(); const c = await h.open();
    const t = Math.floor(Date.now() / 1000);
    const oldE = ev(sk, { created_at: t - 100, content: "old" });
    const newE = ev(sk, { created_at: t, content: "new" });
    for (const e of [newE, oldE]) { // newest first, then a stale one arriving late
      c.ws.send(JSON.stringify(["EVENT", e]));
      await c.waitFor((m) => m[0] === "OK" && m[1] === e.id);
    }
    const reader = await h.open();
    reader.ws.send(JSON.stringify(["REQ", "s", { kinds: [30078], authors: [newE.pubkey] }]));
    await reader.waitFor((m) => m[0] === "EOSE");
    const contents = reader.inbox.filter((m) => m[0] === "EVENT").map((m) => evOf(m, false).content);
    assert.deepEqual(contents, ["new"]);
  } finally { await h.close(); }
});

test("live subscribers receive events published after they subscribed", async () => {
  const h = await harness();
  try {
    const sk = randomSecret(); const sub = await h.open(); const pub = await h.open();
    sub.ws.send(JSON.stringify(["REQ", "live", { kinds: [30078] }]));
    await sub.waitFor((m) => m[0] === "EOSE");
    const e = ev(sk); pub.ws.send(JSON.stringify(["EVENT", e]));
    const pushed = await sub.waitFor((m) => m[0] === "EVENT" && m[2] === "live");
    assert.equal(evOf(pushed, false).id, e.id); // legacy order by default
  } finally { await h.close(); }
});

test("standardFrames emits NIP-01 order for replay and live events", async () => {
  const h = await harness({ standardFrames: true });
  try {
    const sk = randomSecret(); const sub = await h.open(); const pub = await h.open();
    const stored = ev(sk, { tags: [["d", "stored"]] });
    pub.ws.send(JSON.stringify(["EVENT", stored])); await pub.waitFor((m) => m[0] === "OK");
    sub.ws.send(JSON.stringify(["REQ", "s", { kinds: [30078] }]));
    const replay = await sub.waitFor((m) => m[0] === "EVENT");
    assert.equal(replay[1], "s"); assert.equal(replay[2].id, stored.id);
    await sub.waitFor((m) => m[0] === "EOSE");
    const live = ev(sk, { tags: [["d", "live"]] }); pub.ws.send(JSON.stringify(["EVENT", live]));
    const pushed = await sub.waitFor((m) => m[0] === "EVENT" && m[2]?.id === live.id);
    assert.equal(pushed[1], "s");
  } finally { await h.close(); }
});

test("the engine client reads either frame order", async () => {
  const { eventFromFrame } = await import("../engine.mjs");
  const e = { id: "x", kind: 1 };
  assert.deepEqual(eventFromFrame(["EVENT", e, "sync"]), e);
  assert.deepEqual(eventFromFrame(["EVENT", "sync", e]), e);
});

test("NIP-42: with requireAuth, unauthenticated connections cannot publish or subscribe; a valid AUTH unlocks them", async () => {
  const group = randomSecret();
  const { getPublicKey } = await import("../nostr.mjs");
  const h = await harness({ requireAuth: true, authorize: (pk) => pk === getPublicKey(group) });
  const c = await h.open();
  const ev = finalizeEvent({ kind: 30078, tags: [["d", "x"]], content: "c" }, randomSecret());
  c.ws.send(JSON.stringify(["EVENT", ev]));
  const challenge = (await c.waitFor((m) => m[0] === "AUTH"))[1];
  assert.match((await c.waitFor((m) => m[0] === "OK" && m[1] === ev.id))[3], /auth-required/);
  c.ws.send(JSON.stringify(["REQ", "s", { kinds: [30078] }]));
  assert.match((await c.waitFor((m) => m[0] === "CLOSED"))[2], /auth-required/);

  // wrong key, wrong challenge
  const bad = finalizeEvent({ kind: 22242, tags: [["challenge", challenge]], content: "" }, randomSecret());
  c.ws.send(JSON.stringify(["AUTH", bad]));
  assert.equal((await c.waitFor((m) => m[0] === "OK" && m[1] === bad.id))[2], false);
  const stale = finalizeEvent({ kind: 22242, tags: [["challenge", "nope"]], content: "" }, group);
  c.ws.send(JSON.stringify(["AUTH", stale]));
  assert.equal((await c.waitFor((m) => m[0] === "OK" && m[1] === stale.id))[2], false);

  const good = finalizeEvent({ kind: 22242, tags: [["challenge", challenge]], content: "" }, group);
  c.ws.send(JSON.stringify(["AUTH", good]));
  assert.equal((await c.waitFor((m) => m[0] === "OK" && m[1] === good.id))[2], true);
  c.ws.send(JSON.stringify(["EVENT", ev]));
  assert.equal((await c.waitFor((m) => m[0] === "OK" && m[1] === ev.id && m[2] === true)).length > 0, true);
  c.ws.close(); await h.close();
});

test("NIP-42: a refused client is re-prompted at most once per 2 s, so it cannot be driven into a loop", async () => {
  const h = await harness({ requireAuth: true, authorize: () => false });
  const c = await h.open();
  for (let i = 0; i < 6; i++) c.ws.send(JSON.stringify(["REQ", "s" + i, { kinds: [1] }]));
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(c.inbox.filter((m) => m[0] === "AUTH").length <= 1);
  assert.equal(c.inbox.filter((m) => m[0] === "CLOSED").length, 6);
  c.ws.close(); await h.close();
});
