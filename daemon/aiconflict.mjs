// Optional AI help for dotfile merge conflicts, using the coding agents that
// Omarchy already has (the user's default agent unless told otherwise).
//
// This is opt-in (config.conflicts.ai) because resolving a conflict sends the
// three versions of a config file to the agent's provider. Safeguards:
//   - files that look like they contain secrets are never sent
//   - the agent runs headless with tools disabled / read-only, in an empty
//     temporary directory, so it can only return text
//   - the answer is validated (no conflict markers, host sections intact,
//     sane size) before anything is written, and applying it takes a snapshot
//     so Undo works

import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSections } from "./dotmerge.mjs";

export const MAX_AI_BYTES = 60 * 1024;
const TIMEOUT_MS = 120000;
export const OPEN = "<<<RESOLVED";
export const CLOSE = "RESOLVED>>>";
export const COMMIT_OPEN = "<<<COMMIT";
export const COMMIT_CLOSE = "COMMIT>>>";

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bnsec1[0-9a-z]{20,}/i,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/,
  /\b(?:api[_-]?key|secret|token|passw(?:or)?d|auth)\b\s*[:=]\s*["']?[A-Za-z0-9+/_\-.]{12,}/i,
];

export function looksSensitive(...texts) {
  return texts.some((text) => typeof text === "string" && SECRET_PATTERNS.some((re) => re.test(text)));
}

/** How to call each supported harness headless. Prompt goes on stdin where possible so it never appears in `ps`. */
export const RUNNERS = {
  claude: { cmd: "claude", args: () => ["-p", "--tools", "", "--no-session-persistence"], stdin: true },
  codex: { cmd: "codex", args: () => ["exec", "--skip-git-repo-check", "--ephemeral", "-s", "read-only", "-"], stdin: true },
  opencode: { cmd: "opencode", args: (prompt) => ["run", prompt], stdin: false },
};

export function buildPrompt({ id, base, local, incoming }) {
  return [
    `Two Omarchy desktops edited the same configuration file ("${id}") and the edits overlap.`,
    "Produce ONE merged file that keeps the intent of BOTH edits.",
    "",
    "Rules:",
    "- Where both sides changed the same setting differently, prefer the LOCAL value and keep the incoming change only if it is a different setting.",
    "- Never invent settings that appear in none of the three versions.",
    "- Keep every line of any block between `sync:host ...` and `sync:end` exactly as it is in LOCAL.",
    "- Keep the file's existing format and comment style. Leave no conflict markers.",
    `- Reply with ONLY the final file, starting with a line containing ${OPEN} and ending with a line containing ${CLOSE}. No explanation.`,
    "",
    "=== BASE (last version both desktops agreed on) ===",
    base ?? "(none)",
    "=== LOCAL (this desktop) ===",
    local,
    "=== INCOMING (other desktop) ===",
    incoming,
    "=== END ===",
  ].join("\n");
}

export function extractResolved(output) {
  const text = String(output ?? "");
  const start = text.indexOf(OPEN);
  const end = text.lastIndexOf(CLOSE);
  if (start === -1 || end === -1 || end < start) return null;
  const body = text.slice(start + OPEN.length, end);
  // Drop the rest of the opening line and the newline before the closing marker.
  return body.replace(/^[^\n]*\n/, "").replace(/\n$/, "") + "\n";
}

/** Reasons the proposal must not be applied; empty when it is acceptable. */
export function validateResolution({ resolved, local, host }) {
  const problems = [];
  if (typeof resolved !== "string" || resolved.trim() === "") return ["the agent returned an empty file"];
  if (Buffer.byteLength(resolved, "utf8") > MAX_AI_BYTES * 2) problems.push("the result is unreasonably large");
  if (/^(<{7}|={7}|>{7})( |$)/m.test(resolved)) problems.push("conflict markers are still present");
  if (looksSensitive(resolved)) problems.push("the result contains something that looks like a secret");
  // This desktop's own host sections must survive verbatim.
  const matches = (seg) => seg.tags.some((t) => t === host.device || (host.tags || []).includes(t));
  for (const seg of parseSections(local).filter((s) => s.host && matches(s))) {
    const block = [seg.head, ...seg.body, seg.tail].join("\n");
    if (!resolved.includes(block)) problems.push(`the "${seg.host}" host section was changed`);
  }
  return problems;
}

function defaultRun(cmd, args, { input, cwd, timeout = TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      resolve({ ok: false, stdout: "", error: error.message });
      return;
    }
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }, timeout);
    child.stdout.on("data", (c) => { stdout += c; if (stdout.length > 4_000_000) child.kill("SIGKILL"); });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("error", (error) => { clearTimeout(timer); resolve({ ok: false, stdout, error: error.message }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ ok: code === 0, stdout, error: code === 0 ? "" : (stderr.trim().slice(0, 300) || `exited ${code}`) }); });
    if (input !== undefined) child.stdin.end(input); else child.stdin.end();
  });
}

