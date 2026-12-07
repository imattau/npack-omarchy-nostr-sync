// Runs folder sync: one git work tree per folder, WIP snapshots pushed to the
// GRASP server beside the relay, peer snapshots merged back. Status and
// conflicts survive daemon restarts in state/folders.json.

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import {
  autoCommitWorktree,
  ensureGitRepo,
  fetchPeers,
  folderRepoUrl,
  folderStatus,
  git,
  isGitRepo,
  clearExcludes,
  listPeerRefs,
  mergePeer,
  mergePeerWithAi,
  openFolder,
  peerLabel,
  pushSnapshot,
  resolvePortablePath,
  snapshotRef,
  snapshotWorktree,
  writeExcludes,
} from "./folders.mjs";

const MAX_STATUS_AGE = 30 * 24 * 60 * 60 * 1000;

function now() {
  return Date.now();
}

export class FolderSync {
  constructor({
    config, log = () => {}, changed = () => {}, statusPath = "", baseUrl = () => "",
    secret = () => "", ensureRepo = async () => {}, saveStatus = null,
  }) {
    this.config = config;
    this.log = log;
    this.changed = changed;
    this.statusPath = statusPath;
    this.baseUrl = baseUrl;
    this.secret = secret;
    this.ensureRepo = ensureRepo;
    this.saveStatus = saveStatus;
    this.statuses = {};
    this.running = null;
    this.lock = Promise.resolve();
    this.lastTickAt = 0;
    this.timer = null;
  }

  /** Serialise git operations: a sync, a conflict resolution and a create must not share .git. */
  withLock(fn) {
    const run = this.lock.then(fn, fn);
    this.lock = run.then(() => {}, () => {});
    return run;
  }

  async load() {
    if (!this.statusPath) return;
    try {
      const raw = JSON.parse(await readFile(this.statusPath, "utf8"));
      const map = raw && raw.statuses && typeof raw.statuses === "object" ? raw.statuses : {};
      const cutoff = now() - MAX_STATUS_AGE;
      for (const [id, value] of Object.entries(map)) {
        if (!value || typeof value !== "object") continue;
        if (Number(value.lastSyncAt || 0) && Number(value.lastSyncAt) < cutoff) continue;
        this.statuses[id] = value;
      }
    } catch {
      // No status yet, or an unreadable file: start clean.
    }
  }

  save() {
    if (!this.statusPath || typeof this.saveStatus !== "function") return;
    this.saveStatus({ version: 1, statuses: this.statuses }).catch((error) => this.log(`folder status save failed: ${error.message}`));
  }

  folders() {
    return Array.isArray(this.config.folders) ? this.config.folders.filter((f) => f && !f.deleted) : [];
  }

  folder(id) {
    return this.folders().find((f) => f.id === id) || null;
  }

  eligible(folder) {
    const devices = Array.isArray(folder.devices) ? folder.devices : [];
    return devices.length === 0 || devices.includes(this.config.machine.pubkey);
  }

  /** A status object is always present for the UI, even before the first sync. */
  statusOf(folder) {
    const saved = this.statuses[folder.id] || {};
    return {
      exists: false,
      isRepo: false,
      branch: "",
      head: "",
      commits: 0,
      dirty: 0,
      untracked: 0,
      peers: 0,
      lastSyncAt: 0,
      lastError: "",
      pending: "",
      conflicts: [],
      ...saved,
    };
  }

  snapshot() {
    return this.folders().map((folder) => ({
      ...folder,
      status: this.statusOf(folder),
      eligible: this.eligible(folder),
    }));
  }

