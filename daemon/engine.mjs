// The sync engine: joins the relay, publishes encrypted documents, merges
// remote ones, and keeps the local Omarchy look, agent identities, and generic
// store in step.
//
// Every document is a NIP-78 (kind 30078) parameterized replaceable event with
// a `p` tag for the sync identity. Content is NIP-44 encrypted from this
// machine's key to that identity, so the relay stores only ciphertext and the
// spaces of two different sync groups never mix.

import { createHash, randomBytes } from "node:crypto";
import net from "node:net";
import { existsSync, readFileSync } from "node:fs";
import { execFile, spawn } from "node:child_process";
import { homedir } from "node:os";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { connectWebSocket } from "./ws.mjs";
import {
  deriveBlossomUrl,
  downloadBlob,
  encryptBlob,
  decryptBlob,
  extForMime,
  listBlobs,
  mimeForPath,
  sha256Hex,
  uploadBlob,
  MAX_BLOB_BYTES,
} from "./blossom.mjs";
import {
  nip44ConversationKey,
  nip44Encrypt,
  nip44Decrypt,
  finalizeEvent,
  getPublicKey,
  verifyEvent,
  encodeNpub,
  encodeNsec,
  createRumor,
  giftWrap,
  giftUnwrap,
} from "./nostr.mjs";
import { findIdentity, defaultIdentity, publicIdentity, newIdentity, writeJson, homeDir, DEFAULT_PUBLIC_RELAYS } from "./state.mjs";
import { captureLook, applyLook, currentThemeSlug, currentFont, currentWallpaper } from "./look.mjs";
import { normalizeAgent, agentFingerprint, readAgentSettings, mergeAgents, rewireAgentMcp } from "./agents.mjs";
import {
  readPortableAiConfigs,
  applyPortableAiConfig,
  readCustomSkills,
  applySkillBundle,
  readPortableMcpConfigs,
  applyPortableMcpConfig,
} from "./ai-configs.mjs";
import { captureSession, planResume, resumeSession, repoIsClean, fromPortablePath, claudeProjectDirName, SESSION_VERSION } from "./session.mjs";
import { captureGitHandoff, applyGitHandoff, MAX_HANDOFF_HISTORY } from "./handoff.mjs";
import { sanitizeFolderEntry, newFolder, FOLDER_MODES } from "./folders.mjs";
import {
  captureCustomTheme,
  applyCustomTheme,
  captureCustomPlugins,
  applyCustomPlugin,
  readPortableDotfiles,
  applyPortableDotfile,
  customThemeDir,
} from "./dotfiles.mjs";
import { saveSnapshot, listSnapshots, readSnapshot } from "./snapshots.mjs";
import { sendDesktopNotification, notifyWithActions } from "./notify.mjs";
import { ConfigHistory } from "./history.mjs";
import { planDotfileApply } from "./dotmerge.mjs";
import { aiResolve } from "./aiconflict.mjs";
import { HybridClock, judgeStoreWrite } from "./hlc.mjs";
import { Outbox } from "./outbox.mjs";
import { refusal as clipboardRefusal, shouldApply as clipboardShouldApply } from "./clipboard.mjs";
import { buildPairEvent, openPairEvent, parseNpub, npubOf, PAIR_KIND, PAIR_PREFIX } from "./pairing.mjs";
import { RelayMirror, isMirrorUrl } from "./mirror.mjs";
import { captureInventory, diffInventory, diffIsEmpty, installPlan, planScript, isPackageName, parsePackageInfo, blockingPackage, INVENTORY_VERSION } from "./inventory.mjs";
import {
  captureClipboard,
  writeClipboard,
  findLatestScreenshot,
  pruneDropHistory,
  sanitizeDropFilename,
  INLINE_TEXT_MAX,
} from "./drop.mjs";

