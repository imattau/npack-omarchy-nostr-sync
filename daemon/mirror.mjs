// A secondary relay connection. The primary relay (LAN host, or the configured
// remote) keeps its special role in the engine; mirrors carry the same
// encrypted documents to extra relays, so desktops can still reach each other
// when they are not on the same LAN.

import { connectWebSocket } from "./ws.mjs";

export function isMirrorUrl(url) {
  try {
    const u = new URL(url);
    return (u.protocol === "wss:" || u.protocol === "ws:") && !u.username && !u.password && url.length <= 300;
  } catch {
    return false;
  }
}

/** Accepts both frame orders: NIP-01 ["EVENT", subId, event] and the legacy ["EVENT", event, subId]. */
function eventFrom(message) {
  return message[1] && typeof message[1] === "object" ? message[1] : message[2];
}

export class RelayMirror {
  constructor({ url, filter, onEvent, onEose = () => {}, onAuth = null, onConnected = () => {}, log = () => {}, connect = connectWebSocket }) {
    this.url = url;
    this.filter = filter; // () => REQ filter object, or null when there is no group yet
    this.onEvent = onEvent;
    this.onEose = onEose;
    this.onAuth = onAuth;
    this.onConnected = onConnected;
    this.log = log;
    this.connect = connect;
    this.ws = null;
    this.running = false;
    this.connecting = false;
    this.delay = 2000;
    this.timer = null;
    this.pingTimer = null;
    this.lastError = "";
    this.generation = 0;
  }

  get connected() {
    return !!this.ws;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.open();
  }

  stop() {
    this.running = false;
    this.generation += 1;
    if (this.timer) clearTimeout(this.timer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.timer = this.pingTimer = null;
    const ws = this.ws;
    this.ws = null;
    try { ws?.close(1000, "mirror stopping"); } catch { /* gone */ }
  }

  open() {
    if (!this.running || this.ws || this.connecting) return;
    this.connecting = true;
    const generation = ++this.generation;
    this.connect(this.url)
      .then((ws) => {
        if (generation !== this.generation || !this.running) { ws.close(1000, "stale"); return; }
        this.connecting = false;
        this.ws = ws;
        this.lastError = "";
        this.delay = 2000;
        ws.on("message", (raw) => {
          let message;
          try { message = JSON.parse(raw); } catch { return; }
          if (Array.isArray(message) && message[0] === "AUTH" && this.onAuth) this.onAuth(this, message[1]);
          if (Array.isArray(message) && message[0] === "EOSE") this.onEose(this);
          if (Array.isArray(message) && message[0] === "EVENT") {
            const event = eventFrom(message);
            if (event) this.onEvent(event);
          }
        });
        ws.on("close", () => {
          if (this.ws !== ws) return;
          this.ws = null;
          if (this.running) this.schedule();
        });
        this.subscribe();
        this.pingTimer = setInterval(() => {
          if (!this.ws) return;
          if (Date.now() - this.ws.lastSeen > 75000) this.ws.close(1001, "timed out");
          else this.ws.ping();
        }, 25000);
        this.pingTimer.unref?.();
        this.log(`mirror connected: ${this.url}`);
        this.onConnected(this);
      })
      .catch((error) => {
        if (generation !== this.generation) return;
        this.connecting = false;
        this.lastError = String(error?.message || error).slice(0, 200);
        if (this.running) this.schedule();
      });
  }

  schedule() {
    if (this.timer || !this.running) return;
    const wait = this.delay;
    this.delay = Math.min(Math.round(this.delay * 1.7), 60000);
    this.timer = setTimeout(() => { this.timer = null; this.open(); }, wait);
    this.timer.unref?.();
  }

  subscribe() {
    const filter = this.filter();
    if (filter) this.sendRaw(["REQ", "mirror", filter]);
  }

  sendRaw(frame) {
    if (!this.ws) return false;
    try { this.ws.send(JSON.stringify(frame)); return true; } catch { return false; }
  }

  send(event) {
    if (!this.ws) return false;
    try { this.ws.send(JSON.stringify(["EVENT", event])); return true; } catch { return false; }
  }

  status() {
    return { url: this.url, connected: this.connected, error: this.lastError };
  }
}
