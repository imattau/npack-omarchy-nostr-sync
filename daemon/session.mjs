// Session capture and resume: "where was I" for swapping between desktops.
//
// A session is a small, human-sized description of what is open on this
// desktop: windows per workspace, the working directories and notable
// programs inside terminal windows, the Claude Code session running in each
// directory, and the git repositories those directories belong to.
//
// It deliberately records no command-line arguments (they can carry secrets),
// no file contents, and no credentials embedded in git remotes. The document
// is NIP-44 encrypted before it leaves the machine like every other document.

import { execFile } from "node:child_process";
import { readdir, readFile, readlink, stat } from "node:fs/promises";
import { join } from "node:path";

export const SESSION_VERSION = 1;

// Programs worth reopening in a terminal. Anything else in a terminal is
// represented by its working directory alone.
const WATCHED = new Set(["claude", "nvim", "vim", "hx", "btop", "lazygit", "yazi", "tmux"]);
const SHELLS = new Set(["bash", "zsh", "fish", "sh", "nu"]);
// Helpers that sit under a terminal but say nothing about what the user was doing.
const IGNORED = new Set(["sleep", "cat", "less", "tail", "head", "sh", "dash"]);
const MAX_WINDOWS = 60;
const MAX_PROCS_PER_WINDOW = 12;
const MAX_REPOS = 20;

export function toPortablePath(path, home) {
  if (!path) return "";
  if (home && path === home) return "~";
  if (home && path.startsWith(home + "/")) return "~" + path.slice(home.length);
  return path;
}

export function fromPortablePath(path, home) {
  if (path === "~") return home;
  if (path.startsWith("~/")) return join(home, path.slice(2));
  return path;
}

/** Claude Code stores a project's sessions under its cwd with every non-alphanumeric character as "-". */
export function claudeProjectDirName(cwd) {
  return String(cwd).replace(/[^a-zA-Z0-9]/g, "-");
}

export function stripRemoteCredentials(url) {
  return String(url || "").replace(/\/\/[^/@\s]+@/, "//");
}

function run(command, args, { cwd, timeout = 5000 } = {}) {
  return new Promise((resolve) => {
    execFile(command, args, { cwd, timeout, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      resolve({ ok: !error, stdout: String(stdout || "") });
    });
  });
}

/** pid -> { pid, ppid, comm, cwd } from a /proc-shaped directory. */
export async function readProcTable(procRoot = "/proc") {
  const table = new Map();
  let names = [];
  try {
    names = await readdir(procRoot);
  } catch {
    return table;
  }
  await Promise.all(
    names
      .filter((name) => /^\d+$/.test(name))
      .map(async (name) => {
        try {
          const raw = await readFile(join(procRoot, name, "stat"), "utf8");
          // "pid (comm) S ppid ..." where comm may contain spaces and parentheses.
          const close = raw.lastIndexOf(")");
          const comm = raw.slice(raw.indexOf("(") + 1, close);
          const ppid = Number(raw.slice(close + 2).split(" ")[1]);
          const cwd = await readlink(join(procRoot, name, "cwd")).catch(() => "");
          table.set(Number(name), { pid: Number(name), ppid, comm, cwd });
        } catch {
          // The process exited while we were reading it.
        }
      }),
  );
  return table;
}

export function descendants(table, rootPid) {
  const children = new Map();
  for (const proc of table.values()) {
    if (!children.has(proc.ppid)) children.set(proc.ppid, []);
    children.get(proc.ppid).push(proc);
  }
  const out = [];
  const seen = new Set([rootPid]);
  const queue = [rootPid];
  while (queue.length) {
    for (const child of children.get(queue.shift()) || []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      out.push(child);
      queue.push(child.pid);
    }
  }
  return out;
}

/**
 * Newest Claude Code session ids for a directory, newest first. A running
 * `claude` does not expose its session id, so the newest transcripts stand in
 * for it; two sessions in one directory are matched by recency.
 */