const PLUGIN_VERSION = (() => {
  try { return JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8")).version || "unknown"; } catch { return "unknown"; }
})();

const EVENT_KIND = 30078;
const GIFT_WRAP_KIND = 1059;
const TAG_PREFIX = "omarchy-sync:1";
const DOC_MAX = 120_000;
const GIFT_WRAP_DOC_MAX = 44_000;
/// A peer is shown online if its presence event is recent. Presence is
/// published every 30 s, so this tolerates one missed interval.
const PEER_ONLINE_MS = 95_000;

function safePart(value) {
  return String(value || "")
    .replace(/[^a-zA-Z0-9_.:-]/g, "_")
    .slice(0, 80);
}

function tagValue(event, name) {
  const tag = (event.tags || []).find((entry) => Array.isArray(entry) && entry[0] === name);
  return tag && typeof tag[1] === "string" ? tag[1] : "";
}

function fingerprint(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
}

export class SyncEngine {
  constructor({ config, paths, saveConfig, log = () => {}, changed = () => {}, discovery = null, blossom = null, onAutoRemoteFailed = null }) {
    this.config = config;
    this.paths = paths;
    this.saveConfig = saveConfig;
    this.log = log;
    this.changed = changed;
    this.discovery = discovery;
    this.blossom = blossom;
    this.onAutoRemoteFailed = onAutoRemoteFailed;

    this.ws = null;
    this.running = false;
    this.connected = false;
    this.synced = false;
    this.reconnectTimer = null;
    this.reconnectDelay = 2000;
    this.pingTimer = null;
    this.lookTimer = null;
    this.agentTimer = null;
    this.aiConfigTimer = null;
    this.presenceTimer = null;
    this.lookStarted = false;
    this.peers = new Map();

    this.remote = new Map();
    this.pendingAgentDocs = new Map();
    this.agentDocsCache = new Map();
    this.aiConfigDocsCache = new Map();
    this.dotfileDocsCache = new Map();
    this.dropDocsCache = new Map();
    this.handoffDocsCache = new Map();
    this.sessionDocsCache = new Map();
    this.inventoryDocsCache = new Map();
    this.folderDocsCache = new Map();
    this.onFolderChange = null; // set by the daemon: create the git repo, resync
    this.mirrors = new Map();
    this.publicRelays = new Map();
    this.seenWrapIds = new Set();
    this.natStatus = null;
    this.remoteEndpoints = new Map();
    this.verifiedRemoteEndpoint = "";
    this.clipboardApply = null; // set by the daemon: writes text to the local clipboard
    this.lastClipboard = "";
    this.outbox = new Outbox(paths?.outbox || "", { log: (m) => this.log(m) });
    this.clock = new HybridClock({ last: Number(config.clock) || 0 });
    this.history = paths?.history ? new ConfigHistory(paths.history) : null;
    this.aiConfigApplying = false;
    this.dotfileApplying = false;
    this.replicatingBlobs = false;
    this.agentApplyTimer = null;
    this.agentAppliedAt = 0;

    this.lastSyncAt = 0;
    this.lastError = "";
    this.pendingBarLayout = null;
    this.appliedLook = null;
    this.lastLookAppliedAt = 0;
    this.lastCapturedLook = null;
    this.lookApplying = false;
    // Auto mode: the daemon decides whether this desktop hosts or joins and
    // hands the engine the resolved remote URL (empty while hosting).
    this.autoRemoteUrl = "";
    this.autoHosting = false;
    this.connecting = false;
    this.connectGeneration = 0;
  }

  space() {
    return defaultIdentity(this.config);
  }

  isConnected() {
    return this.connected || [...this.publicRelays.values()].some((m) => m.connected);
  }

  relayUrl() {
    const relay = this.config.relay || {};
    if (relay.mode === "off" || relay.mode === "join-off") return "";
    if (relay.networkMode === "remote") {
      if (relay.remoteUrl && relay.offLanFallback) return String(relay.remoteUrl).trim().replace(/\/+$/, "");
      if (this.verifiedRemoteEndpoint) return this.verifiedRemoteEndpoint;
      return "";
    }
    if (relay.mode === "host") return `ws://127.0.0.1:${relay.port}`;
    if (relay.mode === "auto") {
      if (this.autoRemoteUrl) return this.autoRemoteUrl;
      if (this.autoHosting) return `ws://127.0.0.1:${relay.port}`;
      return "";
    }
    const explicit = String(relay.url || "").trim();
    if (explicit) return explicit.replace(/\/+$/, "");
    // Auto-connect is opt-in. It only considers relays that advertise the
    // same sync identity, which is the LAN fingerprint of "this machine uses
    // the same signer"; a stray relay on the network is never joined.
    if (relay.autoConnect === true) {
      const space = this.space();
      if (space) {
        const chosen = this.discoverableRelays(space.pubkey)[0];
        if (chosen) return `ws://${chosen.address}:${chosen.port}`;
      }
    }
    if (relay.offLanFallback === true && relay.remoteUrl) {
      return String(relay.remoteUrl).trim().replace(/\/+$/, "");
    }
    return "";
  }

  discoverableRelays(pubkey) {
    const own = this.discovery ? this.discovery.instanceId : "";
    return (this.discovery && this.discovery.results ? this.discovery.results : [])
      .filter((entry) => entry && entry.pubkey === pubkey && entry.instance !== own);
  }

  /**
   * Called by the daemon when auto mode picks a role. Empty `remoteUrl`
   * means "host here"; a URL means "join that relay". Only a real change
   * reconnects, so discovery polls do not churn the socket.
   */
  setAutoRole(remoteUrl, hosting) {
    const nextUrl = String(remoteUrl || "");
    const changed = nextUrl !== this.autoRemoteUrl || !!hosting !== this.autoHosting;
    this.autoRemoteUrl = nextUrl;
    this.autoHosting = !!hosting;
    if (changed && this.running) {
      this.stop();
      this.start();
    }
    return changed;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.outbox.load().then(() => {
      this.syncMirrors();
      this.syncPublicRelays();
    });
    this.connect();
    // Give the desktop a moment to settle before the first look capture.
    setTimeout(() => {
      if (this.running) this.pollLook();
    }, 8000);
    this.lookTimer = setInterval(() => this.pollLook(), 20000);
    this.lookTimer.unref?.();

    setTimeout(() => {
      if (this.running) this.pollAgents();
    }, 10000);
    this.agentTimer = setInterval(() => this.pollAgents(), 25000);
    this.agentTimer.unref?.();

    setTimeout(() => {
      if (this.running) this.pollAiConfigs();
    }, 12000);
    this.aiConfigTimer = setInterval(() => this.pollAiConfigs(), 25000);
    this.aiConfigTimer.unref?.();

    setTimeout(() => {
      if (this.running) this.pollDotfiles();
    }, 14000);
    this.dotfilesTimer = setInterval(() => this.pollDotfiles(), 30000);
    this.dotfilesTimer.unref?.();

    this.presenceTimer = setInterval(() => this.publishPresence(), 30000);
    this.presenceTimer.unref?.();
    setTimeout(() => {
      if (this.running) this.publishPresence();
    }, 3000);
  }

  stop() {
    this.running = false;
    this.connected = false;
    this.connecting = false;
    this.connectGeneration += 1;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.lookTimer) clearInterval(this.lookTimer);
    if (this.agentTimer) clearInterval(this.agentTimer);
    if (this.aiConfigTimer) clearInterval(this.aiConfigTimer);
    if (this.dotfilesTimer) clearInterval(this.dotfilesTimer);
    if (this.presenceTimer) clearInterval(this.presenceTimer);
    if (this.agentApplyTimer) clearTimeout(this.agentApplyTimer);
    this.reconnectTimer = null;
    this.lookTimer = null;
    this.agentTimer = null;
    this.aiConfigTimer = null;
    this.dotfilesTimer = null;
    this.presenceTimer = null;
    this.peers.clear();
    for (const mirror of this.mirrors.values()) mirror.stop();
    this.mirrors.clear();
    for (const pub of this.publicRelays.values()) pub.stop();
    this.publicRelays.clear();
    if (this.ws) {
      try {
        this.ws.close(1000, "engine stopping");
      } catch {
        // already closed
      }
      this.ws = null;
    }
  }

  restart() {
    this.stop();
    this.remote.clear();
    this.peers.clear();
    this.synced = false;
    this.start();
  }

  /** NIP-42: prove we hold the group key, then re-send the subscription the relay refused. */
  authEvent(challenge, url) {
    const space = this.space();
    if (!space || typeof challenge !== "string") return null;
    // Desktops paired by npub prove themselves with their own machine key, so a revoked npub loses relay access.
    const key = this.config.pairing?.useMachineAuth ? this.config.machine.nsec : space.nsec;
    return finalizeEvent({ kind: 22242, created_at: Math.floor(Date.now() / 1000), tags: [["relay", String(url || "")], ["challenge", challenge]], content: "" }, key);
  }

  answerAuth(ws, challenge, url) {
    const event = this.authEvent(challenge, url);
    if (!ws || !event) return;
    // One answer and one re-subscribe per challenge; a relay that keeps refusing us must not make us loop.
    if (ws.answeredChallenge === challenge) return;
    ws.answeredChallenge = challenge;
    ws.send(JSON.stringify(["AUTH", event]));
    if (ws === this.ws && (ws.authRetries = (ws.authRetries || 0) + 1) <= 3) setTimeout(() => this.subscribe(), 300);
  }

  // ------------------------------------------------------------ pairing by npub

  pairInfo() {
    return {
      npub: npubOf(this.config.machine.pubkey),
      enforce: this.config.pairing.enforce === true,
      devices: Object.entries(this.config.pairing.devices).map(([pubkey, d]) => ({ npub: npubOf(pubkey), name: d.name, addedAt: d.addedAt })),
    };
  }

  /** Host side: allow this npub and hand it the group identity, wrapped to it. */
  pairAdd(npub, name = "") {
    const pubkey = parseNpub(npub);
    if (!pubkey) return { ok: false, error: "That is not a valid npub." };
    if (pubkey === this.config.machine.pubkey) return { ok: false, error: "That is this desktop's own npub." };
    const identity = findIdentity(this.config, this.config.defaultIdentity);
    if (!identity) return { ok: false, error: "No group identity to share." };
    if (!(this.ws && this.connected) && ![...this.mirrors.values()].some((m) => m.connected)) return { ok: false, error: "Not connected to a relay, so the wrap cannot be published." };
    const event = buildPairEvent({ hostNsec: this.config.machine.nsec, devicePubkey: pubkey, identity, hostDevice: this.config.deviceName });
    this.config.pairing.devices[pubkey] = { name: String(name || "new desktop").slice(0, 60), addedAt: Date.now() };
    if (this.config.pairing.revoked) delete this.config.pairing.revoked[pubkey];
    this.persist();
    if (this.ws && this.connected) this.ws.send(JSON.stringify(["EVENT", event]));
    for (const mirror of this.mirrors.values()) mirror.send(event);
    this.changed();
    return { ok: true, npub: npubOf(pubkey), host: npubOf(this.config.machine.pubkey) };
  }

  /**
   * A desktop that publishes a document we can decrypt holds the same group key, which is what
   * "same npub" means, so it is paired automatically: no `pair add` / `pair join` needed.
   * A desktop you revoked is never re-added.
   */
  autoPair(pubkey, device) {
    if (!/^[0-9a-f]{64}$/.test(String(pubkey || ""))) return;
    if (pubkey === this.config.machine.pubkey) return;
    const pairing = this.config.pairing;
    if (pairing.devices[pubkey] || pairing.revoked?.[pubkey]) return;
    pairing.devices[pubkey] = { name: String(device || "desktop").slice(0, 60), addedAt: Date.now(), auto: true };
    this.persist();
    this.changed();
  }

  /**
   * Cut a paired desktop off the relay. It keeps the group key it already has, so this stops
   * relay access and future pairing, not decryption of ciphertext it can still reach elsewhere.
   */
  pairRevoke(npub) {
    const pubkey = parseNpub(npub);
    if (!pubkey || !this.config.pairing.devices[pubkey]) return { ok: false, error: "No paired desktop with that npub." };
    delete this.config.pairing.devices[pubkey];
    // Remember the revocation, or automatic pairing would add it straight back.
    this.config.pairing.revoked = { ...(this.config.pairing.revoked || {}), [pubkey]: Date.now() };
    this.persist();
    this.changed();
    return { ok: true, enforce: this.config.pairing.enforce === true };
  }

  /** Joining side: wait for the host named by `hostNpub` to add our npub, then take the group identity. */
  async pairJoin(url, hostNpub, timeoutMs = 120000) {
    const hostPubkey = parseNpub(hostNpub);
    if (!hostPubkey) return { ok: false, error: "That is not a valid host npub." };
    if (!/^wss?:\/\/[^\s]{1,300}$/.test(String(url || ""))) return { ok: false, error: "Use the host relay's ws:// URL." };
    const me = this.config.machine;
    const ws = await connectWebSocket(url).catch((error) => { throw new Error(`could not reach ${url}: ${error.message}`); });
    return await new Promise((resolve) => {
      const done = (result) => { clearTimeout(timer); clearInterval(retry); try { ws.close(1000, "paired"); } catch { /* closed */ } resolve(result); };
      const timer = setTimeout(() => done({ ok: false, error: "Timed out: run `pair add` for this desktop's npub on the host, then try again." }), timeoutMs);
      const subscribe = () => { try { ws.send(JSON.stringify(["REQ", "pair", { kinds: [PAIR_KIND], authors: [hostPubkey], "#p": [me.pubkey] }])); } catch { /* closed */ } };
      // The host may not have added us yet: ask again every few seconds. The relay re-prompts for auth at most every 2 s.
      const retry = setInterval(subscribe, 3000);
      ws.on("message", (raw) => {
        let message;
        try { message = JSON.parse(raw); } catch { return; }
        if (message[0] === "AUTH") {
          // Not yet in the group: authenticate as ourselves, which the host allowed when it added our npub.
          const event = finalizeEvent({ kind: 22242, created_at: Math.floor(Date.now() / 1000), tags: [["relay", url], ["challenge", String(message[1])]], content: "" }, me.nsec);
          ws.send(JSON.stringify(["AUTH", event]));
          setTimeout(subscribe, 300);
          return;
        }
        if (message[0] !== "EVENT") return;
        const payload = openPairEvent({ event: eventFromFrame(message), myNsec: me.nsec, hostPubkey });
        if (!payload) return;
        const added = this.addIdentity({ nsec: payload.identity.nsec, label: payload.identity.label, makeDefault: false });
        if (!added.ok && !/already/.test(added.error || "")) return done(added);
        this.config.defaultIdentity = getPublicKey(payload.identity.nsec);
        this.config.pairing.useMachineAuth = true;
        this.config.pairing.hosts[hostPubkey] = { device: String(payload.device || "").slice(0, 60), at: Date.now() };
        this.persist();
        this.setRelay({ mode: "join", url });
        this.restart();
        done({ ok: true, host: payload.device, npub: npubOf(me.pubkey) });
      });
      subscribe();
    });
  }

  /** Bring the set of extra relays in line with config.relay.mirrors. */
  syncMirrors() {
    const wanted = new Set((this.config.relay.mirrors || []).filter(isMirrorUrl));
    const primary = this.relayUrl();
    for (const [url, mirror] of this.mirrors) {
      if (!wanted.has(url) || url === primary) { mirror.stop(); this.mirrors.delete(url); }
    }
    if (!this.running) return;
    for (const url of wanted) {
      if (this.mirrors.has(url) || url === primary) continue;
      const mirror = new RelayMirror({
        url,
        filter: () => { const s = this.space(); return s ? { kinds: [EVENT_KIND], "#p": [s.pubkey], limit: 5000 } : null; },
        onEvent: (event) => this.onEvent(event),
        onAuth: (m, challenge) => {
          const ev = this.authEvent(challenge, url);
          if (!ev || m.answeredChallenge === challenge) return;
          m.answeredChallenge = challenge;
          m.sendRaw(["AUTH", ev]);
          if ((m.authRetries = (m.authRetries || 0) + 1) <= 3) setTimeout(() => m.subscribe(), 300);
        },
        onConnected: (m) => {
          const sent = this.outbox.drain(url, (event) => m.send(event));
          // Also hand over current documents: the relay may have been offline for any of our edits.
          for (const [docId, entry] of this.localDocs()) {
            const cached = this.remote.get(docId);
            if (cached?.event) m.send(cached.event);
          }
          if (sent) this.log(`delivered ${sent} queued document(s) to ${url}`);
          this.changed();
        },
        log: (m) => this.log(m),
      });
      this.mirrors.set(url, mirror);
      mirror.start();
    }
  }

  mirrorStatus() {
    return [...this.mirrors.values()].map((m) => ({ ...m.status(), queued: this.outbox.count(m.url) }));
  }

  publicRelayUrls() {
    const relay = this.config.relay || {};
    if (relay.mode === "off") return [];
    if (relay.networkMode !== "remote" && !relay.allowRemoteAccess) return [];
    const configured = Array.isArray(relay.publicRelays) && relay.publicRelays.length
      ? relay.publicRelays
      : DEFAULT_PUBLIC_RELAYS;
    const urls = [];
    const seen = new Set();
    const add = (u) => {
      const clean = String(u || "").trim().replace(/\/+$/, "");
      if (!clean || seen.has(clean) || !isMirrorUrl(clean)) return;
      seen.add(clean);
      urls.push(clean);
    };
    for (const u of configured) add(u);
    const space = this.space();
    const nip65Relays = space ? this.config.nip65?.[space.pubkey]?.relays : null;
    if (Array.isArray(nip65Relays)) {
      for (const entry of nip65Relays) add(entry?.url);
    }
    return urls.slice(0, 8);
  }

  syncPublicRelays() {
    const wanted = new Set(this.publicRelayUrls());
    const primary = this.relayUrl();
    for (const [url, pub] of this.publicRelays) {
      if (!wanted.has(url) || url === primary) {
        pub.stop();
        this.publicRelays.delete(url);
      }
    }
    if (!this.running) return;
    for (const url of wanted) {
      if (this.publicRelays.has(url) || url === primary) continue;
      const client = new RelayMirror({
        url,
        filter: () => {
          const s = this.space();
          if (!s) return null;
          return {
            kinds: [GIFT_WRAP_KIND],
            "#p": [s.pubkey, this.config.machine.pubkey],
            since: Math.floor(Date.now() / 1000) - 172800 - 300,
            limit: 1000,
          };
        },
        onEvent: (event) => this.onEvent(event),
        onEose: () => {
          if (!this.running) return;
          this.synced = true;
          this.lastSyncAt = Date.now();
          this.pushUnsyncedToPublic();
          if (this.config.folders?.length && typeof this.onFolderChange === "function") this.onFolderChange();
          this.changed();
        },
        onAuth: (m, challenge) => {
          const ev = this.authEvent(challenge, url);
          if (!ev || m.answeredChallenge === challenge) return;
          m.answeredChallenge = challenge;
          m.sendRaw(["AUTH", ev]);
          if ((m.authRetries = (m.authRetries || 0) + 1) <= 3) setTimeout(() => m.subscribe(), 300);
        },
        onConnected: (m) => {
          const sent = this.outbox.drain(url, (event) => m.send(event));
          if (sent) this.log(`delivered ${sent} queued gift-wrap(s) to ${url}`);
          this.changed();
        },
        log: (m) => this.log(m),
      });
      this.publicRelays.set(url, client);
      client.start();
    }
  }

  pushUnsyncedToPublic() {
    if (!this.running || this.publicRelays.size === 0) return;
    for (const [docId, local] of this.localDocs()) {
      const remote = this.remote.get(docId);
      if (remote && remote.updatedAt >= local.updatedAt) continue;
      this.publish(docId, local.payload, local.updatedAt);
    }
    this.publishEndpoint();
  }

  publicRelayStatus() {
    return [...this.publicRelays.values()].map((m) => ({ ...m.status(), queued: this.outbox.count(m.url) }));
  }

  setNatStatus(natStatus) {
    this.natStatus = natStatus || null;
    if (this.running && this.config.relay?.networkMode === "home" && this.config.relay?.allowRemoteAccess && natStatus?.reachableUrl) {
      this.publishEndpoint();
    }
    this.changed();
  }

  publishEndpoint() {
    const relay = this.config.relay || {};
    if (relay.networkMode !== "home" || !relay.allowRemoteAccess) return false;
    const wsUrl = relay.publicEndpoint || this.natStatus?.reachableUrl || "";
    if (!wsUrl) return false;
    const blossomUrl = wsUrl.replace(/^ws(s?):\/\//i, "http$1://");
    return this.publish(
      `endpoint:${this.config.machine.pubkey}`,
      {
        wsUrl,
        blossomUrl,
        externalIp: this.natStatus?.externalIp || "",
        externalPort: this.natStatus?.externalPort || 0,
        natMethod: this.natStatus?.method || "manual",
        updatedAt: Date.now(),
      },
      Date.now(),
    );
  }

  probeTcpEndpoint(wsUrl, timeoutMs = 2500) {
    return new Promise((resolve) => {
      let parsed;
      try {
        parsed = new URL(wsUrl);
      } catch {
        resolve(false);
        return;
      }
      const host = parsed.hostname;
      const port = Number(parsed.port) || (parsed.protocol === "wss:" ? 443 : 80);
      if (!host || !port) { resolve(false); return; }
      const socket = net.connect({ host, port });
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        resolve(ok);
      };
      const timer = setTimeout(() => done(false), timeoutMs);
      timer.unref?.();
      socket.on("connect", () => done(true));
      socket.on("error", () => done(false));
    });
  }

  async probeRemoteEndpoints() {
    if (this.probingEndpoint || this.config.relay?.networkMode !== "remote") return;
    this.probingEndpoint = true;
    try {
      const candidates = [...this.remoteEndpoints.values()]
        .filter((ep) => ep && typeof ep.wsUrl === "string" && /^wss?:\/\//i.test(ep.wsUrl))
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      let chosen = "";
      for (const ep of candidates) {
        const clean = ep.wsUrl.trim().replace(/\/+$/, "");
        if (await this.probeTcpEndpoint(clean)) {
          chosen = clean;
          break;
        }
      }
      if (chosen !== this.verifiedRemoteEndpoint) {
        this.verifiedRemoteEndpoint = chosen;
        this.log(chosen ? `remote direct endpoint reachable: ${chosen}` : "no direct remote endpoint reachable; using public relays");
        if (this.running && chosen && !this.ws && !this.connecting) this.connect();
        if (chosen && this.config.folders?.length && typeof this.onFolderChange === "function") this.onFolderChange();
        this.changed();
      }
    } finally {
      this.probingEndpoint = false;
    }
  }

  connect() {
    if (!this.running || this.ws || this.connecting) return;
    const url = this.relayUrl();
    if (!url) {
      this.scheduleReconnect(5000);
      return;
    }
    this.setError("");
    this.connecting = true;
    const generation = ++this.connectGeneration;
    connectWebSocket(url)
      .then((ws) => {
        if (generation !== this.connectGeneration || !this.running) {
          ws.close(1000, "not running");
          return;
        }
        this.connecting = false;
        this.ws = ws;
        this.connected = true;
        this.lastError = "";
        this.reconnectDelay = 2000;
        this.resolvedUrl = url;
        this.remote.clear();
        ws.on("message", (raw) => this.onMessage(raw));
        ws.on("close", (code, reason) => {
          if (this.ws !== ws) return;
          this.ws = null;
          this.connected = false;
          this.synced = false;
          if (this.running) {
            if (code !== 1000) this.lastError = `relay disconnected (${code}${reason ? `: ${reason}` : ""})`;
            this.scheduleReconnect();
          }
          this.changed();
        });
        this.subscribe();
        this.startPing();
        this.changed();
      })
      .catch((error) => {
        if (generation !== this.connectGeneration) return;
        this.connecting = false;
        this.connected = false;
        const message = String(error && error.message ? error.message : error).slice(0, 300);
        this.lastError = message;
        if (this.running && this.config.relay.mode === "auto" && !this.autoHosting && this.autoRemoteUrl === url
          && /ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|timed out/i.test(message)
          && typeof this.onAutoRemoteFailed === "function") {
          this.onAutoRemoteFailed(url, message);
        }
        if (this.config.relay.networkMode === "remote" && url === this.verifiedRemoteEndpoint
          && /ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|timed out/i.test(message)) {
          this.verifiedRemoteEndpoint = "";
        }
        if (this.running) this.scheduleReconnect();
        this.changed();
      });
  }

  scheduleReconnect(delay) {
    if (!this.running || this.reconnectTimer) return;
    const wait = delay || this.reconnectDelay;
    this.reconnectDelay = Math.min(Math.round(this.reconnectDelay * 1.7), 30000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, wait);
  }

  startPing() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (!this.ws) return;
      if (Date.now() - this.ws.lastSeen > 75000) {
        this.ws.close(1001, "relay timed out");
        return;
      }
      this.ws.ping();
    }, 25000);
    this.pingTimer.unref?.();
  }

  subscribe() {
    const space = this.space();
    if (!this.ws || !space) return;
    this.ws.send(JSON.stringify(["REQ", "sync", { kinds: [EVENT_KIND], "#p": [space.pubkey], limit: 5000 }]));
    // Desktops paired by npub also listen for key rotations from the host that paired them.
    const keyHolders = this.keyHolders();
    if (keyHolders.length) {
      this.ws.send(JSON.stringify(["REQ", "pairing", { kinds: [PAIR_KIND], authors: keyHolders, "#p": [this.config.machine.pubkey] }]));
    }
  }

  /** A host wrapped a (new) group identity to our npub: adopt it if that host is the one we paired with. */
  /** Desktops whose key rotations we accept: hosts we joined, and desktops already paired (they hold the group key). */
  keyHolders() {
    return [...new Set([...Object.keys(this.config.pairing.hosts || {}), ...Object.keys(this.config.pairing.devices || {})])];
  }

  handlePairWrap(event) {
    const hostPubkey = event.pubkey;
    if (!this.keyHolders().includes(hostPubkey) || this.config.pairing.revoked?.[hostPubkey]) return;
    const payload = openPairEvent({ event, myNsec: this.config.machine.nsec, hostPubkey });
    if (!payload) return;
    const pubkey = getPublicKey(payload.identity.nsec);
    if (pubkey === this.config.defaultIdentity) return;
    const added = this.addIdentity({ nsec: payload.identity.nsec, label: payload.identity.label, makeDefault: false });
    if (!added.ok && !/already/.test(added.error || "")) return;
    this.log(`group key rotated by ${payload.device || "the host"}; switching`);
    this.config.defaultIdentity = pubkey;
    this.persist();
    this.restart();
  }

  /**
   * Host: move the group to a new identity and re-wrap it only to the desktops still paired.
   * A desktop that was revoked never receives it, so what it can still read stops at the rotation.
   */
  pairRotate() {
    if (!(this.ws && this.connected)) return { ok: false, error: "Not connected to a relay, so the new key cannot be delivered." };
    const devices = Object.keys(this.config.pairing.devices);
    const fresh = newIdentity("Shared", "rotated");
    const wraps = devices.map((devicePubkey) => buildPairEvent({ hostNsec: this.config.machine.nsec, devicePubkey, identity: fresh, hostDevice: this.config.deviceName }));
    this.config.identities.push(fresh);
    this.config.defaultIdentity = fresh.pubkey;
    this.config.pairing.enforce = true;
    this.config.pairing.useMachineAuth = true;
    this.persist();
    for (const wrap of wraps) {
      this.ws.send(JSON.stringify(["EVENT", wrap]));
      for (const mirror of this.mirrors.values()) mirror.send(wrap);
    }
    setTimeout(() => this.restart(), 800);
    return { ok: true, delivered: devices.length, devices: devices.map(npubOf) };
  }

  onMessage(raw) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (!Array.isArray(message)) return;
    if (message[0] === "EVENT") this.onEvent(eventFromFrame(message));
    else if (message[0] === "AUTH") this.answerAuth(this.ws, message[1], this.resolvedUrl);
    else if (message[0] === "EOSE") this.onEose();
    else if (message[0] === "CLOSED") this.lastError = String(message[2] || "relay closed the subscription").slice(0, 300);
    else if (message[0] === "NOTICE") {
      const text = String(message[1] || "");
      if (text.includes("invalid") || text.includes("error")) this.lastError = text.slice(0, 300);
    }
  }

  onEose() {
    if (!this.connected) return;
    this.synced = true;
    this.lastSyncAt = Date.now();
    // Push local documents the relay has not seen or has an older copy of.
    for (const [docId, local] of this.localDocs()) {
      const remote = this.remote.get(docId);
      if (remote && remote.updatedAt >= local.updatedAt) continue;
      this.publish(docId, local.payload, local.updatedAt);
    }
    this.publishPresence();
    this.replicateMissingBlobs().catch((error) => this.log(`blossom replication: ${error.message}`));
    this.changed();
  }

  onEvent(event) {
    if (!event || !verifyEvent(event)) return;
    const space = this.space();
    if (!space) return;

    if (event.kind === GIFT_WRAP_KIND) {
      if (this.seenWrapIds.has(event.id)) return;
      if (this.seenWrapIds.size > 5000) this.seenWrapIds.clear();
      this.seenWrapIds.add(event.id);
      const unwrapped = giftUnwrap({ event, recipientNsec: space.nsec })
        || giftUnwrap({ event, recipientNsec: this.config.machine.nsec });
      if (!unwrapped || unwrapped.senderPubkey === this.config.machine.pubkey) return;
      const { rumor, senderPubkey } = unwrapped;
      if (rumor.kind !== EVENT_KIND) return;
      const d = tagValue(rumor, "d");
      if (!d.startsWith(TAG_PREFIX + ":")) return;
      const docId = d.slice(TAG_PREFIX.length + 1);
      if (!docId || docId.length > 120) return;
      let envelope;
      try {
        envelope = JSON.parse(rumor.content);
      } catch {
        return;
      }
      this.processEnvelope(docId, envelope, senderPubkey, event);
      return;
    }

    if (event.kind !== EVENT_KIND) return;
    if (tagValue(event, "d").startsWith(PAIR_PREFIX)) { this.handlePairWrap(event); return; }
    const d = tagValue(event, "d");
    if (!d.startsWith(TAG_PREFIX + ":")) return;
    const docId = d.slice(TAG_PREFIX.length + 1);
    if (!docId || docId.length > 120) return;

    let envelope;
    try {
      const conversation = nip44ConversationKey(space.nsec, event.pubkey);
      const plaintext = nip44Decrypt(event.content, conversation);
      envelope = JSON.parse(plaintext);
    } catch (error) {
      this.setError(`could not decrypt ${docId}: ${String(error.message || error).slice(0, 160)}`);
      return;
    }
    this.processEnvelope(docId, envelope, event.pubkey, event);
  }

  processEnvelope(docId, envelope, senderPubkey, event) {
    if (!envelope || envelope.v !== 1 || envelope.docId !== docId) return;
    const updatedAt = Number(envelope.updatedAt);
    if (!Number.isFinite(updatedAt) || updatedAt <= 0) return;

    // Presence carries the sender's own clock so a stored presence event from
    // an offline desktop does not look current just because it arrived now.
    const presenceAt = docId.startsWith("presence:")
      ? Math.min(Date.now(), Number(envelope.payload && envelope.payload.at) || updatedAt)
      : Date.now();
    this.notePeer(senderPubkey, envelope.device, presenceAt);
    this.autoPair(senderPubkey, envelope.device);

    const previous = this.remote.get(docId);
    if (previous && previous.updatedAt >= updatedAt) return;
    this.remote.set(docId, { updatedAt, event, payload: envelope.payload });

    const local = this.localDocs().get(docId);
    if (local && local.updatedAt >= updatedAt) {
      // Our copy is newer; the other machine's clock or edit lost. Re-publish
      // so the relay converges on the winner instead of flip-flopping.
      if (local.updatedAt > updatedAt + 1500) this.publish(docId, local.payload, local.updatedAt);
      return;
    }

    try {
      this.applyRemote(docId, envelope.payload, updatedAt, senderPubkey, envelope.device);
    } catch (error) {
      this.setError(`apply ${docId}: ${String(error.message || error).slice(0, 200)}`);
    }
    this.lastSyncAt = Date.now();
  }

  notePeer(pubkey, device, at) {
    if (!pubkey || pubkey === this.config.machine.pubkey) return;
    const current = this.peers.get(pubkey);
    const wasOnline = current ? (Date.now() - current.lastSeen) <= PEER_ONLINE_MS : false;
    const isNowOnline = (Date.now() - at) <= PEER_ONLINE_MS;
    if (current && current.lastSeen >= at) {
      if (!current.device && device) {
        current.device = String(device).slice(0, 60);
        this.changed();
      }
      return;
    }
    const label = String(device || (current && current.device) || "").slice(0, 60);
    this.peers.set(pubkey, {
      pubkey,
      device: label,
      lastSeen: at,
    });
    if (!wasOnline && isNowOnline && this.config.notify?.peers) {
      sendDesktopNotification({
        title: "Desktop online",
        body: label || pubkey.slice(0, 12),
      }).catch(() => {});
    }
    this.changed();
  }

  publishPresence() {
    if (!this.running || !this.connected) return;
    const now = Date.now();
    this.publish(
      `presence:${this.config.machine.pubkey}`,
      { device: this.config.deviceName, at: now },
      now,
    );
  }

  applyRemote(docId, payload, updatedAt, author, device = "") {
    let needsSave = false;
    // Fold the sender's timestamp into our clock so our next write orders after it.
    if (!this.clock.observe(updatedAt)) this.log(`ignoring clock of ${device || "a desktop"}: ${docId} is dated far in the future`);
    if (docId.startsWith("endpoint:")) {
      if (payload && typeof payload === "object" && typeof payload.wsUrl === "string") {
        this.remoteEndpoints.set(author, { ...payload, device, updatedAt });
        if (this.config.relay?.networkMode === "remote") {
          this.probeRemoteEndpoints().catch(() => {});
        }
        if (this.config.folders?.length && typeof this.onFolderChange === "function") this.onFolderChange();
        this.changed();
      }
      return;
    }
    if (docId.startsWith("identity:")) {
      const pubkey = docId.slice("identity:".length);
      const identity = findIdentity(this.config, pubkey);
      if (payload && payload.deleted === true) {
        if (identity && pubkey !== this.config.defaultIdentity) {
          this.config.identities = this.config.identities.filter((entry) => entry.pubkey !== pubkey);
          needsSave = true;
        }
      } else if (payload && typeof payload.nsec === "string" && getPublicKey(payload.nsec) === pubkey) {
        if (identity) {
          // Preserve each machine's own local alias for an already-known key.
          if (identity.nsec !== payload.nsec && updatedAt > (identity.updatedAt || 0)) {
            identity.nsec = payload.nsec;
            identity.updatedAt = updatedAt;
            needsSave = true;
          }
        } else {
          this.config.identities.push({
            pubkey,
            nsec: payload.nsec,
            label: String(payload.label || "Identity").slice(0, 60),
            createdAt: Number(payload.createdAt) || updatedAt,
            updatedAt,
            source: "synced",
          });
          needsSave = true;
          this.log(`added synced identity ${pubkey.slice(0, 12)}…`);
        }
      }
    } else if (docId === "look") {
      if (payload && typeof payload === "object") {
        this.config.look.lastPublished = { ...payload, updatedAt };
        this.config.look.lastAppliedAt = Date.now();
        this.appliedLook = payload;
        this.lastLookAppliedAt = Date.now();
        if (payload.barLayout && !this.config.sync.autoApplyBarLayout) {
          this.pendingBarLayout = payload.barLayout;
          this.config.look.pendingBarLayout = payload.barLayout;
        }
        needsSave = true;
        if (this.config.sync.applyLook) {
          this.lookApplying = true;
          let undoSnapshot = null;
          let lookWillChange = false;
          captureLook()
            .then(async (current) => {
              lookWillChange = lookDiffers(current, payload);
              if (!this.paths.snapshots) return;
              undoSnapshot = await saveSnapshot(this.paths.snapshots, "look", current, `${current.theme || "look"}`).catch(() => null);
            })
            .then(() => this.resolveWallpaperBlob(payload))
            .then((resolved) => applyLook(resolved, { applyBarLayout: this.config.sync.autoApplyBarLayout, log: this.log }))
            .then(async (results) => {
              const failure = results.find((result) => result.ok === false);
              if (failure) this.setError(`${failure.action}: ${failure.error || "failed"}`.slice(0, 300));
              // Record the post-apply state as the baseline for local change
              // detection. If the theme was not installed and nothing changed,
              // this still stops the poller from claiming the remote look lost.
              try {
                this.lastCapturedLook = await captureLook();
              } catch {
                this.lastCapturedLook = null;
              }
              this.lookApplying = false;
              this.changed();
              // Only offer Undo when the look really changed: replay at connect
              // re-delivers the current look and must stay silent.
              if (lookWillChange && !failure) this.offerUndo({ what: "look & feel", category: "look", snapshot: undoSnapshot, from: device });
            })
            .catch((error) => {
              this.lookApplying = false;
              this.setError(String(error.message || error).slice(0, 300));
            });
        }
      }
    } else if (docId.startsWith("agent:")) {
      if (payload && typeof payload === "object" && payload.nsec) {
        this.pendingAgentDocs.set(docId, { payload, updatedAt });
        if (this.agentApplyTimer) clearTimeout(this.agentApplyTimer);
        this.agentApplyTimer = setTimeout(() => this.flushAgentDocs(), 900);
        this.agentApplyTimer.unref?.();
      }
    } else if (docId.startsWith("ai-config:")) {
      if (payload && typeof payload === "object" && payload.id && typeof payload.content === "string") {
        const prev = this.config.aiConfigs.configs[payload.id];
        if (!prev || updatedAt > (prev.updatedAt || 0) || prev.digest !== payload.digest) {
          this.aiConfigDocsCache.set(docId, { payload, updatedAt });
          if (this.config.sync.applyAiConfigs) {
            this.aiConfigApplying = true;
            let undoSnapshot = null;
            readPortableAiConfigs()
              .then(async (current) => {
                const match = current.find((item) => item.id === payload.id);
                if (match && this.paths.snapshots) {
                  undoSnapshot = await saveSnapshot(this.paths.snapshots, "ai-configs", { configs: [match] }, payload.id).catch(() => null);
                }
              })
              .then(() => applyPortableAiConfig(payload))
              .then((res) => {
                if (res.ok) {
                  this.offerUndo({ what: `AI config ${payload.id}`, category: "ai-configs", snapshot: undoSnapshot, from: device });
                  this.config.aiConfigs.configs[payload.id] = { digest: payload.digest, updatedAt };
                  this.config.aiConfigs.lastAppliedAt = Date.now();
                  this.persist();
                  if (this.config.notify?.updates) {
                    sendDesktopNotification({
                      title: "AI config synced",
                      body: payload.id,
                    }).catch(() => {});
                  }
                } else if (res.error) {
                  this.setError(res.error);
                }
              })
              .catch((error) => this.setError(String(error.message || error).slice(0, 200)))
              .finally(() => {
                this.aiConfigApplying = false;
                this.changed();
              });
          }
        }
      }
    } else if (docId.startsWith("ai-skill:")) {
      if (payload && typeof payload === "object" && payload.scope && payload.name) {
        const skillId = `${payload.scope}:${payload.name}`;
        const prev = this.config.aiConfigs.skills[skillId];
        if (!prev || (prev.digest !== payload.digest && updatedAt >= (prev.updatedAt || 0))) {
          this.aiConfigDocsCache.set(docId, { payload, updatedAt });
          if (this.config.sync.applyAiConfigs) {
            this.aiConfigApplying = true;
            this.applyRemoteSkill(payload, updatedAt)
              .catch((error) => this.setError(`ai-skill ${skillId}: ${String(error.message || error).slice(0, 200)}`))
              .finally(() => {
                this.aiConfigApplying = false;
                this.changed();
              });
          }
        }
      }
    } else if (docId.startsWith("ai-mcp:")) {
      if (this.config.sync.mcpConfigs && payload && typeof payload === "object" && payload.id && payload.mcpServers) {
        this.config.aiConfigs.mcp = this.config.aiConfigs.mcp || {};
        const prev = this.config.aiConfigs.mcp[payload.id];
        if (!prev || updatedAt > (prev.updatedAt || 0) || prev.digest !== payload.digest) {
          this.aiConfigDocsCache.set(docId, { payload, updatedAt });
          if (this.config.sync.applyAiConfigs) {
            this.aiConfigApplying = true;
            applyPortableMcpConfig(payload)
              .then((res) => {
                if (res.ok) {
                  this.config.aiConfigs.mcp[payload.id] = { digest: payload.digest, updatedAt };
                  this.config.aiConfigs.lastAppliedAt = Date.now();
                  this.persist();
                } else if (res.error) {
                  this.setError(res.error);
                }
              })
              .catch((error) => this.setError(String(error.message || error).slice(0, 200)))
              .finally(() => {
                this.aiConfigApplying = false;
                this.changed();
              });
          }
        }
      }
    } else if (docId.startsWith("clipboard:")) {
      // Never stored or replayed: written to the clipboard once, and only if it is fresh and safe.
      if (this.config.clipboard.receive && this.clipboardApply
          && clipboardShouldApply({ payload, selfDevice: this.selfId(), lastText: this.lastClipboard })) {
        this.lastClipboard = payload.text;
        this.clipboardApply(payload.text);
        this.log(`clipboard received from ${device || "another desktop"} (${payload.text.length} chars)`);
      }
    } else if (docId.startsWith("inventory:")) {
      if (this.config.sync.inventory && payload && typeof payload === "object" && payload.v === INVENTORY_VERSION
          && typeof payload.device === "string" && /^[0-9a-f]{64}$/.test(payload.deviceId || "") && payload.packages && Array.isArray(payload.packages.native)) {
        const key = this.keyOf(payload);
        const prev = this.config.inventory.devices[key];
        if (!prev || updatedAt >= (prev.capturedAt || 0)) {
          this.inventoryDocsCache.set(docId, { payload, updatedAt });
          this.config.inventory.devices[key] = payload;
          needsSave = true;
        }
      }
    } else if (docId.startsWith("session:")) {
      if (this.config.sync.session && payload && typeof payload === "object" && payload.v === SESSION_VERSION
          && typeof payload.device === "string" && /^[0-9a-f]{64}$/.test(payload.deviceId || "") && Array.isArray(payload.windows)) {
        const key = this.keyOf(payload);
        const prev = this.config.session.devices[key];
        if (!prev || updatedAt >= (prev.capturedAt || 0)) {
          this.sessionDocsCache.set(docId, { payload, updatedAt });
          this.config.session.devices[key] = payload;
          needsSave = true;
          if (!this.isSelf(payload)) this.onSessionReceived?.(payload);
        }
      }
    } else if (docId.startsWith("folder:")) {
      if (this.config.sync.folders && payload && typeof payload === "object") {
        const entry = sanitizeFolderEntry(payload, {
          homeDir: homeDir(),
          groupPubkey: this.config.defaultIdentity,
          npub: encodeNpub(this.config.defaultIdentity),
        });
        if (entry && entry.id === docId.slice("folder:".length)) {
          const list = Array.isArray(this.config.folders) ? this.config.folders : [];
          const index = list.findIndex((item) => item && item.id === entry.id);
          const prev = index >= 0 ? list[index] : null;
          if (!prev || Number(entry.updatedAt) > Number(prev.updatedAt || 0)) {
            this.folderDocsCache.set(docId, { payload: entry, updatedAt });
            if (entry.deleted) {
              if (index >= 0) list.splice(index, 1);
            } else if (index >= 0) {
              list[index] = entry;
            } else {
              list.push(entry);
            }
            this.config.folders = list;
            needsSave = true;
            this.onFolderChange?.(entry);
          }
        }
      }
    } else if (docId.startsWith("handoff:")) {
      if (payload && typeof payload === "object" && payload.id) {
        this.handoffDocsCache.set(docId, { payload, updatedAt });
        const list = Array.isArray(this.config.handoff?.history) ? this.config.handoff.history : [];
        const without = list.filter((entry) => entry.id !== payload.id);
        this.config.handoff.history = [payload, ...without].slice(0, MAX_HANDOFF_HISTORY);
        needsSave = true;
      }
    } else if (docId.startsWith("dotfile:")) {
      if (this.config.sync.dotfiles && payload && typeof payload === "object" && payload.id && typeof payload.content === "string") {
        const prev = this.config.dotfiles?.digests?.[payload.id];
        if (!prev || updatedAt > (prev.updatedAt || 0) || prev.digest !== payload.digest) {
          this.dotfileDocsCache.set(docId, { payload, updatedAt });
          if (this.config.sync.applyDotfiles) {
            this.dotfileApplying = true;
            this.applyRemoteDotfile(payload, updatedAt, device)
              .catch((error) => this.setError(String(error.message || error).slice(0, 200)))
              .finally(() => {
                this.dotfileApplying = false;
                this.changed();
              });
          }
        }
      }
    } else if (docId.startsWith("custom-plugin:")) {
      if (this.config.sync.customPlugins && this.config.sync.blossom && payload?.id && payload?.blob) {
        this.dotfileDocsCache.set(docId, { payload, updatedAt });
        this.resolveEncryptedBlob(payload.blob)
          .then((gzipped) => applyCustomPlugin(payload.id, gzipped, payload.digest || ""))
          .then((res) => {
            if (!res.ok && res.error) this.setError(`custom-plugin ${payload.id}: ${res.error}`);
            else this.changed();
          })
          .catch((error) => this.setError(`custom-plugin ${payload.id}: ${error.message}`));
      }
    } else if (docId.startsWith("drop:")) {
      if (this.config.sync.drop && payload && typeof payload === "object" && payload.id) {
        if (payload.deleted === true) {
          this.config.drop.history = pruneDropHistory(
            this.config.drop.history.filter((entry) => entry.id !== payload.id),
          );
          this.dropDocsCache.delete(docId);
          needsSave = true;
        } else {
          this.dropDocsCache.set(docId, { payload, updatedAt });
          const alreadyKnown = this.config.drop.history.some((entry) => entry.id === payload.id);
          const item = {
            id: String(payload.id),
            kind: String(payload.kind || "file"),
            name: sanitizeDropFilename(payload.name || "drop.bin"),
            mime: String(payload.mime || "application/octet-stream"),
            size: Number(payload.size) || 0,
            sender: String(payload.sender || ""),
            senderPubkey: String(payload.senderPubkey || author || ""),
            createdAt: Number(payload.createdAt || updatedAt) || updatedAt,
            text: typeof payload.text === "string" ? payload.text : undefined,
            blob: payload.blob || undefined,
          };
          this.config.drop.history = pruneDropHistory([item, ...this.config.drop.history]);
          needsSave = true;
          if (!alreadyKnown && item.senderPubkey !== this.config.machine.pubkey) {
            if (this.config.notify?.drops) {
              sendDesktopNotification({
                title: `Drop from ${item.sender || "peer"}`,
                body: item.kind === "text" && item.text ? item.text.slice(0, 120) : item.name,
              }).catch(() => {});
            }
            if (this.config.sync.autoCopyDrops && item.kind === "text" && typeof item.text === "string") {
              writeClipboard({ mime: "text/plain", text: item.text }).catch(() => {});
            }
          }
        }
      }
    } else if (docId.startsWith("store:")) {
      const key = docId.slice("store:".length);
      if (payload && payload.deleted === true) {
        if (this.config.store[key]) {
          delete this.config.store[key];
          needsSave = true;
        }
      } else if (payload && Object.prototype.hasOwnProperty.call(payload, "value")) {
        const existing = this.config.store[key];
        const verdict = judgeStoreWrite(existing, { value: payload.value, updatedAt, parent: payload.parent });
        if (verdict.conflict) {
          // Both desktops changed this key from versions the other never saw. The newer write still wins so the
          // group converges, but the other value is kept so the user can pick.
          const winnerIsRemote = verdict.accept;
          this.config.storeConflicts[key] = {
            local: { value: existing.value, updatedAt: existing.updatedAt },
            remote: { value: payload.value, updatedAt, device },
            winner: winnerIsRemote ? "remote" : "local",
            at: Date.now(),
          };
          this.log(`store ${key}: concurrent edits (kept the ${winnerIsRemote ? "incoming" : "local"} value; both saved)`);
          needsSave = true;
        }
        if (verdict.accept) {
          this.config.store[key] = { value: payload.value, updatedAt };
          needsSave = true;
        }
      }
    }

    if (needsSave) {
      this.persist();
      this.mirrorStore();
      this.changed();
    }
  }

  async flushAgentDocs() {
    this.agentApplyTimer = null;
    const allEntries = Array.from(this.pendingAgentDocs.values());
    this.pendingAgentDocs.clear();
    if (allEntries.length === 0) return;

    const entries = [];
    for (const entry of allEntries) {
      const id = normalizeAgent(entry.payload).id;
      const seen = this.config.agents.docs?.[id];
      if (seen && seen.updatedAt > entry.updatedAt) {
        // The local agent is newer. Send it back so the relay converges.
        const cached = this.agentDocsCache.get(`agent:${safePart(id)}`);
        if (cached) this.publishNow(`agent:${safePart(id)}`, cached.payload, cached.updatedAt);
        continue;
      }
      entries.push(entry);
    }
    if (entries.length === 0) return;

    const agents = entries.map((entry) => ({ ...entry.payload, updatedAt: entry.updatedAt }));
    const result = await mergeAgents(agents);
    if (!result.ok) {
      this.setError(`agents: ${result.error}`.slice(0, 300));
      // Keep the batch and try again: a missing or still-being-written file
      // should not discard identities another desktop just sent.
      for (const entry of entries) this.pendingAgentDocs.set(`retry:${Date.now()}:${Math.random()}`, entry);
      if (this.agentApplyTimer) clearTimeout(this.agentApplyTimer);
      this.agentApplyTimer = setTimeout(() => this.flushAgentDocs(), 10000);
      this.agentApplyTimer.unref?.();
      return;
    }
    // Mark the merged local file as already seen at the remote revision so the
    // capture poll does not bounce it straight back to the relay.
    const settings = await readAgentSettings();
    for (const agent of settings.agents.map(normalizeAgent)) {
      const fp = agentFingerprint(agent);
      const existing = this.config.agents.docs?.[agent.id];
      const remoteEntry = entries.find((entry) => normalizeAgent(entry.payload).id === agent.id);
      this.config.agents.docs = this.config.agents.docs || {};
      this.config.agents.docs[agent.id] = {
        hash: fp,
        updatedAt: remoteEntry ? remoteEntry.updatedAt : existing?.updatedAt || Date.now(),
      };
    }
    if (result.changed > 0) {
      this.config.agents.lastAppliedAt = Date.now();
      this.persist();
      this.log(`applied ${result.changed} synced agent identit${result.changed === 1 ? "y" : "ies"}`);
      if (this.config.sync.applyAgents) {
        const rewire = await rewireAgentMcp(this.log);
        if (!rewire.ok) this.setError(`agent MCP rewire: ${rewire.error}`.slice(0, 300));
        else this.config.agents.lastRewireAt = Date.now();
        this.persist();
      }
      this.changed();
    }
  }

  // ------------------------------------------------------------ local docs

  localDocs() {
    const docs = new Map();
    if (this.config.sync.identities) {
      for (const identity of this.config.identities) {
        docs.set(`identity:${identity.pubkey}`, {
          payload: {
            pubkey: identity.pubkey,
            nsec: identity.nsec,
            label: identity.label,
            createdAt: identity.createdAt,
            source: identity.source || "imported",
          },
          updatedAt: Number(identity.updatedAt) || Number(identity.createdAt) || 1,
        });
      }
    }
    if (this.config.sync.look && this.config.look.lastPublished) {
      const look = this.config.look.lastPublished;
      docs.set("look", { payload: look, updatedAt: Number(look.updatedAt) || Number(this.config.look.lastAppliedAt) || 1 });
    }
    if (this.config.sync.store) {
      for (const [key, entry] of Object.entries(this.config.store)) {
        if (!entry || typeof entry !== "object") continue;
        docs.set(`store:${key}`, { payload: { value: entry.value }, updatedAt: Number(entry.updatedAt) || 1 });
      }
    }
    if (this.config.sync.agents) {
      for (const [docId, entry] of this.agentDocsCache) docs.set(docId, entry);
    }
    if (this.config.sync.aiConfigs) {
      for (const [docId, entry] of this.aiConfigDocsCache) docs.set(docId, entry);
    }
    if (this.config.sync.session) {
      for (const [docId, entry] of this.sessionDocsCache) docs.set(docId, entry);
    }
    if (this.config.sync.inventory) {
      for (const [docId, entry] of this.inventoryDocsCache) docs.set(docId, entry);
    }
    if (this.config.sync.folders) {
      for (const folder of this.config.folders || []) {
        if (!folder || !folder.id || folder.deleted) continue;
        docs.set(`folder:${folder.id}`, { payload: folder, updatedAt: Number(folder.updatedAt) || 1 });
      }
      for (const [docId, entry] of this.folderDocsCache) {
        if (entry?.payload?.deleted) docs.set(docId, entry);
      }
    }
    return docs;
  }

  publish(docId, payload, updatedAt) {
    const space = this.space();
    const anyMirror = [...this.mirrors.values()].some((m) => m.connected) || this.mirrors.size > 0;
    const anyPublic = [...this.publicRelays.values()].some((m) => m.connected) || this.publicRelays.size > 0;
    if (!space || (!(this.ws && this.connected) && !anyMirror && !anyPublic)) return false;
    const category = categoryFor(docId);
    if (category !== "presence" && !this.config.sync[category]) return false;
    const envelope = { v: 1, docId, updatedAt, device: this.config.deviceName, payload };
    const plaintext = JSON.stringify(envelope);
    if (plaintext.length > DOC_MAX) {
      this.setError(`${docId} is too large to sync`);
      return false;
    }

    let delivered = false;
    let event = null;
    if ((this.ws && this.connected) || anyMirror) {
      let content;
      try {
        const conversation = nip44ConversationKey(this.config.machine.nsec, space.pubkey);
        content = nip44Encrypt(plaintext, conversation);
      } catch (error) {
        this.setError(`encrypt ${docId}: ${String(error.message || error).slice(0, 200)}`);
        return false;
      }
      event = finalizeEvent(
        {
          kind: EVENT_KIND,
          created_at: Math.floor(Date.now() / 1000),
          tags: [
            ["d", `${TAG_PREFIX}:${docId}`],
            ["p", space.pubkey],
            ["client", "omarchy-nostr-sync"],
          ],
          content,
        },
        this.config.machine.nsec,
      );
      if (this.ws && this.connected) {
        this.ws.send(JSON.stringify(["EVENT", event]));
        delivered = true;
      }
      for (const [url, mirror] of this.mirrors) {
        if (mirror.send(event)) delivered = true;
        else this.outbox.add(url, docId, event); // sent on reconnect, newest per document only
      }
    }

    if (anyPublic && this.config.relay?.useGiftWrapOnPublic !== false) {
      const rumor = createRumor({
        pubkey: this.config.machine.pubkey,
        kind: EVENT_KIND,
        tags: [["d", `${TAG_PREFIX}:${docId}`]],
        content: plaintext,
      });
      if (JSON.stringify(rumor).length <= GIFT_WRAP_DOC_MAX) {
        try {
          const wrap = giftWrap({
            senderNsec: this.config.machine.nsec,
            recipientPubkey: space.pubkey,
            rumor,
          });
          this.seenWrapIds.add(wrap.id);
          for (const [url, pub] of this.publicRelays) {
            if (pub.send(wrap)) delivered = true;
            else this.outbox.add(url, docId, wrap);
          }
          if (!event) event = wrap;
        } catch (error) {
          this.log(`giftwrap ${docId}: ${error.message}`);
        }
      } else {
        this.log(`skipping public gift-wrap for oversized ${docId}`);
      }
    }

    this.remote.set(docId, { updatedAt, event, payload });
    return delivered || this.mirrors.size > 0 || this.publicRelays.size > 0;
  }

  publishNow(docId, payload, updatedAt) {
    const stamp = updatedAt || Date.now();
    const ok = this.publish(docId, payload, stamp);
    if (!ok) this.log(`queued ${docId} until the relay is reachable`);
    this.changed();
    return ok;
  }

  // ------------------------------------------------------------ public API

  addIdentity({ nsec, label, makeDefault = false }) {
    let pubkey;
    try {
      pubkey = getPublicKey(nsec);
    } catch {
      return { ok: false, error: "That is not a valid Nostr secret key." };
    }
    let identity = findIdentity(this.config, pubkey);
    if (identity) {
      return { ok: false, error: "That identity is already in the vault." };
    }
    const now = Date.now();
    identity = {
      pubkey,
      nsec,
      label: String(label || "Identity").trim().slice(0, 60) || "Identity",
      createdAt: now,
      updatedAt: now,
      source: "imported",
    };
    this.config.identities.push(identity);
    if (makeDefault) this.config.defaultIdentity = pubkey;
    this.persist();
    this.publishNow(`identity:${pubkey}`, {
      pubkey, nsec, label: identity.label, createdAt: now, source: identity.source,
    }, now);
    if (makeDefault) this.restart();
    return { ok: true, identity: publicIdentity(identity, this.config.defaultIdentity) };
  }

  generateIdentity({ label } = {}) {
    const identity = newIdentity(label || "Identity", "generated");
    this.config.identities.push(identity);
    this.persist();
    this.publishNow(`identity:${identity.pubkey}`, {
      pubkey: identity.pubkey, nsec: identity.nsec, label: identity.label,
      createdAt: identity.createdAt, source: identity.source,
    }, identity.updatedAt);
    return { ok: true, identity: publicIdentity(identity, this.config.defaultIdentity) };
  }

  deleteIdentity(pubkey) {
    const identity = findIdentity(this.config, pubkey);
    if (!identity) return { ok: false, error: "Unknown identity." };
    if (pubkey === this.config.defaultIdentity) {
      return { ok: false, error: "The sync identity cannot be deleted. Choose another default first." };
    }
    const now = Date.now();
    this.config.identities = this.config.identities.filter((entry) => entry.pubkey !== pubkey);
    this.persist();
    this.publishNow(`identity:${pubkey}`, { deleted: true }, now);
    return { ok: true };
  }

  renameIdentity(pubkey, label) {
    const identity = findIdentity(this.config, pubkey);
    if (!identity) return { ok: false, error: "Unknown identity." };
    identity.label = String(label || "").trim().slice(0, 60) || identity.label;
    identity.updatedAt = Date.now();
    this.persist();
    this.publishNow(`identity:${pubkey}`, {
      pubkey, nsec: identity.nsec, label: identity.label,
      createdAt: identity.createdAt, source: identity.source,
    }, identity.updatedAt);
    return { ok: true };
  }

  setDefaultIdentity(pubkey) {
    const identity = findIdentity(this.config, pubkey);
    if (!identity) return { ok: false, error: "Unknown identity." };
    if (this.config.defaultIdentity === pubkey) return { ok: true, changed: false };
    this.config.defaultIdentity = pubkey;
    this.persist();
    // A different sync identity is a different encrypted space. Re-encrypt
    // every document for it and start clean on the relay subscription.
    this.restart();
    return { ok: true, changed: true };
  }

  setRelay({ mode, networkMode, url, port, autoDiscover, autoConnect, remoteUrl, remoteBlossomUrl, offLanFallback, allowRemoteAccess, publicRelays, publicEndpoint, useGiftWrapOnPublic, stunServers, ipEchoUrls } = {}) {
    const relay = this.config.relay;
    let changed = false;
    let publicChanged = false;
    if (mode && ["auto", "host", "join", "off"].includes(mode) && mode !== relay.mode) {
      relay.mode = mode;
      changed = true;
    }
    if (networkMode && ["home", "remote"].includes(networkMode) && networkMode !== relay.networkMode) {
      relay.networkMode = networkMode;
      if (networkMode === "home") this.verifiedRemoteEndpoint = "";
      else this.probeRemoteEndpoints().catch(() => {});
      changed = true;
      publicChanged = true;
    }
    if (typeof allowRemoteAccess === "boolean" && allowRemoteAccess !== relay.allowRemoteAccess) {
      relay.allowRemoteAccess = allowRemoteAccess;
      changed = true;
      publicChanged = true;
    }
    if (typeof useGiftWrapOnPublic === "boolean" && useGiftWrapOnPublic !== relay.useGiftWrapOnPublic) {
      relay.useGiftWrapOnPublic = useGiftWrapOnPublic;
      changed = true;
    }
    if (typeof publicEndpoint === "string" && publicEndpoint.trim() !== relay.publicEndpoint) {
      const next = publicEndpoint.trim().slice(0, 300);
      if (!next || /^wss?:\/\//i.test(next)) {
        relay.publicEndpoint = next;
        changed = true;
      }
    }
    if (Array.isArray(publicRelays)) {
      const next = publicRelays
        .map((u) => String(u).trim().replace(/\/+$/, ""))
        .filter((u) => isMirrorUrl(u))
        .slice(0, 8);
      if (JSON.stringify(next) !== JSON.stringify(relay.publicRelays || [])) {
        relay.publicRelays = next;
        changed = true;
        publicChanged = true;
      }
    }
    if (Array.isArray(stunServers)) {
      relay.stunServers = stunServers.map((s) => String(s).trim()).filter(Boolean).slice(0, 6);
      changed = true;
    }
    if (Array.isArray(ipEchoUrls)) {
      relay.ipEchoUrls = ipEchoUrls.map((u) => String(u).trim()).filter((u) => /^https?:\/\//i.test(u)).slice(0, 6);
      changed = true;
    }
    if (typeof url === "string" && url.trim() !== relay.url) {
      relay.url = url.trim().slice(0, 500);
      changed = true;
    }
    if (typeof remoteUrl === "string" && remoteUrl.trim() !== relay.remoteUrl) {
      const next = remoteUrl.trim().slice(0, 500);
      if (!next || /^wss?:\/\//i.test(next)) {
        relay.remoteUrl = next;
        changed = true;
      }
    }
    if (typeof remoteBlossomUrl === "string" && remoteBlossomUrl.trim() !== relay.remoteBlossomUrl) {
      const next = remoteBlossomUrl.trim().slice(0, 500);
      if (!next || /^https?:\/\//i.test(next)) {
        relay.remoteBlossomUrl = next;
        changed = true;
      }
    }
    if (typeof offLanFallback === "boolean" && offLanFallback !== relay.offLanFallback) {
      relay.offLanFallback = offLanFallback;
      changed = true;
    }
    if (port !== undefined && Number(port) !== relay.port) {
      const value = Number(port);
      if (Number.isInteger(value) && value >= 1024 && value <= 65535) {
        relay.port = value;
        changed = true;
      }
    }
    if (typeof autoDiscover === "boolean" && autoDiscover !== relay.autoDiscover) {
      relay.autoDiscover = autoDiscover;
      changed = true;
    }
    const autoConnectChanged = typeof autoConnect === "boolean" && autoConnect !== relay.autoConnect;
    if (autoConnectChanged) {
      relay.autoConnect = autoConnect;
      changed = true;
    }
    if (changed) {
      this.persist();
      if (publicChanged) this.syncPublicRelays();
      this.changed();
    }
    // Turning auto-connect off leaves a discovered connection running; drop
    // it and wait for the user to pick a relay explicitly.
    if (autoConnectChanged && !relay.autoConnect && !relay.url) this.restart();
    return { ok: true, restartRelay: changed };
  }

  setSyncOption(key, value) {
    if (!(key in this.config.sync)) return { ok: false, error: "Unknown sync option." };
    if (typeof this.config.sync[key] !== "boolean") return { ok: false, error: "Not a boolean option." };
    this.config.sync[key] = !!value;
    if (key === "blossom" && this.blossom) this.blossom.setEnabled(!!value);
    this.persist();
    if (key === "look" && value) this.pollLook();
    if (key === "agents" && value) this.pollAgents();
    if (key === "aiConfigs" && value) this.pollAiConfigs();
    if (key === "dotfiles" && value) this.pollDotfiles();
    if (key === "customPlugins" && value) this.pollDotfiles();
    if (key === "blossom" && value && this.config.sync.look) this.pollLook();
    this.changed();
    return { ok: true };
  }

  blossomBaseUrl() {
    const relay = this.config.relay || {};
    const currentUrl = this.relayUrl();
    if (relay.offLanFallback && relay.remoteUrl && currentUrl === relay.remoteUrl.replace(/\/+$/, "") && relay.remoteBlossomUrl) {
      return relay.remoteBlossomUrl.trim().replace(/\/+$/, "");
    }
    if (!currentUrl && relay.networkMode === "remote") {
      if (relay.remoteBlossomUrl) return relay.remoteBlossomUrl.trim().replace(/\/+$/, "");
      const latestEndpoint = [...this.remoteEndpoints.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
      if (latestEndpoint?.blossomUrl) return String(latestEndpoint.blossomUrl).trim().replace(/\/+$/, "");
    }
    return deriveBlossomUrl(currentUrl);
  }

  async uploadEncryptedBlob(buffer, mime = "application/octet-stream") {
    if (!this.config.sync.blossom || !this.blossom) {
      throw new Error("Blossom is disabled.");
    }
    const raw = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    if (raw.length > MAX_BLOB_BYTES) throw new Error("Blob exceeds 64 MiB Blossom limit.");
    const enc = encryptBlob(raw);
    await this.blossom.putBuffer(enc.ciphertext, {
      type: "application/octet-stream",
      pubkey: this.config.defaultIdentity,
    });
    const space = this.space();
    const baseUrl = this.blossomBaseUrl();
    const isRemoteHost = !this.autoHosting && this.config.relay.mode !== "host" && baseUrl;
    if (isRemoteHost && space && space.nsec) {
      await uploadBlob({
        baseUrl,
        buffer: enc.ciphertext,
        mime: "application/octet-stream",
        secret: space.nsec,
      }).catch((error) => this.log(`blossom upload skipped: ${error.message}`));
    }
    return {
      sha256: enc.ciphertextSha256,
      plaintextSha256: enc.plaintextSha256,
      key: enc.keyHex,
      iv: enc.ivHex,
      tag: enc.tagHex,
      mime,
      size: enc.size,
    };
  }

  async resolveEncryptedBlob(blob) {
    if (!blob || !/^[0-9a-f]{64}$/.test(blob.sha256 || "")) {
      throw new Error("Invalid blob descriptor.");
    }
    let ciphertext = this.blossom ? await this.blossom.getBuffer(blob.sha256) : null;
    if (!ciphertext) {
      const space = this.space();
      const baseUrl = this.blossomBaseUrl();
      if (!baseUrl || !space || !space.nsec) {
        throw new Error("Blob not available locally and no Blossom host is connected.");
      }
      ciphertext = await downloadBlob({ baseUrl, sha256: blob.sha256, secret: space.nsec });
      if (this.blossom) {
        await this.blossom.putBuffer(ciphertext, {
          type: "application/octet-stream",
          pubkey: space.pubkey,
        });
      }
    }
    return decryptBlob(ciphertext, {
      keyHex: blob.key,
      ivHex: blob.iv,
      tagHex: blob.tag,
    });
  }

  setNotifyOption(key, value) {
    if (!this.config.notify || !(key in this.config.notify)) {
      return { ok: false, error: "Unknown notification option." };
    }
    this.config.notify[key] = !!value;
    this.persist();
    this.changed();
    return { ok: true };
  }

  async publishDrop({ kind, name, mime, buffer, text = "" }) {
    if (!this.config.sync.drop) return { ok: false, error: "Drop sync is disabled." };
    const id = `${Date.now()}-${randomBytes(4).toString("hex")}`;
    const createdAt = Date.now();
    const safeName = sanitizeDropFilename(name, kind === "text" ? "clipboard.txt" : "drop.bin");
    const size = buffer ? buffer.length : Buffer.byteLength(text, "utf8");
    const item = {
      id,
      kind,
      name: safeName,
      mime: String(mime || "application/octet-stream"),
      size,
      sender: this.config.deviceName,
      senderPubkey: this.config.machine.pubkey,
      createdAt,
    };
    if (kind === "text" && size <= INLINE_TEXT_MAX) {
      item.text = text;
    } else {
      item.blob = await this.uploadEncryptedBlob(buffer, item.mime);
    }
    const docId = `drop:${id}`;
    this.dropDocsCache.set(docId, { payload: item, updatedAt: createdAt });
    this.config.drop.history = pruneDropHistory([item, ...this.config.drop.history]);
    this.persist();
    this.publishNow(docId, item, createdAt);
    this.changed();
    return { ok: true, item };
  }

  async sendDropClipboard() {
    const captured = await captureClipboard();
    return this.publishDrop(captured);
  }

  async sendDropFile(filePath) {
    const raw = await readFile(filePath);
    const mime = mimeForPath(filePath, "application/octet-stream");
    const name = sanitizeDropFilename(filePath, "file.bin");
    return this.publishDrop({ kind: "file", name, mime, buffer: raw });
  }

  async sendDropLatestScreenshot() {
    const shotPath = await findLatestScreenshot();
    return this.sendDropFile(shotPath);
  }

  async pullDrop(dropId, { copy = false, outDir = "" } = {}) {
    const history = pruneDropHistory(this.config.drop.history);
    const item = dropId
      ? history.find((entry) => entry.id === dropId)
      : history[0];
    if (!item) return { ok: false, error: "No matching drop found." };
    let data = null;
    if (typeof item.text === "string") {
      data = Buffer.from(item.text, "utf8");
    } else if (item.blob) {
      data = await this.resolveEncryptedBlob(item.blob);
    } else {
      return { ok: false, error: "Drop has no payload." };
    }
    if (copy) {
      if (item.kind === "text") {
        await writeClipboard({ mime: "text/plain", text: data.toString("utf8") });
      } else {
        await writeClipboard({ mime: item.mime, buffer: data });
      }
      return { ok: true, id: item.id, copied: true };
    }
    const targetDir = outDir || join(homeDir(), "Downloads");
    await mkdir(targetDir, { recursive: true });
    const outPath = join(targetDir, sanitizeDropFilename(item.name));
    await writeFile(outPath, data, { mode: 0o600 });
    return { ok: true, id: item.id, outPath, size: data.length };
  }

  clearDrops() {
    const now = Date.now();
    for (const item of this.config.drop.history) {
      this.publishNow(`drop:${item.id}`, { id: item.id, deleted: true }, now);
    }
    this.dropDocsCache.clear();
    this.config.drop.history = [];
    this.persist();
    this.changed();
    return { ok: true };
  }

  collectReferencedBlobs() {
    const refs = new Set();
    const lookSha = this.config.look?.lastPublished?.wallpaperBlob?.sha256;
    if (typeof lookSha === "string" && /^[0-9a-f]{64}$/.test(lookSha)) refs.add(lookSha);
    const themeSha = this.config.look?.lastPublished?.themeBlob?.sha256;
    if (typeof themeSha === "string" && /^[0-9a-f]{64}$/.test(themeSha)) refs.add(themeSha);
    for (const { payload } of this.aiConfigDocsCache.values()) {
      const sha = payload?.blob?.sha256;
      if (typeof sha === "string" && /^[0-9a-f]{64}$/.test(sha)) refs.add(sha);
    }
    for (const { payload } of this.dotfileDocsCache.values()) {
      const sha = payload?.blob?.sha256;
      if (typeof sha === "string" && /^[0-9a-f]{64}$/.test(sha)) refs.add(sha);
    }
    for (const { payload } of this.dropDocsCache.values()) {
      const sha = payload?.blob?.sha256;
      if (typeof sha === "string" && /^[0-9a-f]{64}$/.test(sha)) refs.add(sha);
    }
    for (const { payload } of this.handoffDocsCache.values()) {
      const sha = payload?.blob?.sha256;
      if (typeof sha === "string" && /^[0-9a-f]{64}$/.test(sha)) refs.add(sha);
    }
    if (this.blossom) this.blossom.setPinned(refs);
    return [...refs];
  }

  async replicateMissingBlobs() {
    if (!this.config.sync.blossom || !this.blossom || this.replicatingBlobs) return { replicated: 0 };
    const refs = this.collectReferencedBlobs();
    const space = this.space();
    const baseUrl = this.blossomBaseUrl();
    const isRemoteHost = !this.autoHosting && this.config.relay.mode !== "host" && baseUrl;
    if (!isRemoteHost || !space || !space.nsec) return { replicated: 0 };

    this.replicatingBlobs = true;
    let replicated = 0;
    try {
      for (const sha256 of refs) {
        if (this.blossom.has(sha256)) continue;
        try {
          const buf = await downloadBlob({ baseUrl, sha256, secret: space.nsec });
          await this.blossom.putBuffer(buf, {
            type: "application/octet-stream",
            pubkey: space.pubkey,
          });
          replicated += 1;
        } catch {
          // blob may live on another peer or have been evicted
        }
      }
      if (replicated > 0) this.changed();
      return { replicated };
    } finally {
      this.replicatingBlobs = false;
    }
  }

  hostInfo() {
    return { device: this.config.deviceName, tags: this.config.profile?.tags || [] };
  }

  /**
   * Apply a synced dotfile without clobbering local edits: fast-forward when
   * the local copy is unchanged since the last sync, merge when both sides
   * changed apart, and keep the local file (recording the conflict) when they
   * changed the same lines. Host sections stay local to their desktop.
   */
  async applyRemoteDotfile(payload, updatedAt, device = "") {
    const key = `dotfile-${payload.id}`;
    const extra = this.config.dotfiles.extra;
    const current = await readPortableDotfiles(this.config.dotfiles);
    const match = current.find((item) => item.id === payload.id);
    const base = this.history ? await this.history.last(key).catch(() => null) : null;
    const plan = await planDotfileApply({ local: match ? match.content : null, remote: payload.content, base, host: this.hostInfo() });

    if (plan.action === "skip") {
      // Remember what is in sync so a later edit has a merge base.
      if (this.history && base === null && match) await this.history.record(key, match.content, "baseline").catch(() => {});
      this.config.dotfiles.digests[payload.id] = { digest: payload.digest, updatedAt };
      delete this.config.dotfiles.conflicts[payload.id];
      this.persist();
      return;
    }
    if (plan.action === "conflict") {
      this.config.dotfiles.conflicts[payload.id] = { incoming: plan.incoming, mine: match.content, from: device || "another desktop", at: Date.now() };
      this.persist();
      this.log(`dotfile ${payload.id}: conflicting edits; kept the local file`);
      this.handleConflict(payload.id, base).catch((error) => this.log(`conflict handler: ${error.message}`));
      return;
    }

    let undoSnapshot = null;
    if (match && this.paths.snapshots) {
      undoSnapshot = await saveSnapshot(this.paths.snapshots, "dotfiles", { files: [match] }, payload.id).catch(() => null);
    }
    const res = await applyPortableDotfile({ ...payload, content: plan.content }, undefined, extra);
    if (!res.ok) {
      if (res.error) this.setError(res.error);
      return;
    }
    if (this.history) await this.history.record(key, plan.content, `${plan.action} from ${device || "a desktop"}`).catch(() => {});
    // A merge result differs from what the other desktop has: leave the stored
    // digest stale so the poller publishes it. A plain write is already in sync.
    const digest = plan.action === "merge" ? payload.digest : createHash("sha256").update(plan.content).digest("hex");
    this.config.dotfiles.digests[payload.id] = { digest, updatedAt };
    delete this.config.dotfiles.conflicts[payload.id];
    this.config.dotfiles.lastAppliedAt = Date.now();
    this.persist();
    this.offerUndo({ what: `dotfile ${payload.id}${plan.action === "merge" ? " (merged with your edits)" : ""}`, category: "dotfiles", snapshot: undoSnapshot, from: device });
  }

  /**
   * What happens after a conflict is recorded, per config.conflicts.ai:
   *   off   notify only
   *   ask   notify with a "Resolve with AI" button
   *   auto  ask the agent now; apply if the proposal validates, else fall back to ask
   */
  async handleConflict(id, base) {
    const mode = this.config.conflicts?.ai || "off";
    const where = `omarchy-nostr-sync dotfiles resolve ${id} mine|theirs${mode === "off" ? "" : "|ai"}`;
    if (mode === "off") {
      if (this.config.notify?.updates !== false) {
        sendDesktopNotification({ title: `Conflict in ${id}`, body: `Both desktops edited the same lines. Kept yours. Resolve with: ${where}`, urgency: "normal" }).catch(() => {});
      }
      return;
    }
    if (mode === "auto") {
      const res = await this.proposeAiResolution(id, base);
      if (res.ok) {
        const applied = await this.acceptAiProposal(id);
        if (applied.ok) return;
      }
      sendDesktopNotification({ title: `Conflict in ${id}`, body: `AI could not resolve it${res.ok ? "" : `: ${res.error}`}. Kept yours. ${where}`, urgency: "normal" }).catch(() => {});
      return;
    }
    const choice = await notifyWithActions({
      title: `Conflict in ${id}`,
      body: "Both desktops edited the same lines. Kept yours. Let your AI agent propose a merge?",
      actions: [{ id: "ai", label: "Resolve with AI" }],
      timeoutMs: 60000,
    });
    if (choice !== "ai") return;
    const res = await this.proposeAiResolution(id, base);
    if (!res.ok) {
      sendDesktopNotification({ title: `Could not resolve ${id}`, body: res.error, urgency: "normal" }).catch(() => {});
      return;
    }
    const decision = await notifyWithActions({
      title: `${res.agent} proposed a merge for ${id}`,
      body: "Apply it? Undo will restore your current file.",
      actions: [{ id: "apply", label: "Apply" }],
      timeoutMs: 120000,
    });
    if (decision === "apply") await this.acceptAiProposal(id);
  }

  /** Ask the configured agent for a resolution and store it with the conflict. */
  async proposeAiResolution(id, base = null) {
    const conflict = this.config.dotfiles.conflicts[id];
    if (!conflict) return { ok: false, error: `No conflict recorded for ${id}.` };
    if (base === null && this.history) base = await this.history.last(`dotfile-${id}`).catch(() => null);
    const res = await aiResolve({ id, base, local: conflict.mine, incoming: conflict.incoming, host: this.hostInfo(), choice: this.config.conflicts?.agent || "default" });
    if (!res.ok) return { ok: false, error: res.reason };
    conflict.proposal = { content: res.content, agent: res.agent, at: Date.now() };
    this.persist();
    this.changed();
    return { ok: true, agent: res.agent };
  }

  /** Apply the stored AI proposal: snapshot first, record history, publish, offer Undo. */
  async acceptAiProposal(id) {
    const conflict = this.config.dotfiles.conflicts[id];
    if (!conflict?.proposal) return { ok: false, error: `No AI proposal for ${id}.` };
    const { content, agent } = conflict.proposal;
    let snapshot = null;
    if (this.paths.snapshots) {
      snapshot = await saveSnapshot(this.paths.snapshots, "dotfiles", { files: [{ id, content: conflict.mine }] }, id).catch(() => null);
    }
    const res = await applyPortableDotfile({ id, content }, undefined, this.config.dotfiles.extra);
    if (!res.ok) return res;
    if (this.history) await this.history.record(`dotfile-${id}`, content, `resolved by ${agent}`).catch(() => {});
    delete this.config.dotfiles.digests[id]; // publish the merged result
    delete this.config.dotfiles.conflicts[id];
    this.persist();
    this.pollDotfiles();
    this.changed();
    this.offerUndo({ what: `dotfile ${id} (merged by ${agent})`, category: "dotfiles", snapshot, from: "your agent" });
    return { ok: true, id, agent };
  }

  /** Resolve a recorded conflict: "mine" keeps the local file and republishes it; "theirs" takes the incoming one. */
  async resolveDotfileConflict(id, choice) {
    const conflict = this.config.dotfiles.conflicts[id];
    if (!conflict) return { ok: false, error: `No conflict recorded for ${id}.` };
    const key = `dotfile-${id}`;
    if (choice === "theirs") {
      const res = await applyPortableDotfile({ id, content: conflict.incoming }, undefined, this.config.dotfiles.extra);
      if (!res.ok) return res;
      if (this.history) await this.history.record(key, conflict.incoming, "resolved: took incoming").catch(() => {});
    } else if (choice === "ai") {
      const proposed = conflict.proposal ? { ok: true } : await this.proposeAiResolution(id);
      if (!proposed.ok) return { ok: false, error: proposed.error };
      return this.acceptAiProposal(id);
    } else if (choice === "mine") {
      if (this.history) await this.history.record(key, conflict.mine, "resolved: kept local").catch(() => {});
      delete this.config.dotfiles.digests[id]; // force the poller to publish the local file
    } else {
      return { ok: false, error: 'Choose "mine", "theirs" or "ai".' };
    }
    delete this.config.dotfiles.conflicts[id];
    this.persist();
    this.pollDotfiles();
    this.changed();
    return { ok: true, id, resolved: choice };
  }

  /** Preview what the latest synced version would change in the local file. */
  async dotfileDiff(id) {
    const cached = this.dotfileDocsCache.get(`dotfile:${id}`);
    if (!cached) return { ok: false, error: `No synced version of ${id} yet.` };
    const files = await readPortableDotfiles(this.config.dotfiles);
    const local = files.find((f) => f.id === id)?.content ?? "";
    const base = this.history ? await this.history.last(`dotfile-${id}`).catch(() => null) : null;
    const plan = await planDotfileApply({ local: files.find((f) => f.id === id)?.content ?? null, remote: cached.payload.content, base, host: this.hostInfo() });
    const diff = await (this.history || new ConfigHistory("/nonexistent")).diff(local, plan.content);
    return { ok: true, id, action: plan.action, diff };
  }

  /** "Applied X from <device>. Undo": a notification button that restores the pre-apply snapshot. */
  /** Short ring of "what changed, from where" shown by `activity`. Written before the notification so it survives ignoring it. */
  recordActivity({ what, category, snapshot, from }) {
    const list = Array.isArray(this.config.activity) ? this.config.activity : [];
    list.unshift({ at: Date.now(), what: String(what).slice(0, 120), category, from: String(from || "").slice(0, 60), snapshot: snapshot?.id || "" });
    this.config.activity = list.slice(0, 50);
    this.persist();
  }

  async undoActivity(index = 0) {
    const entry = (this.config.activity || [])[index];
    if (!entry) return { ok: false, error: "No such activity." };
    if (!entry.snapshot) return { ok: false, error: "That change has no snapshot to restore." };
    const res = await this.restoreSnapshot(entry.category, entry.snapshot).catch((e) => ({ ok: false, error: String(e.message || e) }));
    if (res.ok) { this.config.activity[index].undone = true; this.persist(); }
    return res;
  }

  async offerUndo({ what, category, snapshot, from }) {
    this.recordActivity({ what, category, snapshot, from });
    if (!snapshot?.id || this.config.notify?.undo === false) return "";
    const choice = await notifyWithActions({
      title: `Applied ${what} from ${from || "another desktop"}`,
      body: "Not what you wanted? Undo restores what you had.",
      actions: [{ id: "undo", label: "Undo" }],
      timeoutMs: 20000,
      urgency: "low",
    });
    if (choice !== "undo") return choice;
    const res = await this.restoreSnapshot(category, snapshot.id).catch((error) => ({ ok: false, error: String(error.message || error) }));
    this.log(`undo ${category} ${snapshot.id}: ${res.ok ? "restored" : res.error}`);
    if (!res.ok) this.setError(`undo: ${res.error}`.slice(0, 200));
    return "undo";
  }

  async listSnapshots(category = "") {
    if (!this.paths.snapshots) return [];
    return listSnapshots(this.paths.snapshots, category);
  }

  async restoreSnapshot(category, id) {
    if (!this.paths.snapshots) return { ok: false, error: "Snapshots are not configured." };
    const record = await readSnapshot(this.paths.snapshots, category, id);
    if (record.category === "look") {
      const results = await applyLook(record.data, { applyBarLayout: false, log: this.log });
      const failure = results.find((r) => r.ok === false);
      if (failure) return { ok: false, error: `${failure.action}: ${failure.error || "failed"}` };
      this.lastCapturedLook = await captureLook().catch(() => null);
      this.changed();
      return { ok: true, category: "look", id };
    }
    if (record.category === "ai-configs") {
      const configs = Array.isArray(record.data?.configs) ? record.data.configs : [];
      for (const cfg of configs) {
        const res = await applyPortableAiConfig(cfg);
        if (!res.ok) return res;
      }
      this.changed();
      return { ok: true, category: "ai-configs", id };
    }
    if (record.category === "dotfiles") {
      const files = Array.isArray(record.data?.files) ? record.data.files : [];
      for (const file of files) {
        const res = await applyPortableDotfile(file);
        if (!res.ok) return res;
      }
      this.changed();
      return { ok: true, category: "dotfiles", id };
    }
    return { ok: false, error: `Unsupported snapshot category: ${record.category}` };
  }

  async attachWallpaperBlob(look) {
    if (!this.config.sync.blossom || !this.blossom || !look || !look.wallpaper) return look;
    if (!existsSync(look.wallpaper)) return look;
    try {
      const raw = await readFile(look.wallpaper);
      if (raw.length === 0 || raw.length > MAX_BLOB_BYTES) return look;
      const enc = encryptBlob(raw);
      await this.blossom.putBuffer(enc.ciphertext, {
        type: "application/octet-stream",
        pubkey: this.config.defaultIdentity,
      });
      const space = this.space();
      const baseUrl = this.blossomBaseUrl();
      const isRemoteHost = !this.autoHosting && this.config.relay.mode !== "host" && baseUrl;
      if (isRemoteHost && space && space.nsec) {
        await uploadBlob({
          baseUrl,
          buffer: enc.ciphertext,
          mime: "application/octet-stream",
          secret: space.nsec,
        }).catch((error) => this.log(`blossom wallpaper upload skipped: ${error.message}`));
      }
      const mime = mimeForPath(look.wallpaper, "image/jpeg");
      look.wallpaperBlob = {
        sha256: enc.ciphertextSha256,
        plaintextSha256: enc.plaintextSha256,
        key: enc.keyHex,
        iv: enc.ivHex,
        tag: enc.tagHex,
        mime,
        ext: extForMime(mime, ".jpg"),
        size: enc.size,
      };
    } catch (error) {
      this.log(`blossom attach wallpaper: ${error.message}`);
    }
    if (this.config.sync.customThemes && look.theme) {
      try {
        const bundle = await captureCustomTheme(look.theme);
        if (bundle) {
          const blob = await this.uploadEncryptedBlob(bundle.gzipped, "application/gzip");
          look.themeBlob = { ...blob, digest: bundle.digest, slug: look.theme };
        }
      } catch (error) {
        this.log(`blossom attach custom theme: ${error.message}`);
      }
    }
    return look;
  }

  async resolveWallpaperBlob(payload) {
    if (!payload || typeof payload !== "object") return payload;
    if (payload.themeBlob && payload.theme && this.config.sync.customThemes && this.config.sync.blossom) {
      const localTheme = customThemeDir(payload.theme);
      if (localTheme && !existsSync(localTheme)) {
        try {
          const gzipped = await this.resolveEncryptedBlob(payload.themeBlob);
          await applyCustomTheme(payload.theme, gzipped, payload.themeBlob.digest || "");
        } catch (error) {
          this.log(`blossom resolve custom theme: ${error.message}`);
        }
      }
    }
    const blob = payload.wallpaperBlob;
    if (!this.config.sync.blossom || !blob || !/^[0-9a-f]{64}$/.test(blob.sha256 || "")) return payload;

    const ext = typeof blob.ext === "string" && /^\.[a-z0-9]{1,8}$/i.test(blob.ext) ? blob.ext : ".jpg";
    const fileId = /^[0-9a-f]{64}$/.test(blob.plaintextSha256 || "") ? blob.plaintextSha256 : blob.sha256;
    const wallpapersDir = this.paths && this.paths.wallpapers ? this.paths.wallpapers : "";
    const cachedPath = wallpapersDir ? join(wallpapersDir, `${fileId}${ext}`) : "";

    if (payload.wallpaper && existsSync(payload.wallpaper)) {
      if (this.blossom && !this.blossom.has(blob.sha256)) {
        const space = this.space();
        const baseUrl = this.blossomBaseUrl();
        if (baseUrl && space && space.nsec) {
          downloadBlob({ baseUrl, sha256: blob.sha256, secret: space.nsec })
            .then((buf) => this.blossom.putBuffer(buf, { type: "application/octet-stream", pubkey: space.pubkey }))
            .catch(() => {});
        }
      }
      return payload;
    }

    if (cachedPath && existsSync(cachedPath)) {
      return { ...payload, wallpaper: cachedPath };
    }

    if (!wallpapersDir || !blob.key || !blob.iv || !blob.tag) return payload;

    try {
      let ciphertext = this.blossom ? await this.blossom.getBuffer(blob.sha256) : null;
      if (!ciphertext) {
        const space = this.space();
        const baseUrl = this.blossomBaseUrl();
        if (!baseUrl || !space || !space.nsec) return payload;
        ciphertext = await downloadBlob({ baseUrl, sha256: blob.sha256, secret: space.nsec });
        if (this.blossom) {
          await this.blossom.putBuffer(ciphertext, {
            type: "application/octet-stream",
            pubkey: space.pubkey,
          });
        }
      }
      const plaintext = decryptBlob(ciphertext, {
        keyHex: blob.key,
        ivHex: blob.iv,
        tagHex: blob.tag,
      });
      if (blob.plaintextSha256 && sha256Hex(plaintext) !== blob.plaintextSha256) {
        throw new Error("Decrypted wallpaper hash mismatch");
      }
      await mkdir(wallpapersDir, { recursive: true });
      await writeFile(cachedPath, plaintext, { mode: 0o600 });
      return { ...payload, wallpaper: cachedPath };
    } catch (error) {
      this.log(`blossom resolve wallpaper: ${error.message}`);
      return payload;
    }
  }

  async pushLook() {
    const look = await captureLook();
    await this.attachWallpaperBlob(look);
    look.updatedAt = Date.now();
    this.config.look.lastPublished = look;
    this.persist();
    this.publishNow("look", look, look.updatedAt);
    return { ok: true, look };
  }

  async applyLookNow() {
    const look = this.config.look.lastPublished;
    if (!look) return { ok: false, error: "No synced look has arrived yet." };
    const resolved = await this.resolveWallpaperBlob(look);
    // Bar layout stays a separate, explicit action so a theme push cannot
    // rearrange another desktop's bar by accident.
    const results = await applyLook(resolved, {
      applyBarLayout: false,
      log: this.log,
    });
    const failure = results.find((result) => result.ok === false);
    if (failure) return { ok: false, error: `${failure.action}: ${failure.error || "failed"}` };
    this.persist();
    this.changed();
    return { ok: true, results };
  }

  async pollLook() {
    if (!this.running || !this.config.sync.look || this.lookApplying) return;
    try {
      const look = await captureLook();
      const previous = this.lastCapturedLook;
      // First run establishes the baseline; after that only a real change in
      // this desktop's local look is published. A remote look that could not
      // be applied here therefore does not get clobbered by the next poll.
      const changed = !previous
        || previous.theme !== look.theme
        || previous.font !== look.font
        || previous.wallpaper !== look.wallpaper;
      this.lastCapturedLook = look;
      if (!changed) return;
      // Bar layout is only sent when the user asks for it. A remote layout
      // that has not been applied yet must not be replaced by this machine's
      // local one during an ordinary theme change.
      const baseline = this.config.look.lastPublished;
      look.barLayout = baseline && baseline.barLayout ? baseline.barLayout : look.barLayout;
      await this.attachWallpaperBlob(look);
      look.updatedAt = Date.now();
      this.config.look.lastPublished = look;
      this.persist();
      this.publishNow("look", look, look.updatedAt);
    } catch (error) {
      this.setError(`look capture: ${String(error.message || error).slice(0, 200)}`);
    }
  }

  async pollAgents() {
    if (!this.running || !this.config.sync.agents) return;
    const settings = await readAgentSettings();
    if (!settings.exists) return;
    this.config.agents.docs = this.config.agents.docs || {};
    let changed = false;
    for (const raw of settings.agents) {
      const agent = normalizeAgent(raw);
      if (!agent.nsec) continue;
      const docId = `agent:${safePart(agent.id)}`;
      const fp = agentFingerprint(agent);
      const seen = this.config.agents.docs[agent.id];
      if (seen && seen.hash === fp) continue;
      const updatedAt = Date.now();
      this.config.agents.docs[agent.id] = { hash: fp, updatedAt };
      const payload = {
        id: agent.id, name: agent.name, nsec: agent.nsec,
        pubkey: agent.pubkey, npub: agent.npub, createdAt: agent.createdAt,
      };
      this.agentDocsCache.set(docId, { payload, updatedAt });
      this.publishNow(docId, payload, updatedAt);
      changed = true;
    }
    if (changed) this.persist();
  }

  async applyRemoteSkill(payload, updatedAt) {
    let gzipped = null;
    if (typeof payload.inlineGzipBase64 === "string" && payload.inlineGzipBase64) {
      gzipped = Buffer.from(payload.inlineGzipBase64, "base64");
    } else if (payload.blob && /^[0-9a-f]{64}$/.test(payload.blob.sha256 || "") && this.config.sync.blossom) {
      let ciphertext = this.blossom ? await this.blossom.getBuffer(payload.blob.sha256) : null;
      if (!ciphertext) {
        const space = this.space();
        const baseUrl = this.blossomBaseUrl();
        if (!baseUrl || !space || !space.nsec) return;
        ciphertext = await downloadBlob({ baseUrl, sha256: payload.blob.sha256, secret: space.nsec });
        if (this.blossom) {
          await this.blossom.putBuffer(ciphertext, {
            type: "application/octet-stream",
            pubkey: space.pubkey,
          });
        }
      }
      gzipped = decryptBlob(ciphertext, {
        keyHex: payload.blob.key,
        ivHex: payload.blob.iv,
        tagHex: payload.blob.tag,
      });
    }
    if (!gzipped) return;
    const res = await applySkillBundle(payload.scope, payload.name, gzipped, payload.digest || "");
    if (!res.ok) {
      if (res.error) this.setError(res.error);
      return;
    }
    const skillId = `${payload.scope}:${payload.name}`;
    this.config.aiConfigs.skills[skillId] = { digest: payload.digest || "", updatedAt };
    this.config.aiConfigs.lastAppliedAt = Date.now();
    this.persist();
  }

  async pollAiConfigs() {
    if (!this.running || !this.config.sync.aiConfigs || this.aiConfigApplying) return;
    let changed = false;
    try {
      const configs = await readPortableAiConfigs();
      this.config.aiConfigs.configs = this.config.aiConfigs.configs || {};
      for (const cfg of configs) {
        const docId = `ai-config:${safePart(cfg.id)}`;
        const prev = this.config.aiConfigs.configs[cfg.id];
        if (prev && prev.digest === cfg.digest) continue;
        const updatedAt = Date.now();
        this.config.aiConfigs.configs[cfg.id] = { digest: cfg.digest, updatedAt };
        const payload = {
          id: cfg.id,
          format: cfg.format,
          content: cfg.content,
          digest: cfg.digest,
          updatedAt,
        };
        this.aiConfigDocsCache.set(docId, { payload, updatedAt });
        this.publishNow(docId, payload, updatedAt);
        changed = true;
      }

      const skills = await readCustomSkills();
      this.config.aiConfigs.skills = this.config.aiConfigs.skills || {};
      for (const skill of skills) {
        const docId = `ai-skill:${safePart(skill.scope)}:${safePart(skill.name)}`;
        const prev = this.config.aiConfigs.skills[skill.id];
        if (prev && prev.digest === skill.digest) continue;

        let payload = null;
        if (this.config.sync.blossom && this.blossom) {
          const enc = encryptBlob(skill.gzipped);
          await this.blossom.putBuffer(enc.ciphertext, {
            type: "application/octet-stream",
            pubkey: this.config.defaultIdentity,
          });
          const space = this.space();
          const baseUrl = this.blossomBaseUrl();
          const isRemoteHost = !this.autoHosting && this.config.relay.mode !== "host" && baseUrl;
          if (isRemoteHost && space && space.nsec) {
            await uploadBlob({
              baseUrl,
              buffer: enc.ciphertext,
              mime: "application/octet-stream",
              secret: space.nsec,
            }).catch((error) => this.log(`blossom skill upload skipped: ${error.message}`));
          }
          payload = {
            scope: skill.scope,
            name: skill.name,
            digest: skill.digest,
            fileCount: skill.fileCount,
            size: skill.size,
            blob: {
              sha256: enc.ciphertextSha256,
              key: enc.keyHex,
              iv: enc.ivHex,
              tag: enc.tagHex,
            },
          };
        } else if (skill.canInline) {
          payload = {
            scope: skill.scope,
            name: skill.name,
            digest: skill.digest,
            fileCount: skill.fileCount,
            size: skill.size,
            inlineGzipBase64: skill.gzipped.toString("base64"),
          };
        } else {
          this.log(`ai-skill ${skill.id} skipped (exceeds inline limit and Blossom is disabled)`);
          continue;
        }

        const updatedAt = Date.now();
        payload.updatedAt = updatedAt;
        this.config.aiConfigs.skills[skill.id] = { digest: skill.digest, updatedAt };
        this.aiConfigDocsCache.set(docId, { payload, updatedAt });
        this.publishNow(docId, payload, updatedAt);
        changed = true;
      }

      if (this.config.sync.mcpConfigs) {
        this.config.aiConfigs.mcp = this.config.aiConfigs.mcp || {};
        const mcps = await readPortableMcpConfigs();
        for (const mcp of mcps) {
          const docId = `ai-mcp:${mcp.id}`;
          const prev = this.config.aiConfigs.mcp[mcp.id];
          if (prev && prev.digest === mcp.digest) continue;
          const updatedAt = Date.now();
          this.config.aiConfigs.mcp[mcp.id] = { digest: mcp.digest, updatedAt };
          const payload = { ...mcp, updatedAt };
          this.aiConfigDocsCache.set(docId, { payload, updatedAt });
          this.publishNow(docId, payload, updatedAt);
          changed = true;
        }
      }

      if (changed) this.persist();
    } catch (error) {
      this.setError(`ai configs: ${String(error.message || error).slice(0, 200)}`);
    }
  }

  async pollDotfiles() {
    if (!this.running || this.dotfileApplying) return;
    try {
      let changed = false;
      if (this.config.sync.dotfiles) {
        const files = await readPortableDotfiles(this.config.dotfiles);
        this.config.dotfiles.digests = this.config.dotfiles.digests || {};
        for (const item of files) {
          const docId = `dotfile:${item.id}`;
          const prev = this.config.dotfiles.digests[item.id];
          if (prev && prev.digest === item.digest) continue;
          const updatedAt = Date.now();
          this.config.dotfiles.digests[item.id] = { digest: item.digest, updatedAt };
          // What we publish is what the others will treat as the last common version.
          if (this.history) await this.history.record(`dotfile-${item.id}`, item.content, "published").catch(() => {});
          const payload = { ...item, updatedAt };
          this.dotfileDocsCache.set(docId, { payload, updatedAt });
          this.publishNow(docId, payload, updatedAt);
          changed = true;
        }
      }
      if (this.config.sync.customPlugins && this.config.sync.blossom) {
        const plugins = await captureCustomPlugins();
        for (const plugin of plugins) {
          const docId = `custom-plugin:${plugin.id}`;
          const cached = this.dotfileDocsCache.get(docId);
          if (cached && cached.payload?.digest === plugin.digest) continue;
          const blob = await this.uploadEncryptedBlob(plugin.gzipped, "application/gzip");
          const updatedAt = Date.now();
          const payload = { id: plugin.id, digest: plugin.digest, fileCount: plugin.fileCount, size: plugin.size, blob, updatedAt };
          this.dotfileDocsCache.set(docId, { payload, updatedAt });
          this.publishNow(docId, payload, updatedAt);
          changed = true;
        }
      }
      if (this.config.sync.mcpConfigs) {
        this.config.aiConfigs.mcp = this.config.aiConfigs.mcp || {};
        const mcps = await readPortableMcpConfigs();
        for (const mcp of mcps) {
          const docId = `ai-mcp:${mcp.id}`;
          const prev = this.config.aiConfigs.mcp[mcp.id];
          if (prev && prev.digest === mcp.digest) continue;
          const updatedAt = Date.now();
          this.config.aiConfigs.mcp[mcp.id] = { digest: mcp.digest, updatedAt };
          const payload = { ...mcp, updatedAt };
          this.aiConfigDocsCache.set(docId, { payload, updatedAt });
          this.publishNow(docId, payload, updatedAt);
          changed = true;
        }
      }

      if (changed) this.persist();
    } catch (error) {
      this.setError(`dotfiles: ${String(error.message || error).slice(0, 200)}`);
    }
  }

  async applyDotfilesNow() {
    let applied = 0;
    const current = await readPortableDotfiles(this.config.dotfiles).catch(() => []);
    if (current.length > 0 && this.paths.snapshots) {
      await saveSnapshot(this.paths.snapshots, "dotfiles", { files: current }, "manual-apply").catch(() => {});
    }
    for (const [docId, entry] of this.dotfileDocsCache.entries()) {
      if (!docId.startsWith("dotfile:") || !entry?.payload) continue;
      const res = await applyPortableDotfile(entry.payload);
      if (res.ok) {
        this.config.dotfiles.digests[entry.payload.id] = { digest: entry.payload.digest, updatedAt: entry.updatedAt };
        applied += 1;
      }
    }
    if (applied > 0) {
      this.config.dotfiles.lastAppliedAt = Date.now();
      this.persist();
      this.changed();
    }
    return { ok: true, applied };
  }

  async pushHandoff(repoPath, note = "") {
    if (!this.config.sync.blossom || !this.blossom) {
      return { ok: false, error: "Blossom must be enabled for git handoff." };
    }
    const captured = await captureGitHandoff(repoPath, note);
    const blob = await this.uploadEncryptedBlob(captured.gzipped, "application/gzip");
    const id = `${Date.now()}-${randomBytes(4).toString("hex")}`;
    const createdAt = Date.now();
    const payload = {
      id,
      repoName: captured.repoName,
      branch: captured.branch,
      head: captured.head,
      note: captured.note,
      untrackedCount: captured.untrackedCount,
      unpushedCommits: captured.unpushedCommits || 0,
      patchBytes: captured.patchBytes,
      digest: captured.digest,
      sender: this.config.deviceName,
      createdAt,
      blob,
    };
    const docId = `handoff:${id}`;
    this.handoffDocsCache.set(docId, { payload, updatedAt: createdAt });
    const list = Array.isArray(this.config.handoff?.history) ? this.config.handoff.history : [];
    this.config.handoff.history = [payload, ...list.filter((e) => e.id !== id)].slice(0, MAX_HANDOFF_HISTORY);
    this.persist();
    this.publishNow(docId, payload, createdAt);
    this.changed();
    return { ok: true, handoff: payload };
  }

  // Desktops are told apart by machine key: two can share a device name.
  selfId() { return this.config.machine.pubkey; }
  keyOf(p) { return p.deviceId || p.device; }
  isSelf(p) { return p.deviceId ? p.deviceId === this.selfId() : p.device === this.config.deviceName; }
  docSuffix() { return `${safePart(this.config.deviceName)}-${this.selfId().slice(0, 6)}`; }
  /** Name shown to the user; a short id is added when another known desktop has the same name. */
  labelOf(p, all) {
    const same = all.filter((o) => o.device === p.device).length > 1;
    return same && p.deviceId ? `${p.device} (${p.deviceId.slice(0, 4)})` : p.device;
  }
  matchesDevice(p, arg, all) {
    return arg === p.device || arg === this.labelOf(p, all) || (!!p.deviceId && arg.length >= 4 && p.deviceId.startsWith(arg));
  }

  /** Capture what is open on this desktop and publish it as this device's session. */
  async pushSession(note = "", deps = {}) {
    if (!this.config.sync.session) return { ok: false, error: "Session sync is turned off." };
    const captured = await captureSession({ home: homedir(), ...deps });
    if (deps.onlyIfChanged) {
      // Periodic pushes: skip when nothing but the capture time differs.
      const prev = this.config.session.devices[this.selfId()];
      // The plugin version counts as a change, so an updated desktop republishes once with its new diagnostics.
      const shape = (s) => JSON.stringify([s.plugin || captured.plugin || PLUGIN_VERSION, s.activeWorkspace, s.windows, (s.repos || []).map((r) => [r.root, r.branch, r.head, r.dirtyFiles, r.unpushed])]);
      if (prev && prev.plugin === PLUGIN_VERSION && shape(prev) === shape(captured)) return { ok: true, unchanged: true, published: false };
    }
    const device = this.config.deviceName;
    // Repos with uncommitted or unpushed work travel as handoffs so resume can
    // rebuild them. Failures are recorded per repo and never block the session.
    if (deps.withRepos !== false && this.config.sync.blossom && this.blossom) {
      for (const repo of captured.repos) {
        if (!repo.dirtyFiles && !repo.unpushed) continue;
        try {
          const res = await this.pushHandoff(fromPortablePath(repo.root, homedir()), `session from ${device}`);
          if (res.ok) repo.handoffId = res.handoff.id;
          else repo.handoffError = String(res.error || "handoff failed").slice(0, 200);
        } catch (error) {
          repo.handoffError = String(error.message || error).slice(0, 200);
        }
      }
    }
    const payload = { ...captured, device, deviceId: this.selfId(), plugin: PLUGIN_VERSION, note: String(note || "").slice(0, 240) };
    const docId = `session:${this.docSuffix()}`;
    this.sessionDocsCache.set(docId, { payload, updatedAt: captured.capturedAt });
    this.config.session.devices[this.selfId()] = payload;
    this.persist();
    const published = this.publishNow(docId, payload, captured.capturedAt);
    this.changed();
    return { ok: true, published, session: payload };
  }

  /** Publish a clipboard change if sending is on and the content is safe to send. Returns the reason it was skipped, or "". */
  publishClipboard(text, types = []) {
    if (!this.config.clipboard.send) return "off";
    if (text === this.lastClipboard) return "unchanged";
    const why = clipboardRefusal(text, types);
    if (why) return why;
    this.lastClipboard = text;
    // Nostr timestamps are whole seconds and the relay keeps one event per document: two copies in the
    // same second could swap places. Space publishes 1.1 s apart; a newer copy replaces a pending one.
    const wait = Math.max(0, (this.lastClipboardPublish || 0) + 1100 - Date.now());
    clearTimeout(this.clipboardTimer);
    this.clipboardTimer = setTimeout(() => {
      this.lastClipboardPublish = Date.now();
      this.publishNow(`clipboard:${this.docSuffix()}`, { text, at: Date.now(), device: this.config.deviceName, deviceId: this.selfId() }, this.clock.tick());
    }, wait);
    this.clipboardTimer.unref?.();
    return "";
  }

  /** Capture what is installed here and publish it for the other desktops. */
  async pushInventory(deps = {}) {
    if (!this.config.sync.inventory) return { ok: false, error: "Inventory sync is turned off." };
    const captured = await captureInventory({ home: homedir(), ...deps });
    const device = this.config.deviceName;
    const payload = { ...captured, device, deviceId: this.selfId() };
    const docId = `inventory:${this.docSuffix()}`;
    const prev = this.config.inventory.devices[this.selfId()];
    // Re-publishing an unchanged inventory only churns the relay.
    const same = prev && JSON.stringify([prev.packages, prev.webapps, prev.themes]) === JSON.stringify([payload.packages, payload.webapps, payload.themes]);
    if (same) return { ok: true, unchanged: true, inventory: prev };
    this.inventoryDocsCache.set(docId, { payload, updatedAt: captured.capturedAt });
    this.config.inventory.devices[this.selfId()] = payload;
    this.persist();
    this.publishNow(docId, payload, captured.capturedAt);
    this.changed();
    return { ok: true, inventory: payload };
  }

  /** What another desktop has that this one lacks, after this desktop's profile exclusions. */
  async inventoryDiff(device = "", deps = {}) {
    const all = Object.values(this.config.inventory.devices);
    const mine = this.config.inventory.devices[this.selfId()] || (await captureInventory({ home: homedir(), ...deps }));
    const pool = device ? all.filter((i) => this.matchesDevice(i, device, all)) : all.filter((i) => !this.isSelf(i));
    const source = pool.sort((a, b) => b.capturedAt - a.capturedAt)[0];
    if (!source) return { ok: false, error: device ? `No inventory from "${device}".` : "No inventory from another desktop yet." };
    const diff = diffInventory(mine, source, this.config.profile.exclude);
    return { ok: true, from: this.labelOf(source, all), capturedAt: source.capturedAt, defaultsKnown: source.defaultsKnown !== false, diff, empty: diffIsEmpty(diff) };
  }

  /**
   * Plan the installs, and run them in a terminal only when `confirm` is true.
   * `only` narrows to a subset of "packages" | "aur" | "webapps" | "themes".
   */
  async installMissing(device = "", { confirm = false, only = [], deps = {} } = {}) {
    const res = await this.inventoryDiff(device, deps);
    if (!res.ok) return res;
    const diff = { packages: { native: [], aur: [] }, webapps: [], themes: [] };
    const want = (k) => !only.length || only.includes(k);
    if (want("packages")) diff.packages.native = res.diff.packages.native;
    if (want("aur")) diff.packages.aur = res.diff.packages.aur;
    if (want("webapps")) diff.webapps = res.diff.webapps;
    if (want("themes")) diff.themes = res.diff.themes;
    // Where can this desktop get each package? Checked here, not on the other desktop.
    const probe = deps.probe || ((cmd, args) => new Promise((r) => execFile(cmd, args, { timeout: 8000 }, (e) => r(!e))));
    const sources = {};
    for (const pkg of [...diff.packages.native, ...diff.packages.aur]) {
      if (!isPackageName(pkg)) continue;
      sources[pkg] = (await probe("pacman", ["-Si", "--", pkg])) ? "repo" : (await probe("yay", ["-Si", "--", pkg])) ? "aur" : "none";
    }
    // Would it conflict with something already installed here (e.g. chatgpt-bin vs the ChatGPT desktop app)?
    const blocked = {};
    const run = deps.run || ((cmd, args) => new Promise((r) => execFile(cmd, args, { timeout: 15000, maxBuffer: 16 * 1024 * 1024 }, (e, out) => r(e ? "" : String(out)))));
    const wanted = Object.keys(sources).filter((p) => sources[p] !== "none");
    if (wanted.length) {
      const installed = parsePackageInfo(await run("pacman", ["-Qi"]));
      for (const pkg of wanted) {
        const info = parsePackageInfo(await run(sources[pkg] === "aur" ? "yay" : "pacman", ["-Si", "--", pkg])).find((p) => p.name === pkg);
        const hit = info && blockingPackage(info, installed);
        if (hit) blocked[pkg] = hit;
      }
    }
    const plan = installPlan(diff, { sources, blocked });
    if (!confirm || plan.commands.length === 0) return { ok: true, from: res.from, confirmed: false, plan };
    if (process.env.OMARCHY_SYNC_NO_LAUNCH === "1") return { ok: true, from: res.from, confirmed: true, launched: false, plan };
    // Hand the terminal to Hyprland so it is a normal window owned by the desktop, not a child of this daemon.
    // (A timeout here used to kill the launcher, and with it the terminal, five seconds in.)
    const launch = deps.launch || ((script) => new Promise((resolve) => {
      const quoted = `'${String(script).replace(/'/g, "'\\''")}'`;
      execFile("hyprctl", ["dispatch", "exec", `omarchy-launch-terminal -- bash -c ${quoted}`], { timeout: 5000 }, (error, stdout) => {
        if (!error && !/error/i.test(String(stdout || ""))) return resolve(true);
        // No Hyprland to ask: start the terminal ourselves, detached and without a timeout.
        try {
          const child = spawn("omarchy-launch-terminal", ["--", "bash", "-c", script], { detached: true, stdio: "ignore" });
          child.on("error", () => resolve(false));
          child.unref();
          setTimeout(() => resolve(true), 300);
        } catch {
          resolve(false);
        }
      });
    }));
    const launched = await launch(planScript(plan));
    return { ok: launched, from: res.from, confirmed: true, launched, plan, error: launched ? undefined : "Could not open a terminal." };
  }

  // ------------------------------------------------------------- folders

  /** Repos are identified by the group identity; the path is per-desktop and portable. */
  folderIdentity() {
    const pubkey = this.config.defaultIdentity;
    return { groupPubkey: pubkey, npub: encodeNpub(pubkey) };
  }

  listFolders() {
    return (this.config.folders || []).filter((folder) => folder && !folder.deleted);
  }

  addFolder({ path, name = "" } = {}) {
    if (!this.config.sync.folders) return { ok: false, error: "Folder sync is turned off." };
    const identity = this.folderIdentity();
    const entry = newFolder({ path, name }, { homeDir: homeDir(), ...identity });
    if (!entry) return { ok: false, error: "Choose a folder under your home directory." };
    if (this.listFolders().some((folder) => folder.path === entry.path)) {
      return { ok: false, error: "That folder is already synced." };
    }
    this.config.folders = [...this.listFolders(), entry];
    this.folderDoc(entry);
    return { ok: true, folder: entry };
  }

  updateFolder(patch = {}) {
    const id = String(patch.id || "");
    const index = (this.config.folders || []).findIndex((folder) => folder && folder.id === id);
    if (index === -1) return { ok: false, error: "No such folder." };
    if (patch.mode !== undefined && !FOLDER_MODES.includes(patch.mode)) {
      return { ok: false, error: "Mode must be two-way, push or pull." };
    }
    const prev = this.config.folders[index];
    const next = {
      ...prev,
      name: patch.name !== undefined ? patch.name : prev.name,
      mode: patch.mode !== undefined ? patch.mode : prev.mode,
      auto: patch.auto !== undefined ? patch.auto === true : prev.auto,
      excludes: patch.excludes !== undefined ? patch.excludes : prev.excludes,
      devices: patch.devices !== undefined ? patch.devices : prev.devices,
      updatedAt: Date.now(),
    };
    const entry = sanitizeFolderEntry(next, { homeDir: homeDir(), ...this.folderIdentity() });
    if (!entry) return { ok: false, error: "That folder setting is not valid." };
    if (Array.isArray(patch.devices) && patch.devices.length > 0 && entry.devices.length !== patch.devices.length) {
      return { ok: false, error: "One or more desktops in that list are not known on this desktop." };
    }
    this.config.folders[index] = entry;
    this.folderDoc(entry);
    return { ok: true, folder: entry };
  }

  removeFolder(id) {
    const index = (this.config.folders || []).findIndex((folder) => folder && folder.id === id);
    if (index === -1) return { ok: false, error: "No such folder." };
    const tombstone = { ...this.config.folders[index], deleted: true, updatedAt: Date.now() };
    this.config.folders.splice(index, 1);
    this.persist();
    this.folderDocsCache.set(`folder:${tombstone.id}`, { payload: tombstone, updatedAt: tombstone.updatedAt });
    this.publishNow(`folder:${tombstone.id}`, tombstone, tombstone.updatedAt);
    this.onFolderChange?.(tombstone);
    this.changed();
    return { ok: true };
  }

  folderDoc(entry) {
    const stamp = Number(entry.updatedAt) || Date.now();
    this.folderDocsCache.set(`folder:${entry.id}`, { payload: entry, updatedAt: stamp });
    this.persist();
    this.publishNow(`folder:${entry.id}`, entry, stamp);
    this.onFolderChange?.(entry);
    this.changed();
    return { ok: true };
  }

  /** Publish a pre-signed NIP-34 event (repository announcement or state). */
  publishRaw(event, { mirrors = false } = {}) {
    if (!event || typeof event !== "object") return false;
    let delivered = false;
    if (this.ws && this.connected) {
      this.ws.send(JSON.stringify(["EVENT", event]));
      delivered = true;
    }
    if (mirrors) {
      for (const mirror of this.mirrors.values()) {
        if (typeof mirror.send === "function" && mirror.send(event)) delivered = true;
      }
    }
    return delivered;
  }

  /** Sessions known to this desktop, newest first; the local device is flagged. */
  listSessions() {
    const all = Object.values(this.config.session.devices);
    return all
      .map((s) => ({
        device: this.labelOf(s, all),
        local: this.isSelf(s),
        capturedAt: s.capturedAt,
        note: s.note || "",
        windows: s.windows.length,
        repos: (s.repos || []).length,
        plugin: s.plugin || "unknown (older than 0.9.1)",
        diag: s.diag || null,
      }))
      .sort((a, b) => b.capturedAt - a.capturedAt);
  }

  /** Plan (and optionally launch) another device's session here. */
  async resumeSession(device = "", { dryRun = false, deps = {} } = {}) {
    const all = Object.values(this.config.session.devices);
    const pool = device ? all.filter((s) => this.matchesDevice(s, device, all)) : all.filter((s) => !this.isSelf(s));
    const session = pool.sort((a, b) => b.capturedAt - a.capturedAt)[0];
    if (!session) {
      return { ok: false, error: device ? `No session from "${device}".` : "No session from another desktop yet." };
    }
    const home = homedir();
    const plan = planResume(session, {
      home,
      exists: (p) => existsSync(p),
      hasTranscript: (cwd, id) => existsSync(join(home, ".claude", "projects", claudeProjectDirName(cwd), `${id}.jsonl`)),
      ...deps,
    });

    // Rebuild repo state first so terminals open on the right code.
    const repoResults = [];
    for (const repo of session.repos || []) {
      if (!repo.handoffId) continue;
      const path = fromPortablePath(repo.root, home);
      const entry = { repo: repo.name, path, handoffId: repo.handoffId };
      if (!existsSync(path)) {
        repoResults.push({ ...entry, status: "skipped", reason: "repo is not cloned here" });
      } else if (!(await repoIsClean(path))) {
        repoResults.push({ ...entry, status: "skipped", reason: "this checkout has local changes; leaving it alone" });
      } else if (dryRun) {
        repoResults.push({ ...entry, status: "would-apply" });
      } else {
        const res = await this.pullHandoff(repo.handoffId, path).catch((error) => ({ ok: false, error: String(error.message || error) }));
        repoResults.push({ ...entry, status: res.ok ? "applied" : "failed", detail: res.ok ? { commits: res.commits, patchApplied: res.patchApplied, untrackedApplied: res.untrackedApplied, baseMismatch: res.baseMismatch } : undefined, reason: res.ok ? undefined : res.error });
      }
    }
    if (dryRun) return { ok: true, dryRun: true, from: session.device, capturedAt: session.capturedAt, plan, repoResults };
    // Tests apply repo state without opening real windows.
    this.config.session.lastResumedAt = Date.now();
    this.persist();
    const result = process.env.OMARCHY_SYNC_NO_LAUNCH === "1" ? { launched: [], failed: [], launchSkipped: true } : await resumeSession(plan, deps);
    return { ok: true, from: session.device, capturedAt: session.capturedAt, plan, repoResults, ...result };
  }

  async pullHandoff(handoffId, repoPath) {
    const list = Array.isArray(this.config.handoff?.history) ? this.config.handoff.history : [];
    const item = handoffId ? list.find((e) => e.id === handoffId) : list[0];
    if (!item || !item.blob) return { ok: false, error: "No matching handoff found." };
    const gzipped = await this.resolveEncryptedBlob(item.blob);
    return applyGitHandoff(repoPath, gzipped, item.digest || "");
  }

  setStore(namespace, key, value) {
    const ns = safePart(namespace || "default");
    const name = safePart(key);
    if (!ns || !name) return { ok: false, error: "A namespace and key are required." };
    const docId = `store:${ns}/${name}`;
    const updatedAt = this.clock.tick();
    const parent = this.config.store[`${ns}/${name}`]?.updatedAt || 0;
    this.config.store[`${ns}/${name}`] = { value, updatedAt };
    this.config.clock = this.clock.last;
    this.persist();
    this.mirrorStore();
    this.publishNow(docId, { value, parent }, updatedAt);
    return { ok: true, key: `${ns}/${name}` };
  }

  /** Resolve a recorded store conflict: keep "local" or "remote"; the choice is written as a fresh edit so every desktop converges on it. */
  resolveStoreConflict(fullKey, choice) {
    const conflict = this.config.storeConflicts[fullKey];
    if (!conflict) return { ok: false, error: `No conflict recorded for ${fullKey}.` };
    if (choice !== "local" && choice !== "remote") return { ok: false, error: 'Choose "local" or "remote".' };
    const [ns, ...rest] = fullKey.split("/");
    const value = choice === "local" ? conflict.local.value : conflict.remote.value;
    delete this.config.storeConflicts[fullKey];
    const res = this.setStore(ns, rest.join("/"), value);
    this.changed();
    return { ok: res.ok, key: fullKey, resolved: choice, error: res.error };
  }

  deleteStore(namespace, key) {
    const ns = safePart(namespace || "default");
    const name = safePart(key);
    const full = `${ns}/${name}`;
    if (!this.config.store[full]) return { ok: false, error: "No such key." };
    const updatedAt = this.clock.tick();
    delete this.config.store[full];
    delete this.config.storeConflicts[full];
    this.config.clock = this.clock.last;
    this.persist();
    this.mirrorStore();
    this.publishNow(`store:${full}`, { deleted: true }, updatedAt);
    return { ok: true };
  }

  mirrorStore() {
    const flat = {};
    for (const [key, entry] of Object.entries(this.config.store)) {
      if (entry && typeof entry === "object") flat[key] = entry.value;
    }
    writeJson(this.paths.store, flat, 0o600).catch((error) => {
      this.log(`store mirror failed: ${error.message}`);
    });
  }

  persist() {
    this.config.updatedAt = Date.now();
    try {
      this.saveConfig(this.config);
    } catch (error) {
      this.log(`config save failed: ${error.message}`);
    }
  }

  setError(message) {
    if (!message) return;
    if (this.lastError === message) return;
    this.lastError = message;
    this.log(message);
    this.changed();
  }

  async invite() {
    const space = this.space();
    if (!space) return { ok: false, error: "No sync identity." };
    let url = this.relayUrl();
    if (this.config.relay.mode === "host" && this.discovery && this.discovery.stats().published) {
      const entry = this.discovery.results.find((item) => item.port === this.config.relay.port);
      if (entry) url = `ws://${entry.address}:${entry.port}`;
    }
    return {
      ok: true,
      nsec: encodeNsec(space.nsec),
      npub: encodeNpub(space.pubkey),
      pubkey: space.pubkey,
      label: space.label,
      relayUrl: url,
      deviceName: this.config.deviceName,
    };
  }

  async join({ nsec, url, label }) {
    let pubkey;
    try {
      pubkey = getPublicKey(nsec);
    } catch {
      return { ok: false, error: "That is not a valid nsec." };
    }
    let identity = findIdentity(this.config, pubkey);
    if (!identity) {
      const now = Date.now();
      identity = {
        pubkey,
        nsec,
        label: String(label || "Synced identity").trim().slice(0, 60),
        // Zero timestamps let the space's own identity document win as soon
        // as it arrives, so joining does not rename it for every desktop.
        createdAt: 0,
        updatedAt: 0,
        source: "joined",
      };
      this.config.identities.push(identity);
    }
    this.config.defaultIdentity = pubkey;
    this.config.relay.mode = "join";
    if (url) this.config.relay.url = String(url).trim().slice(0, 500);
    this.persist();
    this.restart();
    return { ok: true, identity: publicIdentity(identity, this.config.defaultIdentity) };
  }

  snapshot() {
    const space = this.space();
    const discovered = this.discovery ? this.discovery.stats().results : [];
    return {
      deviceName: this.config.deviceName,
      space: space
        ? { pubkey: space.pubkey, npub: encodeNpub(space.pubkey), label: space.label }
        : null,
      defaultIdentity: this.config.defaultIdentity,
      identities: this.config.identities.map((identity) => publicIdentity(identity, this.config.defaultIdentity)),
      relay: {
        mode: this.config.relay.mode,
        networkMode: this.config.relay.networkMode || "home",
        allowRemoteAccess: this.config.relay.allowRemoteAccess !== false,
        useGiftWrapOnPublic: this.config.relay.useGiftWrapOnPublic !== false,
        publicRelays: this.publicRelayUrls(),
        configuredPublicRelays: this.config.relay.publicRelays || [],
        publicRelayStatus: this.publicRelayStatus(),
        publicConnected: [...this.publicRelays.values()].some((m) => m.connected),
        publicEndpoint: this.config.relay.publicEndpoint || "",
        nat: this.natStatus,
        remoteEndpoints: [...this.remoteEndpoints.entries()].map(([pubkey, ep]) => ({ pubkey, ...ep })),
        url: this.relayUrl(),
        hosting: this.config.relay.networkMode !== "remote" && (this.config.relay.mode === "host" || (this.config.relay.mode === "auto" && this.autoHosting)),
        connected: this.connected || [...this.publicRelays.values()].some((m) => m.connected),
        synced: this.synced,
        port: this.config.relay.port,
        autoConnect: this.config.relay.autoConnect === true,
        autoHosting: this.config.relay.mode === "auto" && this.autoHosting,
        remoteUrl: this.config.relay.remoteUrl || "",
        remoteBlossomUrl: this.config.relay.remoteBlossomUrl || "",
        offLanFallback: this.config.relay.offLanFallback === true,
        usingRemoteFallback: !!(
          this.config.relay.offLanFallback
          && this.config.relay.remoteUrl
          && this.relayUrl() === this.config.relay.remoteUrl.replace(/\/+$/, "")
        ),
        error: this.lastError,
        discovered: discovered.map((entry) => ({
          name: entry.name,
          address: entry.address,
          port: entry.port,
          pubkey: entry.pubkey,
          device: entry.device,
          matches: !!(space && entry.pubkey === space.pubkey),
        })),
        discoveryError: this.discovery ? this.discovery.stats().error : "",
      },
      sync: {
        running: this.running,
        connected: this.connected,
        synced: this.synced,
        lastSyncAt: this.lastSyncAt,
        lastError: this.lastError,
        docs: this.localDocs().size,
        identities: this.config.identities.length,
        look: this.config.sync.look,
        customThemes: this.config.sync.customThemes,
        customPlugins: this.config.sync.customPlugins,
        agents: this.config.sync.agents,
        aiConfigs: this.config.sync.aiConfigs,
        mcpConfigs: this.config.sync.mcpConfigs,
        dotfiles: this.config.sync.dotfiles,
        drop: this.config.sync.drop,
        folders: this.config.sync.folders,
        store: this.config.sync.store,
        blossom: this.config.sync.blossom,
        applyLook: this.config.sync.applyLook,
        applyAgents: this.config.sync.applyAgents,
        applyAiConfigs: this.config.sync.applyAiConfigs,
        applyDotfiles: this.config.sync.applyDotfiles,
        autoCopyDrops: this.config.sync.autoCopyDrops,
        storeKeys: Object.keys(this.config.store).length,
        aiConfigCount: Object.keys(this.config.aiConfigs?.configs || {}).length,
        aiSkillCount: Object.keys(this.config.aiConfigs?.skills || {}).length,
        dotfileCount: Object.keys(this.config.dotfiles?.digests || {}).length,
        hasPendingBarLayout: !!this.pendingBarLayout,
        remoteDocs: this.remote.size,
      },
      look: {
        theme: this.config.look.lastPublished?.theme || "",
        font: this.config.look.lastPublished?.font || "",
        wallpaper: this.config.look.lastPublished?.wallpaper || "",
        lastAppliedAt: this.config.look.lastAppliedAt || 0,
      },
      peers: (() => {
        const now = Date.now();
        const peers = Array.from(this.peers.values())
          .sort((a, b) => b.lastSeen - a.lastSeen)
          .slice(0, 8)
          .map((peer) => ({
            pubkey: peer.pubkey,
            npub: encodeNpub(peer.pubkey),
            device: peer.device,
            lastSeen: peer.lastSeen,
            online: now - peer.lastSeen < PEER_ONLINE_MS,
          }));
        return {
          online: peers.filter((peer) => peer.online).length,
          list: peers,
        };
      })(),
    };
  }

  async refreshDiscovery() {
    if (this.config.relay.mode !== "join" || !this.running) return;
    if (this.config.relay.url) return;
    const url = this.relayUrl();
    if (!url) return;
    if (!this.connected) {
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this.connect();
      return;
    }
    if (this.resolvedUrl && this.resolvedUrl !== url) {
      this.log(`discovered relay changed to ${url}`);
      this.restart();
    }
  }
}

/** Accepts both frame orders: ["EVENT", subId, event] (NIP-01) and the legacy ["EVENT", event, subId]. */
export function eventFromFrame(message) {
  return message[1] && typeof message[1] === "object" ? message[1] : message[2];
}

/** True when applying `payload` would change something relative to the captured look. */
export function lookDiffers(current, payload) {
  if (!current || !payload) return false;
  for (const key of Object.keys(payload)) {
    if (key === "barLayout" || key === "updatedAt") continue;
    if (JSON.stringify(payload[key]) !== JSON.stringify(current[key])) return true;
  }
  return false;
}

function categoryFor(docId) {
  if (docId.startsWith("identity:")) return "identities";
  if (docId === "look") return "look";
  if (docId.startsWith("agent:")) return "agents";
  if (docId.startsWith("ai-config:") || docId.startsWith("ai-skill:")) return "aiConfigs";
  if (docId.startsWith("store:")) return "store";
  if (docId.startsWith("presence:")) return "presence";
  if (docId.startsWith("endpoint:")) return "presence";
  if (docId.startsWith("session:")) return "session";
  if (docId.startsWith("folder:")) return "folders";
  if (docId.startsWith("inventory:")) return "inventory";
  if (docId.startsWith("clipboard:")) return "clipboard";
  return "identities";
}

