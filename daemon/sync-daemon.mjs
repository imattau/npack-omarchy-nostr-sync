#!/usr/bin/env node
// Omarchy Nostr Sync daemon.
//
// One process per logged-in desktop. It owns the relay (when this desktop is
// the host), the encrypted sync engine, LAN discovery, and the local control
// socket the bar widget talks to. It is spawned by the plugin's Service.qml
// and exits with the shell.

import net from "node:net";
import { execFile } from "node:child_process";
import { unlink, chmod, stat, rename, appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, basename, join } from "node:path";
import { networkInterfaces, hostname } from "node:os";

import {
  loadConfig,
  writeJson,
  paths as dataPaths,
  socketPath,
  normalizeDeviceName,
  findIdentity,
  publicIdentity,
  normalizeRelayUrl,
  sanitizeNip65Relays,
  nip65TagsFromRelays,
  parseNip65Event,
} from "./state.mjs";
import { decodeNsec, encodeNsec, encodeNpub, getPublicKey, finalizeEvent, verifyEvent } from "./nostr.mjs";
import { Relay } from "./relay.mjs";
import {
  BlossomStore,
  deriveBlossomUrl,
  encryptBlob,
  decryptBlob,
  uploadBlob,
  downloadBlob,
  mimeForPath,
  MAX_BLOB_BYTES,
} from "./blossom.mjs";
import { createWebSocketServer, connectWebSocket } from "./ws.mjs";
import { Discovery } from "./discovery.mjs";
import { LockWatcher, watchSleep } from "./autopush.mjs";
import { diffInventory } from "./inventory.mjs";
import { isMirrorUrl } from "./mirror.mjs";
import { isAuthorized } from "./pairing.mjs";
import { ClipboardWatcher, writeClipboard } from "./clipboard.mjs";
import { notifyWithActions, sendDesktopNotification } from "./notify.mjs";
import { SyncEngine } from "./engine.mjs";
import { captureLook, applyLook, applyBarLayoutPayload } from "./look.mjs";
import { Grasp } from "./grasp.mjs";
import { FolderSync } from "./foldersync.mjs";
import { folderRepoUrl } from "./folders.mjs";
import { NatManager } from "./nat.mjs";

const paths = dataPaths();
const SOCKET = process.env.OMARCHY_SYNC_SOCKET || socketPath();
const MAX_LOG = 256 * 1024;
const clients = new Set();

let config = null;
let engine = null;
let natManager = null;
let discovery = null;
let relay = null;
let blossom = null;
let grasp = null;
let folderSync = null;
let folderTimer = null;
let folderSyncTimer = null;
let relayHandle = null;
let control = null;
let shuttingDown = false;
let relayError = "";
let orphanTicks = 0;
let broadcastTimer = null;
let relayStartedAt = 0;
let applyModeTimer = null;
let lockWatcher = null;
let sleepWatcher = null;
const sessionNotified = new Map(); // device -> capturedAt already offered
const SESSION_FRESH_MS = 15 * 60 * 1000;
const deadRemotes = new Map(); // "host:port" -> expiresAtMs
const DEAD_REMOTE_TTL_MS = 20_000;
const recentActivity = [];
const MAX_RECENT_ACTIVITY = 12;

function recordActivity(type, title, detail = "") {
  recentActivity.unshift({
    type: String(type || "sync"),
    title: String(title || "").slice(0, 80),
    detail: String(detail || "").slice(0, 120),
    at: Date.now(),
  });
  if (recentActivity.length > MAX_RECENT_ACTIVITY) recentActivity.length = MAX_RECENT_ACTIVITY;
}

async function publishEventToRelay(url, signedEvent, timeoutMs = 4000) {
  let conn = null;
  try {
    conn = await connectWebSocket(url, { timeoutMs });
    return await new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve({ url, ok: true, note: "sent" });
      }, Math.min(timeoutMs, 1800));
      conn.on("message", (raw) => {
        try {
          const msg = JSON.parse(String(raw));
          if (Array.isArray(msg) && msg[0] === "OK" && msg[1] === signedEvent.id) {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({ url, ok: msg[2] === true, error: msg[2] === true ? "" : String(msg[3] || "rejected") });
          }
        } catch {
          // ignore malformed frame
        }
      });
      conn.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ url, ok: false, error: err.message });
      });
      conn.send(JSON.stringify(["EVENT", signedEvent]));
    });
  } catch (error) {
    return { url, ok: false, error: error.message };
  } finally {
    try {
      if (conn) conn.close();
    } catch {
      // ignore close error
    }
  }
}

const DEFAULT_NIP65_DISCOVERY_RELAYS = [
  "wss://purplepag.es",
  "wss://relay.damus.io",
  "wss://nos.lol",
];

async function fetchNip65FromRelay(url, pubkey, timeoutMs = 4000) {
  let conn = null;
  const subId = "nip65_" + Math.random().toString(36).slice(2, 10);
  try {
    conn = await connectWebSocket(url, { timeoutMs });
    return await new Promise((resolve) => {
      let best = null;
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(best);
      };
      const timer = setTimeout(done, Math.min(timeoutMs, 3500));
      conn.on("message", (raw) => {
        try {
          const msg = JSON.parse(String(raw));
          if (!Array.isArray(msg)) return;
          if (msg[0] === "EVENT" && msg[1] === subId && msg[2] && typeof msg[2] === "object") {
            const ev = msg[2];
            if (ev.kind === 10002 && ev.pubkey === pubkey && verifyEvent(ev)) {
              if (!best || (ev.created_at || 0) > (best.created_at || 0)) best = ev;
            }
          } else if (msg[0] === "EOSE" && msg[1] === subId) {
            done();
          }
        } catch {
          // ignore malformed frame
        }
      });
      conn.on("error", () => done());
      conn.send(JSON.stringify(["REQ", subId, { kinds: [10002], authors: [pubkey], limit: 1 }]));
    });
  } catch {
    return null;
  } finally {
    try {
      if (conn) conn.close();
    } catch {
      // ignore close error
    }
  }
}

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  process.stdout.write(line + "\n");
  appendFile(paths.log, line + "\n").catch(() => {});
}

async function trimLog() {
  try {
    const info = await stat(paths.log);
    if (info.size > MAX_LOG) await rename(paths.log, `${paths.log}.1`);
  } catch {
    // no log yet
  }
  await mkdir(dirname(paths.log), { recursive: true });
}

function saveConfig(next) {
  config = next;
  writeJson(paths.config, config).catch((error) => log(`config save failed: ${error.message}`));
}

function lanAddress() {
  const interfaces = networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      if (entry.family === "IPv4" && !entry.internal && entry.address && !entry.address.startsWith("169.254.")) {
        return entry.address;
      }
    }
  }
  return "127.0.0.1";
}

// --------------------------------------------------------------- folder sync

function graspBaseUrl() {
  if (relayHandle) return `http://${lanAddress()}:${relayHandle.port}`;
  const relayUrl = engine ? engine.relayUrl() : "";
  try {
    const parsed = new URL(relayUrl);
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return "";
    parsed.protocol = parsed.protocol === "wss:" ? "https:" : "http:";
    parsed.pathname = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return "";
  }
}

function graspAllowedPubkeys() {
  // The same trust domain as the relay: this machine and paired desktops,
  // plus the group identity while relay enforcement is off. A revoked desktop
  // is removed from pairing.devices, so it loses git access with its relay
  // access.
  const set = new Set();
  if (config.machine?.pubkey) set.add(config.machine.pubkey);
  for (const id of Object.keys(config.pairing?.devices || {})) set.add(id);
  if (config.pairing?.enforce !== true) {
    if (config.defaultIdentity) set.add(config.defaultIdentity);
    for (const identity of config.identities || []) if (identity?.pubkey) set.add(identity.pubkey);
  }
  return set;
}

function lookupGraspFolder(owner, identifier) {
  return (config.folders || []).find((folder) => folder && !folder.deleted
    && folder.repo && folder.repo.npub === owner && folder.repo.identifier === identifier) || null;
}

async function ensureGraspRepo(folder) {
  if (!grasp || !relayHandle || !folder?.repo?.npub || !folder.repo.identifier) return false;
  if (!lookupGraspFolder(folder.repo.npub, folder.repo.identifier)) return false;
  await grasp.ensureRepo(folder.repo.npub, folder.repo.identifier);
  return true;
}

function graspSecret() {
  const identity = findIdentity(config, config.defaultIdentity);
  return identity && typeof identity.nsec === "string" ? identity.nsec : "";
}

function folderRelayUrl() {
  const base = graspBaseUrl();
  return base ? base.replace(/^http/i, "ws") : "";
}

