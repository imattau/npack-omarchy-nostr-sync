import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureSession, planResume, launchCommand, claudeProjectDirName,
  stripRemoteCredentials, toPortablePath, fromPortablePath,
} from "../session.mjs";

const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "sess-home-"));
  const repo = join(home, "Work", "app");
  mkdirSync(repo, { recursive: true });
  const sh = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" });
  sh("init", "-q"); sh("config", "user.email", "t@t"); sh("config", "user.name", "t");
  writeFileSync(join(repo, "a.txt"), "x\n"); sh("add", "-A"); sh("commit", "-qm", "init");
  sh("remote", "add", "origin", "https://user:secret@example.com/org/app.git");
  writeFileSync(join(repo, "wip.txt"), "wip\n"); // dirty

  // fake /proc: terminal(100) -> bash(101) in repo, claude(102) in repo; terminal(200) -> nvim(201) in ~/Work (missing dir later)
  const proc = mkdtempSync(join(tmpdir(), "sess-proc-"));
  const add = (pid, ppid, comm, cwd) => {
    mkdirSync(join(proc, String(pid)));
    writeFileSync(join(proc, String(pid), "stat"), `${pid} (${comm}) S ${ppid} 0 0 0\n`);
    symlinkSync(cwd, join(proc, String(pid), "cwd"));
  };
  add(100, 1, "ghostty", home); add(101, 100, "bash", repo); add(102, 100, "claude", repo);
  add(200, 1, "ghostty", home); add(201, 200, "nvim", join(home, "Work")); add(202, 201, "node", "/tmp");
  add(300, 1, "chrome", home);

  // two claude transcripts, B newer
  const pdir = join(home, ".claude", "projects", claudeProjectDirName(repo));
  mkdirSync(pdir, { recursive: true });
  for (const [id, t] of [[UUID_A, 1000], [UUID_B, 2000]]) {
    writeFileSync(join(pdir, `${id}.jsonl`), "{}\n");
    utimesSync(join(pdir, `${id}.jsonl`), t, t);
  }

  const clients = [
    { pid: 100, class: "com.mitchellh.ghostty", title: "claude", mapped: true, workspace: { name: "1" } },
    { pid: 200, class: "com.mitchellh.ghostty", title: "nvim", mapped: true, workspace: { name: "3" } },
    { pid: 300, class: "google-chrome", title: "Some secret page", mapped: true, workspace: { name: "2" } },
  ];
  const hyprctl = async (args) => ({
    ok: true,
    stdout: args[0] === "clients" ? JSON.stringify(clients) : JSON.stringify({ name: "1" }),
  });
  return { home, repo, proc, hyprctl };
}

test("captures windows, programs, claude session, repo state", async () => {
  const { home, proc, hyprctl } = fixture();
  const s = await captureSession({ home, procRoot: proc, hyprctl });
  assert.equal(s.activeWorkspace, "1");
  assert.equal(s.windows.length, 3);

  const term = s.windows[0];
  // bash in the same dir as claude is folded away; claude keeps the newest session
  assert.deepEqual(term.procs, [{ program: "claude", cwd: "~/Work/app", claudeSession: UUID_B }]);
  // nvim recorded, but its non-watched child (node in /tmp) is not
  assert.deepEqual(s.windows[1].procs, [{ program: "nvim", cwd: "~/Work" }]);
  // browser window: listed, no procs
  assert.equal(s.windows[2].procs.length, 0);

  assert.equal(s.repos.length, 1);
  const r = s.repos[0];
  assert.equal(r.root, "~/Work/app");
  assert.equal(r.dirtyFiles, 1);
  assert.equal(r.unpushed, 0);
  assert.equal(r.remote, "https://example.com/org/app.git"); // credentials stripped
  assert.ok(!JSON.stringify(s).includes("secret@"));
});

test("two claude windows in one directory get different sessions", async () => {
  const { home, repo, proc, hyprctl } = fixture();
  mkdirSync(join(proc, "103")); writeFileSync(join(proc, "103", "stat"), "103 (claude) S 200 0\n");
  symlinkSync(repo, join(proc, "103", "cwd"));
  const s = await captureSession({ home, procRoot: proc, hyprctl });
  const ids = s.windows.flatMap((w) => w.procs).filter((p) => p.program === "claude").map((p) => p.claudeSession);
  assert.deepEqual(ids.sort(), [UUID_A, UUID_B].sort());
});

