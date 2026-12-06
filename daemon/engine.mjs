// The sync engine: joins the relay, publishes encrypted documents, merges
// remote ones, and keeps the local Omarchy look, agent identities, and generic
// store in step.
//
// Every document is a NIP-78 (kind 30078) parameterized replaceable event with
// a `p` tag for the sync identity. Content is NIP-44 encrypted from this
// machine's key to that identity, so the relay stores only ciphertext and the
// spaces of two different sync groups never mix.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { connectWebSocket } from "./ws.mjs";
import {
  deriveBlossomUrl,
  downloadBlob,
  encryptBlob,
  decryptBlob,
  extForMime,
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
} from "./nostr.mjs";
import { findIdentity, defaultIdentity, publicIdentity, newIdentity, writeJson } from "./state.mjs";
import { captureLook, applyLook, currentThemeSlug, currentFont, currentWallpaper } from "./look.mjs";
import { normalizeAgent, agentFingerprint, readAgentSettings, mergeAgents, rewireAgentMcp } from "./agents.mjs";
import { readPortableAiConfigs, applyPortableAiConfig, readCustomSkills, applySkillBundle } from "./ai-configs.mjs";

const EVENT_KIND = 30078;
const TAG_PREFIX = "omarchy-sync:1";
const DOC_MAX = 120_000;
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
    this.aiConfigApplying = false;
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

  relayUrl() {
    const relay = this.config.relay || {};
    if (relay.mode === "off" || relay.mode === "join-off") return "";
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
    if (relay.autoConnect !== true) return "";
    const space = this.space();
    if (!space) return "";
    const chosen = this.discoverableRelays(space.pubkey)[0];
    return chosen ? `ws://${chosen.address}:${chosen.port}` : "";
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
    if (this.presenceTimer) clearInterval(this.presenceTimer);
    if (this.agentApplyTimer) clearTimeout(this.agentApplyTimer);
    this.reconnectTimer = null;
    this.lookTimer = null;
    this.agentTimer = null;
    this.aiConfigTimer = null;
    this.presenceTimer = null;
    this.peers.clear();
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
  }

  onMessage(raw) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (!Array.isArray(message)) return;
    if (message[0] === "EVENT") this.onEvent(message[1]);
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
    this.changed();
  }

  onEvent(event) {
    if (!event || event.kind !== EVENT_KIND || !verifyEvent(event)) return;
    const space = this.space();
    if (!space) return;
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
    if (!envelope || envelope.v !== 1 || envelope.docId !== docId) return;
    const updatedAt = Number(envelope.updatedAt);
    if (!Number.isFinite(updatedAt) || updatedAt <= 0) return;

    // Presence carries the sender's own clock so a stored presence event from
    // an offline desktop does not look current just because it arrived now.
    const presenceAt = docId.startsWith("presence:")
      ? Math.min(Date.now(), Number(envelope.payload && envelope.payload.at) || updatedAt)
      : Date.now();
    this.notePeer(event.pubkey, envelope.device, presenceAt);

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
      this.applyRemote(docId, envelope.payload, updatedAt, event.pubkey);
    } catch (error) {
      this.setError(`apply ${docId}: ${String(error.message || error).slice(0, 200)}`);
    }
    this.lastSyncAt = Date.now();
  }

  notePeer(pubkey, device, at) {
    if (!pubkey || pubkey === this.config.machine.pubkey) return;
    const current = this.peers.get(pubkey);
    if (current && current.lastSeen >= at) {
      if (!current.device && device) {
        current.device = String(device).slice(0, 60);
        this.changed();
      }
      return;
    }
    this.peers.set(pubkey, {
      pubkey,
      device: String(device || (current && current.device) || "").slice(0, 60),
      lastSeen: at,
    });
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

  applyRemote(docId, payload, updatedAt, author) {
    let needsSave = false;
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
          if (updatedAt > (identity.updatedAt || 0)) {
            identity.label = String(payload.label || identity.label).slice(0, 60);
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
          this.resolveWallpaperBlob(payload)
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
            applyPortableAiConfig(payload)
              .then((res) => {
                if (res.ok) {
                  this.config.aiConfigs.configs[payload.id] = { digest: payload.digest, updatedAt };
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
    } else if (docId.startsWith("store:")) {
      const key = docId.slice("store:".length);
      if (payload && payload.deleted === true) {
        if (this.config.store[key]) {
          delete this.config.store[key];
          needsSave = true;
        }
      } else if (payload && Object.prototype.hasOwnProperty.call(payload, "value")) {
        const existing = this.config.store[key];
        if (!existing || updatedAt > existing.updatedAt) {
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
    return docs;
  }

  publish(docId, payload, updatedAt) {
    const space = this.space();
    if (!this.ws || !this.connected || !space) return false;
    const category = categoryFor(docId);
    if (category !== "presence" && !this.config.sync[category]) return false;
    const envelope = { v: 1, docId, updatedAt, device: this.config.deviceName, payload };
    let content;
    try {
      const conversation = nip44ConversationKey(this.config.machine.nsec, space.pubkey);
      const plaintext = JSON.stringify(envelope);
      if (plaintext.length > DOC_MAX) {
        this.setError(`${docId} is too large to sync`);
        return false;
      }
      content = nip44Encrypt(plaintext, conversation);
    } catch (error) {
      this.setError(`encrypt ${docId}: ${String(error.message || error).slice(0, 200)}`);
      return false;
    }
    const event = finalizeEvent(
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
    this.ws.send(JSON.stringify(["EVENT", event]));
    this.remote.set(docId, { updatedAt, event, payload });
    return true;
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

  setRelay({ mode, url, port, autoDiscover, autoConnect } = {}) {
    const relay = this.config.relay;
    let changed = false;
    if (mode && ["auto", "host", "join", "off"].includes(mode) && mode !== relay.mode) {
      relay.mode = mode;
      changed = true;
    }
    if (typeof url === "string" && url.trim() !== relay.url) {
      relay.url = url.trim().slice(0, 500);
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
    if (key === "blossom" && value && this.config.sync.look) this.pollLook();
    this.changed();
    return { ok: true };
  }

  blossomBaseUrl() {
    return deriveBlossomUrl(this.relayUrl());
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
    return look;
  }

  async resolveWallpaperBlob(payload) {
    if (!payload || typeof payload !== "object") return payload;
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

      if (changed) this.persist();
    } catch (error) {
      this.setError(`ai configs: ${String(error.message || error).slice(0, 200)}`);
    }
  }

  setStore(namespace, key, value) {
    const ns = safePart(namespace || "default");
    const name = safePart(key);
    if (!ns || !name) return { ok: false, error: "A namespace and key are required." };
    const docId = `store:${ns}/${name}`;
    const updatedAt = Date.now();
    this.config.store[`${ns}/${name}`] = { value, updatedAt };
    this.persist();
    this.mirrorStore();
    this.publishNow(docId, { value }, updatedAt);
    return { ok: true, key: `${ns}/${name}` };
  }

  deleteStore(namespace, key) {
    const ns = safePart(namespace || "default");
    const name = safePart(key);
    const full = `${ns}/${name}`;
    if (!this.config.store[full]) return { ok: false, error: "No such key." };
    const updatedAt = Date.now();
    delete this.config.store[full];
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
        url: this.relayUrl(),
        hosting: this.config.relay.mode === "host" || (this.config.relay.mode === "auto" && this.autoHosting),
        connected: this.connected,
        synced: this.synced,
        port: this.config.relay.port,
        autoConnect: this.config.relay.autoConnect === true,
        autoHosting: this.config.relay.mode === "auto" && this.autoHosting,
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
        agents: this.config.sync.agents,
        aiConfigs: this.config.sync.aiConfigs,
        store: this.config.sync.store,
        blossom: this.config.sync.blossom,
        applyLook: this.config.sync.applyLook,
        applyAgents: this.config.sync.applyAgents,
        applyAiConfigs: this.config.sync.applyAiConfigs,
        storeKeys: Object.keys(this.config.store).length,
        aiConfigCount: Object.keys(this.config.aiConfigs?.configs || {}).length,
        aiSkillCount: Object.keys(this.config.aiConfigs?.skills || {}).length,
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

function categoryFor(docId) {
  if (docId.startsWith("identity:")) return "identities";
  if (docId === "look") return "look";
  if (docId.startsWith("agent:")) return "agents";
  if (docId.startsWith("ai-config:") || docId.startsWith("ai-skill:")) return "aiConfigs";
  if (docId.startsWith("store:")) return "store";
  if (docId.startsWith("presence:")) return "presence";
  return "identities";
}