export async function recentClaudeSessions(cwd, home, limit = 5) {
  const dir = join(home, ".claude", "projects", claudeProjectDirName(cwd));
  let names = [];
  try {
    names = (await readdir(dir)).filter((name) => /^[0-9a-f-]{36}\.jsonl$/.test(name));
  } catch {
    return [];
  }
  const withTimes = [];
  for (const name of names) {
    const info = await stat(join(dir, name)).catch(() => null);
    if (info) withTimes.push({ id: name.slice(0, -6), mtimeMs: info.mtimeMs });
  }
  return withTimes.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit);
}

async function describeRepo(root, { git = run } = {}) {
  const g = (...args) => git("git", ["-C", root, ...args]);
  const [branch, head, status, ahead, remote] = await Promise.all([
    g("rev-parse", "--abbrev-ref", "HEAD"),
    g("rev-parse", "HEAD"),
    g("status", "--porcelain"),
    g("rev-list", "--count", "@{upstream}..HEAD"),
    g("config", "--get", "remote.origin.url"),
  ]);
  if (!head.ok) return null;
  return {
    root,
    name: root.split("/").filter(Boolean).pop() || root,
    branch: branch.stdout.trim(),
    head: head.stdout.trim(),
    dirtyFiles: status.ok ? status.stdout.split("\n").filter(Boolean).length : 0,
    // Zero when there is no upstream, so "unpushed" is never over-reported.
    unpushed: ahead.ok ? Number(ahead.stdout.trim()) || 0 : 0,
    remote: stripRemoteCredentials(remote.stdout.trim()),
  };
}

