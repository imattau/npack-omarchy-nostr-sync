// Desktop notifications via notify-send (no shell interpolation).

import { execFile } from "node:child_process";

export function sendDesktopNotification({ title, body = "", urgency = "normal" } = {}) {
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
