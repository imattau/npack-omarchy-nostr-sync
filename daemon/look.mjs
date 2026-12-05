// Capture and apply the Omarchy look: theme, monospace font, wallpaper, and
// (on request only) the bar layout from shell.json.

import { readFile, writeFile, copyFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { join, dirname } from "node:path";
import { homeDir } from "./state.mjs";

function run(command, args, timeoutMs = 30000) {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: timeoutMs, env: process.env }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        code: error ? Number(error.code) || 1 : 0,
        stdout: String(stdout || "").trim(),
        stderr: String(stderr || "").trim(),
      });
    });
  });
}

export function shellJsonPath() {
  return join(process.env.XDG_CONFIG_HOME || join(homeDir(), ".config"), "omarchy", "shell.json");
}

export function themeStatePath(name) {
  return join(homeDir(), ".local", "state", "omarchy", "current", name);
}

async function readText(path) {
  try {
    return (await readFile(path, "utf8")).trim();
  } catch {
    return "";
  }
}

export async function readShellConfig() {
  try {
    return JSON.parse(await readFile(shellJsonPath(), "utf8"));
  } catch {
    return null;
  }
}

export async function currentThemeSlug() {
  const slug = await readText(themeStatePath("theme.name"));
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(slug) ? slug : "";
}

export async function currentFont() {
  const result = await run("omarchy-font-current", []);
  return result.ok ? result.stdout.split("\n")[0].slice(0, 120) : "";
}

export async function currentWallpaper() {
  try {
    const { realpath } = await import("node:fs/promises");
    return await realpath(themeStatePath("background"));
  } catch {
    return "";
  }
}

export function themeExists(slug) {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) return false;
  const roots = [
    join(homeDir(), ".config", "omarchy", "themes"),
    process.env.OMARCHY_PATH ? join(process.env.OMARCHY_PATH, "themes") : "",
    "/usr/share/omarchy/themes",
    "/usr/share/omarchy/themes-extra",
  ].filter(Boolean);
  return roots.some((root) => existsSync(join(root, slug)));
}

export async function captureLook() {
  const [theme, font, wallpaper] = await Promise.all([currentThemeSlug(), currentFont(), currentWallpaper()]);
  const shell = await readShellConfig();
  const barLayout = shell && shell.bar && shell.bar.layout ? shell.bar.layout : null;
  return {
    theme,
    font,
    wallpaper,
    barLayout,
    updatedAt: Date.now(),
  };
}

/**
 * Apply a look payload. Only values that are present and valid locally are
 * touched; a theme from another desktop that is not installed here is skipped
 * rather than guessed at. Bar layout is opt-in because plugin ids can differ.
 */
export async function applyLook(payload, { applyBarLayout = false, log = () => {} } = {}) {
  const results = [];
  if (!payload || typeof payload !== "object") return results;

  if (process.env.OMARCHY_SYNC_DRY_RUN === "1") {
    log(`dry run: would apply look ${JSON.stringify({ theme: payload.theme, font: payload.font, wallpaper: payload.wallpaper })}`);
    return [{ action: "dry-run", ok: true }];
  }

  if (typeof payload.theme === "string" && payload.theme && themeExists(payload.theme)) {
    const current = await currentThemeSlug();
    if (current !== payload.theme) {
      const result = await run("omarchy-theme-set", [payload.theme], 120000);
      results.push({ action: "theme", value: payload.theme, ok: result.ok, error: result.stderr });
    }
  }

  if (typeof payload.font === "string" && payload.font && payload.font.length < 120) {
    const current = await currentFont();
    if (current !== payload.font) {
      const result = await run("omarchy-font-set", [payload.font], 60000);
      results.push({ action: "font", value: payload.font, ok: result.ok, error: result.stderr });
    }
  }

  if (typeof payload.wallpaper === "string" && payload.wallpaper.startsWith("/")
    && payload.wallpaper.length < 4096 && existsSync(payload.wallpaper)) {
    const current = await currentWallpaper();
    if (current !== payload.wallpaper) {
      const result = await run("omarchy-theme-bg-set", [payload.wallpaper], 60000);
      results.push({ action: "wallpaper", value: payload.wallpaper, ok: result.ok, error: result.stderr });
    }
  }

  if (applyBarLayout && payload.barLayout && typeof payload.barLayout === "object") {
    const result = await applyBarLayoutPayload(payload.barLayout);
    results.push({ action: "barLayout", ok: result.ok, error: result.error });
  }

  return results;
}

export async function applyBarLayoutPayload(layout) {
  const path = shellJsonPath();
  try {
    const shell = JSON.parse(await readFile(path, "utf8"));
    if (!shell.bar || typeof shell.bar !== "object") return { ok: false, error: "shell.json has no bar section" };
    await mkdir(dirname(path), { recursive: true });
    await copyFile(path, `${path}.bak-${Date.now()}`);
    shell.bar.layout = layout;
    await writeFile(path, JSON.stringify(shell, null, 2) + "\n", { mode: 0o600 });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}
