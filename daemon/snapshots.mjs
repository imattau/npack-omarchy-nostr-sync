// Local pre-apply snapshot history for safe rollback of look, ai-configs, and dotfiles.

import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const MAX_SNAPSHOTS_PER_CATEGORY = 5;
const VALID_CATEGORIES = new Set(["look", "ai-configs", "dotfiles"]);

function sanitizeCategory(category) {
  const clean = String(category || "").trim();
  if (!VALID_CATEGORIES.has(clean)) {
    throw new Error(`Unsupported snapshot category: ${clean}`);
  }
  return clean;
}

function sanitizeId(id) {
  const clean = String(id || "").trim();
  if (!/^[0-9]+-[a-f0-9]+$/.test(clean)) {
    throw new Error("Invalid snapshot id");
  }
  return clean;
}

export async function saveSnapshot(snapshotsDir, category, data, label = "") {
  const cat = sanitizeCategory(category);
  const dir = join(snapshotsDir, cat);
  await mkdir(dir, { recursive: true });
  const createdAt = Date.now();
  const id = `${createdAt}-${randomBytes(4).toString("hex")}`;
  const filePath = join(dir, `${id}.json`);
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(3).toString("hex")}`;
  const record = {
    id,
    category: cat,
    createdAt,
    label: String(label || "").slice(0, 120),
    data,
  };
  await writeFile(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
  await rename(tmp, filePath);

  // Trim oldest snapshots beyond MAX_SNAPSHOTS_PER_CATEGORY
  const files = (await readdir(dir).catch(() => []))
    .filter((name) => name.endsWith(".json") && !name.includes(".tmp-"))
    .sort()
    .reverse();
  for (const old of files.slice(MAX_SNAPSHOTS_PER_CATEGORY)) {
    await unlink(join(dir, old)).catch(() => {});
  }
  return { id, category: cat, createdAt, label: record.label };
}

export async function listSnapshots(snapshotsDir, category = "") {
  const categories = category ? [sanitizeCategory(category)] : [...VALID_CATEGORIES];
  const results = [];
  for (const cat of categories) {
    const dir = join(snapshotsDir, cat);
    const files = (await readdir(dir).catch(() => []))
      .filter((name) => name.endsWith(".json") && !name.includes(".tmp-"));
    for (const file of files) {
      try {
        const raw = JSON.parse(await readFile(join(dir, file), "utf8"));
        if (raw && raw.id && raw.category) {
          results.push({
            id: raw.id,
            category: raw.category,
            createdAt: Number(raw.createdAt) || 0,
            label: String(raw.label || ""),
          });
        }
      } catch {
        // skip corrupt snapshot file
      }
    }
  }
  return results.sort((a, b) => b.createdAt - a.createdAt);
}

export async function readSnapshot(snapshotsDir, category, id) {
  const cat = sanitizeCategory(category);
  const cleanId = sanitizeId(id);
  const filePath = join(snapshotsDir, cat, `${cleanId}.json`);
  return JSON.parse(await readFile(filePath, "utf8"));
}