async function announceFolder(folder) {
  if (!folder || folder.deleted || !relayHandle || !engine) return;
  const secret = graspSecret();
  if (!secret || !folder.repo?.npub || !folder.repo?.identifier) return;
  const base = graspBaseUrl();
  const clone = folderRepoUrl(base, folder.repo.npub, folder.repo.identifier);
  const relayUrl = folderRelayUrl();
  if (!clone || !relayUrl) return;
  const event = finalizeEvent({
    kind: 30617,
    created_at: Math.floor(Date.now() / 1000),
    tags: [
      ["d", folder.repo.identifier],
      ["name", String(folder.name || "Folder").slice(0, 80)],
      ["description", "Folder synced by Omarchy Nostr Sync"],
      ["clone", clone],
      ["relays", relayUrl],
      ["maintainers", folder.repo.owner],
      ["owner", folder.repo.npub],
      ["private", "true"],
      ["t", "nostr-sync"],
    ],
    content: "",
  }, secret);
  engine.publishRaw(event);
  await grasp.observeEvent(event).catch((error) => log(`grasp announcement: ${error.message}`));
}

async function publishFolderState(folder) {
  if (!folder || folder.deleted || !relayHandle || !engine || !folder.repo?.npub || !folder.repo?.identifier) return;
  const secret = graspSecret();
  if (!secret) return;
  const dir = join(paths.grasp, folder.repo.npub, `${folder.repo.identifier}.git`);
  const refs = await new Promise((resolve) => {
    execFile("git", ["--git-dir", dir, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"], { timeout: 10000 }, (error, stdout) => {
      resolve(error ? "" : String(stdout || ""));
    });
  });
  const tags = [["d", folder.repo.identifier]];
  for (const line of refs.split(/\r?\n/)) {
    const [ref, commit] = line.trim().split(/\s+/);
    if (ref && /^refs\/(heads|tags)\//.test(ref) && /^[0-9a-f]{40,64}$/.test(commit || "")) tags.push([ref, commit]);
  }
  const head = await new Promise((resolve) => {
    execFile("git", ["--git-dir", dir, "symbolic-ref", "-q", "HEAD"], { timeout: 5000 }, (error, stdout) => {
      resolve(error ? "" : String(stdout || "").trim());
    });
  });
  if (head) tags.push(["HEAD", `ref: ${head}`]);
  tags.push(["owner", folder.repo.npub]);
  const event = finalizeEvent({
    kind: 30618,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: "",
  }, secret);
  engine.publishRaw(event);
  await grasp.observeEvent(event).catch(() => {});
}

const folderStateTimers = new Map();

/** Debounce: a push and its follow-up state read must not race each other. */
function scheduleFolderState(folder) {
  if (!folder || folder.deleted) return;
  const key = folder.id;
  if (folderStateTimers.has(key)) clearTimeout(folderStateTimers.get(key));
  const timer = setTimeout(() => {
    folderStateTimers.delete(key);
    publishFolderState(folder).catch((error) => log(`folder state: ${error.message}`));
  }, 250);
  timer.unref?.();
  folderStateTimers.set(key, timer);
}

function scheduleFolderSync(folderId = "") {
  if (!folderSync) return;
  if (folderSyncTimer) clearTimeout(folderSyncTimer);
  folderSyncTimer = setTimeout(() => {
    folderSyncTimer = null;
    const online = !!relayHandle || (engine && engine.connected);
    if (!online) return;
    const folders = (config.folders || []).filter((folder) => folder && !folder.deleted);
    if (folderId) {
      const folder = folders.find((item) => item.id === folderId);
      if (folder && folder.auto !== false) folderSync.syncFolder(folder, { auto: true }).catch((error) => log(`folder sync: ${error.message}`));
      return;
    }
    folderSync.syncAll({ auto: true }).catch((error) => log(`folder sync: ${error.message}`));
  }, 1200);
  folderSyncTimer.unref?.();
}

function handleHttp(request, response) {
  if (grasp && relayHandle && grasp.accepts(request)) {
    return grasp.handleRequest(request, response).then((handled) => {
      if (!handled) return blossom.handleRequest(request, response);
      return true;
    });
  }
  return blossom.handleRequest(request, response);
}

/** Folder commands use `folderId`; `id` is the request envelope's sequence. */
function folderArg(command) {
  return String(command?.folderId || (typeof command?.id === "string" ? command.id : "") || "");
}

function broadcastStatus() {
  if (broadcastTimer) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    if (!engine) return;
    const data = statusSnapshot();
    for (const socket of clients) send(socket, { event: "status", ok: true, data });
  }, 250);
  broadcastTimer.unref?.();
}

function serviceName() {
  // Avahi refuses a duplicate service name instead of renaming, so the name
  // carries the identity and this daemon instance. The human-readable device
  // name travels in TXT and is what the panel shows.
  const device = String(config.deviceName || "Omarchy").slice(0, 32);
  const suffix = String(config.defaultIdentity || "").slice(0, 6);
  const instance = discovery ? discovery.instanceId.slice(0, 4) : "";
  return `Omarchy Sync ${device} ${suffix} ${instance}`.trim();
}

function statusSnapshot() {
  const snapshot = engine.snapshot();
  if (relayHandle) {
    snapshot.relay.lanUrl = `ws://${lanAddress()}:${config.relay.port}`;
    snapshot.relay.role = "host";
    snapshot.relay.hosting = true;
    snapshot.relay.clients = relay ? relay.stats().connections : 0;
  } else if (config.relay.mode === "join" || config.relay.mode === "auto") {
    snapshot.relay.role = snapshot.relay.connected ? "join" : "idle";
    snapshot.relay.clients = snapshot.relay.connected ? 1 : 0;
  } else {
    snapshot.relay.role = "off";
    snapshot.relay.hosting = false;
    snapshot.relay.clients = 0;
  }
  snapshot.relay.error = relayError || snapshot.relay.error;
  const blossomStats = blossom ? blossom.stats() : { enabled: config.sync.blossom === true, count: 0, bytes: 0, maxBytes: 0 };
  snapshot.blossom = {
    ...blossomStats,
    serving: !!(relayHandle && blossom && blossom.enabled),
    url: relayHandle && blossom && blossom.enabled
      ? `http://${lanAddress()}:${config.relay.port}`
      : (blossomStats.enabled ? deriveBlossomUrl(snapshot.relay.url) : ""),
  };
  snapshot.notify = { ...(config.notify || {}) };
  snapshot.drops = (config.drop?.history || []).map((item) => ({
    id: item.id,
    kind: item.kind,
    name: item.name,
    mime: item.mime,
    size: item.size,
    sender: item.sender,
    createdAt: item.createdAt,
    preview: typeof item.text === "string" ? item.text.slice(0, 120) : "",
    hasBlob: !!item.blob,
  }));
  snapshot.sessions = engine ? engine.listSessions() : [];
  const invAll = Object.values(config.inventory?.devices || {});
  snapshot.inventories = invAll.map((i) => ({
    device: engine.labelOf(i, invAll), local: engine.isSelf(i), capturedAt: i.capturedAt,
    packages: i.packages.native.length + i.packages.aur.length, webapps: i.webapps.length, themes: i.themes.length,
  }));
  snapshot.conflicts = Object.entries(config.dotfiles?.conflicts || {}).map(([cid, c]) => ({ id: cid, from: c.from, hasProposal: !!c.proposal }));
  snapshot.conflictAi = config.conflicts?.ai || "off";
  snapshot.conflictAiCommits = config.conflicts?.aiCommits === true;
  snapshot.conflictAgent = config.conflicts?.agent || "default";
  snapshot.clipboard = config.clipboard;
  snapshot.pairing = engine ? engine.pairInfo() : null;
  snapshot.mirrors = engine ? engine.mirrorStatus() : [];
  snapshot.storeConflicts = Object.keys(config.storeConflicts || {});
  {
    const mine = config.inventory?.devices?.[config.machine.pubkey];
    snapshot.parity = mine
      ? invAll.filter((i) => !engine.isSelf(i)).map((i) => {
          const d = diffInventory(mine, i, config.profile.exclude);
          return { device: engine.labelOf(i, invAll), packages: d.packages.native.length + d.packages.aur.length, webapps: d.webapps.length, themes: d.themes.length };
        })
      : [];
  }
  snapshot.sessionSettings = { autoPush: config.session?.autoPush === true, notify: config.notify?.sessions !== false };
  snapshot.handoffs = (config.handoff?.history || []).map((item) => ({
    id: item.id,
    repoName: item.repoName,
    branch: item.branch,
    head: item.head,
    note: item.note,
    sender: item.sender,
    createdAt: item.createdAt,
    untrackedCount: item.untrackedCount || 0,
    patchBytes: item.patchBytes || 0,
  }));
  snapshot.dotfiles = {
    hyprBindings: config.dotfiles?.hyprBindings !== false,
    terminals: config.dotfiles?.terminals !== false,
    promptAndEditor: config.dotfiles?.promptAndEditor !== false,
    lastAppliedAt: config.dotfiles?.lastAppliedAt || 0,
  };
  snapshot.nip65 = config.nip65 || {};
  snapshot.folders = folderSync ? folderSync.snapshot() : [];
  snapshot.knownDevices = folderSync ? folderSync.knownDevices() : [];
  snapshot.foldersGrasp = folderSync
    ? {
        ...folderSync.graspInfo(),
        hosting: !!relayHandle,
        port: relayHandle ? relayHandle.port : config.relay.port,
        allowed: graspAllowedPubkeys().size,
      }
    : null;
  snapshot.recentActivity = recentActivity.slice(0, 8);
  return snapshot;
}

