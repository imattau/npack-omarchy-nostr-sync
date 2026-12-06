// Machine parity: what is installed here that a freshly set up desktop would
// need. Capture is read-only. Nothing is ever installed automatically: the
// diff becomes a plan the user reviews and runs (it needs sudo in a terminal).
//
// Every value that reaches a command line is validated first: package names,
// webapp names/URLs and theme URLs all come from another machine.

import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export const INVENTORY_VERSION = 1;
const MAX_PACKAGES = 2000;
const MAX_WEBAPPS = 100;

const PKG = /^[a-zA-Z0-9@._+][a-zA-Z0-9@._+-]{0,99}$/;
const WEBAPP_NAME = /^[^/\0\n\r]{1,60}$/;

export const isPackageName = (name) => typeof name === "string" && PKG.test(name);
export function isHttpUrl(url) {
  try {
    const u = new URL(url);
    return (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password && url.length <= 500 && !/[\s'"`$\;|&<>]/.test(url);
  } catch {
    return false;
  }
}
export const isGitUrl = (url) => typeof url === "string" && /^https:\/\/[^\s'"`$\;|&<>]+$/.test(url) && isHttpUrl(url);

function run(cmd, args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => resolve({ ok: !error, stdout: String(stdout || "") }));
  });
}

const lines = (text) => String(text || "").split("\n").map((l) => l.trim()).filter(Boolean);

/** Parse `omarchy-launch-webapp <url>` launchers out of .desktop files. */
export function parseWebapp(desktopText) {
  const get = (key) => new RegExp(`^${key}=(.*)$`, "m").exec(desktopText)?.[1]?.trim() || "";
  const exec = get("Exec");
  const match = /^omarchy-launch-webapp\s+(\S+)\s*$/.exec(exec);
  const name = get("Name");
  if (!match || !WEBAPP_NAME.test(name) || !isHttpUrl(match[1])) return null;
  return { name, url: match[1], icon: get("Icon").slice(0, 100) };
}

export async function captureInventory({ home, runCmd = run, readDir = readdir, readText = (p) => readFile(p, "utf8") } = {}) {
  const [explicit, foreign, defaults] = await Promise.all([
    runCmd("pacman", ["-Qqen"]),
    runCmd("pacman", ["-Qqem"]),
    runCmd("omarchy-pkg-defaults", []),
  ]);
  const stock = new Set(lines(defaults.stdout));
  const native = lines(explicit.stdout).filter((p) => isPackageName(p) && !stock.has(p)).slice(0, MAX_PACKAGES);
  const aur = lines(foreign.stdout).filter(isPackageName).slice(0, MAX_PACKAGES);

  const webapps = [];
  const appsDir = join(home, ".local", "share", "applications");
  for (const file of (await readDir(appsDir).catch(() => [])).filter((f) => f.endsWith(".desktop"))) {
    const app = parseWebapp(await readText(join(appsDir, file)).catch(() => ""));
    if (app) webapps.push(app);
    if (webapps.length >= MAX_WEBAPPS) break;
  }

  const themes = [];
  const themeDir = join(home, ".config", "omarchy", "themes");
  for (const name of (await readDir(themeDir).catch(() => []))) {
    if (!/^[A-Za-z0-9 ._-]{1,60}$/.test(name)) continue;
    const remote = (await runCmd("git", ["-C", join(themeDir, name), "config", "--get", "remote.origin.url"])).stdout.trim();
    themes.push({ name, url: isGitUrl(remote) ? remote : "" });
  }

  return {
    v: INVENTORY_VERSION,
    capturedAt: Date.now(),
    // The defaults list is a baseline, so a missing helper means "can't tell": say so rather than syncing the stock set.
    defaultsKnown: defaults.ok && stock.size > 0,
    packages: { native, aur },
    webapps: webapps.sort((a, b) => a.name.localeCompare(b.name)),
    themes: themes.sort((a, b) => a.name.localeCompare(b.name)),
  };
}

/** Hardware, boot and kernel packages that are specific to a machine; never suggested unless the profile opts in. */
export const SYSTEM_EXCLUDE = [
  "base", "base-devel", "linux", "linux-*", "*-ucode", "*-firmware", "*-headers", "nvidia*", "lib32-nvidia*", "mesa*", "lib32-mesa*",
  "vulkan-*", "lib32-vulkan-*", "intel-media-driver", "libva-*", "xf86-*", "limine*", "grub", "efibootmgr", "btrfs-progs",
  "snapper*", "plymouth*", "tlp*", "thermald", "fprintd", "iio-sensor-proxy", "brightnessctl", "asusctl", "supergfxctl",
];

