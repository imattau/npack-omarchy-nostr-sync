import test from "node:test";
import assert from "node:assert/strict";
import { captureInventory, diffInventory, diffIsEmpty, installPlan, planScript, parseWebapp, isPackageName, isHttpUrl } from "../inventory.mjs";

const desktop = (exec, name = "Google Maps") => `[Desktop Entry]\nName=${name}\nExec=${exec}\nIcon=google-maps\nType=Application\n`;

test("parses webapp launchers and ignores everything else", () => {
  assert.deepEqual(parseWebapp(desktop("omarchy-launch-webapp https://maps.google.com")), { name: "Google Maps", url: "https://maps.google.com", icon: "google-maps" });
  assert.equal(parseWebapp(desktop("firefox https://x.com")), null);
  assert.equal(parseWebapp(desktop("omarchy-launch-webapp javascript:alert(1)")), null);
  assert.equal(parseWebapp(desktop("omarchy-launch-webapp https://u:p@evil.com")), null);
  assert.equal(parseWebapp(desktop("omarchy-launch-webapp https://x.com/a;rm -rf")), null);
});

test("validators", () => {
  for (const ok of ["jq", "ttf-jetbrains-mono-nerd", "lib32-mesa", "g++", "python-3.11"]) assert.equal(isPackageName(ok), true, ok);
  for (const bad of ["", "-rf", "a b", "a;b", "$(x)", "../x", "a\nb", "x".repeat(101)]) assert.equal(isPackageName(bad), false, JSON.stringify(bad));
  assert.equal(isHttpUrl("https://example.com/a?b=1"), true);
  assert.equal(isHttpUrl("file:///etc/passwd"), false);
});

function fakeRun(table) {
  return async (cmd, args) => {
    const key = [cmd, ...args].join(" ");
    const hit = Object.entries(table).find(([k]) => key.startsWith(k));
    return hit ? { ok: true, stdout: hit[1] } : { ok: false, stdout: "" };
  };
}

test("capture drops Omarchy's stock packages and keeps the user's choices", async () => {
  const inv = await captureInventory({
    home: "/h",
    runCmd: fakeRun({
      "pacman -Qqen": "base\njq\nneovim\ntlp\n", "pacman -Qqem": "yay-bin\nweird name\n",
      "omarchy-pkg-defaults": "base\njq\n",
      "git -C /h/.config/omarchy/themes/Mine config": "https://github.com/me/mine-theme\n",
    }),
    readDir: async (p) => (p.endsWith("applications") ? ["Maps.desktop", "notes.txt", "Other.desktop"] : ["Mine", "bad/name"]),
    readText: async (p) => (p.endsWith("Maps.desktop") ? desktop("omarchy-launch-webapp https://maps.google.com") : desktop("steam")),
  });
  assert.deepEqual(inv.packages.native, ["neovim", "tlp"]);
  assert.deepEqual(inv.packages.aur, ["yay-bin"]); // "weird name" rejected
  assert.deepEqual(inv.webapps.map((w) => w.name), ["Google Maps"]);
  assert.deepEqual(inv.themes, [{ name: "Mine", url: "https://github.com/me/mine-theme" }]);
  assert.equal(inv.defaultsKnown, true);
  const unknown = await captureInventory({ home: "/h", runCmd: fakeRun({ "pacman -Qqen": "a\n" }), readDir: async () => [] });
  assert.equal(unknown.defaultsKnown, false);
});

const inv = (native, aur = [], webapps = [], themes = []) => ({ packages: { native, aur }, webapps, themes });

test("diff reports what is missing and honours per-machine exclusions", () => {
  const local = inv(["neovim"], [], [{ name: "Maps", url: "https://maps.google.com" }], [{ name: "A", url: "" }]);
  const remote = inv(["neovim", "tlp", "brightnessctl", "ripgrep"], ["yay-bin"],
    [{ name: "Maps", url: "https://maps.google.com" }, { name: "Notes", url: "https://notes.example" }, { name: "Chat", url: "https://chat.example" }],
    [{ name: "A", url: "" }, { name: "B", url: "https://github.com/x/b" }]);
  const d = diffInventory(local, remote, { packages: ["tlp", "bright*"], webapps: ["chat"] });
  assert.deepEqual(d.packages.native, ["ripgrep"]);
  assert.deepEqual(d.packages.aur, ["yay-bin"]);
  assert.deepEqual(d.webapps.map((w) => w.name), ["Notes"]);
  assert.deepEqual(d.themes.map((t) => t.name), ["B"]);
  assert.equal(diffIsEmpty(diffInventory(remote, remote)), true);
});