// ------------------------------------------------------------------ relay

function refreshServiceAdvertisement() {
  if (!relayHandle) return;
  discovery.publish(serviceName(), config.relay.port, config.defaultIdentity, config.deviceName, relayStartedAt);
}

function compareRelays(a, b) {
  const aStarted = Number(a.startedAt) || 0;
  const bStarted = Number(b.startedAt) || 0;
  if (aStarted !== bStarted) return aStarted - bStarted;
  const aName = String(a.device || a.name || "").toLowerCase();
  const bName = String(b.device || b.name || "").toLowerCase();
  if (aName !== bName) return aName < bName ? -1 : 1;
  return String(a.instance || "").localeCompare(String(b.instance || ""));
}

function matchingRelays() {
  if (!discovery) return [];
  const own = discovery.instanceId;
  const now = Date.now();
  for (const [key, expiresAt] of deadRemotes) {
    if (expiresAt <= now) deadRemotes.delete(key);
  }
  return discovery.results
    .filter((entry) => {
      if (!entry || entry.pubkey !== config.defaultIdentity || entry.instance === own) return false;
      const expiresAt = deadRemotes.get(`${entry.address}:${entry.port}`);
      return !expiresAt || expiresAt <= now;
    })
    .sort(compareRelays);
}

/**
 * Auto mode: join the best relay advertising this sync identity when one is
 * known. A desktop that is already hosting only yields to an older relay
 * (earlier start, then device name), so two desktops that start together
 * converge on one host instead of both joining or both hosting.
 */
function chooseAutoRemote() {
  const candidates = matchingRelays();
  if (candidates.length === 0) return null;
  if (!relayHandle) return candidates[0];
  const self = { startedAt: relayStartedAt || Number.MAX_SAFE_INTEGER, device: config.deviceName, instance: discovery.instanceId };
  return candidates.find((entry) => compareRelays(entry, self) < 0) || null;
}

async function startRelay() {
  if (relayHandle) return;
  relayError = "";
  try {
    relayHandle = await createWebSocketServer({
      port: config.relay.port,
      host: "0.0.0.0",
      onConnection: (connection) => relay.attach(connection),
      onRequest: (request, response) => handleHttp(request, response),
    });
    relayStartedAt = Date.now();
    log(`relay listening on 0.0.0.0:${relayHandle.port}`);
  } catch (error) {
    relayError = `relay could not listen on :${config.relay.port}: ${error.message}`;
    log(relayError);
    relayHandle = null;
    return;
  }
  discovery.publish(serviceName(), config.relay.port, config.defaultIdentity, config.deviceName, relayStartedAt);
  // A port or role change can leave an announcement pointing at an old clone
  // URL, and a bare repository may be missing after a state reset. Repair both
  // when this desktop starts hosting.
  for (const folder of config.folders || []) {
    if (!folder || folder.deleted) continue;
    ensureGraspRepo(folder)
      .then(() => scheduleFolderState(folder))
      .catch((error) => log(`grasp repo: ${error.message}`));
    announceFolder(folder).catch((error) => log(`folder announcement: ${error.message}`));
  }
}

async function stopRelay() {
  discovery.stopPublish();
  relayStartedAt = 0;
  if (relayHandle) {
    const handle = relayHandle;
    relayHandle = null;
    try {
      await handle.close();
    } catch (error) {
      log(`relay stop: ${error.message}`);
    }
  }
}

async function applyRelayMode() {
  const mode = config.relay.mode;
  const isRemote = config.relay.networkMode === "remote";

  if (mode === "off") {
    await stopRelay();
    discovery.stopBrowsing();
    if (natManager) await natManager.stop();
    relayError = "";
    engine.setAutoRole("", false);
    engine.stop();
    engine.changed();
    return;
  }

  if (isRemote) {
    await stopRelay();
    discovery.stopBrowsing();
    discovery.stopPublish();
    if (natManager) await natManager.stop();
    relayError = "";
    engine.setAutoRole("", false);
    if (!engine.running) engine.start();
    else engine.syncPublicRelays();
    engine.changed();
    return;
  }

  if (natManager) {
    natManager.configure({
      port: config.relay.port,
      publicEndpoint: config.relay.publicEndpoint,
      ...(config.relay.stunServers?.length ? { stunServers: config.relay.stunServers } : {}),
      ...(config.relay.ipEchoUrls?.length ? { ipEchoUrls: config.relay.ipEchoUrls } : {}),
    });
    if (config.relay.allowRemoteAccess) natManager.start();
    else await natManager.stop();
  }

  if (mode === "host") {
    discovery.stopBrowsing();
    if (relayHandle && relayHandle.port !== config.relay.port) await stopRelay();
    await startRelay();
    engine.setAutoRole("", false);
    if (!engine.running) engine.start();
    engine.changed();
    return;
  }

  if (mode === "join") {
    await stopRelay();
    relayError = "";
    discovery.startBrowsing();
    engine.setAutoRole("", false);
    if (!engine.running) engine.start();
    engine.changed();
    return;
  }

  // auto: host unless a relay with the same identity wins, once auto-connect
  // has been turned on. With it off, auto behaves exactly like host, so the
  // default remains "no joining without an explicit opt-in".
  if (config.relay.autoConnect !== true) {
    // Still browse, so the panel can list relays for a manual join and the
    // results are ready the moment auto-connect is switched on.
    discovery.startBrowsing();
    if (relayHandle && relayHandle.port !== config.relay.port) await stopRelay();
    await startRelay();
    engine.setAutoRole("", true);
    if (!engine.running) engine.start();
    engine.changed();
    return;
  }

  discovery.startBrowsing();
  const remote = chooseAutoRemote();
  if (remote) {
    if (relayHandle) await stopRelay();
    relayError = "";
    engine.setAutoRole(`ws://${remote.address}:${remote.port}`, false);
  } else if (config.relay.offLanFallback && config.relay.remoteUrl) {
    const expiresAt = deadRemotes.get(config.relay.remoteUrl);
    if (!expiresAt || expiresAt <= Date.now()) {
      if (relayHandle) await stopRelay();
      relayError = "";
      engine.setAutoRole(config.relay.remoteUrl, false);
    } else {
      if (relayHandle && relayHandle.port !== config.relay.port) await stopRelay();
      await startRelay();
      engine.setAutoRole("", true);
    }
  } else {
    if (relayHandle && relayHandle.port !== config.relay.port) await stopRelay();
    await startRelay();
    engine.setAutoRole("", true);
  }
  if (!engine.running) engine.start();
  engine.changed();
}

function scheduleApplyRelayMode(delay = 350) {
  if (applyModeTimer) clearTimeout(applyModeTimer);
  applyModeTimer = setTimeout(() => {
    applyModeTimer = null;
    applyRelayMode().catch((error) => log(`relay mode: ${error.message}`));
  }, delay);
  applyModeTimer.unref?.();
}

// ----------------------------------------------------------------- control

function send(socket, object) {
  if (!socket.destroyed) socket.write(JSON.stringify(object) + "\n");
}

