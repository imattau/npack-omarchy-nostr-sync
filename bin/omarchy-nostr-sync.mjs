#!/usr/bin/env node
// Tiny CLI for the Omarchy Nostr Sync control socket.
//
// Usage:
//   omarchy-nostr-sync status
//   omarchy-nostr-sync invite
//   omarchy-nostr-sync sync-now
//   omarchy-nostr-sync store get notes:todo
//   omarchy-nostr-sync store set notes:todo '{"text":"..."}'
//   omarchy-nostr-sync store list
//
// The argument after a store key is parsed as JSON when possible, otherwise
// sent as a string.

import net from "node:net";
import { join } from "node:path";

const socketPath = process.env.OMARCHY_SYNC_SOCKET
  || join(process.env.XDG_RUNTIME_DIR || "/tmp", "omarchy-nostr-sync.sock");

function commandFromArgv(argv) {
  const [group, action, ...rest] = argv;
  if (!group) return { cmd: "status" };
  if (group === "--stop" || group === "stop") return { cmd: "shutdown" };
  if (group === "status") return { cmd: "status" };
  if (group === "invite") return { cmd: "invite" };
  if (group === "device" || group === "devices") return { cmd: "device.setName", name: action || rest.join(" ") };
  if (group === "identity" || group === "identity-vault") {
    if (action === "generate" || action === "new") return { cmd: "identity.generate", label: rest.join(" ") };
    if (action === "import") return { cmd: "identity.import", nsec: rest[0] || "", label: rest.slice(1).join(" ") };
    if (action === "default") return { cmd: "identity.default", pubkey: rest[0] || "" };
    if (action === "delete" || action === "remove") return { cmd: "identity.delete", pubkey: rest[0] || "" };
    if (action === "rename") return { cmd: "identity.rename", pubkey: rest[0] || "", label: rest.slice(1).join(" ") };
    if (action === "reveal") return { cmd: "identity.reveal", pubkey: rest[0] || "" };
    return { cmd: "status" };
  }
  if (group === "sync-now" || group === "sync") return { cmd: "sync.now" };
  if (group === "join") return { cmd: "join", nsec: action || "", url: rest[0] || "", label: rest[1] || "" };
  if (group === "relay") {
    if (action === "host") return { cmd: "relay.set", mode: "host" };
    if (action === "auto") return { cmd: "relay.set", mode: "auto" };
    if (action === "join") return { cmd: "relay.set", mode: "join", url: rest[0] };
    if (action === "off") return { cmd: "relay.set", mode: "off" };
    if (action === "port") return { cmd: "relay.set", port: Number(rest[0]) };
    if (action === "autoconnect" || action === "auto-connect") {
      return { cmd: "relay.set", autoConnect: rest[0] === "on" || rest[0] === "true" };
    }
    return { cmd: "status" };
  }
  if (group === "store" || group === "kv") {
    if (action === "list") return { cmd: "store.list" };
    if (action === "get") {
      const [ns, key] = splitKey(rest[0]);
      return { cmd: "store.get", ns, key };
    }
    if (action === "set") {
      const [ns, key] = splitKey(rest[0]);
      return { cmd: "store.set", ns, key, value: parseValue(rest.slice(1).join(" ")) };
    }
    if (action === "delete" || action === "del") {
      const [ns, key] = splitKey(rest[0]);
      return { cmd: "store.delete", ns, key };
    }
  }
  if (group === "look") {
    if (action === "push") return { cmd: "look.push" };
    if (action === "apply") return { cmd: "look.apply" };
    return { cmd: "look.preview" };
  }
  if (group === "apply-bar") return { cmd: "bar.apply" };
  return { cmd: group, ...Object.fromEntries(rest.map((value, index) => [`arg${index}`, value])) };
}

function splitKey(value) {
  const text = String(value || "");
  const index = text.indexOf(":");
  if (index === -1) return ["default", text];
  return [text.slice(0, index), text.slice(index + 1)];
}

function parseValue(text) {
  if (text === "") return "";
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const socket = net.connect(socketPath);
let buffer = "";
const request = commandFromArgv(process.argv.slice(2));
request.id = 1;

socket.on("connect", () => socket.write(JSON.stringify(request) + "\n"));
socket.setEncoding("utf8");
socket.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message.event === "hello" || message.id !== 1) continue;
    process.stdout.write(JSON.stringify(message, null, 2) + "\n");
    socket.end();
    process.exit(message.ok ? 0 : 1);
  }
});
socket.on("error", (error) => {
  process.stderr.write(`omarchy-nostr-sync: ${error.message}\n`);
  process.exit(1);
});
setTimeout(() => {
  process.stderr.write("omarchy-nostr-sync: no answer from the daemon\n");
  process.exit(1);
}, 15000);
