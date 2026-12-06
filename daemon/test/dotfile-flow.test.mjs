import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { SyncEngine } from "../engine.mjs";
import { dotfileTargets } from "../dotfiles.mjs";

const sha = (t) => createHash("sha256").update(t).digest("hex");
const REAL_STARSHIP = join(homedir(), ".config", "starship.toml");
const realHash = () => (existsSync(REAL_STARSHIP) ? sha(readFileSync(REAL_STARSHIP, "utf8")) : "none");

/** Everything (HOME, XDG, PATH, state) lives in a temp dir; refuses to run if a target escapes it. */
function sandbox({ aiMode = "off", claudeReply = "" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "dotflow-"));
  const bin = join(root, "bin"); mkdirSync(bin);
  const cfgDir = join(root, "home", ".config"); mkdirSync(cfgDir, { recursive: true });
  const saved = { HOME: process.env.HOME, XDG: process.env.XDG_CONFIG_HOME, PATH: process.env.PATH, NO: process.env.OMARCHY_SYNC_NO_NOTIFY };
  process.env.HOME = join(root, "home"); process.env.XDG_CONFIG_HOME = cfgDir;
  process.env.PATH = `${bin}:${saved.PATH}`; delete process.env.OMARCHY_SYNC_NO_NOTIFY;
  const restore = () => {
    process.env.HOME = saved.HOME; process.env.PATH = saved.PATH;
    if (saved.XDG === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved.XDG;
    if (saved.NO !== undefined) process.env.OMARCHY_SYNC_NO_NOTIFY = saved.NO;
  };
  const file = dotfileTargets().find((t) => t.id === "starship-toml").path;
  if (!file.startsWith(root + "/")) { restore(); throw new Error(`sandbox escape: ${file}`); }
  // notify-send logs every call and answers from a queue ("ai", "apply", ...)
  const queue = join(root, "answers"); writeFileSync(queue, "");
  writeFileSync(join(bin, "notify-send"), `#!/bin/sh\necho "$@" >> "${root}/notify.log"\nhead -n1 "${queue}"\nsed -i 1d "${queue}"\n`); chmodSync(join(bin, "notify-send"), 0o755);
  writeFileSync(join(bin, "claude"), `#!/bin/sh\ncat > /dev/null\nprintf '%s\\n' '${claudeReply.replace(/'/g, "'\\''")}'\n`); chmodSync(join(bin, "claude"), 0o755);
  const config = {
    deviceName: "laptop", notify: { undo: true, updates: true }, sync: {}, profile: { tags: [] },
    conflicts: { ai: aiMode, agent: "claude" },
    dotfiles: { digests: {}, conflicts: {}, extra: [], terminals: true, promptAndEditor: true, hyprBindings: true },
  };
  const engine = new SyncEngine({ config, paths: { snapshots: join(root, "snaps"), history: join(root, "hist") }, saveConfig() {}, log() {} });
  const payload = (content) => ({ id: "starship-toml", group: "promptAndEditor", content, digest: sha(content) });
  return { root, file, config, engine, restore, payload, answers: (...a) => writeFileSync(queue, a.join("\n") + (a.length ? "\n" : "")), notifyLog: () => (existsSync(join(root, "notify.log")) ? readFileSync(join(root, "notify.log"), "utf8") : "") };
}

async function withSandbox(opts, fn) {
  const before = realHash();
  const s = sandbox(opts);
  try { await fn(s); } finally { s.restore(); }
  assert.equal(realHash(), before, "the real ~/.config/starship.toml must never change");
}

const BASE = "a = 1\nb = 2\nc = 3\nd = 4\ne = 5\n";

test("first sync writes and records a baseline; identical content is a no-op", async () => {
  await withSandbox({}, async (s) => {
    await s.engine.applyRemoteDotfile(s.payload(BASE), 1, "desktop");
    assert.equal(readFileSync(s.file, "utf8"), BASE);
    assert.equal(await s.engine.history.last("dotfile-starship-toml"), BASE);
    await s.engine.applyRemoteDotfile(s.payload(BASE), 2, "desktop");
    assert.equal(readFileSync(s.file, "utf8"), BASE);
  });
});

test("edits on both sides in different places are merged, and the merge is queued for publishing", async () => {
  await withSandbox({}, async (s) => {
    await s.engine.applyRemoteDotfile(s.payload(BASE), 1, "desktop");
    writeFileSync(s.file, BASE.replace("e = 5", "e = LOCAL"));
    const incoming = BASE.replace("a = 1", "a = REMOTE");
    await s.engine.applyRemoteDotfile(s.payload(incoming), 2, "desktop");
    assert.equal(readFileSync(s.file, "utf8"), "a = REMOTE\nb = 2\nc = 3\nd = 4\ne = LOCAL\n");
    // stale digest on purpose: the poller publishes the merged file
    assert.equal(s.config.dotfiles.digests["starship-toml"].digest, sha(incoming));
  });
});

