// A small private Nostr relay (NIP-01) with JSON persistence.
//
// It understands exactly what this plugin's client uses: EVENT, REQ, CLOSE
// and replaceable application events (kind 30078). Content is end-to-end
// encrypted by the client, so the relay only ever holds ciphertext.

import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { verifyEvent } from "./nostr.mjs";

const MAX_EVENTS = 5000;
const MAX_SUBSCRIPTIONS = 64;
const MAX_FILTERS = 8;

function isReplaceable(kind) {
  return kind === 0 || kind === 3 || (kind >= 10000 && kind < 20000);
}

function isParameterizedReplaceable(kind) {
  return kind >= 30000 && kind < 40000;
}

function tagValue(event, name) {
  const tag = (event.tags || []).find((entry) => Array.isArray(entry) && entry[0] === name);
  return tag && typeof tag[1] === "string" ? tag[1] : "";
}

function replaceableKey(event) {
  if (isParameterizedReplaceable(event.kind)) return `${event.kind}:${event.pubkey}:${tagValue(event, "d")}`;
  if (isReplaceable(event.kind)) return `${event.kind}:${event.pubkey}`;
  return "";
}

function matchesFilter(event, filter) {
  if (!filter || typeof filter !== "object") return false;
  if (Array.isArray(filter.ids) && !filter.ids.includes(event.id)) return false;
  if (Array.isArray(filter.authors) && !filter.authors.includes(event.pubkey)) return false;
  if (Array.isArray(filter.kinds) && !filter.kinds.includes(event.kind)) return false;
  if (Number.isSafeInteger(filter.since) && event.created_at < filter.since) return false;
  if (Number.isSafeInteger(filter.until) && event.created_at > filter.until) return false;
  for (const [key, values] of Object.entries(filter)) {
    if (key.length !== 2 || key[0] !== "#" || !Array.isArray(values)) continue;
    const eventValue = tagValue(event, key[1]);
    if (!values.includes(eventValue)) return false;
  }
  return true;
}

export class Relay {
  constructor({ path, log = () => {}, onChange = () => {}, standardFrames = false, requireAuth = false, authorize = () => true, url = () => "" }) {
    // NIP-42. When on, a connection must prove it holds an authorised key
    // before it can publish or subscribe. Off by default: desktops running an
    // older client cannot answer the challenge and would be locked out.
    this.requireAuth = requireAuth;
    this.authorize = authorize;
    this.relayUrl = url;
    this.challenges = new Map(); // connection -> challenge
    this.authed = new Set();
    this.path = path;
    // NIP-01 says ["EVENT", subId, event]. Earlier versions of this plugin sent
    // the event first, and their client reads position 1, so standard frames are
    // opt-in until every desktop runs a client that accepts both orders.
    this.standardFrames = standardFrames;
    this.log = log;
    this.onChange = onChange;
    this.events = [];
    this.byId = new Map();
    this.subscriptions = new Map(); // connection -> Map(subId -> filters[])
    this.saveTimer = null;
    this.loaded = false;
    this.lastEventAt = 0;
    this.eventCount = 0;
  }