async function handleCommand(command) {
  const id = command && command.id !== undefined ? command.id : null;
  const cmd = String(command && command.cmd ? command.cmd : "");
  try {
    switch (cmd) {
      case "status":
        return { id, ok: true, data: statusSnapshot() };
      case "invite": {
        const invite = await engine.invite();
        if (invite.ok && relayHandle) invite.relayUrl = `ws://${lanAddress()}:${config.relay.port}`;
        return { id, ...invite };
      }
      case "identity.generate": {
        const result = engine.generateIdentity({ label: String(command.label || "").slice(0, 60) });
        return { id, ...result };
      }
      case "identity.import": {
        let nsec;
        try {
          nsec = decodeNsec(command.nsec);
        } catch {
          return { id, ok: false, error: "That is not a valid nsec." };
        }
        const result = engine.addIdentity({ nsec, label: command.label, makeDefault: command.makeDefault === true });
        if (result.ok && command.makeDefault === true) refreshServiceAdvertisement();
        return { id, ...result };
      }
      case "identity.delete":
        return { id, ...engine.deleteIdentity(String(command.pubkey || "")) };
      case "identity.rename":
        return { id, ...engine.renameIdentity(String(command.pubkey || ""), String(command.label || "")) };
      case "identity.default": {
        const result = engine.setDefaultIdentity(String(command.pubkey || ""));
        if (result.ok && result.changed) refreshServiceAdvertisement();
        return { id, ...result };
      }
      case "identity.reveal": {
        const identity = findIdentity(config, String(command.pubkey || ""));
        if (!identity) return { id, ok: false, error: "Unknown identity." };
        return { id, ok: true, data: { nsec: encodeNsec(identity.nsec), npub: encodeNpub(identity.pubkey), label: identity.label } };
      }
      case "relay.set": {
        deadRemotes.clear();
        const result = engine.setRelay({
          mode: command.mode,
          networkMode: command.networkMode,
          url: command.url,
          port: command.port,
          autoDiscover: command.autoDiscover,
          autoConnect: command.autoConnect,
          remoteUrl: command.remoteUrl,
          remoteBlossomUrl: command.remoteBlossomUrl,
          offLanFallback: command.offLanFallback,
          allowRemoteAccess: command.allowRemoteAccess,
          publicRelays: command.publicRelays,
          publicEndpoint: command.publicEndpoint,
          useGiftWrapOnPublic: command.useGiftWrapOnPublic,
          stunServers: command.stunServers,
          ipEchoUrls: command.ipEchoUrls,
        });
        if (result.restartRelay) await applyRelayMode();
        return { id, ...result, data: statusSnapshot() };
      }
      case "relay.nat.refresh": {
        if (!natManager) return { id, ok: false, error: "NAT manager unavailable." };
        natManager.configure({
          port: config.relay.port,
          publicEndpoint: config.relay.publicEndpoint,
          ...(config.relay.stunServers?.length ? { stunServers: config.relay.stunServers } : {}),
          ...(config.relay.ipEchoUrls?.length ? { ipEchoUrls: config.relay.ipEchoUrls } : {}),
        });
        const nat = await natManager.refresh();
        engine.setNatStatus(nat);
        broadcastStatus();
        return { id, ok: true, data: { nat } };
      }
      case "relay.public": {
        const url = String(command.url || "").trim().replace(/\/+$/, "");
        if (command.action === "add" || command.action === "remove") {
          if (!isMirrorUrl(url)) return { id, ok: false, error: "Use a ws:// or wss:// relay URL." };
          const set = new Set(config.relay.publicRelays || []);
          if (command.action === "add") {
            if (set.size >= 8) return { id, ok: false, error: "At most 8 public relays." };
            set.add(url);
          } else {
            set.delete(url);
          }
          config.relay.publicRelays = [...set];
          saveConfig(config);
          engine.syncPublicRelays();
          broadcastStatus();
        }
        return { id, ok: true, data: { publicRelays: engine.publicRelayStatus() } };
      }
      case "relay.discover": {
        deadRemotes.clear();
        const results = await discovery.browseOnce();
        if (config.relay.mode === "auto") scheduleApplyRelayMode();
        else engine.refreshDiscovery();
        return { id, ok: true, data: { discovered: results } };
      }
      case "sync.set": {
        const result = engine.setSyncOption(String(command.key || ""), command.value === true);
        return { id, ...result };
      }
      case "sync.now": {
        if (!engine.connected) {
          engine.restart();
        } else {
          engine.remote.clear();
          engine.subscribe();
          engine.pollAgents();
          engine.pollAiConfigs();
          engine.pollLook();
        }
        recordActivity("sync", "Relays synced", "NIP-44 state refreshed");
        scheduleFolderSync();
        return { id, ok: true };
      }
      case "join": {
        let nsec;
        try {
          nsec = decodeNsec(command.nsec);
        } catch {
          return { id, ok: false, error: "That is not a valid nsec." };
        }
        const result = await engine.join({ nsec, url: command.url, label: command.label });
        if (result.ok) await applyRelayMode();
        return { id, ...result, data: result.ok ? statusSnapshot() : undefined };
      }
      case "look.push": {
        const result = await engine.pushLook();
        return { id, ...result };
      }
      case "look.apply": {
        const result = await engine.applyLookNow();
        return { id, ...result };
      }
      case "look.preview": {
        const look = await captureLook();
        return { id, ok: true, data: look };
      }
      case "bar.apply": {
        const layout = engine.pendingBarLayout || (config.look.lastPublished && config.look.lastPublished.barLayout);
        if (!layout) return { id, ok: false, error: "No bar layout has been synced." };
        const result = await applyBarLayoutPayload(layout);
        if (result.ok) {
          engine.pendingBarLayout = null;
          config.look.pendingBarLayout = null;
          saveConfig(config);
        }
        return { id, ...result };
      }
      case "store.set":
        return { id, ...engine.setStore(command.ns, command.key, command.value) };
      case "store.delete":
        return { id, ...engine.deleteStore(command.ns, command.key) };
      case "store.get": {
        const key = `${String(command.ns || "default")}/${String(command.key || "")}`;
        const entry = config.store[key];
        return entry ? { id, ok: true, data: { key, value: entry.value, updatedAt: entry.updatedAt } }
          : { id, ok: false, error: "No such key." };
      }
      case "store.list": {
        const entries = Object.entries(config.store)
          .map(([key, entry]) => ({ key, value: entry.value, updatedAt: entry.updatedAt }))
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, 200);
        return { id, ok: true, data: { entries } };
      }
      case "device.setName": {
        config.deviceName = normalizeDeviceName(command.name);
        saveConfig(config);
        refreshServiceAdvertisement();
        return { id, ok: true };
      }
      case "blossom.status":
        return { id, ok: true, data: statusSnapshot().blossom };
      case "blossom.clear": {
        if (blossom) await blossom.clear();
        broadcastStatus();
        return { id, ok: true, data: statusSnapshot().blossom };
      }
      case "blob.list": {
        const entries = blossom
          ? [...blossom.entries.values()].map((e) => ({
            sha256: e.sha256,
            size: e.size,
            type: e.type,
            uploaded: e.uploaded,
            pinned: blossom.pinned.has(e.sha256),
          }))
          : [];
        return { id, ok: true, data: { entries } };
      }
      case "blob.put": {
        if (!blossom || !config.sync.blossom) return { id, ok: false, error: "Blossom is disabled." };
        const filePath = String(command.path || "").trim();
        if (!filePath) return { id, ok: false, error: "File path is required." };
        const raw = await readFile(filePath);
        if (raw.length > MAX_BLOB_BYTES) return { id, ok: false, error: "File exceeds 64 MiB Blossom limit." };
        const enc = encryptBlob(raw);
        const mime = String(command.mime || mimeForPath(filePath, "application/octet-stream"));
        await blossom.putBuffer(enc.ciphertext, {
          type: "application/octet-stream",
          pubkey: config.defaultIdentity,
        });
        const space = engine.space();
        const baseUrl = engine.blossomBaseUrl();
        const isRemoteHost = !engine.autoHosting && config.relay.mode !== "host" && baseUrl;
        if (isRemoteHost && space && space.nsec) {
          await uploadBlob({
            baseUrl,
            buffer: enc.ciphertext,
            mime: "application/octet-stream",
            secret: space.nsec,
          }).catch((error) => log(`blob.put remote upload skipped: ${error.message}`));
        }
        broadcastStatus();
        return {
          id,
          ok: true,
          data: {
            sha256: enc.ciphertextSha256,
            plaintextSha256: enc.plaintextSha256,
            key: enc.keyHex,
            iv: enc.ivHex,
            tag: enc.tagHex,
            size: enc.size,
            mime,
          },
        };
      }
      case "blob.get": {
        if (!blossom) return { id, ok: false, error: "Blossom store is unavailable." };
        const sha256 = String(command.sha256 || "").trim().toLowerCase();
        const outPath = String(command.outPath || "").trim();
        if (!/^[0-9a-f]{64}$/.test(sha256)) return { id, ok: false, error: "Valid sha256 is required." };
        if (!outPath) return { id, ok: false, error: "Output path is required." };
        let data = await blossom.getBuffer(sha256);
        if (!data) {
          const space = engine.space();
          const baseUrl = engine.blossomBaseUrl();
          if (!baseUrl || !space || !space.nsec) return { id, ok: false, error: "Blob not found locally and no remote Blossom host is connected." };
          data = await downloadBlob({ baseUrl, sha256, secret: space.nsec });
          await blossom.putBuffer(data, { type: "application/octet-stream", pubkey: space.pubkey });
        }
        if (command.key && command.iv && command.tag) {
          data = decryptBlob(data, {
            keyHex: String(command.key),
            ivHex: String(command.iv),
            tagHex: String(command.tag),
          });
        }
        await mkdir(dirname(outPath), { recursive: true });
        await writeFile(outPath, data, { mode: 0o600 });
        return { id, ok: true, data: { sha256, outPath, size: data.length } };
      }
      case "snapshot.list": {
        const items = await engine.listSnapshots(String(command.category || ""));
        return { id, ok: true, data: { snapshots: items } };
      }
      case "snapshot.restore": {
        const result = await engine.restoreSnapshot(String(command.category || ""), String(command.snapshotId || ""));
        return { id, ...result };
      }
      case "notify.set": {
        return { id, ...engine.setNotifyOption(String(command.key || ""), command.value === true) };
      }
      case "drop.list": {
        return { id, ok: true, data: { drops: statusSnapshot().drops } };
      }
      case "drop.clip": {
        const result = await engine.sendDropClipboard();
        return { id, ...result };
      }
      case "drop.file": {
        const filePath = String(command.path || "").trim();
        if (!filePath) return { id, ok: false, error: "File path is required." };
        const result = await engine.sendDropFile(filePath);
        return { id, ...result };
      }
      case "drop.screenshot": {
        const result = await engine.sendDropLatestScreenshot();
        return { id, ...result };
      }
      case "drop.pull": {
        const result = await engine.pullDrop(String(command.dropId || ""), {
          copy: command.copy === true,
          outDir: String(command.outDir || ""),
        });
        return { id, ...result };
      }
      case "drop.clear": {
        return { id, ...engine.clearDrops() };
      }
      case "dotfiles.apply": {
        const result = await engine.applyDotfilesNow();
        return { id, ...result };
      }
      case "dotfiles.setGroup": {
        const group = String(command.group || "");
        if (!["hyprBindings", "terminals", "promptAndEditor"].includes(group)) {
          return { id, ok: false, error: "Unknown dotfiles group." };
        }
        config.dotfiles[group] = command.value === true;
        saveConfig(config);
        if (config.sync.dotfiles && config.dotfiles[group]) engine.pollDotfiles();
        broadcastStatus();
        return { id, ok: true };
      }
      case "session.push": {
        const result = await engine.pushSession(String(command.note || ""));
        return { id, ...result };
      }
      case "clipboard.get": return { id, ok: true, data: config.clipboard };
      case "clipboard.set": {
        if (typeof command.send === "boolean") config.clipboard.send = command.send;
        if (typeof command.receive === "boolean") config.clipboard.receive = command.receive;
        config.sync.clipboard = config.clipboard.send;
        saveConfig(config);
        applyClipboard();
        broadcastStatus();
        return { id, ok: true, data: config.clipboard };
      }
      case "pair.info": return { id, ok: true, data: engine.pairInfo() };
      case "pair.add": return { id, ...engine.pairAdd(String(command.npub || ""), String(command.name || "")) };
      case "pair.revoke": return { id, ...engine.pairRevoke(String(command.npub || "")) };
      case "pair.join": {
        try {
          return { id, ...(await engine.pairJoin(String(command.url || ""), String(command.host || ""))) };
        } catch (error) {
          return { id, ok: false, error: String(error.message || error) };
        }
      }
      case "pair.rotate": {
        const res = engine.pairRotate();
        if (res.ok && relay) relay.requireAuth = true;
        broadcastStatus();
        return { id, ...res };
      }
      case "pair.enforce": {
        const on = command.on === true;
        config.pairing.enforce = on;
        if (on) config.pairing.useMachineAuth = true;
        saveConfig(config);
        if (relay) relay.requireAuth = on || config.relay.requireAuth === true;
        broadcastStatus();
        return { id, ok: true, enforce: on, note: "Restart the daemon so existing connections re-authenticate." };
      }
      case "activity.list": {
        return { id, ok: true, data: { activity: config.activity.map((a, i) => ({ index: i, ...a })) } };
      }
      case "activity.undo": {
        return { id, ...(await engine.undoActivity(Number(command.index) || 0)) };
      }
      case "relay.mirrors": {
        const url = String(command.url || "").trim().replace(/\/+$/, "");
        if (command.action === "add" || command.action === "remove") {
          if (!isMirrorUrl(url)) return { id, ok: false, error: "Use a ws:// or wss:// relay URL." };
          const set = new Set(config.relay.mirrors);
          if (command.action === "add") { if (set.size >= 5) return { id, ok: false, error: "At most 5 extra relays." }; set.add(url); } else set.delete(url);
          config.relay.mirrors = [...set];
          saveConfig(config);
          engine.syncMirrors();
          broadcastStatus();
        }
        return { id, ok: true, data: { mirrors: engine.mirrorStatus() } };
      }
      case "store.conflicts": {
        const list = Object.entries(config.storeConflicts).map(([k, c]) => ({ key: k, winner: c.winner, local: c.local, remote: c.remote, at: c.at }));
        return { id, ok: true, data: { conflicts: list } };
      }
      case "store.resolve": {
        return { id, ...engine.resolveStoreConflict(String(command.target || ""), String(command.choice || "")) };
      }
      case "inventory.push": {
        return { id, ...(await engine.pushInventory()) };
      }
      case "inventory.list": {
        const invList = Object.values(config.inventory.devices);
        const list = invList.map((i) => ({
          device: engine.labelOf(i, invList), local: engine.isSelf(i), capturedAt: i.capturedAt,
          packages: i.packages.native.length, aur: i.packages.aur.length, webapps: i.webapps.length, themes: i.themes.length,
        }));
        return { id, ok: true, data: { inventories: list } };
      }
      case "inventory.diff": {
        return { id, ...(await engine.inventoryDiff(String(command.device || ""))) };
      }
      case "inventory.install": {
        const only = Array.isArray(command.only) ? command.only.map(String) : [];
        return { id, ...(await engine.installMissing(String(command.device || ""), { confirm: command.confirm === true, only })) };
      }
      case "profile.get": {
        return { id, ok: true, data: { tags: config.profile.tags, exclude: config.profile.exclude } };
      }
      case "profile.set": {
        const kind = String(command.kind || "");
        const value = String(command.value || "").trim();
        const add = command.add !== false;
        const clean = (list) => (add ? [...new Set([...list, value])] : list.filter((x) => x !== value));
        if (kind === "tag") {
          if (!/^[a-z0-9_-]{1,24}$/i.test(value)) return { id, ok: false, error: "Tags are letters, digits, - and _." };
          config.profile.tags = clean(config.profile.tags).map((t) => t.toLowerCase());
        } else if (["packages", "webapps", "themes"].includes(kind)) {
          if (!value || value.length > 100 || (kind === "packages" && !/^[a-zA-Z0-9@._+*?-]+$/.test(value))) return { id, ok: false, error: "Invalid exclusion." };
          config.profile.exclude[kind] = clean(config.profile.exclude[kind]);
        } else if (kind === "system") {
          config.profile.exclude.includeSystem = command.add === true;
        } else {
          return { id, ok: false, error: "kind must be tag, packages, webapps, themes or system." };
        }
        saveConfig(config);
        broadcastStatus();
        return { id, ok: true, data: { tags: config.profile.tags, exclude: config.profile.exclude } };
      }
      case "dotfiles.conflicts": {
        const list = Object.entries(config.dotfiles.conflicts).map(([cid, c]) => ({ id: cid, from: c.from, at: c.at, proposal: c.proposal ? { agent: c.proposal.agent, at: c.proposal.at } : null }));
        return { id, ok: true, data: { conflicts: list, ai: config.conflicts.ai, agent: config.conflicts.agent } };
      }
      case "dotfiles.resolve": {
        return { id, ...(await engine.resolveDotfileConflict(String(command.target || ""), String(command.choice || ""))) };
      }
      case "dotfiles.accept": {
        return { id, ...(await engine.acceptAiProposal(String(command.target || ""))) };
      }
      case "dotfiles.diff": {
        return { id, ...(await engine.dotfileDiff(String(command.target || ""))) };
      }
      case "dotfiles.history": {
        const target = String(command.target || "");
        const entries = engine.history ? await engine.history.log(`dotfile-${target}`, 20) : [];
        return { id, ok: true, data: { id: target, history: entries } };
      }
      case "dotfiles.ai": {
        if (command.mode !== undefined) {
          if (!["off", "ask", "auto"].includes(command.mode)) return { id, ok: false, error: "Mode must be off, ask or auto." };
          config.conflicts.ai = command.mode;
        }
        if (command.agent !== undefined) {
          if (!["default", "claude", "codex", "opencode"].includes(command.agent)) return { id, ok: false, error: "Agent must be default, claude, codex or opencode." };
          config.conflicts.agent = command.agent;
        }
        if (command.aiCommits !== undefined) {
          config.conflicts.aiCommits = command.aiCommits === true;
        }
        saveConfig(config);
        broadcastStatus();
        return { id, ok: true, data: { ai: config.conflicts.ai, aiCommits: config.conflicts.aiCommits === true, agent: config.conflicts.agent } };
      }
      case "session.auto": {
        if (command.enabled !== undefined) config.session.autoPush = command.enabled === true;
        if (command.notify !== undefined) config.notify.sessions = command.notify === true;
        saveConfig(config);
        applySessionAutomation();
        applySessionPeriodic();
        broadcastStatus();
        return { id, ok: true, data: { autoPush: config.session.autoPush, notify: config.notify.sessions !== false } };
      }
      case "folder.list":
        return { id, ok: true, data: { folders: folderSync ? folderSync.snapshot() : [], grasp: statusSnapshot().foldersGrasp } };
      case "folder.add": {
        if (!folderSync) return { id, ok: false, error: "Folder sync is not ready." };        const result = engine.addFolder({ path: String(command.path || ""), name: String(command.name || "") });
        if (result.ok) {
          await ensureGraspRepo(result.folder).catch((error) => log(`grasp repo: ${error.message}`));
          scheduleFolderSync(result.folder.id);
          broadcastStatus();
        }
        return { id, ...result };
      }
      case "folder.update": {
        if (!folderSync) return { id, ok: false, error: "Folder sync is not ready." };
        let devices = command.devices;
        if (Array.isArray(devices)) {
          // The CLI may name a desktop; the UI sends machine keys.
          const known = folderSync.knownDevices();
          devices = devices.map((value) => {
            const text = String(value || "");
            if (/^[0-9a-f]{64}$/.test(text)) return text;
            const hit = known.find((device) => device.label.toLowerCase() === text.toLowerCase());
            return hit ? hit.id : text;
          });
        }
        const result = engine.updateFolder({
          id: folderArg(command),
          name: command.name,
          mode: command.mode,
          auto: command.auto,
          excludes: command.excludes,
          devices,
        });
        if (result.ok) {
          await ensureGraspRepo(result.folder).catch((error) => log(`grasp repo: ${error.message}`));
          scheduleFolderSync(result.folder.id);
          broadcastStatus();
        }
        return { id, ...result };
      }
      case "folder.remove": {
        if (!folderSync) return { id, ok: false, error: "Folder sync is not ready." };
        const folder = folderSync.folder(folderArg(command));
        if (folder) await folderSync.cleanup(folder);
        const result = engine.removeFolder(folderArg(command));
        broadcastStatus();
        return { id, ...result };
      }
      case "folder.create": {
        if (!folderSync) return { id, ok: false, error: "Folder sync is not ready." };
        const folder = folderSync.folder(folderArg(command));
        if (!folder) return { id, ok: false, error: "No such folder." };
        const result = await folderSync.createFolder(folder);
        broadcastStatus();
        return { id, ok: result.ok !== false, error: result.error, data: statusSnapshot() };
      }
      case "folder.sync": {
        if (!folderSync) return { id, ok: false, error: "Folder sync is not ready." };
        const wanted = folderArg(command);
        const match = wanted ? folderSync.folders().find((folder) => folder.id === wanted || folder.name.toLowerCase() === wanted.toLowerCase()) : null;
        if (wanted && !match) return { id, ok: false, error: `No such folder: ${wanted}` };
        const result = await folderSync.syncAll({ folderId: match ? match.id : "" });
        broadcastStatus();
        const failed = result.results.find((entry) => entry && entry.ok === false);
        return { id, ok: !failed, error: failed?.error, data: statusSnapshot() };
      }
      case "folder.resolve": {
        if (!folderSync) return { id, ok: false, error: "Folder sync is not ready." };
        const result = await folderSync.resolve(folderArg(command), String(command.action || ""), String(command.ref || ""));
        broadcastStatus();
        const { id: _folderId, ...rest } = result;
        return { id, ...rest };
      }
      case "folder.open": {
        if (!folderSync) return { id, ok: false, error: "Folder sync is not ready." };
        return { id, ...(await folderSync.resolve(folderArg(command), "open")) };
      }
      case "session.list": {
        return { id, ok: true, data: { sessions: engine.listSessions() } };
      }
      case "session.show": {
        const allS = Object.values(engine.config.session.devices);
        const want = String(command.device || "");
        const s = allS.find((x) => engine.matchesDevice(x, want, allS));
        return s ? { id, ok: true, data: { session: s } } : { id, ok: false, error: "No such session." };
      }
      case "session.resume": {
        const result = await engine.resumeSession(String(command.device || ""), { dryRun: command.dryRun === true });
        if (command.notify === true) {
          const body = !result.ok
            ? result.error
            : `${result.plan.actions.length} terminal(s) opened` +
              (result.repoResults?.length ? `; repos: ${result.repoResults.map((r) => `${r.repo} ${r.status}`).join(", ")}` : "");
          sendDesktopNotification({ title: result.ok ? `Continuing from ${result.from}` : "Could not continue session", body, urgency: result.ok ? "low" : "normal" });
        }
        return { id, ...result };
      }
      case "handoff.list": {
        return { id, ok: true, data: { handoffs: statusSnapshot().handoffs } };
      }
      case "handoff.push": {
        const repoPath = String(command.repoPath || process.cwd());
        const result = await engine.pushHandoff(repoPath, String(command.note || ""));
        return { id, ...result };
      }
      case "handoff.pull": {
        const repoPath = String(command.repoPath || process.cwd());
        const result = await engine.pullHandoff(String(command.handoffId || ""), repoPath);
        return { id, ...result };
      }
      case "note.publish": {
        const targetPubkey = String(command.pubkey || config.defaultIdentity || "").trim();
        const identity = findIdentity(config, targetPubkey);
        if (!identity) return { id, ok: false, error: "Selected signer not found in vault." };

        const rawContent = String(command.content || "").trim().slice(0, 16000);
        const inputAttachments = Array.isArray(command.attachments) ? command.attachments.slice(0, 8) : [];
        if (!rawContent && inputAttachments.length === 0) {
          return { id, ok: false, error: "Note content or an attachment is required." };
        }

        const eventTags = [];
        const inputTags = Array.isArray(command.tags) ? command.tags.slice(0, 16) : [];
        for (const tag of inputTags) {
          const clean = String(tag || "").trim().replace(/^#+/, "").slice(0, 64);
          if (clean) eventTags.push(["t", clean]);
        }

        const uploadedAttachments = [];
        const attachmentLines = [];
        const baseUrl = engine.blossomBaseUrl() || (relayHandle && blossom && blossom.enabled ? `http://${lanAddress()}:${config.relay.port}` : "");
        for (const item of inputAttachments) {
          if (!item || typeof item !== "object") continue;
          const filePath = String(item.path || "").trim();
          if (filePath) {
            const raw = await readFile(filePath);
            if (raw.length > MAX_BLOB_BYTES) {
              return { id, ok: false, error: `${basename(filePath)} exceeds 64 MiB Blossom limit.` };
            }
            const mime = String(item.mime || mimeForPath(filePath, "application/octet-stream"));
            const name = basename(filePath);
            let sha256Hex = "";
            if (blossom && config.sync.blossom) {
              const stored = await blossom.putBuffer(raw, { type: mime, pubkey: identity.pubkey });
              sha256Hex = stored.sha256;
              const isRemoteHost = !engine.autoHosting && config.relay.mode !== "host" && baseUrl;
              if (isRemoteHost) {
                await uploadBlob({
                  baseUrl,
                  buffer: raw,
                  mime,
                  secret: identity.nsec,
                }).catch((error) => log(`note.publish remote blob skipped: ${error.message}`));
              }
            }
            const blobUrl = baseUrl && sha256Hex ? `${baseUrl}/${sha256Hex}` : (sha256Hex ? `blossom:${sha256Hex}` : name);
            if (sha256Hex) {
              eventTags.push(["imeta", `url ${blobUrl}`, `m ${mime}`, `x ${sha256Hex}`, `size ${raw.length}`]);
            }
            uploadedAttachments.push({ name, mime, size: raw.length, sha256: sha256Hex, url: blobUrl });
            attachmentLines.push(blobUrl);
          } else if (item.sha256) {
            const sha256Hex = String(item.sha256).trim();
            const mime = String(item.mime || "application/octet-stream");
            const blobUrl = String(item.url || (baseUrl ? `${baseUrl}/${sha256Hex}` : `blossom:${sha256Hex}`));
            eventTags.push(["imeta", `url ${blobUrl}`, `m ${mime}`, `x ${sha256Hex}`]);
            uploadedAttachments.push({ name: String(item.name || sha256Hex.slice(0, 12)), mime, sha256: sha256Hex, url: blobUrl });
            attachmentLines.push(blobUrl);
          }
        }

        const finalContent = [rawContent, ...attachmentLines].filter(Boolean).join("\n\n");
        const signedEvent = finalizeEvent({
          kind: 1,
          created_at: Math.floor(Date.now() / 1000),
          tags: eventTags,
          content: finalContent,
        }, identity.nsec);

        const requestedRelays = Array.isArray(command.relays) ? command.relays : ["lan"];
        const relaySet = new Set();
        for (const entry of requestedRelays) {
          const t = String(entry || "").trim();
          if (t) relaySet.add(t);
        }
        if (command.useNip65 !== false) {
          const nip65Entry = config.nip65 && config.nip65[identity.pubkey];
          const nip65Relays = Array.isArray(nip65Entry?.relays) ? nip65Entry.relays : [];
          for (const r of nip65Relays) {
            if (r && r.write !== false && r.url) relaySet.add(r.url);
          }
        }

        const results = [];
        const seenTargets = new Set();
        for (const target of relaySet) {
          if (target === "lan") {
            const lanUrl = relayHandle
              ? `ws://127.0.0.1:${config.relay.port}`
              : (engine.relayUrl() || "");
            if (lanUrl && !seenTargets.has(lanUrl)) {
              seenTargets.add(lanUrl);
              results.push(await publishEventToRelay(lanUrl, signedEvent));
            }
          } else {
            const norm = normalizeRelayUrl(target);
            if (norm && !seenTargets.has(norm)) {
              seenTargets.add(norm);
              results.push(await publishEventToRelay(norm, signedEvent));
            }
          }
        }

        recordActivity("note", `Signed note · ${identity.label || "Signer"}`, rawContent.slice(0, 64));
        broadcastStatus();
        return {
          id,
          ok: true,
          data: {
            eventId: signedEvent.id,
            pubkey: signedEvent.pubkey,
            npub: encodeNpub(signedEvent.pubkey),
            attachments: uploadedAttachments,
            relays: results,
          },
        };
      }
      case "nip65.set": {
        const targetPubkey = String(command.pubkey || config.defaultIdentity || "").trim();
        const identity = findIdentity(config, targetPubkey);
        if (!identity) return { id, ok: false, error: "Signer not found in vault." };

        const relays = sanitizeNip65Relays(command.relays);
        const tags = nip65TagsFromRelays(relays);
        const signedEvent = finalizeEvent({
          kind: 10002,
          created_at: Math.floor(Date.now() / 1000),
          tags,
          content: "",
        }, identity.nsec);

        config.nip65 = config.nip65 || {};
        config.nip65[identity.pubkey] = {
          relays,
          updatedAt: Date.now(),
          eventId: signedEvent.id,
        };
        await writeJson(paths.config, config);

        const publishResults = [];
        if (command.publish !== false) {
          const targets = new Set();
          const lanUrl = relayHandle
            ? `ws://127.0.0.1:${config.relay.port}`
            : (engine.relayUrl() || "");
          if (lanUrl) targets.add(lanUrl);
          for (const r of relays) {
            if (r.write !== false) targets.add(r.url);
          }
          for (const url of targets) {
            publishResults.push(await publishEventToRelay(url, signedEvent));
          }
        }

        recordActivity("nip65", `NIP-65 updated · ${identity.label || "Signer"}`, `${relays.length} relays`);
        broadcastStatus();
        return { id, ok: true, data: { pubkey: identity.pubkey, relays, eventId: signedEvent.id, publishResults } };
      }
      case "nip65.fetch": {
        const targetPubkey = String(command.pubkey || config.defaultIdentity || "").trim();
        const identity = findIdentity(config, targetPubkey);
        if (!identity) return { id, ok: false, error: "Signer not found in vault." };

        const queryRelays = new Set();
        const lanUrl = relayHandle
          ? `ws://127.0.0.1:${config.relay.port}`
          : (engine.relayUrl() || "");
        if (lanUrl) queryRelays.add(lanUrl);
        if (Array.isArray(command.relays)) {
          for (const r of command.relays) {
            const norm = normalizeRelayUrl(r);
            if (norm) queryRelays.add(norm);
          }
        }
        const existing = config.nip65?.[identity.pubkey]?.relays || [];
        for (const r of existing) {
          if (r.read !== false && r.url) queryRelays.add(r.url);
        }
        for (const fallback of DEFAULT_NIP65_DISCOVERY_RELAYS) {
          queryRelays.add(fallback);
        }

        const fetched = await Promise.all(
          Array.from(queryRelays).slice(0, 8).map((url) => fetchNip65FromRelay(url, identity.pubkey))
        );
        let newest = null;
        for (const ev of fetched) {
          if (ev && (!newest || (ev.created_at || 0) > (newest.created_at || 0))) newest = ev;
        }
        if (!newest) {
          return { id, ok: false, error: "No NIP-65 (kind:10002) relay list found on queried relays." };
        }

        const relays = parseNip65Event(newest);
        config.nip65 = config.nip65 || {};
        config.nip65[identity.pubkey] = {
          relays,
          updatedAt: (newest.created_at || 0) * 1000 || Date.now(),
          eventId: newest.id,
        };
        await writeJson(paths.config, config);
        recordActivity("nip65", `NIP-65 fetched · ${identity.label || "Signer"}`, `${relays.length} relays`);
        broadcastStatus();
        return { id, ok: true, data: { pubkey: identity.pubkey, relays, eventId: newest.id } };
      }
      case "shutdown":
        setTimeout(shutdown, 10);
        return { id, ok: true };
      default:
        return { id, ok: false, error: `Unknown command: ${cmd}` };
    }
  } catch (error) {
    log(`command ${cmd} failed: ${error.stack || error.message}`);
    return { id, ok: false, error: String(error.message || error).slice(0, 300) };
  }
}

