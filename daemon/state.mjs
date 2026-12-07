// Paths, config defaults, and small filesystem helpers.

import { mkdir, readFile, rename, writeFile, chmod } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir, hostname } from "node:os";
import { existsSync } from "node:fs";
import { randomSecret, getPublicKey, encodeNpub } from "./nostr.mjs";
import { randomBytes } from "node:crypto";

export function homeDir() {
  return process.env.HOME || homedir();
}

export function configDir() {
  return join(process.env.XDG_CONFIG_HOME || join(homeDir(), ".config"), "omarchy", "nostr-sync");
}

export function stateDir() {
  return join(process.env.XDG_STATE_HOME || join(homeDir(), ".local", "state"), "omarchy", "nostr-sync");
}

export function socketPath() {
  // The QML side builds the same path from XDG_RUNTIME_DIR. The per-user
  // runtime directory is what keeps two logged-in users apart; the fallback
  // relies on the socket's 0600 mode.
  const runtime = process.env.XDG_RUNTIME_DIR || `/tmp`;
  return join(runtime, "omarchy-nostr-sync.sock");
}

export function paths() {
  return {
    config: join(configDir(), "config.json"),
    store: join(configDir(), "store.json"),
    relayEvents: join(stateDir(), "relay-events.json"),
    blossom: join(stateDir(), "blossom"),
    wallpapers: join(stateDir(), "wallpapers"),
    snapshots: join(stateDir(), "snapshots"),
    history: join(stateDir(), "history"),
    outbox: join(stateDir(), "outbox.json"),
    folders: join(stateDir(), "folders.json"),
    grasp: join(stateDir(), "grasp"),
    drops: join(stateDir(), "drops"),
    log: join(stateDir(), "daemon.log"),
  };
}

export async function readJson(path, fallback = null) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return fallback;
  }
}

export async function writeJson(path, value, mode = 0o600) {
  await mkdir(dirname(path), { recursive: true });
  // Unique per call: config, store mirror, and relay snapshots can save at the
  // same moment, and a shared temp name makes one rename lose to the other.
  const temporary = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  await writeFile(temporary, JSON.stringify(value, null, 2), { mode });
  await chmod(temporary, mode);
  await rename(temporary, path);
}

export function normalizeDeviceName(value) {
  const name = String(value || "").trim().slice(0, 60);
  return name || hostname().replace(/\.local$/i, "").slice(0, 60) || "Omarchy";
}

export function newIdentity(label, source = "generated") {
  const nsec = randomSecret();
  const pubkey = getPublicKey(nsec);
  const now = Date.now();
  return {
    pubkey,
    nsec,
    label: String(label || "Identity").trim().slice(0, 60) || "Identity",
    createdAt: now,
    updatedAt: now,
    source,
  };
}

export function publicIdentity(identity, defaultPubkey) {
  return {
    pubkey: identity.pubkey,
    npub: encodeNpub(identity.pubkey),
    label: identity.label,
    hasNsec: typeof identity.nsec === "string" && identity.nsec.length === 64,
    isDefault: identity.pubkey === defaultPubkey,
    createdAt: identity.createdAt || 0,
    updatedAt: identity.updatedAt || 0,
  };
}

export const DEFAULT_PUBLIC_RELAYS = [
  "wss://nostr-01.yakihonne.com",
  "wss://relay.ditto.pub",
  "wss://relay.primal.net",
];

export function sanitizeRelayPort(value) {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 7777;
}