test("overlapping edits keep the local file and record a conflict (ai off: notify only)", async () => {
  await withSandbox({ aiMode: "off" }, async (s) => {
    await s.engine.applyRemoteDotfile(s.payload(BASE), 1, "desktop");
    writeFileSync(s.file, BASE.replace("c = 3", "c = MINE"));
    await s.engine.applyRemoteDotfile(s.payload(BASE.replace("c = 3", "c = THEIRS")), 2, "desktop");
    await new Promise((r) => setTimeout(r, 100));
    assert.match(readFileSync(s.file, "utf8"), /c = MINE/);
    const conflict = s.config.dotfiles.conflicts["starship-toml"];
    assert.equal(conflict.incoming.includes("THEIRS"), true);
    assert.match(s.notifyLog(), /Conflict in starship-toml/);
    assert.doesNotMatch(s.notifyLog(), /Resolve with AI/);
    // resolve by taking theirs
    assert.equal((await s.engine.resolveDotfileConflict("starship-toml", "theirs")).ok, true);
    assert.match(readFileSync(s.file, "utf8"), /c = THEIRS/);
    assert.equal(s.config.dotfiles.conflicts["starship-toml"], undefined);
  });
});

test("ai=auto: the agent's validated proposal is applied, with a snapshot to undo to", async () => {
  const reply = "<<<RESOLVED\na = 1\nb = 2\nc = MINE+THEIRS\nd = 4\ne = 5\nRESOLVED>>>";
  await withSandbox({ aiMode: "auto", claudeReply: reply }, async (s) => {
    await s.engine.applyRemoteDotfile(s.payload(BASE), 1, "desktop");
    writeFileSync(s.file, BASE.replace("c = 3", "c = MINE"));
    await s.engine.applyRemoteDotfile(s.payload(BASE.replace("c = 3", "c = THEIRS")), 2, "desktop");
    for (let i = 0; i < 50 && s.config.dotfiles.conflicts["starship-toml"]; i++) await new Promise((r) => setTimeout(r, 100));
    assert.match(readFileSync(s.file, "utf8"), /c = MINE\+THEIRS/);
    assert.equal(s.config.dotfiles.conflicts["starship-toml"], undefined);
    assert.match((await s.engine.history.log("dotfile-starship-toml"))[0].message, /resolved by claude/);
    const snaps = await s.engine.listSnapshots("dotfiles");
    assert.equal(snaps.length >= 1, true);
    const restored = await s.engine.restoreSnapshot("dotfiles", snaps[0].id);
    assert.equal(restored.ok, true);
    assert.match(readFileSync(s.file, "utf8"), /c = MINE\n/); // undo returns the pre-merge local file
  });
});

test("ai=auto with an unusable answer falls back to keeping the local file", async () => {
  await withSandbox({ aiMode: "auto", claudeReply: "sorry, I cannot do that" }, async (s) => {
    await s.engine.applyRemoteDotfile(s.payload(BASE), 1, "desktop");
    writeFileSync(s.file, BASE.replace("c = 3", "c = MINE"));
    await s.engine.applyRemoteDotfile(s.payload(BASE.replace("c = 3", "c = THEIRS")), 2, "desktop");
    await new Promise((r) => setTimeout(r, 500));
    assert.match(readFileSync(s.file, "utf8"), /c = MINE/);
    assert.ok(s.config.dotfiles.conflicts["starship-toml"], "conflict stays open");
    assert.match(s.notifyLog(), /AI could not resolve/);
  });
});

test("ai=ask: nothing is sent until the user clicks Resolve with AI, and nothing applied until Apply", async () => {
  const reply = "<<<RESOLVED\na = 1\nb = 2\nc = ASKED\nd = 4\ne = 5\nRESOLVED>>>";
  await withSandbox({ aiMode: "ask", claudeReply: reply }, async (s) => {
    await s.engine.applyRemoteDotfile(s.payload(BASE), 1, "desktop");
    writeFileSync(s.file, BASE.replace("c = 3", "c = MINE"));
    s.answers("ai", "apply");
    await s.engine.applyRemoteDotfile(s.payload(BASE.replace("c = 3", "c = THEIRS")), 2, "desktop");
    for (let i = 0; i < 50 && s.config.dotfiles.conflicts["starship-toml"]; i++) await new Promise((r) => setTimeout(r, 100));
    assert.match(s.notifyLog(), /Resolve with AI/);
    assert.match(readFileSync(s.file, "utf8"), /c = ASKED/);
  });
  // dismissing the first notification must not call the agent at all
  await withSandbox({ aiMode: "ask", claudeReply: "<<<RESOLVED\nSHOULD NOT RUN\nRESOLVED>>>" }, async (s) => {
    await s.engine.applyRemoteDotfile(s.payload(BASE), 1, "desktop");
    writeFileSync(s.file, BASE.replace("c = 3", "c = MINE"));
    s.answers("");
    await s.engine.applyRemoteDotfile(s.payload(BASE.replace("c = 3", "c = THEIRS")), 2, "desktop");
    await new Promise((r) => setTimeout(r, 600));
    assert.match(readFileSync(s.file, "utf8"), /c = MINE/);
    assert.equal(s.config.dotfiles.conflicts["starship-toml"].proposal, undefined);
  });
});

test("a file that looks like it holds a secret is never handed to an agent", async () => {
  await withSandbox({ aiMode: "auto", claudeReply: "<<<RESOLVED\nSHOULD NOT RUN\nRESOLVED>>>" }, async (s) => {
    const base = 'x = 1\ntoken = "ghp_' + "A".repeat(30) + '"\ny = 2\n';
    await s.engine.applyRemoteDotfile(s.payload(base), 1, "desktop");
    writeFileSync(s.file, base.replace("x = 1", "x = MINE"));
    await s.engine.applyRemoteDotfile(s.payload(base.replace("x = 1", "x = THEIRS")), 2, "desktop");
    await new Promise((r) => setTimeout(r, 400));
    assert.match(readFileSync(s.file, "utf8"), /x = MINE/);
    assert.match(s.notifyLog(), /secret/);
  });
});