async function startControl() {
  try {
    await unlink(SOCKET);
  } catch {
    // no stale socket
  }
  control = net.createServer((socket) => {
    clients.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", async (chunk) => {
      buffer += chunk;
      if (buffer.length > 512_000) {
        socket.destroy();
        return;
      }
      let index;
      while ((index = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        let command;
        try {
          command = JSON.parse(line);
        } catch {
          send(socket, { id: null, ok: false, error: "Invalid JSON." });
          continue;
        }
        const response = await handleCommand(command);
        send(socket, response);
      }
    });
    socket.on("error", () => clients.delete(socket));
    socket.on("close", () => clients.delete(socket));
    send(socket, { event: "hello", ok: true, data: { version: 1 } });
    if (engine) send(socket, { event: "status", ok: true, data: statusSnapshot() });
  });
  await new Promise((resolve, reject) => {
    control.once("error", reject);
    control.listen(SOCKET, () => {
      control.off("error", reject);
      resolve();
    });
  });
  await chmod(SOCKET, 0o600);
  log(`control socket at ${SOCKET}`);
}

/**
 * Offer to continue another desktop's session. Relay replay at connect time
 * delivers old documents, so only fresh sessions pop a notification unless the
 * user just unlocked ("welcome back").
 */
async function offerSession(session, { welcomeBack = false } = {}) {
  if (!session || engine.isSelf(session)) return;
  if (config.notify.sessions === false) return;
  // Routine background updates are not worth a notification; a parked desktop (lock/suspend/manual) or an unlock is.
  if (session.note === "auto: periodic" && !welcomeBack) return;
  if ((sessionNotified.get(engine.keyOf(session)) || 0) >= session.capturedAt) return;
  if (!welcomeBack && Date.now() - session.capturedAt > SESSION_FRESH_MS) return;
  sessionNotified.set(engine.keyOf(session), session.capturedAt);
  const terminals = session.windows.reduce((n, w) => n + (w.procs?.length || 0), 0);
  const choice = await notifyWithActions({
    title: welcomeBack ? `Welcome back. Continue from ${session.device}?` : `Continue from ${session.device}?`,
    body: `${terminals} terminal${terminals === 1 ? "" : "s"}, ${(session.repos || []).length} repo${(session.repos || []).length === 1 ? "" : "s"}${session.note ? ` · ${session.note}` : ""}`,
    actions: [{ id: "continue", label: "Continue" }],
  });
  if (choice === "continue") {
    const result = await engine.resumeSession(session.deviceId || session.device);
    log(`session resume from ${session.device}: ${result.ok ? "ok" : result.error}`);
  }
}

