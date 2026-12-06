import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sanitizeMcpServers, readPortableMcpConfigs, applyPortableMcpConfig } from "../ai-configs.mjs";
import { captureGitHandoff, applyGitHandoff } from "../handoff.mjs";

function git(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", cwd, ...args], (error, stdout, stderr) => {
      if (error) reject(new Error(stderr || error.message));
      else resolve(stdout);
    });
  });
}

test("sanitizeMcpServers strips localhost and secret env values while preserving local secrets on merge", async () => {
  const home = await mkdtemp(join(tmpdir(), "nostr-sync-mcp-"));
  try {
    const sanitized = sanitizeMcpServers({
      localBridge: { url: "http://127.0.0.1:9999/mcp" },
      github: {
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github"],
        env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_secret123", LOG_LEVEL: "info" },
      },
    });
    assert.equal("localBridge" in sanitized, false);
    assert.equal(sanitized.github.env.GITHUB_PERSONAL_ACCESS_TOKEN, "");
    assert.equal(sanitized.github.env.LOG_LEVEL, "info");

    await writeFile(join(home, ".claude.json"), JSON.stringify({
      mcpServers: {
        github: {
          command: "npx",
          args: ["-y", "old"],
          env: { GITHUB_PERSONAL_ACCESS_TOKEN: "local-secret-keep-me" },
        },
      },
    }));

    const res = await applyPortableMcpConfig({ id: "claude-mcp", mcpServers: sanitized }, home);
    assert.equal(res.ok, true);
    const merged = JSON.parse(await readFile(join(home, ".claude.json"), "utf8"));
    assert.equal(merged.mcpServers.github.env.GITHUB_PERSONAL_ACCESS_TOKEN, "local-secret-keep-me");
    assert.equal(merged.mcpServers.github.env.LOG_LEVEL, "info");

    const readBack = await readPortableMcpConfigs(home);
    assert.equal(readBack[0].mcpServers.github.env.GITHUB_PERSONAL_ACCESS_TOKEN, "");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("captureGitHandoff and applyGitHandoff round-trip tracked diff and untracked file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nostr-sync-handoff-"));
  try {
    const repoA = join(dir, "repo-a");
    const repoB = join(dir, "repo-b");
    await git(dir, ["init", "repo-a"]);
    await git(repoA, ["config", "user.email", "test@example.com"]);
    await git(repoA, ["config", "user.name", "Test"]);
    await writeFile(join(repoA, "hello.txt"), "line 1\n");
    await git(repoA, ["add", "hello.txt"]);
    await git(repoA, ["commit", "-m", "init"]);

    await git(dir, ["clone", repoA, repoB]);

    await writeFile(join(repoA, "hello.txt"), "line 1\nline 2\n");
    await writeFile(join(repoA, "new-file.txt"), "brand new\n");

    const captured = await captureGitHandoff(repoA, "WIP test");
    assert.equal(captured.untrackedCount, 1);
    assert.ok(captured.patchBytes > 0);

    const applied = await applyGitHandoff(repoB, captured.gzipped, captured.digest);
    assert.equal(applied.ok, true);
    assert.equal(applied.patchApplied, true);
    assert.equal(applied.untrackedApplied, 1);
    assert.equal(await readFile(join(repoB, "hello.txt"), "utf8"), "line 1\nline 2\n");
    assert.equal(await readFile(join(repoB, "new-file.txt"), "utf8"), "brand new\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