export function whichAgent(name, { execFileImpl = execFile } = {}) {
  return new Promise((resolve) => execFileImpl("sh", ["-c", `command -v ${name.replace(/[^a-z0-9-]/g, "")}`], (error) => resolve(!error)));
}

/** The user's Omarchy default agent id, or "". */
export function defaultAgent({ execFileImpl = execFile } = {}) {
  return new Promise((resolve) => execFileImpl("omarchy-default-agent", { timeout: 3000 }, (error, stdout) => resolve(error ? "" : String(stdout).trim())));
}

export async function selectAgentRunner(choice = "default", { which = whichAgent, getDefault = defaultAgent } = {}) {
  const agent = choice === "default" ? await getDefault() : choice;
  const runner = RUNNERS[agent];
  if (!runner) return { ok: false, reason: agent ? `${agent} cannot be run headless here; resolve by hand or pick claude, codex or opencode` : "no default agent is set (omarchy default agent <name>)" };
  if (!(await which(runner.cmd))) return { ok: false, reason: `${agent} is not installed` };
  return { ok: true, agent, runner };
}

/**
 * Ask an agent for a resolution. Returns { ok: true, content, agent } or
 * { ok: false, reason }. `choice` is "default" or a harness id.
 */
export async function aiResolve({ id, base, local, incoming, host, choice = "default" }, { run = defaultRun, which = whichAgent, getDefault = defaultAgent } = {}) {
  if (looksSensitive(base, local, incoming)) return { ok: false, reason: "the file looks like it contains a secret, so it was not sent to an AI agent" };
  const total = Buffer.byteLength(`${base ?? ""}${local}${incoming}`, "utf8");
  if (total > MAX_AI_BYTES) return { ok: false, reason: "the file is too large to hand to an agent" };

  const selected = await selectAgentRunner(choice, { which, getDefault });
  if (!selected.ok) return { ok: false, reason: selected.reason };
  const { agent, runner } = selected;

  const prompt = buildPrompt({ id, base, local, incoming });
  const sandbox = await mkdtemp(join(tmpdir(), "nostr-sync-ai-"));
  try {
    const res = await run(runner.cmd, runner.args(prompt), { input: runner.stdin ? prompt : undefined, cwd: sandbox });
    if (!res.ok) return { ok: false, reason: `${agent} failed: ${res.error || "no output"}` };
    const resolved = extractResolved(res.stdout);
    if (resolved === null) return { ok: false, reason: `${agent} did not return a file in the expected format` };
    const problems = validateResolution({ resolved, local, host });
    if (problems.length) return { ok: false, reason: `rejected the proposal: ${problems.join("; ")}` };
    return { ok: true, content: resolved, agent };
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
}

/**
 * Ask the user's coding agent for a concise single-line git commit message.
 * Returns { ok: true, message, agent } or { ok: false, reason }.
 */
export async function aiCommitMessage({ diff, files = [], deviceName = "Desktop", choice = "default" }, { run = defaultRun, which = whichAgent, getDefault = defaultAgent } = {}) {
  const diffText = String(diff || "").slice(0, 16 * 1024);
  if (!diffText.trim()) return { ok: false, reason: "empty diff" };
  if (looksSensitive(diffText)) return { ok: false, reason: "the diff looks like it contains a secret, so it was not sent to an AI agent" };

  const selected = await selectAgentRunner(choice, { which, getDefault });
  if (!selected.ok) return { ok: false, reason: selected.reason };
  const { agent, runner } = selected;

  const prompt = [
    `Write a concise single-line git commit message (<= 72 chars, imperative mood) for changes synced from "${deviceName}".`,
    files.length ? `Changed files: ${files.slice(0, 20).join(", ")}` : "",
    `Reply with ONLY the commit message between ${COMMIT_OPEN} and ${COMMIT_CLOSE}.`,
    "",
    "=== DIFF ===",
    diffText,
    "=== END ===",
  ].filter(Boolean).join("\n");

  const sandbox = await mkdtemp(join(tmpdir(), "nostr-sync-ai-commit-"));
  try {
    const res = await run(runner.cmd, runner.args(prompt), { input: runner.stdin ? prompt : undefined, cwd: sandbox, timeout: 30000 });
    if (!res.ok) return { ok: false, reason: `${agent} failed: ${res.error || "no output"}` };
    const text = String(res.stdout || "");
    const start = text.indexOf(COMMIT_OPEN);
    const end = text.lastIndexOf(COMMIT_CLOSE);
    if (start === -1 || end === -1 || end < start) return { ok: false, reason: `${agent} did not return a commit message` };
    const msg = text.slice(start + COMMIT_OPEN.length, end).trim().split(/\r?\n/)[0].trim().slice(0, 100);
    if (!msg || looksSensitive(msg)) return { ok: false, reason: "invalid commit message" };
    return { ok: true, message: msg, agent };
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
}

/**
 * Ask the user's coding agent to resolve a single git merge-conflicted file.
 */
export async function aiResolveGitFile({ path, base, local, incoming, choice = "default" }, deps = {}) {
  return aiResolve({ id: path, base, local, incoming, host: { device: "", tags: [] }, choice }, deps);
}