export function defaultConfig() {
  const machine = newIdentity("This desktop");
  const identity = newIdentity(hostname().replace(/\.local$/i, "") || "Primary");
  return {
    version: 1,
    deviceName: normalizeDeviceName(""),
    machine: { nsec: machine.nsec, pubkey: machine.pubkey },
    identities: [identity],
    defaultIdentity: identity.pubkey,
    relay: {
      mode: "auto",
      networkMode: "home",
      port: 7777,
      url: "",
      remoteUrl: "",
      mirrors: [],
      publicRelays: [...DEFAULT_PUBLIC_RELAYS],
      allowRemoteAccess: true,
      useGiftWrapOnPublic: true,
      publicEndpoint: "",
      stunServers: [],
      ipEchoUrls: [],
      remoteBlossomUrl: "",
      offLanFallback: false,
      autoDiscover: true,
      autoConnect: false,
      relayName: "",
    },
    sync: {
      identities: true,
      look: true,
      customThemes: true,
      customPlugins: false,
      agents: true,
      aiConfigs: true,
      mcpConfigs: true,
      dotfiles: false,
      drop: true,
      store: true,
      blossom: true,
      session: true,
      inventory: true,
      folders: true,
      applyLook: true,
      applyAgents: true,
      applyAiConfigs: true,
      applyDotfiles: false,
      autoApplyBarLayout: false,
      autoCopyDrops: false,
    },
    notify: {
      drops: true,
      peers: false,
      updates: false,
    },
    dotfiles: {
      hyprBindings: true,
      terminals: true,
      promptAndEditor: true,
      lastAppliedAt: 0,
      digests: {},
    },
    look: { lastPublished: null, lastAppliedAt: 0, pendingBarLayout: null },
    agents: { lastAppliedAt: 0, lastRewireAt: 0 },
    aiConfigs: { lastAppliedAt: 0, configs: {}, skills: {} },
    drop: { history: [] },
    handoff: { history: [] },
    session: { devices: {}, autoPush: true, autoPushV2: true, lastResumedAt: 0 },
    inventory: { devices: {} },
    folders: [],
    nip65: {},
    store: {},
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

export async function loadConfig(path) {
  const existing = await readJson(path, null);
  if (!existing) {
    const config = defaultConfig();
    await writeJson(path, config);
    return { config, created: true };
  }
  return { config: migrateConfig(existing), created: false };
}

export function migrateConfig(input) {
  const config = { ...defaultConfig(), ...(input && typeof input === "object" ? input : {}) };
  config.version = 1;
  config.deviceName = normalizeDeviceName(config.deviceName);
  config.relay = {
    mode: "host", networkMode: "home", port: 7777, url: "", remoteUrl: "", remoteBlossomUrl: "", offLanFallback: false, autoDiscover: true,
    publicRelays: [...DEFAULT_PUBLIC_RELAYS], allowRemoteAccess: true, useGiftWrapOnPublic: true, publicEndpoint: "", stunServers: [], ipEchoUrls: [],
    // Off by default: a discovered relay is only joined automatically when
    // the user asks for it, and only if it advertises the same sync identity.
    autoConnect: false, relayName: "",
    ...(config.relay || {}),
  };
  config.relay.networkMode = config.relay.networkMode === "remote" ? "remote" : "home";
  config.relay.autoConnect = config.relay.autoConnect === true;
  config.relay.offLanFallback = config.relay.offLanFallback === true;
  config.relay.allowRemoteAccess = config.relay.allowRemoteAccess !== false;
  config.relay.useGiftWrapOnPublic = config.relay.useGiftWrapOnPublic !== false;
  config.relay.publicEndpoint = typeof config.relay.publicEndpoint === "string" ? config.relay.publicEndpoint.trim().slice(0, 300) : "";
  config.relay.publicRelays = (Array.isArray(config.relay.publicRelays) ? config.relay.publicRelays : DEFAULT_PUBLIC_RELAYS)
    .map((u) => String(u).trim().replace(/\/+$/, ""))
    .filter((u) => /^wss?:\/\/[^\s'"`$\\;|&<>@]{1,280}$/.test(u))
    .slice(0, 8);
  config.relay.stunServers = (Array.isArray(config.relay.stunServers) ? config.relay.stunServers : [])
    .map((s) => String(s).trim()).filter(Boolean).slice(0, 6);
  config.relay.ipEchoUrls = (Array.isArray(config.relay.ipEchoUrls) ? config.relay.ipEchoUrls : [])
    .map((u) => String(u).trim()).filter((u) => /^https?:\/\//i.test(u)).slice(0, 6);
  config.relay.mirrors = (Array.isArray(config.relay.mirrors) ? config.relay.mirrors : [])
    .map((u) => String(u).trim().replace(/\/+$/, "")).filter((u) => /^wss?:\/\/[^\s'"`$\\;|&<>@]{1,280}$/.test(u)).slice(0, 5);
  config.relay.remoteUrl = typeof config.relay.remoteUrl === "string" ? config.relay.remoteUrl.trim() : "";
  config.relay.remoteBlossomUrl = typeof config.relay.remoteBlossomUrl === "string" ? config.relay.remoteBlossomUrl.trim() : "";
  config.relay.port = sanitizeRelayPort(config.relay.port);
  if (!["auto", "host", "join", "off"].includes(config.relay.mode)) config.relay.mode = "auto";
  config.sync = {
    identities: true, look: true, customThemes: true, customPlugins: false,
    agents: true, aiConfigs: true, mcpConfigs: true, dotfiles: false, drop: true,
    store: true, blossom: true, session: true, inventory: true, folders: true,
    applyLook: true, applyAgents: true, applyAiConfigs: true, applyDotfiles: false,
    autoApplyBarLayout: false, autoCopyDrops: false,
    ...(config.sync || {}),
  };
  config.notify = { drops: true, peers: false, updates: false, sessions: true, undo: true, ...(config.notify || {}) };
  config.dotfiles = {
    hyprBindings: true, terminals: true, promptAndEditor: true, lastAppliedAt: 0, digests: {},
    ...(config.dotfiles || {}),
  };
  if (!Array.isArray(config.dotfiles.extra)) config.dotfiles.extra = [];
  if (!config.dotfiles.conflicts || typeof config.dotfiles.conflicts !== "object") config.dotfiles.conflicts = {};
  // AI help with merge conflicts is opt-in: it sends the file to the agent's provider.
  config.conflicts = { ai: "off", aiCommits: false, agent: "default", ...(config.conflicts || {}) };
  if (!["off", "ask", "auto"].includes(config.conflicts.ai)) config.conflicts.ai = "off";
  config.conflicts.aiCommits = config.conflicts.aiCommits === true;
  config.conflicts.agent = ["default", "claude", "codex", "opencode"].includes(config.conflicts.agent) ? config.conflicts.agent : "default";
  config.inventory = { devices: {}, ...(config.inventory || {}) };
  if (!config.inventory.devices || typeof config.inventory.devices !== "object") config.inventory.devices = {};
  // Entries from before desktops were identified by machine key cannot be told apart from this one: drop them.
  for (const [k, v] of Object.entries(config.inventory.devices)) if (!/^[0-9a-f]{64}$/.test(v?.deviceId || "")) delete config.inventory.devices[k];
  config.profile = { tags: [], exclude: { packages: [], webapps: [], themes: [], includeSystem: false }, ...(config.profile || {}) };
  const ex = config.profile.exclude && typeof config.profile.exclude === "object" ? config.profile.exclude : {};
  config.profile.exclude = {
    packages: (Array.isArray(ex.packages) ? ex.packages : []).map(String).filter((g) => /^[a-zA-Z0-9@._+*?-]{1,100}$/.test(g)).slice(0, 200),
    webapps: (Array.isArray(ex.webapps) ? ex.webapps : []).map(String).slice(0, 100),
    themes: (Array.isArray(ex.themes) ? ex.themes : []).map(String).slice(0, 100),
    includeSystem: ex.includeSystem === true,
  };
  if (!Array.isArray(config.profile.tags)) config.profile.tags = [];
  config.profile.tags = config.profile.tags.map((t) => String(t).toLowerCase().replace(/[^a-z0-9_-]/g, "")).filter(Boolean).slice(0, 12);
  config.look = { lastPublished: null, lastAppliedAt: 0, pendingBarLayout: null, ...(config.look || {}) };
  config.agents = { lastAppliedAt: 0, lastRewireAt: 0, ...(config.agents || {}) };
  config.aiConfigs = { lastAppliedAt: 0, configs: {}, skills: {}, ...(config.aiConfigs || {}) };
  config.drop = { history: [], ...(config.drop || {}) };
  if (!Array.isArray(config.drop.history)) config.drop.history = [];
  config.handoff = { history: [], ...(config.handoff || {}) };
  if (!Array.isArray(config.handoff.history)) config.handoff.history = [];
  config.session = { devices: {}, autoPush: true, lastResumedAt: 0, ...(config.session || {}) };
  // Folder entries are validated by daemon/folders.mjs before use; keep only
  // the shape here so an old config or a malformed synced document cannot
  // crash startup.
  if (!Array.isArray(config.folders)) config.folders = [];
  config.folders = config.folders.filter((entry) => entry && typeof entry === "object" && typeof entry.id === "string" && !entry.deleted);
  // Sessions now follow the group automatically. Configs from before that carried an explicit false that was only
  // the old default, so switch them over once; after that the user's choice is respected.
  if (config.session.autoPushV2 !== true) { config.session.autoPush = true; config.session.autoPushV2 = true; }
  if (!config.session.devices || typeof config.session.devices !== "object") config.session.devices = {};
  for (const [k, v] of Object.entries(config.session.devices)) if (!/^[0-9a-f]{64}$/.test(v?.deviceId || "")) delete config.session.devices[k];
  config.nip65 = sanitizeNip65Map(config.nip65);
  config.store = config.store && typeof config.store === "object" ? config.store : {};
  config.storeConflicts = config.storeConflicts && typeof config.storeConflicts === "object" ? config.storeConflicts : {};
  config.clipboard = { send: false, receive: false, ...(config.clipboard || {}) };
  config.clipboard.send = config.clipboard.send === true;
  config.clipboard.receive = config.clipboard.receive === true;
  config.sync.clipboard = config.clipboard.send;
  if (!Array.isArray(config.activity)) config.activity = [];
  {
    const p = config.pairing && typeof config.pairing === "object" ? config.pairing : {};
    const devices = {};
    for (const [k, v] of Object.entries(p.devices && typeof p.devices === "object" ? p.devices : {})) {
      if (/^[0-9a-f]{64}$/.test(k)) devices[k] = { name: String(v?.name || "").slice(0, 60), addedAt: Number(v?.addedAt) || 0, ...(v?.auto === true ? { auto: true } : {}) };
    }
    const hosts = {};
    for (const [k, v] of Object.entries(p.hosts && typeof p.hosts === "object" ? p.hosts : {})) {
      if (/^[0-9a-f]{64}$/.test(k)) hosts[k] = { device: String(v?.device || "").slice(0, 60), at: Number(v?.at) || 0 };
    }
    const revoked = {};
    for (const [k, v] of Object.entries(p.revoked && typeof p.revoked === "object" ? p.revoked : {})) {
      if (/^[0-9a-f]{64}$/.test(k)) revoked[k] = Number(v) || 0;
    }
    config.pairing = { devices, hosts, revoked, enforce: p.enforce === true, useMachineAuth: p.useMachineAuth === true };
  }
  config.clock = Number.isFinite(config.clock) ? config.clock : 0;

  config.identities = (Array.isArray(config.identities) ? config.identities : [])
    .filter((identity) => identity && typeof identity.nsec === "string" && /^[0-9a-f]{64}$/.test(identity.nsec))
    .map((identity) => {
      let pubkey = identity.pubkey;
      try {
        pubkey = getPublicKey(identity.nsec);
      } catch {
        pubkey = "";
      }
      return {
        pubkey,
        nsec: identity.nsec,
        label: String(identity.label || "Identity").slice(0, 60),
        createdAt: Number(identity.createdAt) || Date.now(),
        updatedAt: Number(identity.updatedAt) || Date.now(),
        source: String(identity.source || "imported"),
      };
    })
    .filter((identity) => identity.pubkey);

  if (!config.machine || typeof config.machine.nsec !== "string" || !/^[0-9a-f]{64}$/.test(config.machine.nsec)) {
    const machine = newIdentity("This desktop");
    config.machine = { nsec: machine.nsec, pubkey: machine.pubkey };
  } else {
    try {
      config.machine.pubkey = getPublicKey(config.machine.nsec);
    } catch {
      const machine = newIdentity("This desktop");
      config.machine = { nsec: machine.nsec, pubkey: machine.pubkey };
    }
  }

  if (config.identities.length === 0) {
    const identity = newIdentity(config.deviceName || "Primary");
    config.identities.push(identity);
    config.defaultIdentity = identity.pubkey;
  }
  if (!config.identities.some((identity) => identity.pubkey === config.defaultIdentity)) {
    config.defaultIdentity = config.identities[0].pubkey;
  }
  return config;
}

export function findIdentity(config, pubkey) {
  return config.identities.find((identity) => identity.pubkey === pubkey) || null;
}

export function defaultIdentity(config) {
  return findIdentity(config, config.defaultIdentity);
}

export function storePathExists(path) {
  return existsSync(path);
}

export function normalizeRelayUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return "";
    parsed.hash = "";
    let formatted = parsed.toString();
    if (formatted.endsWith("/") && parsed.pathname === "/") formatted = formatted.slice(0, -1);
    return formatted;
  } catch {
    return "";
  }
}

export function sanitizeNip65Relays(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Map();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const url = normalizeRelayUrl(item.url);
    if (!url) continue;
    const read = item.read !== false;
    const write = item.write !== false;
    if (!read && !write) continue;
    const prev = seen.get(url);
    seen.set(url, {
      url,
      read: prev ? (prev.read || read) : read,
      write: prev ? (prev.write || write) : write,
    });
    if (seen.size >= 32) break;
  }
  return Array.from(seen.values());
}

export function sanitizeNip65Map(input) {
  if (!input || typeof input !== "object") return {};
  const out = {};
  for (const [pubkey, entry] of Object.entries(input)) {
    if (!/^[0-9a-f]{64}$/.test(pubkey) || !entry || typeof entry !== "object") continue;
    out[pubkey] = {
      relays: sanitizeNip65Relays(entry.relays),
      updatedAt: Number(entry.updatedAt) || 0,
      eventId: typeof entry.eventId === "string" ? entry.eventId : "",
    };
  }
  return out;
}

export function nip65TagsFromRelays(relays) {
  return sanitizeNip65Relays(relays).map((entry) => {
    if (entry.read && entry.write) return ["r", entry.url];
    if (entry.write) return ["r", entry.url, "write"];
    return ["r", entry.url, "read"];
  });
}

export function parseNip65Event(event) {
  if (!event || event.kind !== 10002 || !Array.isArray(event.tags)) return [];
  const list = [];
  for (const tag of event.tags) {
    if (!Array.isArray(tag) || tag[0] !== "r" || !tag[1]) continue;
    const url = normalizeRelayUrl(tag[1]);
    if (!url) continue;
    const marker = String(tag[2] || "").trim().toLowerCase();
    if (marker === "write") list.push({ url, read: false, write: true });
    else if (marker === "read") list.push({ url, read: true, write: false });
    else if (!marker) list.push({ url, read: true, write: true });
  }
  return sanitizeNip65Relays(list);
}
