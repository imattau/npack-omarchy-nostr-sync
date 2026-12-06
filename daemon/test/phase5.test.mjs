import test from "node:test";
import assert from "node:assert/strict";

import { defaultConfig } from "../state.mjs";
import { SyncEngine } from "../engine.mjs";

test("off-LAN fallback selects remoteUrl and remoteBlossomUrl when no LAN relay is present", () => {
  const config = defaultConfig();
  const engine = new SyncEngine({
    config,
    paths: {},
    saveConfig: () => {},
  });

  engine.setRelay({
    mode: "join",
    remoteUrl: "wss://relay.example.com",
    remoteBlossomUrl: "https://blossom.example.com",
    offLanFallback: true,
  });

  assert.equal(engine.relayUrl(), "wss://relay.example.com");
  assert.equal(engine.blossomBaseUrl(), "https://blossom.example.com");
  assert.equal(engine.snapshot().relay.usingRemoteFallback, true);

  // Explicit LAN URL takes priority over off-LAN fallback
  engine.setRelay({ url: "ws://192.168.1.50:7777" });
  assert.equal(engine.relayUrl(), "ws://192.168.1.50:7777");
  assert.equal(engine.blossomBaseUrl(), "http://192.168.1.50:7777");
  assert.equal(engine.snapshot().relay.usingRemoteFallback, false);
});
