// Decide what applying a synced dotfile should do on this desktop.
//
// Host sections let one synced file carry machine-specific settings (monitors,
// touchpad, GPU) without clobbering other desktops:
//
//   # sync:host laptop,hidpi
//   monitor = eDP-1, 2880x1800@120, 0x0, 2
//   # sync:end
//
// A section is kept only on desktops whose device name or tag matches, and a
// desktop's own sections are never overwritten by an incoming file.

import { merge3 } from "./history.mjs";

const START = /^\s*(?:#|--|\/\/|;)\s*sync:host\s+(\S+)\s*$/;
const END = /^\s*(?:#|--|\/\/|;)\s*sync:end\s*$/;

/** Split text into { shared: string } and { host: key, tags: [...], text } segments, preserving every line. */
export function parseSections(text) {
  const lines = String(text ?? "").split("\n");
  const segments = [];
  let current = { shared: [] };
  let open = null;
  for (const line of lines) {
    const start = open ? null : START.exec(line);
    if (start) {
      segments.push(current);
      open = { host: start[1], tags: start[1].split(",").filter(Boolean), head: line, body: [], tail: "" };
      current = open;
      continue;
    }
    if (open && END.test(line)) {
      open.tail = line;
      segments.push(open);
      open = null;
      current = { shared: [] };
      continue;
    }
    (open ? open.body : current.shared).push(line);
  }
  // An unterminated section is treated as shared text rather than swallowing the file.
  if (open) {
    const flat = { shared: [open.head, ...open.body] };
    segments.push(flat);
  } else {
    segments.push(current);
  }
  return segments;
}

function render(segments) {
  const out = [];
  for (const seg of segments) {
    if (seg.shared) out.push(...seg.shared);
    else out.push(seg.head, ...seg.body, seg.tail);
  }
  return out.join("\n");
}

const matches = (seg, host) => seg.tags.some((tag) => tag === host.device || (host.tags || []).includes(tag));

/**
 * The text this desktop should end up with, given the incoming file: shared
 * lines come from `remote`; host sections come from `local` when they match
 * this desktop, otherwise they are dropped.
 */
export function applyHostSections(remote, local, host) {
  const localSections = parseSections(local ?? "").filter((s) => s.host && matches(s, host));
  const byKey = new Map(localSections.map((s) => [s.host, s]));
  const used = new Set();
  const out = [];
  for (const seg of parseSections(remote)) {
    if (seg.shared) { out.push(seg); continue; }
    if (!matches(seg, host)) continue;
    const mine = byKey.get(seg.host);
    if (mine) used.add(seg.host);
    out.push(mine || seg);
  }
  // Local sections that the incoming file does not mention are still ours.
  const extras = localSections.filter((s) => !used.has(s.host));
  if (extras.length) {
    const last = out[out.length - 1];
    if (last?.shared && last.shared[last.shared.length - 1] !== "") last.shared.push("");
    for (const seg of extras) out.push(seg);
  }
  return render(out);
}

/**
 * action: "skip" | "write" | "merge" | "conflict"
 *   write    incoming replaces local (new file, local unchanged since last apply, or first sync)
 *   skip     nothing to do (identical, or local is ahead of what was last synced)
 *   merge    both sides changed in non-overlapping ways; `content` is the merge
 *   conflict both sides changed the same lines; nothing is written
 */
export async function planDotfileApply({ local, remote, base, host }) {
  const incoming = applyHostSections(remote, local ?? "", host);
  if (local == null) return { action: "write", content: incoming };
  if (local === incoming) return { action: "skip", content: local };
  if (base == null) return { action: "write", content: incoming, firstSync: true };
  if (local === base) return { action: "write", content: incoming };
  if (incoming === base) return { action: "skip", content: local, localAhead: true };
  const { merged, conflict } = await merge3(base, local, incoming);
  return conflict ? { action: "conflict", content: merged, incoming } : { action: "merge", content: merged };
}
