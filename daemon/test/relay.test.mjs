import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Relay } from "../relay.mjs";
import { createWebSocketServer, connectWebSocket } from "../ws.mjs";
import { finalizeEvent, getPublicKey, randomSecret } from "../nostr.mjs";

function nextMessage(connection, predicate, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      connection.off("message", onMessage);
      reject(new Error("timed out waiting for relay message"));
    }, timeoutMs);
    function onMessage(raw) {
      const message = JSON.parse(raw);
      if (!predicate(message)) return;
      clearTimeout(timer);
      connection.off("message", onMessage);
      resolve(message);
    }
    connection.on("message", onMessage);
  });
}

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "nostr-sync-relay-"));
  const relay = new Relay({ path: join(dir, "events.json") });
  await relay.load();
  const server = await createWebSocketServer({
    port: 0,
    host: "127.0.0.1",
    onConnection: (connection) => relay.attach(connection),
  });
  return {
    relay,
    server,
    url: `ws://127.0.0.1:${server.port}`,
    async close() {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function makeEvent(secret, { createdAt, content = "ciphertext", d = "omarchy-sync:1:identity:test", p = "a".repeat(64) }) {
  return finalizeEvent(
    {
      kind: 30078,
      created_at: createdAt,
      tags: [["d", d], ["p", p]],
      content,
    },
    secret,
  );
}

test("relay stores and serves events, and replaces by d tag", async () => {
  const ctx = await setup();
  const client = await connectWebSocket(ctx.url);
  try {
    const secret = randomSecret();
    const older = makeEvent(secret, { createdAt: 1700000000, content: "one" });
    const newer = makeEvent(secret, { createdAt: 1700000100, content: "two" });

    let wait = nextMessage(client, (m) => m[0] === "OK");
    client.send(JSON.stringify(["EVENT", older]));
    assert.equal((await wait)[2], true);
    wait = nextMessage(client, (m) => m[0] === "OK");
    client.send(JSON.stringify(["EVENT", newer]));
    assert.equal((await wait)[2], true);

    const eventPromise = nextMessage(client, (m) => m[0] === "EVENT");
    const eosePromise = nextMessage(client, (m) => m[0] === "EOSE");
    client.send(JSON.stringify(["REQ", "test", { kinds: [30078], "#d": ["omarchy-sync:1:identity:test"] }]));
    const first = await eventPromise;
    const eose = await eosePromise;
    assert.equal(eose[1], "test");
    assert.equal(first[1].content, "two");
    assert.equal(ctx.relay.stats().events, 1);
  } finally {
    client.close(1000, "done");
    await ctx.close();
  }
});

test("relay rejects a bad signature and keeps the store clean", async () => {
  const ctx = await setup();
  const client = await connectWebSocket(ctx.url);
  try {
    const secret = randomSecret();
    const event = makeEvent(secret, { createdAt: 1700000000 });
    const forged = { ...event, content: "forged" };

    const answerPromise = nextMessage(client, (m) => m[0] === "OK");
    client.send(JSON.stringify(["EVENT", forged]));
    const answer = await answerPromise;
    assert.equal(answer[1], event.id);
    assert.equal(answer[2], false);
    assert.equal(ctx.relay.stats().events, 0);
  } finally {
    client.close(1000, "done");
    await ctx.close();
  }
});

test("relay filters by p tag and author", async () => {
  const ctx = await setup();
  const client = await connectWebSocket(ctx.url);
  try {
    const secret = randomSecret();
    const pubkey = getPublicKey(secret);
    const p = "b".repeat(64);
    const event = makeEvent(secret, { createdAt: 1700000000, p });
    let stored = nextMessage(client, (m) => m[0] === "OK");
    client.send(JSON.stringify(["EVENT", event]));
    await stored;

    const hitPromise = nextMessage(client, (m) => m[0] === "EVENT");
    const eosePromise = nextMessage(client, (m) => m[0] === "EOSE");
    client.send(JSON.stringify(["REQ", "match", { kinds: [30078], authors: [pubkey], "#p": [p] }]));
    const hit = await hitPromise;
    assert.equal(hit[1].id, event.id);
    await eosePromise;

    const missPromise = nextMessage(client, (m) => m[0] === "EOSE" && m[1] === "miss");
    client.send(JSON.stringify(["REQ", "miss", { kinds: [30078], authors: [pubkey], "#p": ["c".repeat(64)] }]));
    const eose = await missPromise;
    assert.equal(eose[1], "miss");
  } finally {
    client.close(1000, "done");
    await ctx.close();
  }
});