async function pushSessionAuto(reason, { periodic = false } = {}) {
  try {
    // Periodic pushes describe the desktop only; uncommitted work is uploaded when the desktop is parked (lock/suspend).
    const res = await engine.pushSession(`auto: ${reason}`, periodic ? { withRepos: false, onlyIfChanged: true } : {});
    if (!periodic || !res.unchanged) log(`session push (${reason}): ${res.ok ? (res.unchanged ? "unchanged" : res.published ? "published" : "queued") : res.error}`);
    if (res.ok && config.notify.sessions !== false && reason === "lock") {
      sendDesktopNotification({ title: "Session parked", body: "Other desktops can continue from here.", urgency: "low" });
    }
  } catch (error) {
    log(`session push (${reason}) failed: ${error.message}`);
  }
}

/** (Re)start lock/suspend watchers according to config.session.autoPush. */
let clipboardWatcher = null;
function applyClipboard() {
  if (!engine || (process.env.OMARCHY_SYNC_NO_WATCHERS === "1" && process.env.OMARCHY_SYNC_CLIPBOARD_TEST !== "1")) return;
  engine.clipboardApply = (text) => { clipboardWatcher?.noteWritten(text); writeClipboard(text); };
  if (config.clipboard.send) {
    if (!clipboardWatcher) clipboardWatcher = new ClipboardWatcher({ log, onText: (text, types) => engine.publishClipboard(text, types) });
    clipboardWatcher.start();
  } else if (clipboardWatcher) {
    clipboardWatcher.stop();
  }
}