  async load() {
    try {
      const raw = await readFile(this.path, "utf8");
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.events) ? parsed.events : [];
      for (const event of list) {
        if (!event || typeof event.id !== "string" || typeof event.pubkey !== "string") continue;
        if (!Number.isSafeInteger(event.created_at) || !Number.isSafeInteger(event.kind)) continue;
        if (this.byId.has(event.id)) continue;
        this.byId.set(event.id, event);
        this.events.push(event);
      }
      this.events.sort((a, b) => a.created_at - b.created_at);
      this.log(`relay loaded ${this.events.length} events`);
    } catch (error) {
      if (error.code !== "ENOENT") this.log(`relay store unreadable: ${error.message}`);
    }
    this.loaded = true;
  }

  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(async () => {
      this.saveTimer = null;
      try {
        await mkdir(dirname(this.path), { recursive: true });
        const temporary = `${this.path}.tmp`;
        await writeFile(temporary, JSON.stringify({ version: 1, events: this.events }), { mode: 0o600 });
        await rename(temporary, this.path);
      } catch (error) {
        this.log(`relay save failed: ${error.message}`);
      }
    }, 750);
    this.saveTimer.unref?.();
  }

  store(event) {
    const existing = this.byId.get(event.id);
    if (existing) return false;

    const key = replaceableKey(event);
    if (key) {
      // Newest wins; an older arrive-late copy is dropped.
      const current = this.events.find((candidate) => replaceableKey(candidate) === key);
      if (current) {
        if (current.created_at > event.created_at
          || (current.created_at === event.created_at && current.id >= event.id)) {
          return false;
        }
        this.remove(current.id);
      }
    }

    this.byId.set(event.id, event);
    this.events.push(event);
    this.lastEventAt = Date.now();
    this.eventCount += 1;

    if (this.events.length > MAX_EVENTS) {
      this.events.sort((a, b) => a.created_at - b.created_at);
      const excess = this.events.length - MAX_EVENTS;
      for (let i = 0; i < excess; i++) this.remove(this.events[0].id);
    }

    this.scheduleSave();
    this.onChange(event);
    return true;
  }

  remove(id) {
    const index = this.events.findIndex((event) => event.id === id);
    if (index !== -1) this.events.splice(index, 1);
    this.byId.delete(id);
  }

  query(filters) {
    const results = [];
    const seen = new Set();
    for (const filter of filters) {
      const limit = Number.isSafeInteger(filter.limit) && filter.limit > 0 ? filter.limit : Infinity;
      let matched = 0;
      // Newest first, as Nostr clients expect `limit` to mean.
      for (let i = this.events.length - 1; i >= 0 && matched < limit; i--) {
        const event = this.events[i];
        if (!matchesFilter(event, filter)) continue;
        matched += 1;
        if (seen.has(event.id)) continue;
        seen.add(event.id);
        results.push(event);
      }
    }
    return results.sort((a, b) => a.created_at - b.created_at);
  }

  /** An EVENT frame in the configured order. */
  eventFrame(subId, event) {
    return JSON.stringify(this.standardFrames ? ["EVENT", subId, event] : ["EVENT", event, subId]);
  }

  broadcast(event) {
    for (const [connection, subs] of this.subscriptions) {
      for (const [subId, filters] of subs) {
        if (!filters.some((filter) => matchesFilter(event, filter))) continue;
        connection.send(this.eventFrame(subId, event));
        break;
      }
    }
  }

  handle(connection, raw) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      connection.send(JSON.stringify(["NOTICE", "invalid: could not parse message"]));
      return;
    }
    if (!Array.isArray(message) || message.length === 0) {
      connection.send(JSON.stringify(["NOTICE", "invalid: expected an array"]));
      return;
    }
    const [type] = message;

    if (this.requireAuth && !this.authed.has(connection) && (type === "EVENT" || type === "REQ")) {
      if (type === "EVENT") connection.send(JSON.stringify(["OK", String(message[1]?.id || ""), false, "auth-required: authenticate first"]));
      else connection.send(JSON.stringify(["CLOSED", String(message[1] || ""), "auth-required: authenticate first"]));
      // The first challenge can arrive before a client is listening; repeat it with every refusal.
      // At most every 2 s per connection, so a refused client cannot be talked into a loop.
      const challenge = this.challenges.get(connection);
      const now = Date.now();
      if (challenge && now - (connection.lastAuthPrompt || 0) > 2000) {
        connection.lastAuthPrompt = now;
        connection.send(JSON.stringify(["AUTH", challenge]));
      }
      return;
    }

    if (type === "EVENT") {
      const event = message[1];
      if (!event || typeof event !== "object") {
        connection.send(JSON.stringify(["NOTICE", "invalid: missing event"]));
        return;
      }
      if (!verifyEvent(event)) {
        connection.send(JSON.stringify(["OK", String(event.id || ""), false, "invalid: bad id or signature"]));
        return;
      }
      const added = this.store(event);
      connection.send(JSON.stringify(["OK", event.id, true, added ? "" : "duplicate: already stored"]));
      if (added) this.broadcast(event);
      return;
    }

    if (type === "REQ") {
      const subId = String(message[1] || "");
      if (!subId || subId.length > 64) {
        connection.send(JSON.stringify(["CLOSED", subId, "invalid: bad subscription id"]));
        return;
      }
      if (!this.subscriptions.has(connection)) this.subscriptions.set(connection, new Map());
      const subs = this.subscriptions.get(connection);
      if (subs.size >= MAX_SUBSCRIPTIONS && !subs.has(subId)) {
        connection.send(JSON.stringify(["CLOSED", subId, "error: too many subscriptions"]));
        return;
      }
      const filters = message.slice(2, 2 + MAX_FILTERS).filter((filter) => filter && typeof filter === "object");
      if (filters.length === 0) {
        connection.send(JSON.stringify(["CLOSED", subId, "invalid: no filters"]));
        return;
      }
      subs.set(subId, filters);
      for (const event of this.query(filters)) connection.send(this.eventFrame(subId, event));
      connection.send(JSON.stringify(["EOSE", subId]));
      return;
    }

    if (type === "CLOSE") {
      const subId = String(message[1] || "");
      this.subscriptions.get(connection)?.delete(subId);
      return;
    }

    if (type === "AUTH") {
      const event = message[1];
      if (!event || typeof event.id !== "string") return;
      if (!this.requireAuth) {
        connection.send(JSON.stringify(["OK", event.id, true, ""]));
        return;
      }
      const challenge = this.challenges.get(connection);
      const tag = (name) => (Array.isArray(event.tags) ? event.tags.find((t) => t[0] === name)?.[1] : "") || "";
      const fresh = Math.abs(Math.floor(Date.now() / 1000) - Number(event.created_at)) <= 600;
      const relayOk = !this.relayUrl() || tag("relay").replace(/\/+$/, "") === String(this.relayUrl()).replace(/\/+$/, "");
      const ok = event.kind === 22242 && verifyEvent(event) && challenge && tag("challenge") === challenge && fresh && relayOk && this.authorize(event.pubkey);
      if (ok) this.authed.add(connection);
      connection.send(JSON.stringify(["OK", event.id, !!ok, ok ? "" : "restricted: not authorised"]));
      return;
    }

    connection.send(JSON.stringify(["NOTICE", `unsupported: ${type}`]));
  }

  attach(connection) {
    this.subscriptions.set(connection, new Map());
    connection.on("message", (raw) => this.handle(connection, raw));
    connection.on("close", () => { this.subscriptions.delete(connection); this.challenges.delete(connection); this.authed.delete(connection); });
    connection.send(JSON.stringify(["NOTICE", "omarchy-nostr-sync relay"]));
    if (this.requireAuth) {
      const challenge = randomBytes(16).toString("hex");
      this.challenges.set(connection, challenge);
      connection.send(JSON.stringify(["AUTH", challenge]));
    }
  }

  stats() {
    return {
      events: this.events.length,
      connections: this.subscriptions.size,
      lastEventAt: this.lastEventAt,
      eventsReceived: this.eventCount,
    };
  }
}
