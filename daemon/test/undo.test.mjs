import test from "node:test";
import assert from "node:assert/strict";
import { lookDiffers } from "../engine.mjs";

test("lookDiffers ignores bar layout and timestamps, sees real changes", () => {
  const cur = { theme: "tokyo-night", font: "JetBrains Mono", wallpaper: "a.png" };
  assert.equal(lookDiffers(cur, { ...cur, updatedAt: 5, barLayout: { x: 1 } }), false);
  assert.equal(lookDiffers(cur, { ...cur, theme: "nord" }), true);
  assert.equal(lookDiffers(cur, { ...cur, extra: "new key" }), true);
  assert.equal(lookDiffers(null, cur), false);
});

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SyncEngine } from "../engine.mjs";
import { saveSnapshot } from "../snapshots.mjs";
import { dotfileTargets } from "../dotfiles.mjs";

function undoFixture(choice) {
  const home = mkdtempSync(join(tmpdir(), "undo-home-"));
  const bin = mkdtempSync(join(tmpdir(), "undo-bin-"));
  writeFileSync(join(bin, "notify-send"), `#!/bin/sh\necho "$@" > "${bin}/args"\necho ${choice}\n`);
  chmodSync(join(bin, "notify-send"), 0o755);
  mkdirSync(join(home, ".config"), { recursive: true });
  writeFileSync(join(home, ".config", "starship.toml"), "synced from other desktop\n");
  // dotfileTargets() prefers XDG_CONFIG_HOME over HOME, so both must point into the sandbox.
  const env = { HOME: process.env.HOME, XDG: process.env.XDG_CONFIG_HOME, PATH: process.env.PATH, NO: process.env.OMARCHY_SYNC_NO_NOTIFY };
  const restore = () => {
    process.env.HOME = env.HOME; process.env.PATH = env.PATH;
    if (env.XDG === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = env.XDG;
    if (env.NO !== undefined) process.env.OMARCHY_SYNC_NO_NOTIFY = env.NO;
  };
  process.env.HOME = home; process.env.XDG_CONFIG_HOME = join(home, ".config");
  process.env.PATH = `${bin}:${env.PATH}`; delete process.env.OMARCHY_SYNC_NO_NOTIFY;
  // Refuse to run if anything could still resolve outside the sandbox.
  const target = dotfileTargets().find((t) => t.id === "starship-toml").path;
  if (!target.startsWith(home + "/")) { restore(); throw new Error(`test sandbox escape: ${target}`); }
  const snapshots = join(home, "snaps");
  const engine = new SyncEngine({ config: { notify: { undo: true }, sync: {} }, paths: { snapshots }, saveConfig() {}, log() {} });
  return { home, bin, snapshots, engine, restore };
}

test("clicking Undo restores the pre-apply snapshot", async () => {
  const f = undoFixture("undo");
  try {
    const snap = await saveSnapshot(f.snapshots, "dotfiles", { files: [{ id: "starship-toml", content: "my original\n" }] }, "starship-toml");
    const got = await f.engine.offerUndo({ what: "dotfile starship-toml", category: "dotfiles", snapshot: snap, from: "laptop" });
    assert.equal(got, "undo");
    assert.equal(readFileSync(join(f.home, ".config", "starship.toml"), "utf8"), "my original\n");
    assert.match(readFileSync(join(f.bin, "args"), "utf8"), /Applied dotfile starship-toml from laptop/);
  } finally { f.restore(); }
});

test("dismissing the notification changes nothing", async () => {
  const f = undoFixture("");
  try {
    const snap = await saveSnapshot(f.snapshots, "dotfiles", { files: [{ id: "starship-toml", content: "my original\n" }] }, "x");
    await f.engine.offerUndo({ what: "dotfile", category: "dotfiles", snapshot: snap, from: "laptop" });
    assert.equal(readFileSync(join(f.home, ".config", "starship.toml"), "utf8"), "synced from other desktop\n");
  } finally { f.restore(); }
});

test("undo prompts are skipped when disabled or without a snapshot", async () => {
  const f = undoFixture("undo");
  try {
    f.engine.config.notify.undo = false;
    assert.equal(await f.engine.offerUndo({ what: "x", category: "dotfiles", snapshot: { id: "1-aa" }, from: "a" }), "");
    f.engine.config.notify.undo = true;
    assert.equal(await f.engine.offerUndo({ what: "x", category: "dotfiles", snapshot: null, from: "a" }), "");
  } finally { f.restore(); }
});
