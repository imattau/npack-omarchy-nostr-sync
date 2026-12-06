import test from "node:test";
import assert from "node:assert/strict";
import { aiResolve, buildPrompt, extractResolved, looksSensitive, validateResolution, RUNNERS } from "../aiconflict.mjs";

const host = { device: "laptop", tags: [] };
const base = "a\nb\nc\n", local = "a\nMINE\nc\n", incoming = "a\nTHEIRS\nc\n";
const reply = (text) => async () => ({ ok: true, stdout: text });
const common = { which: async () => true, getDefault: async () => "claude" };
const args = { id: "starship-toml", base, local, incoming, host };

test("extracts only what is between the markers", () => {
  assert.equal(extractResolved("chatter\n<<<RESOLVED\nx = 1\ny = 2\nRESOLVED>>>\nbye"), "x = 1\ny = 2\n");
  assert.equal(extractResolved("<<<RESOLVED ```toml\nk = 1\nRESOLVED>>>"), "k = 1\n");
  assert.equal(extractResolved("no markers"), null);
  assert.equal(extractResolved("RESOLVED>>> before <<<RESOLVED"), null);
});

test("accepts a clean proposal from the default agent", async () => {
  let call;
  const res = await aiResolve(args, { ...common, run: async (cmd, a, o) => { call = { cmd, a, o }; return { ok: true, stdout: "<<<RESOLVED\na\nMINE\nTHEIRS-EXTRA\nc\nRESOLVED>>>" }; } });
  assert.deepEqual(res, { ok: true, content: "a\nMINE\nTHEIRS-EXTRA\nc\n", agent: "claude" });
  // headless, no tools, prompt on stdin (not argv), isolated cwd
  assert.deepEqual(call.a, ["-p", "--tools", "", "--no-session-persistence"]);
  assert.match(call.o.input, /MINE/); assert.ok(!call.a.join(" ").includes("MINE"));
  assert.match(call.o.cwd, /nostr-sync-ai-/);
});

test("refuses to send anything that looks like a secret", async () => {
  let ran = false;
  for (const secret of ["api_key = abcdef0123456789ZZZ", "-----BEGIN OPENSSH PRIVATE KEY-----", "x = nsec1" + "q".repeat(40), "token: ghp_" + "A".repeat(30)]) {
    const res = await aiResolve({ ...args, local: `a\n${secret}\n` }, { ...common, run: async () => { ran = true; return { ok: true, stdout: "" }; } });
    assert.equal(res.ok, false); assert.match(res.reason, /secret/);
  }
  assert.equal(ran, false);
  assert.equal(looksSensitive("plain = config\nfont_size = 12"), false);
});

test("rejects unusable answers", async () => {
  const bad = [
    ["", /expected format/],
    ["<<<RESOLVED\n<<<<<<< local\nx\n=======\ny\n>>>>>>> incoming\nRESOLVED>>>", /conflict markers/],
    ["<<<RESOLVED\n\nRESOLVED>>>", /empty/],
    ["<<<RESOLVED\napi_key = abcdef0123456789ZZZ\nRESOLVED>>>", /secret/],
  ];
  for (const [out, pattern] of bad) {
    const res = await aiResolve(args, { ...common, run: reply(out) });
    assert.equal(res.ok, false, out); assert.match(res.reason, pattern);
  }
  const failed = await aiResolve(args, { ...common, run: async () => ({ ok: false, stdout: "", error: "rate limited" }) });
  assert.match(failed.reason, /claude failed: rate limited/);
});

test("this desktop's host section must survive verbatim", () => {
  const withHost = "shared\n# sync:host laptop\nmonitor = eDP-1, MINE\n# sync:end\n";
  assert.deepEqual(validateResolution({ resolved: withHost, local: withHost, host }), []);
  const changed = withHost.replace("MINE", "OTHER");
  assert.match(validateResolution({ resolved: changed, local: withHost, host })[0], /host section/);
  // a section for another desktop is not this desktop's to protect
  const other = "# sync:host desktop\nx\n# sync:end\n";
  assert.deepEqual(validateResolution({ resolved: "shared\n", local: other, host }), []);
});

test("agent selection: explicit choice, unsupported default, missing binary, oversize", async () => {
  const run = reply("<<<RESOLVED\nok\nRESOLVED>>>");
  assert.equal((await aiResolve({ ...args, choice: "codex" }, { ...common, run })).agent, "codex");
  assert.match((await aiResolve(args, { ...common, getDefault: async () => "grok", run })).reason, /cannot be run headless/);
  assert.match((await aiResolve(args, { ...common, getDefault: async () => "", run })).reason, /no default agent/);
  assert.match((await aiResolve(args, { ...common, which: async () => false, run })).reason, /not installed/);
  assert.match((await aiResolve({ ...args, local: "x".repeat(70 * 1024) }, { ...common, run })).reason, /too large/);
  assert.deepEqual(RUNNERS.codex.args(""), ["exec", "--skip-git-repo-check", "--ephemeral", "-s", "read-only", "-"]);
  assert.match(buildPrompt(args), /<<<RESOLVED/);
});
