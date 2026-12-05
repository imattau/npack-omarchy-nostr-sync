// Reading, merging, and locally rewiring the agent identities kept by the
// Nostr Navigator Omarchy plugin.
//
// MCP endpoints and tokens are machine-specific (127.0.0.1 ports), so they are
// never copied between desktops. What travels is the identity set; the local
// ncc-browser plugin is asked to rewrite this machine's MCP configs afterwards.

import { readFile, writeFile, copyFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { homeDir } from "./state.mjs";
import { encodeNpub, getPublicKey } from "./nostr.mjs";

export function agentsPath() {
  const configHome = process.env.XDG_CONFIG_HOME || join(homeDir(), ".config");
  return join(configHome, "NCC Browser", "automation-settings.json");
}

export async function readAgentSettings() {
  const path = agentsPath();
  if (!existsSync(path)) return { path, exists: false, data: null, agents: [] };
  try {
    const data = JSON.parse(await readFile(path, "utf8"));
    const agents = Array.isArray(data.agents) ? data.agents.filter(isAgent) : [];
    return { path, exists: true, data, agents };
  } catch {
    return { path, exists: true, data: null, agents: [] };
  }
}

function isAgent(agent) {
  return !!agent && typeof agent === "object" && typeof agent.name === "string" && agent.name.trim() !== "";
}

export function normalizeAgent(agent) {
  const id = String(agent.id || "").slice(0, 80) || createHash("sha256").update(agent.name).digest("hex").slice(0, 32);
  const nsec = typeof agent.nsec === "string" && /^[0-9a-f]{64}$/.test(agent.nsec) ? agent.nsec : "";
  let pubkey = typeof agent.pubkey === "string" && /^[0-9a-f]{64}$/.test(agent.pubkey) ? agent.pubkey : "";
  if (!pubkey && nsec) {
    try {
      pubkey = getPublicKey(nsec);
    } catch {
      pubkey = "";
    }
  }
  return {
    id,
    name: String(agent.name).trim().slice(0, 60),
    nsec,
    pubkey,
    npub: pubkey ? encodeNpub(pubkey) : "",
    createdAt: Number(agent.createdAt) || 0,
  };
}

export function agentFingerprint(agent) {
  return createHash("sha256")
    .update(JSON.stringify([agent.name, agent.nsec, agent.pubkey]))
    .digest("hex")
    .slice(0, 16);
}

/**
 * Merge remote agent identities into the local file. Matching is by id first,
 * then by case-insensitive name, so a desktop that regenerated ids still
 * converges. Only entries that carry a secret are written: an identity without
 * its nsec cannot be used by an agent.
 */
export async function mergeAgents(remoteAgents) {
  const settings = await readAgentSettings();
  // Besides the identities themselves, the shared record of an agent is the
  // only useful thing to carry. Creating the file is harmless when the
  // browser is installed later; it is ignored when it is not.
  if (!settings.data) {
    if (settings.exists) return { ok: false, error: "Nostr Navigator agent settings are unreadable", changed: 0 };
    settings.data = { enabled: true, agents: [] };
  }

  const candidates = (Array.isArray(remoteAgents) ? remoteAgents : [])
    .map(normalizeAgent)
    .filter((agent) => agent.nsec);

  const agents = Array.isArray(settings.data.agents) ? settings.data.agents : [];
  const changed = [];
  for (const remote of candidates) {
    let existing = agents.find((agent) => String(agent.id || "") === remote.id);
    if (!existing) {
      existing = agents.find((agent) => String(agent.name || "").trim().toLowerCase() === remote.name.toLowerCase());
    }
    if (existing) {
      if (existing.nsec === remote.nsec && existing.pubkey === remote.pubkey) continue;
      existing.name = remote.name;
      existing.nsec = remote.nsec;
      existing.pubkey = remote.pubkey;
      existing.npub = remote.npub;
      existing.passwordEntryId = existing.passwordEntryId || existing.id || remote.id;
      changed.push(remote.name);
    } else {
      agents.push({
        id: remote.id,
        name: remote.name,
        nsec: remote.nsec,
        pubkey: remote.pubkey,
        npub: remote.npub,
        passwordEntryId: remote.id,
        createdAt: remote.createdAt || Math.floor(Date.now() / 1000),
      });
      changed.push(remote.name);
    }
  }

  if (changed.length === 0) return { ok: true, changed: 0, agents: agents.length };

  try {
    const path = settings.path;
    await mkdir(dirname(path), { recursive: true });
    if (settings.exists) await copyFile(path, `${path}.bak-${Date.now()}`);
    settings.data.agents = agents;
    await writeFile(path, JSON.stringify(settings.data, null, 2) + "\n", { mode: 0o600 });
  } catch (error) {
    return { ok: false, error: error.message, changed: 0 };
  }
  return { ok: true, changed: changed.length, names: changed, agents: agents.length };
}

/**
 * Ask the local ncc-browser plugin to rewrite this machine's agent MCP configs
 * with its own endpoint. Best effort: only runs when that plugin answers.
 */
export function rewireAgentMcp(log = () => {}) {
  return new Promise((resolve) => {
    if (process.env.OMARCHY_SYNC_DRY_RUN === "1") {
      log("dry run: would rewire agent MCP configs");
      resolve({ ok: true, dryRun: true });
      return;
    }
    execFile(
      "omarchy-shell",
      ["lostcause.ncc-browser", "connectAll"],
      { timeout: 25000, env: process.env },
      (error, stdout, stderr) => {
        if (error) {
          log(`agent MCP rewire skipped: ${String(stderr || error.message).trim().slice(0, 300)}`);
          resolve({ ok: false, error: String(stderr || error.message).trim().slice(0, 300) });
          return;
        }
        resolve({ ok: true, output: String(stdout || "").trim().slice(0, 300) });
      },
    );
  });
}
