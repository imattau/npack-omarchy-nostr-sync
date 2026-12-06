// Triggers for pushing this desktop's session: screen lock and suspend.
// Both are injectable so the transition logic is testable without locking a
// real screen.

import { execFile, spawn } from "node:child_process";

/** "PrepareForSleep (true,)" -> true, "(false,)" -> false, anything else -> null. */
export function parsePrepareForSleep(line) {
  const match = /PrepareForSleep \((true|false),?\)/.exec(String(line));
  return match ? match[1] === "true" : null;
}

/** Exit 0 from Omarchy's helper means the compositor holds a session lock. */
export function omarchyIsLocked() {
  return new Promise((resolve) => {
    execFile("omarchy-hyprland-session-locked", { timeout: 3000 }, (error) => resolve(!error));
  });
}

export class LockWatcher {
  constructor({ isLocked = omarchyIsLocked, onLock = () => {}, onUnlock = () => {}, intervalMs = 4000, now = () => Date.now(), minGapMs = 60000 } = {}) {
    Object.assign(this, { isLocked, onLock, onUnlock, intervalMs, now, minGapMs });
    this.locked = false;
    this.lastLockAt = -Infinity;
    this.timer = null;
    this.busy = false;
  }

  /** One poll. Returns "lock", "unlock" or "" so tests can drive it directly. */
  async tick() {
    if (this.busy) return "";
    this.busy = true;
    try {
      const locked = await this.isLocked();
      if (locked === this.locked) return "";
      this.locked = locked;
      if (locked) {
        // A flapping lock (or repeated lock commands) must not spam pushes.
        if (this.now() - this.lastLockAt < this.minGapMs) return "";
        this.lastLockAt = this.now();
        await this.onLock();
        return "lock";
      }
      await this.onUnlock();
      return "unlock";
    } finally {
      this.busy = false;
    }
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick().catch(() => {}), this.intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

/** Watches logind for suspend/resume. Returns { stop }. */
export function watchSleep({ onSleep = () => {}, onWake = () => {}, spawnImpl = spawn } = {}) {
  let child = null;
  let stopped = false;
  const begin = () => {
    try {
      child = spawnImpl("gdbus", ["monitor", "--system", "--dest", "org.freedesktop.login1", "--object-path", "/org/freedesktop/login1"], { stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      return;
    }
    let buffer = "";
    child.stdout?.on("data", (chunk) => {
      buffer += String(chunk);
      let index;
      while ((index = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        const sleeping = parsePrepareForSleep(line);
        if (sleeping === true) onSleep();
        else if (sleeping === false) onWake();
      }
    });
    child.on("error", () => {});
    child.on("exit", () => {
      child = null;
      if (!stopped) setTimeout(begin, 10000).unref?.();
    });
  };
  begin();
  return {
    stop() {
      stopped = true;
      try { child?.kill("SIGTERM"); } catch { /* gone */ }
    },
  };
}