  knownDevices() {
    const devices = new Map();
    devices.set(this.config.machine.pubkey, {
      id: this.config.machine.pubkey,
      label: this.config.deviceName,
      local: true,
    });
    for (const [id, session] of Object.entries(this.config.session?.devices || {})) {
      if (!/^[0-9a-f]{64}$/.test(id) || devices.has(id)) continue;
      devices.set(id, { id, label: String(session?.device || "Desktop"), local: false });
    }
    for (const [id, inventory] of Object.entries(this.config.inventory?.devices || {})) {
      if (!/^[0-9a-f]{64}$/.test(id) || devices.has(id)) continue;
      devices.set(id, { id, label: String(inventory?.device || "Desktop"), local: false });
    }
    for (const [id, paired] of Object.entries(this.config.pairing?.devices || {})) {
      if (!/^[0-9a-f]{64}$/.test(id) || devices.has(id)) continue;
      devices.set(id, { id, label: String(paired?.name || "Desktop"), local: false });
    }
    return [...devices.values()].sort((a, b) => (a.local === b.local ? a.label.localeCompare(b.label) : a.local ? -1 : 1));
  }

  graspInfo() {
    const base = String(this.baseUrl() || "").replace(/\/+$/, "");
    return {
      url: base,
      reachable: !!base,
      repos: this.folders().length,
    };
  }

  updateStatus(folder, patch) {
    const current = this.statusOf(folder);
    this.statuses[folder.id] = { ...current, ...patch, updatedAt: now() };
    this.save();
    this.changed();
    return this.statuses[folder.id];
  }

  forget(folderId) {
    if (!folderId || !this.statuses[folderId]) return;
    delete this.statuses[folderId];
    this.save();
    this.changed();
  }

  target(folder) {
    const path = resolvePortablePath(folder.path);
    if (!path) return null;
    const base = String(this.baseUrl() || "").replace(/\/+$/, "");
    const repoRoot = folder.repo && folder.repo.npub && folder.repo.identifier
      ? folderRepoUrl(base, folder.repo.npub, folder.repo.identifier)
      : "";
    return { path, base, repoRoot, url: repoRoot };
  }

  ownRef() {
    return snapshotRef(this.config.deviceName, this.config.machine.pubkey);
  }