function applySessionAutomation() {
  if (lockWatcher) lockWatcher.stop();
  if (sleepWatcher) sleepWatcher.stop();
  lockWatcher = sleepWatcher = null;
  if (process.env.OMARCHY_SYNC_NO_WATCHERS === "1") return;
  const welcomeBack = () => {
    const newest = Object.values(config.session.devices)
      .filter((s) => !engine.isSelf(s) && s.capturedAt > (config.session.lastResumedAt || 0))
      .sort((a, b) => b.capturedAt - a.capturedAt)[0];
    if (newest) offerSession(newest, { welcomeBack: true });
  };
  // Unlock is useful even when this desktop does not push its own session.
  lockWatcher = new LockWatcher({
    onLock: () => { if (config.session.autoPush) pushSessionAuto("lock"); },
    onUnlock: welcomeBack,
  });
  lockWatcher.start();
  if (config.session.autoPush) {
    sleepWatcher = watchSleep({ onSleep: () => pushSessionAuto("suspend") });
  }
}

/** Keep this desktop's session current for the group: shortly after start, then every couple of minutes when it changed. */
let sessionTimer = null;
function applySessionPeriodic() {
  if (sessionTimer) { clearInterval(sessionTimer); sessionTimer = null; }
  const testing = process.env.OMARCHY_SYNC_SESSION_TEST === "1";
  if (process.env.OMARCHY_SYNC_NO_WATCHERS === "1" && !testing) return;
  if (!config.session.autoPush) return;
  const every = Number(process.env.OMARCHY_SYNC_SESSION_INTERVAL_MS) || 120000;
  const tick = () => { if (config.session.autoPush) pushSessionAuto("periodic", { periodic: true }); };
  setTimeout(tick, Math.min(20000, every)).unref?.();
  sessionTimer = setInterval(tick, every);
  sessionTimer.unref?.();
}

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  log("shutting down");
  try {
    await stopRelay();
  } catch {
    // best effort
  }
  if (discovery) discovery.stop();
  if (clipboardWatcher) clipboardWatcher.stop();
  if (engine) engine.stop();
  if (lockWatcher) lockWatcher.stop();
  if (natManager) await natManager.stop();
  if (sleepWatcher) sleepWatcher.stop();
  for (const socket of clients) socket.destroy();
  if (control) {
    await new Promise((resolve) => control.close(resolve));
  }
  try {
    await unlink(SOCKET);
  } catch {
    // already gone
  }
  process.exit(0);
}

