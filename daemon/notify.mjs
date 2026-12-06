// Desktop notifications via notify-send (no shell interpolation).

import { execFile } from "node:child_process";

export function sendDesktopNotification({ title, body = "", urgency = "normal" } = {}) {
  if (process.env.OMARCHY_SYNC_NO_NOTIFY === "1") return Promise.resolve(false);
  const safeTitle = String(title || "Nostr Sync").slice(0, 120);
  const safeBody = String(body || "").slice(0, 300);
  const args = ["-a", "Omarchy Nostr Sync", "-u", urgency, safeTitle];
  if (safeBody) args.push(safeBody);
  return new Promise((resolve) => {
    execFile("notify-send", args, { timeout: 3000 }, (error) => {
      resolve(!error);
    });
  });
}

/**
 * Notification with buttons. Resolves with the chosen action name, or "" when
 * dismissed, timed out, or notify-send is unavailable. notify-send prints the
 * action name to stdout when the notification closes.
 */
export function notifyWithActions({ title, body = "", actions = [], timeoutMs = 60000, urgency = "normal" } = {}, { execFileImpl = execFile } = {}) {
  if (process.env.OMARCHY_SYNC_NO_NOTIFY === "1") return Promise.resolve("");
  const args = ["-a", "Omarchy Nostr Sync", "-u", urgency, "-t", String(timeoutMs)];
  for (const action of actions.slice(0, 3)) {
    if (/^[a-z0-9_-]{1,24}$/i.test(action.id)) args.push("-A", `${action.id}=${String(action.label).slice(0, 40)}`);
  }
  args.push(String(title || "Nostr Sync").slice(0, 120));
  if (body) args.push(String(body).slice(0, 300));
  return new Promise((resolve) => {
    execFileImpl("notify-send", args, { timeout: timeoutMs + 5000 }, (error, stdout) => {
      resolve(error ? "" : String(stdout || "").trim());
    });
  });
}
