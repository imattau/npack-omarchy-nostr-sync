import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  newFolder,
  sanitizeFolderPath,
  sanitizeExcludes,
  ensureGitRepo,
  snapshotWorktree,
  pushSnapshot,
  fetchPeers,
  mergePeer,
  listPeerRefs,
  folderStatus,
  git,
  writeExcludes,
  folderRepoUrl,
  snapshotRef,
} from "../folders.mjs";
import { Grasp } from "../grasp.mjs";
import { buildNip98Header } from "../blossom.mjs";
import { randomSecret, getPublicKey, encodeNpub } from "../nostr.mjs";

const sh = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });

function repoWithFile(dir, name, content) {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["-C", dir, "init", "-q"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "test"]);
  execFileSync("git", ["-C", dir, "config", "user.email", "t@t"]);
  writeFileSync(join(dir, name), content);
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", "init");
}

test("folder paths stay under home and away from keys", () => {
  const home = mkdtempSync(join(tmpdir(), "folders-home-"));
  assert.equal(sanitizeFolderPath(join(home, "Work", "app"), home), "~/Work/app");
  assert.equal(sanitizeFolderPath("~/Work/app", home), "~/Work/app");
  assert.equal(sanitizeFolderPath("~", home), "");
  assert.equal(sanitizeFolderPath("~/../etc", home), "");
  assert.equal(sanitizeFolderPath("~/.ssh", home), "");
  assert.equal(sanitizeFolderPath("~/.config/omarchy/nostr-sync", home), "");
  assert.equal(sanitizeFolderPath("/etc/passwd", home), "");
  assert.equal(sanitizeFolderPath("~/Work/id_ed25519", home), "");
  const folder = newFolder({ path: join(home, "Work", "app"), name: "My App" }, { homeDir: home, groupPubkey: "a".repeat(64), npub: "npub1" + "q".repeat(58) });
  assert.equal(folder.path, "~/Work/app");
  assert.equal(folder.mode, "two-way");
  assert.match(folder.repo.identifier, /^my-app-[a-z0-9]+$/);
});

test("excludes are deduplicated and never carry newlines", () => {
  assert.deepEqual(sanitizeExcludes(["node_modules/", "node_modules/", "*.log\nrm -rf /"]), ["node_modules/"]);
  assert.deepEqual(sanitizeExcludes("a,b\nc"), ["a", "b", "c"]);
});

test("a snapshot leaves the working tree and index alone and honours excludes", async () => {
  const home = mkdtempSync(join(tmpdir(), "folders-snap-"));
  const repo = join(home, "Work", "app");
  repoWithFile(repo, "tracked.txt", "one\n");
  writeFileSync(join(repo, "staged.txt"), "staged\n");
  sh(repo, "add", "staged.txt");
  await writeExcludes(repo, ["node_modules/"]);
  mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(repo, "node_modules", "pkg", "index.js"), "nope\n");
  writeFileSync(join(repo, "untracked.txt"), "hello\n");
  const before = sh(repo, "status", "--porcelain");

  const snap = await snapshotWorktree(repo, { deviceName: "laptop", deviceId: "a".repeat(64) });
  assert.equal(snap.changed, true);
  assert.equal(sh(repo, "status", "--porcelain"), before);
  assert.equal(existsSync(join(repo, "node_modules", "pkg", "index.js")), true);
  const files = sh(repo, "ls-tree", "-r", "--name-only", snap.commit).trim().split("\n");
  assert.ok(files.includes("untracked.txt"));
  assert.ok(files.includes("tracked.txt"));
  assert.ok(!files.some((file) => file.startsWith("node_modules/")));
});

