import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Relay } from "../relay.mjs";
import { createWebSocketServer } from "../ws.mjs";
import { SyncEngine } from "../engine.mjs";
import { newIdentity } from "../state.mjs";
import { getPublicKey } from "../nostr.mjs";

function engineConfig({ deviceName, machine, space, url }) {
  return {
    version: 1,
    deviceName,
    machine: { nsec: machine.nsec, pubkey: getPublicKey(machine.nsec) },
    identities: [{ ...space }],
    defaultIdentity: space.pubkey,
    relay: { mode: "join", url, port: 7777, autoDiscover: false, autoConnect: false },
    sync: {
      identities: true, look: false, agents: false, store: true,
      applyLook: false, applyAgents: false, autoApplyBarLayout: false,
    },
    look: { lastPublished: null, lastAppliedAt: 0, pendingBarLayout: null },
    agents: { lastAppliedAt: 0, lastRewireAt: 0, docs: {} },
    store: {},
  };
}

async function waitFor(predicate, timeoutMs = 6000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("condition timed out");
}

test("two desktops sharing a sync identity exchange store documents", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nostr-sync-engine-"));
  const relay = new Relay({ path: join(dir, "events.json") });
  await relay.load();
  const server = await createWebSocketServer({
    port: 0,
    host: "127.0.0.1",
    onConnection: (connection) => relay.attach(connection),
  });
  const url = `ws://127.0.0.1:${server.port}`;
  const space = newIdentity("Shared");
  const machineA = newIdentity("A");
  const machineB = newIdentity("B");

  const configs = {
    a: engineConfig({ deviceName: "A", machine: machineA, space, url }),
    b: engineConfig({ deviceName: "B", machine: machineB, space, url }),
  };
  const saved = { a: null, b: null };

  const engineA = new SyncEngine({
    config: configs.a,
    paths: { store: join(dir, "a-store.json") },
    saveConfig: (next) => { saved.a = next; },
    log: () => {},
    changed: () => {},
  });
  const engineB = new SyncEngine({
    config: configs.b,
    paths: { store: join(dir, "b-store.json") },
    saveConfig: (next) => { saved.b = next; },
    log: () => {},
    changed: () => {},
  });

  try {
    engineA.start();
    engineB.start();
    await waitFor(() => engineA.synced && engineB.synced);

    engineA.setStore("notes", "todo", { text: "from A", done: false });
    await waitFor(() => configs.b.store["notes/todo"]?.value?.text === "from A");

    await waitFor(() => engineA.snapshot().peers.list.some((peer) => peer.device === "B"));
    await waitFor(() => engineB.snapshot().peers.list.some((peer) => peer.device === "A"));
    assert.equal(engineA.snapshot().peers.online, 1);
    assert.equal(engineB.snapshot().peers.online, 1);

    const seenOnB = engineB.snapshot();
    assert.equal(seenOnB.identities.length, 1);
    assert.equal(seenOnB.identities[0].label, "Shared");

    configs.b.store["notes/todo"] = { value: { text: "from B" }, updatedAt: Date.now() + 1000 };
    engineB.publishNow("store:notes/todo", { value: { text: "from B" } }, configs.b.store["notes/todo"].updatedAt);
    await waitFor(() => configs.a.store["notes/todo"]?.value?.text === "from B");

    assert.ok(relay.stats().events >= 2);
  } finally {
    engineA.stop();
    engineB.stop();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a third machine that does not hold the space key cannot read documents", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nostr-sync-engine-"));
  const relay = new Relay({ path: join(dir, "events.json") });
  await relay.load();
  const server = await createWebSocketServer({
    port: 0,
    host: "127.0.0.1",
    onConnection: (connection) => relay.attach(connection),
  });
  const url = `ws://127.0.0.1:${server.port}`;
  const space = newIdentity("Shared");
  const machineA = newIdentity("A");
  const strangerSpace = newIdentity("Stranger");

  const writer = engineConfig({ deviceName: "A", machine: machineA, space, url });
  const stranger = engineConfig({ deviceName: "X", machine: newIdentity("X"), space: strangerSpace, url });
  const errors = [];
  const engineWriter = new SyncEngine({
    config: writer,
    paths: { store: join(dir, "a-store.json") },
    saveConfig: () => {},
    log: (line) => errors.push(line),
    changed: () => {},
  });
  const engineStranger = new SyncEngine({
    config: stranger,
    paths: { store: join(dir, "x-store.json") },
    saveConfig: () => {},
    log: (line) => errors.push(line),
    changed: () => {},
  });

  try {
    engineWriter.start();
    engineStranger.start();
    await waitFor(() => engineWriter.synced && engineStranger.synced);
    engineWriter.setStore("secrets", "token", "value");
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(stranger.store["secrets/token"], undefined);
    assert.equal(engineStranger.snapshot().identities.length, 1);
    assert.equal(engineStranger.snapshot().identities[0].label, "Stranger");
  } finally {
    engineWriter.stop();
    engineStranger.stop();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("auto mode uses the daemon's resolved role and join mode ignores its own ad", () => {
  const dir = join(tmpdir(), "nostr-sync-unused");
  const space = newIdentity("Shared");
  const config = engineConfig({
    deviceName: "A",
    machine: newIdentity("A"),
    space,
    url: "",
  });
  config.relay.mode = "auto";
  config.relay.autoConnect = true;
  const discovery = {
    instanceId: "self",
    results: [
      { pubkey: space.pubkey, instance: "self", address: "127.0.0.1", port: 7777 },
      { pubkey: space.pubkey, instance: "peer", address: "10.0.0.2", port: 7777 },
      { pubkey: "f".repeat(64), instance: "other", address: "10.0.0.3", port: 7777 },
    ],
  };
  const engine = new SyncEngine({
    config,
    paths: { store: join(dir, "store.json") },
    saveConfig: () => {},
    log: () => {},
    changed: () => {},
    discovery,
  });

  // Auto mode is driven by the daemon: hosting means the local relay, a
  // remote URL means joining the chosen peer.
  engine.setAutoRole("", true);
  assert.equal(engine.relayUrl(), "ws://127.0.0.1:7777");
  engine.setAutoRole("ws://10.0.0.2:7777", false);
  assert.equal(engine.relayUrl(), "ws://10.0.0.2:7777");

  // Join mode resolves discovery itself, and never picks this daemon's own
  // advertisement or a relay with a different sync identity.
  config.relay.mode = "join";
  config.relay.url = "";
  assert.equal(engine.relayUrl(), "ws://10.0.0.2:7777");
  engine.stop();
});

test("applyRemote preserves local alias when the same key already exists on this machine", () => {
  const dir = join(tmpdir(), "nostr-sync-alias");
  const sharedKey = newIdentity("Workstation");
  const config = engineConfig({
    deviceName: "Workstation",
    machine: newIdentity("MachineA"),
    space: sharedKey,
    url: "",
  });
  const engine = new SyncEngine({
    config,
    paths: { store: join(dir, "store.json") },
    saveConfig: () => {},
    log: () => {},
    changed: () => {},
  });

  // Remote peer has the exact same key under a different alias and a newer timestamp.
  engine.applyRemote(
    `identity:${sharedKey.pubkey}`,
    {
      pubkey: sharedKey.pubkey,
      nsec: sharedKey.nsec,
      label: "Laptop",
      createdAt: sharedKey.createdAt,
      source: "synced",
    },
    Date.now() + 60_000,
    "remote-machine",
  );

  assert.equal(engine.config.identities[0].label, "Workstation");
  engine.stop();
});
