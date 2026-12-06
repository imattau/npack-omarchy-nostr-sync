import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import {
  packDirectoryBundle,
  unpackDirectoryBundle,
  readPortableDotfiles,
  applyPortableDotfile,
} from "../dotfiles.mjs";

test("packDirectoryBundle and unpackDirectoryBundle round-trip and reject traversal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nostr-sync-bundle-"));
  try {
    const src = join(dir, "theme-src");
    const dst = join(dir, "theme-dst");
    await mkdir(src, { recursive: true });
    await writeFile(join(src, "colors.toml"), "background = '#111111'\n");
    await mkdir(join(src, ".git"), { recursive: true });
    await writeFile(join(src, ".git", "HEAD"), "ref: refs/heads/main\n");

    const packed = await packDirectoryBundle(src);
    assert.ok(packed);
    assert.equal(packed.fileCount, 1);

    const res = await unpackDirectoryBundle(dst, packed.gzipped, packed.digest);
    assert.equal(res.ok, true);
    assert.equal(await readFile(join(dst, "colors.toml"), "utf8"), "background = '#111111'\n");

    // Path traversal rejection
    const evilPayload = gzipSync(Buffer.from(JSON.stringify({
      v: 1,
      files: [{ path: "../evil.txt", mode: 0o644, base64: Buffer.from("pwn").toString("base64") }],
    })));
    const evilRes = await unpackDirectoryBundle(join(dir, "evil-dst"), evilPayload);
    assert.equal(evilRes.ok, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readPortableDotfiles and applyPortableDotfile respect allow-list and create .sync-bak", async () => {
  const home = await mkdtemp(join(tmpdir(), "nostr-sync-dot-"));
  const oldXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(home, ".config");
  try {
    const hyprDir = join(home, ".config", "hypr");
    await mkdir(hyprDir, { recursive: true });
    await writeFile(join(hyprDir, "bindings.conf"), "bind = SUPER, Q, killactive\n");
    await writeFile(join(hyprDir, "monitors.conf"), "monitor=,preferred,auto,1\n");

    const items = await readPortableDotfiles({ hyprBindings: true, terminals: true, promptAndEditor: true }, home);
    assert.equal(items.length, 1);
    assert.equal(items[0].id, "hypr-bindings");

    const applyRes = await applyPortableDotfile({
      id: "hypr-bindings",
      content: "bind = SUPER, W, killactive\n",
    }, home);
    assert.equal(applyRes.ok, true);
    assert.equal(existsSync(join(hyprDir, "bindings.conf.sync-bak")), true);
    assert.equal(await readFile(join(hyprDir, "bindings.conf"), "utf8"), "bind = SUPER, W, killactive\n");
  } finally {
    if (oldXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = oldXdg;
    await rm(home, { recursive: true, force: true });
  }
});