test("grasp serves an authenticated push and fetch over git smart http", async () => {
  const home = mkdtempSync(join(tmpdir(), "folders-e2e-"));
  const secret = randomSecret();
  const pubkey = getPublicKey(secret);
  const npub = encodeNpub(pubkey);
  const identifier = "work-ab12cd";
  const source = join(home, "Work", "source");
  repoWithFile(source, "hello.txt", "hello\n");

  const grasp = new Grasp({
    root: join(home, "grasp"),
    allowedPubkeys: () => new Set([pubkey]),
    lookupFolder: (owner, id) => (owner === npub && id === identifier ? { folder: true } : null),
  });
  await grasp.ensureRepo(npub, identifier);

  const server = http.createServer((request, response) => {
    grasp.handleRequest(request, response).then((handled) => {
      if (!handled) {
        response.writeHead(404);
        response.end("not found");
      }
    }).catch((error) => {
      response.writeHead(500);
      response.end(String(error.message));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const repoRoot = folderRepoUrl(base, npub, identifier);

  try {
    const snap = await snapshotWorktree(source, { deviceName: "laptop", deviceId: pubkey });
    await pushSnapshot(source, {
      url: repoRoot,
      repoRootUrl: repoRoot,
      secret,
      ref: snap.ref,
    });

    const peer = join(home, "Work", "peer");
    mkdirSync(peer, { recursive: true });
    await ensureGitRepo(peer, { deviceName: "desktop" });
    await fetchPeers(peer, { url: repoRoot, repoRootUrl: repoRoot, secret });
    const ref = snapshotRef("laptop", pubkey);
    const peers = await listPeerRefs(peer, "");
    assert.deepEqual(peers, [ref.replace(/^nostr-sync\//, "")]);
    const merged = await mergePeer(peer, ref.replace(/^nostr-sync\//, ""));
    assert.equal(merged.ok, true, merged.error);
    assert.equal(readFileSync(join(peer, "hello.txt"), "utf8"), "hello\n");
    const status = await folderStatus(peer);
    assert.equal(status.isRepo, true);
    assert.equal(status.commits > 0, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("git reports a clear timeout message instead of a generic Command failed error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "folders-timeout-"));
  await ensureGitRepo(dir);
  await assert.rejects(
    () => git(dir, ["-c", "alias.slow=!sleep 2", "slow"], { timeout: 50 }),
    /timed out after 50ms/,
  );
});

test("a conflicting peer merge is aborted and reported without leaving markers", async () => {
  const home = mkdtempSync(join(tmpdir(), "folders-conflict-"));
  const base = join(home, "base");
  repoWithFile(base, "a.txt", "one\n");
  const left = join(home, "left");
  const right = join(home, "right");
  execFileSync("git", ["clone", "-q", base, left]);
  execFileSync("git", ["clone", "-q", base, right]);
  for (const dir of [left, right]) {
    execFileSync("git", ["-C", dir, "config", "user.name", "t"]);
    execFileSync("git", ["-C", dir, "config", "user.email", "t@t"]);
  }
  writeFileSync(join(left, "a.txt"), "left\n");
  writeFileSync(join(right, "a.txt"), "right\n");
  sh(left, "add", "-A"); sh(left, "commit", "-qm", "left");
  sh(right, "add", "-A"); sh(right, "commit", "-qm", "right");
  const ref = "peer-conflict";
  sh(left, "fetch", right, `HEAD:refs/remotes/nostr-sync/${ref}`);
  const result = await mergePeer(left, ref);
  assert.equal(result.ok, false);
  assert.deepEqual(result.files, ["a.txt"]);
  assert.equal(readFileSync(join(left, "a.txt"), "utf8"), "left\n");
  assert.equal(sh(left, "status", "--porcelain"), "");
  const ours = await mergePeer(left, ref, { strategy: "ours" });
  assert.equal(ours.ok, true, ours.error);
  assert.equal(readFileSync(join(left, "a.txt"), "utf8"), "left\n");
});

test("grasp rejects requests without a NIP-98 credential or with the wrong path", async () => {
  const home = mkdtempSync(join(tmpdir(), "folders-auth-"));
  const secret = randomSecret();
  const pubkey = getPublicKey(secret);
  const npub = encodeNpub(pubkey);
  const grasp = new Grasp({
    root: join(home, "grasp"),
    allowedPubkeys: () => new Set([pubkey]),
    lookupFolder: () => ({ folder: true }),
  });
  await grasp.ensureRepo(npub, "work-ab12cd");
  const server = http.createServer((request, response) => {
    grasp.handleRequest(request, response).then((handled) => {
      if (!handled) response.writeHead(404), response.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const url = `${origin}/${npub}/work-ab12cd.git/info/refs?service=git-upload-pack`;
  try {
    const noAuth = await fetch(url);
    assert.equal(noAuth.status, 401);
    // A valid credential for a different repository must not unlock this one.
    const header = buildNip98Header({ url: `${origin}/other/repo.git`, method: "GET", secret });
    const wrongPath = await fetch(url, { headers: { Authorization: header } });
    assert.equal(wrongPath.status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("git reports a clear timeout message instead of a generic Command failed error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "folders-timeout-"));
  await ensureGitRepo(dir);
  await assert.rejects(
    () => git(dir, ["-c", "alias.slow=!sleep 2", "slow"], { timeout: 50 }),
    /timed out after 50ms/,
  );
});

test("mergePeer auto-commits dirty local changes instead of blocking sync", async () => {
  const dir = mkdtempSync(join(tmpdir(), "folders-autocommit-"));
  const left = join(dir, "left");
  const right = join(dir, "right");
  await ensureGitRepo(left, { deviceName: "Left" });
  writeFileSync(join(left, "base.txt"), "base\n");
  await git(left, ["add", "-A"]);
  await git(left, ["commit", "-m", "base"]);

  await git(dir, ["clone", left, right]);
  await ensureGitRepo(right, { deviceName: "Right" });

  writeFileSync(join(right, "peer.txt"), "from-right\n");
  await git(right, ["add", "-A"]);
  await git(right, ["commit", "-m", "right"]);

  // Left has uncommitted dirty + untracked changes
  writeFileSync(join(left, "local.txt"), "dirty-local\n");
  await git(left, ["fetch", right, "HEAD:refs/remotes/nostr-sync/peer-right"]);
  const merged = await mergePeer(left, "peer-right", { deviceName: "Left" });
  assert.equal(merged.ok, true);
  assert.equal(readFileSync(join(left, "peer.txt"), "utf8"), "from-right\n");
  assert.equal(readFileSync(join(left, "local.txt"), "utf8"), "dirty-local\n");
});

test("autoCommitWorktree uses AI commit message when aiCommits=true and mergePeerWithAi resolves conflicts", async () => {
  const { autoCommitWorktree, mergePeerWithAi } = await import("../folders.mjs");
  const dir = mkdtempSync(join(tmpdir(), "folders-ai-"));
  const left = join(dir, "left");
  const right = join(dir, "right");
  await ensureGitRepo(left, { deviceName: "Left" });
  writeFileSync(join(left, "shared.txt"), "line1\n");
  await git(left, ["add", "-A"]);
  await git(left, ["commit", "-m", "base"]);

  await git(dir, ["clone", left, right]);
  await ensureGitRepo(right, { deviceName: "Right" });

  writeFileSync(join(right, "shared.txt"), "line1-right\n");
  await git(right, ["add", "-A"]);
  await git(right, ["commit", "-m", "right edit"]);

  writeFileSync(join(left, "shared.txt"), "line1-left\n");
  const commitRes = await autoCommitWorktree(left, {
    deviceName: "Left",
    aiCommits: true,
    aiCommitFn: async () => ({ ok: true, message: "feat: update shared.txt locally", agent: "claude" }),
  });
  assert.equal(commitRes.committed, true);
  assert.equal(commitRes.message, "feat: update shared.txt locally");

  await git(left, ["fetch", right, "HEAD:refs/remotes/nostr-sync/peer-right"]);
  const merged = await mergePeerWithAi(left, "peer-right", {
    deviceName: "Left",
    aiResolveFn: async () => ({ ok: true, content: "line1-left\nline1-right\n", agent: "claude" }),
  });
  assert.equal(merged.ok, true);
  assert.deepEqual(merged.aiResolved, ["shared.txt"]);
  assert.equal(readFileSync(join(left, "shared.txt"), "utf8"), "line1-left\nline1-right\n");
});