test("no secrets: titles are kept but no argv is captured", async () => {
  const { home, proc, hyprctl } = fixture();
  writeFileSync(join(proc, "102", "cmdline"), "claude\0--api-key=SHOULD_NOT_APPEAR\0");
  const s = await captureSession({ home, procRoot: proc, hyprctl });
  assert.ok(!JSON.stringify(s).includes("SHOULD_NOT_APPEAR"));
});

test("hyprctl failure yields an empty window list, not a crash", async () => {
  const { home, proc } = fixture();
  const s = await captureSession({ home, procRoot: proc, hyprctl: async () => ({ ok: false, stdout: "" }) });
  assert.deepEqual(s.windows, []);
});

test("plan: resumes claude with its session, skips missing dirs and non-terminals", async () => {
  const { home, proc, hyprctl } = fixture();
  const s = await captureSession({ home, procRoot: proc, hyprctl });
  const other = "/home/other";
  const plan = planResume(s, { home: other, exists: (p) => p.startsWith(other + "/Work/app") });
  assert.deepEqual(plan.actions, [{
    type: "terminal", workspace: "1", cwd: `${other}/Work/app`,
    command: ["claude", "--resume", UUID_B], label: "claude",
  }]);
  assert.equal(plan.skipped.length, 2); // nvim dir missing; chrome not a terminal
  assert.match(plan.skipped.map((x) => x.reason).join("|"), /does not exist/);
  assert.match(plan.skipped.map((x) => x.reason).join("|"), /not a terminal/);
});

test("launch command quotes paths and targets the workspace", () => {
  const cmd = launchCommand({ workspace: "3", cwd: "/home/u/it's here", command: ["claude", "--resume", UUID_A] });
  assert.equal(cmd, `[workspace 3 silent] omarchy-launch-terminal --dir='/home/u/it'\\''s here' -- 'claude' '--resume' '${UUID_A}'`);
  assert.equal(launchCommand({ workspace: "special:x", cwd: "/a", command: [] }), "omarchy-launch-terminal --dir='/a'");
});

test("helpers", () => {
  assert.equal(claudeProjectDirName("/home/u/.config/Claude/x_y"), "-home-u--config-Claude-x-y");
  assert.equal(stripRemoteCredentials("https://tok@github.com/a/b"), "https://github.com/a/b");
  assert.equal(stripRemoteCredentials("git@github.com:a/b.git"), "git@github.com:a/b.git");
  assert.equal(toPortablePath("/home/u/Work", "/home/u"), "~/Work");
  assert.equal(fromPortablePath("~/Work", "/x"), "/x/Work");
});

test("resume starts a fresh claude when the transcript is not on this desktop", async () => {
  const { planResume } = await import("../session.mjs");
  const session = { windows: [{ class: "t", workspace: "1", procs: [{ program: "claude", cwd: "~/p", claudeSession: "abc" }] }] };
  const withIt = planResume(session, { home: "/h", hasTranscript: () => true });
  const without = planResume(session, { home: "/h", hasTranscript: () => false });
  assert.deepEqual(withIt.actions[0].command, ["claude", "--resume", "abc"]);
  assert.deepEqual(without.actions[0].command, ["claude"]);
});

test("a terminal running an unknown program still resumes as a terminal in its directory", async () => {
  const { home, proc } = fixture();
  const work = join(home, "Work");
  const add = (pid, ppid, comm, cwd) => {
    mkdirSync(join(proc, String(pid)));
    writeFileSync(join(proc, String(pid), "stat"), `${pid} (${comm}) S ${ppid} 0 0 0\n`);
    symlinkSync(cwd, join(proc, String(pid), "cwd"));
  };
  add(400, 1, "ghostty", home); add(401, 400, "agy", work); add(402, 401, "sleep", "/");
  const clients = [{ pid: 400, class: "org.omarchy.agent", title: "agent", mapped: true, workspace: { name: "1" } }];
  const hyprctl = async (args) => ({ ok: true, stdout: args[0] === "clients" ? JSON.stringify(clients) : JSON.stringify({ name: "1" }) });
  const s = await captureSession({ home, procRoot: proc, hyprctl });
  assert.deepEqual(s.windows[0].procs, [{ program: "shell", cwd: "~/Work" }]);
  assert.equal(s.diag.windows[0].known, true);
  assert.ok(s.diag.windows[0].descendants.includes("agy"));
});