async function probeRunning() {
  return new Promise((resolve) => {
    const socket = net.connect(SOCKET);
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, 500);
    socket.on("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

async function main() {
  await trimLog();
  if (process.argv.includes("--stop")) {
    const socket = net.connect(SOCKET, () => {
      socket.write(JSON.stringify({ id: 1, cmd: "shutdown" }) + "\n");
    });
    socket.on("error", () => process.exit(0));
    setTimeout(() => process.exit(0), 800);
    return;
  }

  // The shell recreates the service on plugin reloads: the new daemon can start
  // while the old one is still shutting down. Give it a moment to let go of the
  // socket before concluding that another instance really owns it.
  const graceMs = Number(process.env.OMARCHY_SYNC_TAKEOVER_MS || 4000);
  const deadline = Date.now() + graceMs;
  let occupied = await probeRunning();
  while (occupied && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    occupied = await probeRunning();
  }
  if (occupied) {
    log("another instance is already running");
    process.exit(0);
    return;
  }

  const loaded = await loadConfig(paths.config);
  config = loaded.config;
  if (!config.deviceName) {
    config.deviceName = normalizeDeviceName(hostname());
    saveConfig(config);
  }
  log(`starting for ${config.deviceName}, ${config.identities.length} identities, relay ${config.relay.mode}`);

  const envStun = process.env.OMARCHY_SYNC_STUN ? process.env.OMARCHY_SYNC_STUN.split(",").map((s) => s.trim()).filter(Boolean) : [];
  const envIpEcho = process.env.OMARCHY_SYNC_IP_ECHO ? process.env.OMARCHY_SYNC_IP_ECHO.split(",").map((s) => s.trim()).filter(Boolean) : [];
  const noRouterNat = process.env.OMARCHY_SYNC_NO_ROUTER_NAT === "1";
  natManager = new NatManager({
    port: config.relay.port,
    publicEndpoint: config.relay.publicEndpoint,
    enableUpnp: !noRouterNat,
    enableNatPmp: !noRouterNat,
    ...(envStun.length ? { stunServers: envStun } : config.relay.stunServers?.length ? { stunServers: config.relay.stunServers } : {}),
    ...(envIpEcho.length ? { ipEchoUrls: envIpEcho } : config.relay.ipEchoUrls?.length ? { ipEchoUrls: config.relay.ipEchoUrls } : {}),
    log,
    onChange: (nat) => {
      if (engine) engine.setNatStatus(nat);
      broadcastStatus();
    },
  });

  relay = new Relay({
    standardFrames: config.relay.standardFrames === true,
    requireAuth: config.relay.requireAuth === true || config.pairing.enforce === true,
    authorize: (pubkey) => isAuthorized(config, pubkey),
    path: paths.relayEvents,
    log,
    onChange: (event) => {
      if (engine) engine.changed();
      if (grasp && event) grasp.observeEvent(event).catch((error) => log(`grasp event: ${error.message}`));
    },
  });
  await relay.load();

  blossom = new BlossomStore({
    dir: paths.blossom,
    enabled: config.sync.blossom === true,
    allowedPubkeys: () => new Set([
      config.defaultIdentity,
      ...config.identities.map((identity) => identity.pubkey),
    ].filter(Boolean)),
    log,
  });
  await blossom.load();

  discovery = new Discovery({
    log,
    onChange: () => {
      if (!engine) return;
      if (config.relay.mode === "auto") scheduleApplyRelayMode();
      else engine.refreshDiscovery();
      engine.changed();
    },
  });

  engine = new SyncEngine({
    config,
    paths,
    saveConfig,
    log,
    changed: broadcastStatus,
    discovery,
    blossom,
    onAutoRemoteFailed: (url, reason) => {
      try {
        const parsed = new URL(url);
        const port = parsed.port || "7777";
        deadRemotes.set(`${parsed.hostname}:${port}`, Date.now() + DEAD_REMOTE_TTL_MS);
      } catch {
        // ignore malformed url
      }
      log(`auto mode: remote ${url} unreachable (${reason}); falling back`);
      scheduleApplyRelayMode(50);
    },
  });

  engine.onSessionReceived = (session) => { offerSession(session).catch(() => {}); };

  grasp = new Grasp({
    root: paths.grasp,
    log,
    allowedPubkeys: graspAllowedPubkeys,
    lookupFolder: lookupGraspFolder,
    nip11: { relay_owner: config.defaultIdentity || "" },
    onRepoChange: (owner, identifier) => {
      const folder = lookupGraspFolder(owner, identifier);
      if (folder) scheduleFolderState(folder);
    },
  });
  folderSync = new FolderSync({
    config,
    log,
    changed: broadcastStatus,
    statusPath: paths.folders,
    saveStatus: (value) => writeJson(paths.folders, value),
    baseUrl: graspBaseUrl,
    secret: graspSecret,
    ensureRepo: ensureGraspRepo,
  });
  await folderSync.load();
  engine.onFolderChange = (folder) => {
    if (!folder) {
      scheduleFolderSync();
      return;
    }
    if (folder.deleted) {
      folderSync.cleanup(folder).catch((error) => log(`folder cleanup: ${error.message}`));
      return;
    }
    ensureGraspRepo(folder).catch((error) => log(`grasp repo: ${error.message}`));
    announceFolder(folder).catch((error) => log(`folder announcement: ${error.message}`));
    scheduleFolderSync(folder.id);
  };
  await startControl();
  applySessionAutomation();
  applySessionPeriodic();
  applyClipboard();
  if (process.env.OMARCHY_SYNC_NO_WATCHERS !== "1") {
    const pushInventory = () => engine.pushInventory().catch((error) => log(`inventory push failed: ${error.message}`));
    setTimeout(pushInventory, 30000).unref?.();
    setInterval(pushInventory, 6 * 60 * 60 * 1000).unref?.();
  }
  // applyRelayMode starts or stops the engine according to the relay mode, so
  // mode "off" stays stopped.
  await applyRelayMode();

  // Hosting desktops create the bare repositories from the folder list; a
  // joining desktop pushes to the host once it exists.
  for (const folder of config.folders || []) {
    if (folder && !folder.deleted) ensureGraspRepo(folder).catch((error) => log(`grasp repo: ${error.message}`));
  }
  if (process.env.OMARCHY_SYNC_NO_WATCHERS !== "1") {
    setTimeout(() => scheduleFolderSync(), 10000).unref?.();
    folderTimer = setInterval(() => {
      if (!config.folders || config.folders.length === 0) return;
      if (!relayHandle && !(engine && engine.isConnected())) return;
      folderSync.syncAll({ auto: true }).catch((error) => log(`folder sync: ${error.message}`));
    }, 45 * 1000);
    folderTimer.unref?.();
  }

  // The daemon is a child of the Quickshell service. If Quickshell is
  // replaced, the new service starts a new daemon; an orphan must not linger
  // holding the port and socket.
  if (process.env.OMARCHY_SYNC_NO_WATCHDOG !== "1") {
    setInterval(() => {
      if (process.ppid === 1) orphanTicks += 1;
      else orphanTicks = 0;
      if (orphanTicks >= 4) {
        log("parent shell is gone; exiting");
        shutdown();
      }
    }, 15000).unref?.();
  }

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

process.on("uncaughtException", (error) => {
  log(`uncaught: ${error.stack || error.message}`);
  setTimeout(() => shutdown(), 50);
});
process.on("unhandledRejection", (error) => {
  log(`unhandled rejection: ${error && error.stack ? error.stack : error}`);
});

main().catch((error) => {
  log(`fatal: ${error.stack || error.message}`);
  process.exit(1);
});