  async syncAll({ folderId = "", auto = false } = {}) {
    if (this.running) return this.running;
    this.running = (async () => {
      const results = [];
      for (const folder of this.folders()) {
        if (folderId && folder.id !== folderId) continue;
        if (!this.eligible(folder)) {
          results.push({ id: folder.id, skipped: "not enabled on this desktop" });
          continue;
        }
        if (auto && folder.auto === false) {
          results.push({ id: folder.id, skipped: "auto sync off" });
          continue;
        }
        results.push(await this.syncFolder(folder, { auto }));
      }
      this.lastTickAt = now();
      return { ok: true, results };
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  async syncFolder(folder, options = {}) {
    return this.withLock(() => this.syncFolderNow(folder, options));
  }

  async syncFolderNow(folder, { auto = false } = {}) {
    const current = this.statusOf(folder);
    const target = this.target(folder);
    if (!target) {
      return { id: folder.id, ok: false, error: "Folder path is outside the home directory." };
    }
    if (!target.base || !target.repoRoot) {
      this.updateStatus(folder, { lastError: "No git server is reachable through the relay." });
      return { id: folder.id, ok: false, error: "No git server is reachable through the relay." };
    }
    try {
      if (!(await isGitRepo(target.path))) {
        if (folder.mode === "push") {
          throw new Error("Folder is missing on this desktop; nothing to push.");
        }
      }
      await ensureGitRepo(target.path, { deviceName: this.config.deviceName });
      await writeExcludes(target.path, folder.excludes || []);
      await this.ensureRepo(folder).catch((error) => this.log(`folder repo: ${error.message}`));

      const secret = this.secret();
      if (!secret) throw new Error("The sync identity has no secret key on this desktop.");

      const autoCommit = folder.autoCommit !== false;
      const aiCommits = this.config.conflicts?.aiCommits === true;
      const agent = this.config.conflicts?.agent || "default";
      if (autoCommit) {
        await autoCommitWorktree(target.path, { deviceName: this.config.deviceName, aiCommits, agent });
      }
      let pushed = false;
      let snapshot = null;
      if (folder.mode !== "pull") {
        // An empty, freshly created folder has nothing to send yet. Pushing a
        // root commit here would give it and the peer unrelated histories;
        // let the pull below adopt the peer's first snapshot instead.
        const headBefore = (await git(target.path, ["rev-parse", "--verify", "HEAD"]).catch(() => "")).trim();
        const anyFiles = (await git(target.path, ["ls-files", "--cached", "--others", "--exclude-standard"]).catch(() => "")).trim();
        if (!headBefore && !anyFiles) {
          // Nothing local yet.
        } else {
          snapshot = await snapshotWorktree(target.path, {
            deviceName: this.config.deviceName,
            deviceId: this.config.machine.pubkey,
            refName: this.ownRef(),
          });
          // A folder that had no commits yet gets the first snapshot as its
          // initial commit. Without this every desktop would build an
          // unrelated root commit and later merges would have no common
          // history.
          if (snapshot.hadHead === false && snapshot.commit) {
            const headRef = (await git(target.path, ["symbolic-ref", "-q", "HEAD"]).catch(() => "")).trim() || "refs/heads/main";
            await git(target.path, ["update-ref", headRef, snapshot.commit]);
            // The snapshot used a temporary index. Point the real index at the
            // new initial commit so `git status` is clean rather than full of
            // staged deletions.
            await git(target.path, ["read-tree", "HEAD"]).catch(() => {});
          }
          await pushSnapshot(target.path, {
            url: target.url,
            repoRootUrl: target.repoRoot,
            secret,
            ref: `refs/heads/${this.ownRef()}`,
          });
          pushed = true;
        }
      }

      let merged = 0;
      let pending = "";
      const conflicts = Array.isArray(current.conflicts) ? [...current.conflicts] : [];
      const skipped = { ...(current.skipped || {}) };
      if (folder.mode !== "push") {
        await fetchPeers(target.path, { url: target.url, repoRootUrl: target.repoRoot, secret });
        const own = this.ownRef();
        for (const ref of await listPeerRefs(target.path, own)) {
          const tip = await this.peekTip(target.path, `refs/remotes/nostr-sync/${ref}`);
          if (skipped[ref] && skipped[ref] === tip) continue;
          let result = await mergePeer(target.path, ref, {
            autoCommit: folder.autoCommit !== false,
            deviceName: this.config.deviceName,
          });
          if (!result.ok && result.conflicts && result.conflicts.length && this.config.conflicts?.ai === "auto") {
            const aiResult = await mergePeerWithAi(target.path, ref, {
              agent: this.config.conflicts?.agent || "default",
              autoCommit: folder.autoCommit !== false,
              aiCommits: this.config.conflicts?.aiCommits === true,
              deviceName: this.config.deviceName,
            });
            if (aiResult.ok) result = aiResult;
          }
          if (result.ok) {
            merged += result.already ? 0 : 1;
            delete skipped[ref];
            const index = conflicts.findIndex((entry) => entry.ref === ref);
            if (index >= 0) conflicts.splice(index, 1);
          } else if (result.conflicts && result.conflicts.length) {
            const conflict = {
              from: peerLabel(ref),
              ref,
              files: result.conflicts.slice(0, 200),
              at: now(),
            };
            const index = conflicts.findIndex((entry) => entry.ref === ref);
            if (index >= 0) conflicts[index] = conflict;
            else conflicts.push(conflict);
            break;
          } else if (result.untracked && result.untracked.length) {
            pending = "Untracked files block incoming changes: " + result.untracked.slice(0, 4).join(", ")
              + (result.untracked.length > 4 ? "…" : "") + ". Commit, ignore, or move them, then sync again.";
            break;
          } else if (result.dirty) {
            pending = "Local changes are not committed, so peer changes wait.";
            break;
          } else {
            throw new Error(result.error || "Merge failed.");
          }
        }
      }

      const local = await folderStatus(target.path);
      const patch = {
        ...local,
        lastSyncAt: now(),
        lastError: "",
        pending,
        conflicts,
        skipped,
        pushed,
        merged,
      };
      if (pushed) patch.lastPushAt = patch.lastSyncAt;
      if (folder.mode !== "push") patch.lastPullAt = patch.lastSyncAt;
      const status = this.updateStatus(folder, patch);
      return { id: folder.id, ok: true, status, merged, conflicts: conflicts.length };
    } catch (error) {
      const message = String(error?.message || error).slice(0, 300);
      this.log(`folder ${folder.name}: ${message}`);
      this.updateStatus(folder, {
        exists: existsSync(target.path),
        isRepo: await isGitRepo(target.path).catch(() => false),
        lastError: message,
        lastSyncAt: current.lastSyncAt || 0,
      });
      return { id: folder.id, ok: false, error: message };
    }
  }

  async peekTip(repoPath, ref) {
    try {
      return (await git(repoPath, ["rev-parse", "--verify", ref])).trim();
    } catch {
      return "";
    }
  }

  async createFolder(folder) {
    const target = this.target(folder);
    if (!target) return { ok: false, error: "Folder path is outside the home directory." };
    await ensureGitRepo(target.path, { deviceName: this.config.deviceName });
    this.updateStatus(folder, { exists: true, isRepo: true });
    return this.syncFolder(folder);
  }

  /** Stop managing a folder: drop its excludes and forget its runtime status. */
  async cleanup(folder) {
    const target = this.target(folder);
    if (target) await clearExcludes(target.path).catch(() => {});
    this.forget(folder.id);
  }

  async resolve(folderId, action, ref = "") {
    const folder = this.folder(folderId);
    if (!folder) return { ok: false, error: "No such folder." };
    const status = this.statusOf(folder);
    if (action === "open") return openFolder(this.target(folder)?.path || "");
    if (action === "retry") {
      return this.withLock(async () => {
        this.updateStatus(folder, { conflicts: [], skipped: {} });
        return this.syncFolderNow(folder);
      });
    }
    const conflict = (status.conflicts || []).find((c) => !ref || c.ref === ref);
    if (!conflict) return { ok: false, error: "No conflict to resolve." };
    if (action === "local") {
      return this.withLock(async () => {
        const target = this.target(folder);
        const tip = target ? await this.peekTip(target.path, `refs/remotes/nostr-sync/${conflict.ref}`) : "";
        const skipped = { ...(status.skipped || {}), [conflict.ref]: tip };
        this.updateStatus(folder, { conflicts: (status.conflicts || []).filter((c) => c.ref !== conflict.ref), skipped });
        return { ok: true };
      });
    }
    if (action === "ai" || action === "theirs" || action === "ours") {
      return this.withLock(async () => {
        const target = this.target(folder);
        if (!target) return { ok: false, error: "Folder path is outside the home directory." };
        const result = action === "ai"
          ? await mergePeerWithAi(target.path, conflict.ref, {
            agent: this.config.conflicts?.agent || "default",
            autoCommit: folder.autoCommit !== false,
            aiCommits: this.config.conflicts?.aiCommits === true,
            deviceName: this.config.deviceName,
          })
          : await mergePeer(target.path, conflict.ref, {
            strategy: action === "ours" ? "ours" : "theirs",
            autoCommit: folder.autoCommit !== false,
            deviceName: this.config.deviceName,
          });
        if (!result.ok) {
          const reason = result.untracked && result.untracked.length
            ? `Untracked files block the merge: ${result.untracked.slice(0, 4).join(", ")}`
            : result.dirty
              ? "Commit or stash local changes before resolving."
              : result.error || "Could not resolve the conflict.";
          this.updateStatus(folder, { lastError: reason });
          return { ok: false, error: reason };
        }
        this.updateStatus(folder, { conflicts: (status.conflicts || []).filter((c) => c.ref !== conflict.ref) });
        return this.syncFolderNow(folder);
      });
    }
    return { ok: false, error: "Unknown resolution." };
  }
}