test("plan: argv arrays only, hostile values are rejected not run", () => {
  const diff = {
    packages: { native: ["ripgrep", "x; rm -rf ~", "-rf"], aur: ["yay-bin"] },
    webapps: [{ name: "Notes", url: "https://notes.example", icon: "notes" }, { name: "Evil", url: "javascript:1" }, { name: "a/b", url: "https://x.example" }],
    themes: [{ name: "B", url: "https://github.com/x/b" }, { name: "Local", url: "" }],
  };
  const plan = installPlan(diff);
  assert.deepEqual(plan.commands.map((c) => c.argv[0]), ["omarchy-pkg-add", "omarchy-pkg-aur-add", "omarchy-webapp-install", "omarchy-theme-install"]);
  assert.deepEqual(plan.commands[0].argv, ["omarchy-pkg-add", "ripgrep"]);
  assert.equal(plan.rejected.length, 5);
  const script = planScript(plan);
  // a rejected name may be shown to the user, but only as quoted text in an echo, never as a command
  for (const line of script.split("\n").filter((l) => l.includes("rm -rf"))) assert.ok(/^echo '.*'$/.test(line), line);
  assert.match(script, /'omarchy-pkg-add' 'ripgrep'/);
  assert.match(script, /read -r _/);
  // the plan is shown first and nothing runs without a "y"
  assert.ok(script.indexOf("Proceed? [y/N]") < script.indexOf("==> "));
  assert.ok(script.indexOf("Proceed? [y/N]") < script.indexOf("\n'omarchy-pkg-add'") || script.indexOf("Proceed?") < script.lastIndexOf("'omarchy-pkg-add' 'ripgrep' ||"));
  assert.match(script, /case "\$answer" in y\|Y\|yes\) ;; \*\) echo Cancelled/);
});

test("hardware and boot packages are not suggested unless the profile opts in", () => {
  const local = inv([]);
  const remote = inv(["amd-ucode", "linux-zen", "nvidia-utils", "btrfs-progs", "ripgrep", "tlp"]);
  assert.deepEqual(diffInventory(local, remote).packages.native, ["ripgrep"]);
  assert.deepEqual(diffInventory(local, remote, { includeSystem: true }).packages.native.sort(), ["amd-ucode", "btrfs-progs", "linux-zen", "nvidia-utils", "ripgrep", "tlp"]);
});

test("each package is its own command, routed by where THIS desktop can get it", () => {
  const diff = { packages: { native: ["ripgrep", "chatgpt-bin", "ghost-pkg"], aur: [] }, webapps: [], themes: [] };
  const plan = installPlan(diff, { sources: { ripgrep: "repo", "chatgpt-bin": "aur", "ghost-pkg": "none" } });
  assert.deepEqual(plan.commands.map((c) => c.argv), [["omarchy-pkg-add", "ripgrep"], ["omarchy-pkg-aur-add", "chatgpt-bin"]]);
  assert.deepEqual(plan.rejected, ["package ghost-pkg (not found in this desktop's repos or the AUR)"]);
});

test("a failing package does not stop the rest, and the terminal says which failed", async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, writeFileSync, chmodSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "plan-"));
  // stub installers: "bad" fails, everything else succeeds and is recorded
  writeFileSync(join(dir, "omarchy-pkg-add"), `#!/bin/sh\nif [ "$1" = bad ]; then exit 1; fi\necho "$1" >> "${dir}/installed"\n`);
  chmodSync(join(dir, "omarchy-pkg-add"), 0o755);
  const script = planScript(installPlan({ packages: { native: ["one", "bad", "two"], aur: [] }, webapps: [], themes: [] }, { sources: { one: "repo", bad: "repo", two: "repo" } }));
  const out = execFileSync("bash", ["-c", script], { input: "y\n\n", env: { PATH: `${dir}:/usr/bin:/bin` } }).toString();
  assert.match(out, /Failed \(the rest were installed\): bad/);
  assert.equal(execFileSync("cat", [join(dir, "installed")]).toString().trim(), "one\ntwo");
});

test("a package that conflicts with something already installed is skipped with the reason", async () => {
  const { parsePackageInfo, blockingPackage } = await import("../inventory.mjs");
  const installed = parsePackageInfo(`Name            : openai-codex-desktop
Provides        : chatgpt
Conflicts With  : chatgpt

Name            : ripgrep
Provides        : None
Conflicts With  : None
`);
  const chat = parsePackageInfo(`Name : chatgpt-bin\nProvides : chatgpt\nConflicts With : chatgpt\n`)[0];
  const rg = parsePackageInfo(`Name : ripgrep-all\nProvides : None\nConflicts With : None\n`)[0];
  assert.equal(blockingPackage(chat, installed), "openai-codex-desktop");
  assert.equal(blockingPackage(rg, installed), "");
  // reverse direction: the installed package names the candidate
  assert.equal(blockingPackage({ name: "chatgpt", provides: [], conflicts: [] }, installed), "openai-codex-desktop");
  const plan = installPlan({ packages: { native: ["chatgpt-bin", "ripgrep-all"], aur: [] }, webapps: [], themes: [] },
    { sources: { "chatgpt-bin": "aur", "ripgrep-all": "repo" }, blocked: { "chatgpt-bin": "openai-codex-desktop" } });
  assert.deepEqual(plan.commands.map((c) => c.argv[1]), ["ripgrep-all"]);
  assert.match(plan.rejected[0], /chatgpt-bin \(conflicts with openai-codex-desktop, which is installed here\)/);
});
