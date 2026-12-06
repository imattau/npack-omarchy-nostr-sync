// Events that could not be delivered because a relay was unreachable.
//
// One slot per (target, document): a newer event for the same document
// replaces the older one, so a desktop that is away for a week queues one
// event per document, not one per edit. Events are already signed and
// encrypted, so the file holds nothing that is not already safe on a relay.
// It survives daemon restarts.

import { readFile } from "node:fs/promises";
import { writeJson } from "./state.mjs";

export class Outbox {
  constructor(path, { max = 400, log = () => {} } = {}) {
    this.path = path;
    this.max = max;
    this.log = log;
    this.entries = new Map(); // `${target}\0${docId}` -> event
    this.saveTimer = null;
  }

  async load() {
    if (!this.path) return;
    try {
      const list = JSON.parse(await readFile(this.path, "utf8"));
      for (const item of Array.isArray(list) ? list : []) {
        if (item && typeof item.target === "string" && typeof item.docId === "string" && item.event?.id) {
          this.entries.set(`${item.target}\0${item.docId}`, item.event);
        }
      }
    } catch {
      // first run, or unreadable: start empty
    }
  }

  add(target, docId, event) {
    const key = `${target}\0${docId}`;
    const existing = this.entries.get(key);
    if (existing && existing.created_at > event.created_at) return;
    this.entries.set(key, event);
    // Drop the oldest entries beyond the cap.
    while (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value);
    this.save();
  }

  count(target) {
    let n = 0;
    for (const key of this.entries.keys()) if (key.startsWith(`${target}\0`)) n += 1;
    return n;
  }

  /** Send everything queued for `target`; entries leave the queue only when `send` returns true. */
  drain(target, send) {
    let sent = 0;
    for (const [key, event] of [...this.entries]) {
      if (!key.startsWith(`${target}\0`)) continue;
      if (!send(event)) break;
      this.entries.delete(key);
      sent += 1;
    }
    if (sent) this.save();
    return sent;
  }

  save() {
    if (!this.path || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      const list = [...this.entries].map(([key, event]) => {
        const [target, docId] = key.split("\0");
        return { target, docId, event };
      });
      writeJson(this.path, list, 0o600).catch((error) => this.log(`outbox save failed: ${error.message}`));
    }, 500);
    this.saveTimer.unref?.();
  }
}