const globToRegExp = (glob) => new RegExp("^" + glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$");

/**
 * What `remote` has that `local` lacks. `exclude` is the per-machine profile
 * (globs for packages, names for webapps/themes) so a laptop-only package
 * does not show up as missing on a desktop.
 */
export function diffInventory(local, remote, exclude = {}) {
  const skipPkg = [...(exclude.includeSystem ? [] : SYSTEM_EXCLUDE), ...(exclude.packages || [])].map(globToRegExp);
  const have = new Set([...local.packages.native, ...local.packages.aur]);
  const keep = (name) => !have.has(name) && !skipPkg.some((re) => re.test(name));
  const haveWeb = new Set(local.webapps.map((w) => w.name.toLowerCase()));
  const haveWebUrl = new Set(local.webapps.map((w) => w.url));
  const haveTheme = new Set(local.themes.map((t) => t.name));
  const skipWeb = new Set((exclude.webapps || []).map((n) => n.toLowerCase()));
  return {
    packages: {
      native: remote.packages.native.filter(keep),
      aur: remote.packages.aur.filter(keep),
    },
    webapps: remote.webapps.filter((w) => !haveWeb.has(w.name.toLowerCase()) && !haveWebUrl.has(w.url) && !skipWeb.has(w.name.toLowerCase())),
    themes: remote.themes.filter((t) => !haveTheme.has(t.name) && !(exclude.themes || []).includes(t.name)),
  };
}

export const diffIsEmpty = (d) => !d.packages.native.length && !d.packages.aur.length && !d.webapps.length && !d.themes.length;

/**
 * Commands that would bring this desktop level. Each is an argv array (never a
 * shell string); anything that fails validation is reported, not run.
 */
/** Parse `pacman -Qi`/`-Si`/`yay -Si` output into [{ name, provides, conflicts }]; version constraints are stripped. */
export function parsePackageInfo(text) {
  const list = (value) => (/^None$/i.test(value.trim()) ? [] : value.trim().split(/\s+/).map((v) => v.replace(/[<>=].*$/, "")).filter(Boolean));
  const out = [];
  for (const block of String(text || "").split(/\n\s*\n/)) {
    const field = (name) => new RegExp(`^${name}\\s*:\\s*(.*)$`, "m").exec(block)?.[1] || "";
    const name = field("Name").trim();
    if (!name) continue;
    out.push({ name, provides: list(field("Provides")), conflicts: list(field("Conflicts With")) });
  }
  return out;
}

/**
 * Which installed package would block `candidate`: one it names in Conflicts With (by name or by what it
 * provides), or one that names the candidate. Returns that package's name, or "".
 */
export function blockingPackage(candidate, installed) {
  const mine = new Set([candidate.name, ...candidate.provides]);
  for (const pkg of installed) {
    if (pkg.name === candidate.name) continue;
    const theirs = new Set([pkg.name, ...pkg.provides]);
    if (candidate.conflicts.some((c) => theirs.has(c))) return pkg.name;
    if (pkg.conflicts.some((c) => mine.has(c))) return pkg.name;
  }
  return "";
}

export function installPlan(diff, { sources = {}, blocked = {} } = {}) {
  const commands = [];
  const rejected = [];
  // One command per package: a package that is missing or conflicts must not take the rest down with it.
  // `sources[pkg]` is where THIS desktop can get it ("repo" | "aur" | "none"); the other desktop's idea of
  // native vs AUR does not carry over (a package in its repo can be AUR-only here).
  const add = (pkg, preferred) => {
    if (!isPackageName(pkg)) { rejected.push(`package ${JSON.stringify(pkg)}`); return; }
    if (blocked[pkg]) { rejected.push(`package ${pkg} (conflicts with ${blocked[pkg]}, which is installed here)`); return; }
    const where = sources[pkg] || preferred;
    if (where === "none") { rejected.push(`package ${pkg} (not found in this desktop's repos or the AUR)`); return; }
    commands.push({ label: pkg, argv: [where === "aur" ? "omarchy-pkg-aur-add" : "omarchy-pkg-add", pkg] });
  };
  for (const pkg of diff.packages.native) add(pkg, "repo");
  for (const pkg of diff.packages.aur) add(pkg, "aur");
  for (const app of diff.webapps) {
    if (!WEBAPP_NAME.test(app.name) || !isHttpUrl(app.url)) { rejected.push(`webapp ${JSON.stringify(app.name)}`); continue; }
    commands.push({ label: `webapp ${app.name}`, argv: ["omarchy-webapp-install", app.name, app.url, app.icon || app.name] });
  }
  for (const theme of diff.themes) {
    if (!theme.url) { rejected.push(`theme ${theme.name} (no git URL to install from)`); continue; }
    commands.push({ label: `theme ${theme.name}`, argv: ["omarchy-theme-install", theme.url] });
  }
  return { commands, rejected };
}

const shq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

/** One reviewable shell script for a terminal; argv elements are single-quoted. */
export function planScript(plan) {
  const listing = plan.commands.map((c) => `echo ${shq("  - " + c.argv.join(" "))}`);
  const body = plan.commands.map((c) => `echo; echo ${shq("==> " + c.label)}; ${c.argv.map(shq).join(" ")} || { echo ${shq("!! failed: " + c.label)}; failed+=(${shq(c.label)}); }`);
  const skipped = (plan.rejected || []).map((r) => `echo ${shq("  skipped: " + r)}`);
  return [
    "set +e",
    "failed=()",
    `echo ${shq("Nostr Sync wants to run:")}`,
    ...listing,
    ...skipped,
    `printf '\\nProceed? [y/N] '; read -r answer`,
    `case "$answer" in y|Y|yes) ;; *) echo Cancelled.; sleep 1; exit 0;; esac`,
    ...body,
    `echo; if [ \${#failed[@]} -gt 0 ]; then echo "Failed (the rest were installed): \${failed[*]}"; else echo "Everything installed."; fi`,
    "echo; echo Press Enter to close.; read -r _",
  ].join("\n");
}
