import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyPortableAiConfig,
  applySkillBundle,
  readCustomSkills,
  readPortableAiConfigs,
} from "../ai-configs.mjs";

test("readPortableAiConfigs and applyPortableAiConfig round-trip with backup", async () => {
  const srcHome = await mkdtemp(join(tmpdir(), "nostr-sync-ai-src-"));
  const dstHome = await mkdtemp(join(tmpdir(), "nostr-sync-ai-dst-"));
  const origXdg = process.env.XDG_CONFIG_HOME;
  try {
    process.env.XDG_CONFIG_HOME = join(srcHome, ".config");
    await mkdir(join(srcHome, ".agents"), { recursive: true });
    await mkdir(join(srcHome, ".claude"), { recursive: true });
    await writeFile(join(srcHome, ".agents", "AGENTS.md"), "# Rules\nAlways test.\n", "utf8");
    await writeFile(join(srcHome, ".claude", "settings.json"), JSON.stringify({ model: "sonnet" }), "utf8");

    const configs = await readPortableAiConfigs(srcHome);
    assert.equal(configs.length, 2);

    process.env.XDG_CONFIG_HOME = join(dstHome, ".config");
    await mkdir(join(dstHome, ".agents"), { recursive: true });
    await writeFile(join(dstHome, ".agents", "AGENTS.md"), "# Old\n", "utf8");

    for (const cfg of configs) {
      const res = await applyPortableAiConfig(cfg, dstHome);
      assert.equal(res.ok, true);
      assert.equal(res.changed, true);
    }

    assert.equal(await readFile(join(dstHome, ".agents", "AGENTS.md"), "utf8"), "# Rules\nAlways test.\n");
    assert.equal(await readFile(join(dstHome, ".agents", "AGENTS.md.sync-bak"), "utf8"), "# Old\n");
    assert.deepEqual(JSON.parse(await readFile(join(dstHome, ".claude", "settings.json"), "utf8")), { model: "sonnet" });

    // Invalid JSON is rejected safely
    const bad = await applyPortableAiConfig({ id: "claude-settings", content: "{bad" }, dstHome);
    assert.equal(bad.ok, false);
  } finally {
    if (origXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = origXdg;
    await rm(srcHome, { recursive: true, force: true });
    await rm(dstHome, { recursive: true, force: true });
  }
});

test("readCustomSkills skips symlinks and applies real skill bundles atomically", async () => {
  const srcHome = await mkdtemp(join(tmpdir(), "nostr-sync-skill-src-"));
  const dstHome = await mkdtemp(join(tmpdir(), "nostr-sync-skill-dst-"));
  const sysDir = await mkdtemp(join(tmpdir(), "nostr-sync-skill-sys-"));
  try {
    await mkdir(join(sysDir, "system-skill"), { recursive: true });
    await writeFile(join(sysDir, "system-skill", "SKILL.md"), "# System\n", "utf8");

    const agentsSkills = join(srcHome, ".agents", "skills");
    await mkdir(join(agentsSkills, "my-skill", "scripts"), { recursive: true });
    await writeFile(join(agentsSkills, "my-skill", "SKILL.md"), "# My Skill\n", "utf8");
    await writeFile(join(agentsSkills, "my-skill", "scripts", "run.sh"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
    await symlink(join(sysDir, "system-skill"), join(agentsSkills, "system-skill"));

    const skills = await readCustomSkills(srcHome);
    assert.equal(skills.length, 1);
    assert.equal(skills[0].scope, "agents");
    assert.equal(skills[0].name, "my-skill");
    assert.equal(skills[0].fileCount, 2);

    const applied = await applySkillBundle(skills[0].scope, skills[0].name, skills[0].gzipped, skills[0].digest, dstHome);
    assert.equal(applied.ok, true);
    assert.equal(applied.changed, true);

    const installedScript = join(dstHome, ".agents", "skills", "my-skill", "scripts", "run.sh");
    assert.equal(existsSync(installedScript), true);
    const info = await stat(installedScript);
    assert.equal((info.mode & 0o111) !== 0, true);

    // Symlinked target on destination is never overwritten
    const dstSymlink = join(dstHome, ".agents", "skills", "linked-skill");
    await symlink(join(sysDir, "system-skill"), dstSymlink);
    const skipped = await applySkillBundle("agents", "linked-skill", skills[0].gzipped, skills[0].digest, dstHome);
    assert.equal(skipped.ok, true);
    assert.equal(skipped.changed, false);
    assert.equal(skipped.skipped, "symlink");
  } finally {
    await rm(srcHome, { recursive: true, force: true });
    await rm(dstHome, { recursive: true, force: true });
    await rm(sysDir, { recursive: true, force: true });
  }
});