export async function captureSession({
  home,
  procRoot = "/proc",
  hyprctl = (args) => run("hyprctl", args),
  git = run,
  claudeSessions = recentClaudeSessions,
} = {}) {
  const [clientsRes, workspaceRes] = await Promise.all([hyprctl(["clients", "-j"]), hyprctl(["activeworkspace", "-j"])]);
  let clients = [];
  let activeWorkspace = "";
  try { clients = JSON.parse(clientsRes.stdout || "[]"); } catch { /* hyprctl unavailable */ }
  try { activeWorkspace = String(JSON.parse(workspaceRes.stdout || "{}").name || ""); } catch { /* ignore */ }

  const table = await readProcTable(procRoot);
  // What this capture could and could not see, so an empty session can be explained from the other desktop.
  const diag = { hyprctl: clientsRes.ok, clients: clients.length, procs: table.size, windows: [] };
  const claudeUsed = new Set();
  const windows = [];
  const cwds = new Set();

  for (const client of clients.slice(0, MAX_WINDOWS)) {
    if (!client || client.mapped === false) continue;
    const procs = [];
    const seen = new Set();
    for (const proc of descendants(table, Number(client.pid))) {
      if (!WATCHED.has(proc.comm) && !SHELLS.has(proc.comm)) continue;
      if (!proc.cwd) continue;
      const key = `${proc.comm}\0${proc.cwd}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const entry = { program: SHELLS.has(proc.comm) ? "shell" : proc.comm, cwd: toPortablePath(proc.cwd, home) };
      if (proc.comm === "claude") {
        const candidates = await claudeSessions(proc.cwd, home);
        const pick = candidates.find((c) => !claudeUsed.has(c.id));
        if (pick) {
          claudeUsed.add(pick.id);
          entry.claudeSession = pick.id;
        }
      }
      procs.push(entry);
      cwds.add(proc.cwd);
      if (procs.length >= MAX_PROCS_PER_WINDOW) break;
    }
    // A terminal running a program we do not know (not a shell, not on the watch list) still has a
    // working directory worth reopening: record it as a plain terminal there.
    if (!procs.length) {
      const stray = descendants(table, Number(client.pid)).find((proc) => proc.cwd && proc.cwd !== "/" && !IGNORED.has(proc.comm));
      if (stray) {
        procs.push({ program: "shell", cwd: toPortablePath(stray.cwd, home) });
        cwds.add(stray.cwd);
      }
    }
    diag.windows.push({ class: String(client.class || "").slice(0, 40), pid: Number(client.pid) || 0, known: table.has(Number(client.pid)), descendants: descendants(table, Number(client.pid)).map((p) => p.comm).slice(0, 8) });
    // A shell sitting in the same directory as a program adds nothing.
    const programCwds = new Set(procs.filter((p) => p.program !== "shell").map((p) => p.cwd));
    windows.push({
      class: String(client.class || "").slice(0, 80),
      title: String(client.title || "").slice(0, 120),
      workspace: String(client.workspace?.name ?? ""),
      floating: client.floating === true,
      size: Array.isArray(client.size) ? client.size.slice(0, 2).map((n) => Math.round(Number(n)) || 0) : undefined,
      procs: procs.filter((p) => p.program !== "shell" || !programCwds.has(p.cwd)),
    });
  }

  const repos = [];
  const roots = new Set();
  for (const cwd of cwds) {
    if (cwd === home || repos.length >= MAX_REPOS) continue;
    const top = await git("git", ["-C", cwd, "rev-parse", "--show-toplevel"]);
    const root = top.stdout.trim();
    if (!top.ok || !root || roots.has(root)) continue;
    roots.add(root);
    const repo = await describeRepo(root, { git });
    if (repo) repos.push({ ...repo, root: toPortablePath(root, home) });
  }

  return {
    v: SESSION_VERSION,
    capturedAt: Date.now(),
    activeWorkspace,
    windows,
    repos,
    diag,
  };
}

/** True when the checkout at `path` has no uncommitted changes (and is a git repo). */
export async function repoIsClean(path, { git = run } = {}) {
  const res = await git("git", ["-C", path, "status", "--porcelain"]);
  return res.ok && res.stdout.trim() === "";
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/**
 * Turn a captured session into actions for this desktop. Pure: nothing is
 * launched here, so the same plan backs `--dry-run` and the real resume.
 */
export function planResume(session, { home, exists = () => true, hasTranscript = () => true } = {}) {
  const actions = [];
  const skipped = [];
  const seen = new Set();
  for (const win of session.windows || []) {
    if (!win.procs?.length) {
      skipped.push({ window: win.class || "window", reason: "not a terminal; reopen it by hand" });
      continue;
    }
    for (const proc of win.procs) {
      const cwd = fromPortablePath(proc.cwd, home);
      const key = `${win.workspace}\0${proc.program}\0${cwd}\0${proc.claudeSession || ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!exists(cwd)) {
        skipped.push({ window: win.class, reason: `${proc.cwd} does not exist on this desktop` });
        continue;
      }
      let command = [];
      // Transcripts live in ~/.claude and are deliberately not synced (large, private):
      // without the transcript here, start a fresh session in the same directory.
      if (proc.program === "claude") command = proc.claudeSession && hasTranscript(cwd, proc.claudeSession) ? ["claude", "--resume", proc.claudeSession] : ["claude"];
      else if (proc.program !== "shell") command = [proc.program];
      actions.push({
        type: "terminal",
        workspace: win.workspace,
        cwd,
        command,
        label: proc.program === "shell" ? "shell" : proc.program,
      });
    }
  }
  return { actions, skipped, repos: session.repos || [] };
}

/** hyprctl dispatch string that opens one planned terminal on its workspace. */
export function launchCommand(action) {
  const workspace = /^-?\d+$/.test(String(action.workspace)) ? `[workspace ${action.workspace} silent] ` : "";
  const parts = ["omarchy-launch-terminal", `--dir=${shellQuote(action.cwd)}`];
  if (action.command?.length) parts.push("--", ...action.command.map(shellQuote));
  return `${workspace}${parts.join(" ")}`;
}

export async function resumeSession(plan, { hyprctl = (args) => run("hyprctl", args) } = {}) {
  const launched = [];
  const failed = [];
  for (const action of plan.actions) {
    const res = await hyprctl(["dispatch", "exec", launchCommand(action)]);
    (res.ok ? launched : failed).push(action);
  }
  return { launched, failed };
}
