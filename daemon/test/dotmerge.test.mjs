import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyHostSections, planDotfileApply, parseSections } from "../dotmerge.mjs";
import { ConfigHistory, merge3, safeKey } from "../history.mjs";

const laptop = { device: "laptop", tags: ["hidpi"] };
const desktop = { device: "desktop", tags: [] };

const remote = [
  "bind = SUPER, T, exec, terminal",
  "# sync:host laptop",
  "monitor = eDP-1, 2880x1800@120, 0x0, 2",
  "# sync:end",
  "# sync:host desktop",
  "monitor = DP-1, 3840x2160@60, 0x0, 1.5",
  "# sync:end",
  "bind = SUPER, B, exec, browser",
].join("\n");

test("host sections: matching sections stay, other desktops' are dropped", () => {
  const onLaptop = applyHostSections(remote, "", laptop);
  assert.match(onLaptop, /eDP-1/); assert.doesNotMatch(onLaptop, /DP-1, 3840/);
  assert.match(onLaptop, /SUPER, T/); assert.match(onLaptop, /SUPER, B/);
  const onDesktop = applyHostSections(remote, "", desktop);
  assert.match(onDesktop, /DP-1, 3840/); assert.doesNotMatch(onDesktop, /eDP-1/);
});

test("host sections: a desktop's own section wins over the incoming copy and survives when absent", () => {
  const local = "old shared\n# sync:host laptop\nmonitor = eDP-1, MY-OWN-MODE\n# sync:end";
  assert.match(applyHostSections(remote, local, laptop), /MY-OWN-MODE/);
  assert.doesNotMatch(applyHostSections(remote, local, laptop), /2880x1800/);
  // incoming file with no host sections at all must not erase the local one
  const plain = applyHostSections("bind = SUPER, T, exec, terminal", local, laptop);
  assert.match(plain, /MY-OWN-MODE/); assert.match(plain, /sync:end/);
});

test("tags match as well as device names, and an unterminated section is just shared text", () => {
  const text = "# sync:host hidpi\nscale = 2\n# sync:end";
  assert.match(applyHostSections(text, "", laptop), /scale = 2/);
  assert.doesNotMatch(applyHostSections(text, "", desktop), /scale = 2/);
  const broken = "a\n# sync:host laptop\nb";
  assert.equal(parseSections(broken).every((s) => s.shared), true);
  assert.equal(applyHostSections(broken, "", desktop), broken);
});

test("plan: new file, identical, first sync, fast-forward, local ahead", async () => {
  const r = "x\ny\n";
  assert.deepEqual(await planDotfileApply({ local: null, remote: r, base: null, host: desktop }), { action: "write", content: r });
  assert.equal((await planDotfileApply({ local: r, remote: r, base: r, host: desktop })).action, "skip");
  assert.equal((await planDotfileApply({ local: "other\n", remote: r, base: null, host: desktop })).firstSync, true);
  assert.deepEqual(await planDotfileApply({ local: "old\n", remote: r, base: "old\n", host: desktop }), { action: "write", content: r });
  const ahead = await planDotfileApply({ local: "mine\n", remote: "base\n", base: "base\n", host: desktop });
  assert.equal(ahead.action, "skip"); assert.equal(ahead.localAhead, true);
});

test("plan: edits on both sides merge when apart and conflict when overlapping", async () => {
  const base = "a\nb\nc\nd\ne\n";
  const merged = await planDotfileApply({ local: "a\nb\nc\nd\nLOCAL\n", remote: "REMOTE\nb\nc\nd\ne\n", base, host: desktop });
  assert.equal(merged.action, "merge");
  assert.equal(merged.content, "REMOTE\nb\nc\nd\nLOCAL\n");
  const clash = await planDotfileApply({ local: "a\nb\nMINE\nd\ne\n", remote: "a\nb\nTHEIRS\nd\ne\n", base, host: desktop });
  assert.equal(clash.action, "conflict");
  assert.match(clash.content, /<<<<<<< local/); assert.match(clash.content, />>>>>>> incoming/);
  assert.equal(clash.incoming, "a\nb\nTHEIRS\nd\ne\n");
});

test("history: records, skips no-ops, logs, reads and diffs; keys are sanitised", async () => {
  const h = new ConfigHistory(join(mkdtempSync(join(tmpdir(), "hist-")), "repo"));
  assert.equal(await h.last("starship-toml"), null);
  const c1 = await h.record("starship-toml", "one\n", "from laptop");
  assert.match(c1, /^[0-9a-f]{40}$/);
  assert.equal(await h.record("starship-toml", "one\n"), "");
  const c2 = await h.record("starship-toml", "two\n", "from desktop");
  assert.equal(await h.last("starship-toml"), "two\n");
  const log = await h.log("starship-toml");
  assert.deepEqual(log.map((l) => l.hash), [c2, c1]);
  assert.match(log[0].message, /from desktop/);
  assert.equal(await h.read("starship-toml", c1), "one\n");
  const d = await h.diff("one\n", "two\n");
  assert.match(d, /-one/); assert.match(d, /\+two/);
  await assert.rejects(h.read("starship-toml", "../../etc/passwd"));
  for (const hostile of ["../../etc/passwd", "../x", ".hidden", "a/b/c"]) {
    const key = safeKey(hostile);
    assert.ok(!key.includes("/") && !key.startsWith("."), `${hostile} -> ${key}`);
  }
  assert.throws(() => safeKey(""));
});

test("merge3 is deterministic for identical sides", async () => {
  const r = await merge3("a\n", "a\nb\n", "a\nb\n");
  assert.deepEqual(r, { merged: "a\nb\n", conflict: false });
});
