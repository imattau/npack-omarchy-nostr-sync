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
    if (action === "off-lan" || action === "offlan") {
      return { cmd: "relay.set", offLanFallback: rest[0] === "on" || rest[0] === "true" };
    }
    if (action === "home") return { cmd: "relay.set", networkMode: "home" };
    if (action === "remote") {
      if (!rest[0]) return { cmd: "relay.set", networkMode: "remote" };
      return {
        cmd: "relay.set",
        networkMode: "remote",
        remoteUrl: rest[0] || "",
        ...(rest[1] ? { remoteBlossomUrl: rest[1] } : {}),
      };
    }
    if (action === "nat") {
      if (rest[0] === "refresh") return { cmd: "relay.nat.refresh" };
      return { cmd: "status" };
    }
    if (action === "public") {
      const verb = rest[0] || "list";
      if (verb === "add" || verb === "remove") return { cmd: "relay.public", action: verb, url: rest[1] || "" };
      return { cmd: "relay.public" };
    }
    return { cmd: "status" };
  }
  if (group === "blob") {
    if (action === "list") return { cmd: "blob.list" };
    if (action === "put") return { cmd: "blob.put", path: rest[0] || "" };
    if (action === "get") {
      return {
        cmd: "blob.get",
        sha256: rest[0] || "",
        outPath: rest[1] || "",
        key: rest[2] || "",
        iv: rest[3] || "",
        tag: rest[4] || "",
      };
    }
  }
  if (group === "snapshot" || group === "snapshots") {
    if (action === "list") return { cmd: "snapshot.list", category: rest[0] || "" };
    if (action === "restore") return { cmd: "snapshot.restore", category: rest[0] || "", snapshotId: rest[1] || "" };
  }
  if (group === "drop") {
    if (action === "clip" || action === "clipboard") return { cmd: "drop.clip" };
    if (action === "file") return { cmd: "drop.file", path: rest[0] || "" };
    if (action === "screenshot" || action === "shot") return { cmd: "drop.screenshot" };
    if (action === "pull") {
      const copy = rest.includes("--copy");
      const args = rest.filter((a) => a !== "--copy");
      return { cmd: "drop.pull", dropId: args[0] || "", copy };
    }
    if (action === "clear") return { cmd: "drop.clear" };
    return { cmd: "drop.list" };
  }
  if (group === "dotfiles") {
    if (action === "apply") return { cmd: "dotfiles.apply" };
    if (action === "conflicts") return { cmd: "dotfiles.conflicts" };
    if (action === "resolve") return { cmd: "dotfiles.resolve", target: rest[0] || "", choice: rest[1] || "" };
    if (action === "accept") return { cmd: "dotfiles.accept", target: rest[0] || "" };
    if (action === "diff") return { cmd: "dotfiles.diff", target: rest[0] || "" };
    if (action === "history") return { cmd: "dotfiles.history", target: rest[0] || "" };
    if (action === "ai") return { cmd: "dotfiles.ai", mode: rest[0], agent: rest[1] };
  }
  if (group === "clipboard") {
    if (action === "send" || action === "receive") return { cmd: "clipboard.set", [action]: rest[0] === "on" };
    return { cmd: "clipboard.get" };
  }
  if (group === "pair") {
    if (action === "add") return { cmd: "pair.add", npub: rest[0] || "", name: rest.slice(1).join(" ") };
    if (action === "revoke") return { cmd: "pair.revoke", npub: rest[0] || "" };
    if (action === "join") return { cmd: "pair.join", url: rest[0] || "", host: rest[1] || "" };
    if (action === "rotate") return { cmd: "pair.rotate" };
    if (action === "enforce") return { cmd: "pair.enforce", on: rest[0] === "on" };
    return { cmd: "pair.info" };
  }
  if (group === "activity") {
    if (action === "undo") return { cmd: "activity.undo", index: Number(rest[0]) || 0 };
    return { cmd: "activity.list" };
  }
  if (group === "relay" && action === "mirror") {
    const verb = rest[0];
    if (verb === "add" || verb === "remove") return { cmd: "relay.mirrors", action: verb, url: rest[1] || "" };
    return { cmd: "relay.mirrors" };
  }
  if (group === "inventory") {
    if (action === "push") return { cmd: "inventory.push" };
    if (action === "diff") return { cmd: "inventory.diff", device: rest[0] || "" };
    if (action === "install") {
      const flags = rest.filter((a) => a.startsWith("--"));
      const device = rest.find((a) => !a.startsWith("--")) || "";
      const only = flags.filter((f) => f.startsWith("--only=")).flatMap((f) => f.slice(7).split(","));
      return { cmd: "inventory.install", device, confirm: flags.includes("--yes"), only };
    }
    return { cmd: "inventory.list" };
  }
  if (group === "profile") {
    if (action === "tag" || action === "exclude") {
      const verb = rest[0] === "remove" ? "remove" : "add";
      const rem = rest.slice(1);
      if (action === "tag") return { cmd: "profile.set", kind: "tag", value: rem[0] || "", add: verb === "add" };
      return { cmd: "profile.set", kind: rem[0] || "", value: rem[1] || "", add: verb === "add" };
    }
    if (action === "system") return { cmd: "profile.set", kind: "system", add: rest[0] === "on" };
    return { cmd: "profile.get" };
  }
  if (group === "session") {
    if (action === "push") return { cmd: "session.push", note: rest.join(" ") };
    if (action === "auto") return { cmd: "session.auto", enabled: rest[0] ? rest[0] === "on" : undefined, notify: rest[1] === "notify" ? rest[2] === "on" : undefined };
    if (action === "show") return { cmd: "session.show", device: rest[0] || "" };
    if (action === "resume") {
      const dryRun = rest.includes("--dry-run") || rest.includes("-n");
      return { cmd: "session.resume", device: rest.filter((a) => !a.startsWith("-"))[0] || "", dryRun };
    }
    return { cmd: "session.list" };
  }
  if (group === "folders" || group === "folder") {
    if (action === "add") {
      const flags = rest.filter((a) => a.startsWith("--"));
      const path = rest.find((a) => !a.startsWith("--")) || "";
      const nameIndex = rest.indexOf("--name");
      return { cmd: "folder.add", path, name: nameIndex >= 0 ? rest.slice(nameIndex + 1).join(" ") : "" };
    }
    if (action === "sync") return { cmd: "folder.sync", folderId: rest[0] || "" };
    if (action === "create") return { cmd: "folder.create", folderId: rest[0] || "" };
    if (action === "open") return { cmd: "folder.open", folderId: rest[0] || "" };
    if (action === "remove" || action === "rm") return { cmd: "folder.remove", folderId: rest[0] || "" };
    if (action === "resolve") return { cmd: "folder.resolve", folderId: rest[0] || "", action: rest[1] || "", ref: rest[2] || "" };
    if (action === "update") {
      const payload = { cmd: "folder.update", folderId: rest[0] || "" };
      for (let i = 1; i < rest.length; i++) {
        const flag = rest[i];
        if (flag === "--mode") payload.mode = rest[++i] || "";
        else if (flag === "--auto") payload.auto = (rest[++i] || "") === "on";
        else if (flag === "--exclude") payload.excludes = String(rest[++i] || "").split(",").map((s) => s.trim()).filter(Boolean);
        else if (flag === "--devices") payload.devices = String(rest[++i] || "").split(",").map((s) => s.trim()).filter(Boolean);
      }
      return payload;
    }
    return { cmd: "folder.list" };
  }
  if (group === "handoff") {
    if (action === "push") return { cmd: "handoff.push", repoPath: rest[0] || process.cwd(), note: rest.slice(1).join(" ") };
    if (action === "pull") return { cmd: "handoff.pull", handoffId: rest[0] || "", repoPath: rest[1] || process.cwd() };
    return { cmd: "handoff.list" };
  }
  if (group === "store" || group === "kv") {
    if (action === "list") return { cmd: "store.list" };
    if (action === "conflicts") return { cmd: "store.conflicts" };
    if (action === "resolve") return { cmd: "store.resolve", target: rest[0] || "", choice: rest[1] || "" };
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
}, request.cmd === "pair.join" ? 135000 : ["folder.sync", "folder.create", "folder.resolve"].includes(request.cmd) ? 120000 : 15000);
