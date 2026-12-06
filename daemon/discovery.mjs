// LAN discovery through Avahi (mDNS). Hosting publishes
// `_omarchy-sync._tcp`; joining desktops browse for it.

import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

function exec(command, args, timeout = 12000) {
  return new Promise((resolve) => {
    execFile(command, args, { timeout, env: process.env }, (error, stdout) => {
      resolve({ ok: !error, stdout: String(stdout || ""), error: error ? String(error.message) : "" });
    });
  });
}

function unescape(value) {
  return value.replace(/\\032/g, " ").replace(/\\\\/g, "\\");
}

export class Discovery {
  constructor({ log = () => {}, onChange = () => {} } = {}) {
    this.log = log;
    this.onChange = onChange;
    this.publisher = null;
    this.publishKey = "";
    this.timer = null;
    this.running = false;
    this.results = [];
    this.lastError = "";
    // A per-daemon id so a desktop can recognise (and ignore) its own mDNS
    // advertisement even when it appears on several interfaces.
    this.instanceId = randomBytes(4).toString("hex");
    this.startedAt = 0;
  }

  publish(name, port, pubkey, deviceName, startedAt) {
    this.publishWanted = true;
    this.startedAt = Number(startedAt) || Date.now();
    this.publishArgs = { name, port, pubkey, deviceName };
    this.startPublish();
  }

  startPublish() {
    if (!this.publishWanted || this.publisher) return;
    const { name, port, pubkey, deviceName } = this.publishArgs;
    const key = `${name}|${port}|${pubkey}|${deviceName}`;
    this.publishKey = key;
    const txt = [
      "version=1",
      `pubkey=${pubkey}`,
      `device=${deviceName}`,
      `startedAt=${Number(this.startedAt) || Date.now()}`,
      `instance=${this.instanceId}`,
    ];
    try {
      this.publisher = spawn(
        "avahi-publish-service",
        ["--no-fail", String(name).slice(0, 60), "_omarchy-sync._tcp", String(port), ...txt],
        { stdio: ["ignore", "ignore", "pipe"] },
      );
      this.publisher.stderr.on("data", (chunk) => {
        const line = String(chunk).trim();
        if (line) this.log(`avahi: ${line.slice(0, 300)}`);
      });
      this.publisher.on("error", (error) => {
        this.lastError = `avahi-publish-service: ${error.message}`;
        this.log(this.lastError);
        this.publisher = null;
      });
      this.publisher.on("exit", (code) => {
        if (code !== 0) this.lastError = `avahi-publish-service exited (${code})`;
        this.publisher = null;
        // The daemon can still be starting when the first attempt runs.
        if (this.publishWanted) {
          if (this.retryTimer) clearTimeout(this.retryTimer);
          this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            this.startPublish();
          }, 10000);
          this.retryTimer.unref?.();
        }
      });
    } catch (error) {
      this.lastError = error.message;
      this.publisher = null;
    }
  }

  stopPublish() {
    this.publishWanted = false;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.publisher) {
      try {
        this.publisher.kill("SIGTERM");
      } catch {
        // already gone
      }
      this.publisher = null;
    }
    this.publishKey = "";
  }

  async browseOnce() {
    const result = await exec("avahi-browse", ["-rtp", "_omarchy-sync._tcp"], 10000);
    if (!result.ok) {
      this.lastError = result.error.slice(0, 300);
      return this.results;
    }
    const found = new Map();
    for (const line of result.stdout.split("\n")) {
      if (!line.startsWith("=")) continue;
      const parts = line.split(";");
      if (parts.length < 10) continue;
      const [, iface, protocol, name, , , host, address, port, ...txtParts] = parts;
      if (protocol !== "IPv4") continue;
      if (!address || !port) continue;
      // A loopback answer is this machine's own service; it is reachable
      // directly when hosting but useless for joining from elsewhere.
      if (address.startsWith("127.")) continue;
      const txt = {};
      const txtText = txtParts.join(";");
      const quoted = Array.from(txtText.matchAll(/"([^"]*)"/g)).map((match) => match[1]);
      const entries = quoted.length > 0 ? quoted : txtText.split(/\s+/);
      for (const part of entries) {
        const [key, ...rest] = part.split("=");
        if (key) txt[key] = unescape(rest.join("="));
      }
      if (txt.version !== "1") continue;
      // Our own advertisement, seen from another interface, is not a peer.
      if (txt.instance && txt.instance === this.instanceId) continue;
      const id = `${txt.instance || address}:${port}`;
      if (found.has(id)) continue;
      found.set(id, {
        name: unescape(name),
        interface: iface,
        host: unescape(host),
        address,
        port: Number(port),
        pubkey: String(txt.pubkey || "").slice(0, 64),
        device: String(txt.device || "").slice(0, 60),
        startedAt: Number(txt.startedAt) || 0,
        instance: String(txt.instance || "").slice(0, 16),
      });
    }
    const next = Array.from(found.values());
    this.lastError = "";
    const changed = JSON.stringify(next) !== JSON.stringify(this.results);
    this.results = next;
    if (changed) this.onChange(next);
    return next;
  }

  startBrowsing(intervalMs = 20000) {
    if (this.running) return;
    this.running = true;
    const tick = async () => {
      if (!this.running) return;
      await this.browseOnce();
      if (this.running) this.timer = setTimeout(tick, intervalMs);
    };
    tick();
  }

  stopBrowsing() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.results = [];
  }

  stop() {
    this.stopPublish();
    this.stopBrowsing();
  }

  stats() {
    return { published: !!this.publisher, results: this.results, error: this.lastError };
  }
}
