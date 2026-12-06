import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FolderSync } from "../foldersync.mjs";
import { Grasp } from "../grasp.mjs";
import { newFolder } from "../folders.mjs";
import { randomSecret, getPublicKey, encodeNpub } from "../nostr.mjs";

const sh = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });

test("two desktops exchange a folder through the grasp server and resolve a conflict", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "foldersync-home-"));
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = oldHome; });

  const groupSecret = randomSecret();
  const groupPubkey = getPublicKey(groupSecret);
  const npub = encodeNpub(groupPubkey);
  const alphaSecret = randomSecret();
  const alphaPubkey = getPublicKey(alphaSecret);
  const betaSecret = randomSecret();
  const betaPubkey = getPublicKey(betaSecret);

  const template = newFolder(
    { path: join(home, "Work", "shared"), name: "Shared" },
    { homeDir: home, groupPubkey, npub },
  );
  assert.ok(template);

  const grasp = new Grasp({
    root: join(home, "grasp"),
    allowedPubkeys: () => new Set([alphaPubkey, betaPubkey]),
    lookupFolder: (owner, id) => (owner === npub && id === template.repo.identifier ? template : null),
  });
  await grasp.ensureRepo(npub, template.repo.identifier);

  const server = http.createServer((request, response) => {
    grasp.handleRequest(request, response).then((handled) => {
      if (!handled) { response.writeHead(404); response.end(); }
    }).catch((error) => { response.writeHead(500); response.end(error.message); });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const config = (name, pubkey, path) => ({
    deviceName: name,
    machine: { pubkey, nsec: "" },
    folders: [{ ...template, path }],
    session: { devices: {} },
    inventory: { devices: {} },
    pairing: { devices: {} },
  });
  const alphaConfig = config("alpha", alphaPubkey, template.path);
  const betaConfig = config("beta", betaPubkey, "~/Work/shared-beta");
  const make = (cfg, secret) => new FolderSync({
    config: cfg,
    baseUrl: () => base,
    secret: () => secret,
    ensureRepo: (folder) => grasp.ensureRepo(folder.repo.npub, folder.repo.identifier),
  });
  const alpha = make(alphaConfig, alphaSecret);
  const beta = make(betaConfig, betaSecret);

  mkdirSync(join(home, "Work", "shared"), { recursive: true });
  writeFileSync(join(home, "Work", "shared", "a.txt"), "one\n");

  const alphaFirst = await alpha.syncFolder(alphaConfig.folders[0]);
  assert.equal(alphaFirst.ok, true, alphaFirst.error);
  assert.equal(sh(join(home, "Work", "shared"), "status", "--porcelain"), "");
  assert.equal(sh(join(home, "Work", "shared"), "rev-list", "--count", "HEAD").trim(), "1");

  const betaFirst = await beta.syncFolder(betaConfig.folders[0]);
  assert.equal(betaFirst.ok, true, betaFirst.error);
  assert.equal(readFileSync(join(home, "Work", "shared-beta", "a.txt"), "utf8"), "one\n");

  // Beta adds a file; alpha receives it on the next pull.
  writeFileSync(join(home, "Work", "shared-beta", "b.txt"), "from beta\n");
  const betaPush = await beta.syncFolder(betaConfig.folders[0]);
  assert.equal(betaPush.ok, true, betaPush.error);
  const alphaPull = await alpha.syncFolder(alphaConfig.folders[0]);
  assert.equal(alphaPull.ok, true, alphaPull.error);
  assert.equal(readFileSync(join(home, "Work", "shared", "b.txt"), "utf8"), "from beta\n");

  // Both sides change a.txt on top of the same history: the second sync
  // reports a conflict and leaves the work tree clean.
  writeFileSync(join(home, "Work", "shared", "a.txt"), "alpha\n");
  sh(join(home, "Work", "shared"), "add", "-A");
  sh(join(home, "Work", "shared"), "commit", "-qm", "alpha edit");
  const alphaEdit = await alpha.syncFolder(alphaConfig.folders[0]);
  assert.equal(alphaEdit.ok, true, alphaEdit.error);

  writeFileSync(join(home, "Work", "shared-beta", "a.txt"), "beta\n");
  sh(join(home, "Work", "shared-beta"), "add", "-A");
  sh(join(home, "Work", "shared-beta"), "commit", "-qm", "beta edit");
  const betaEdit = await beta.syncFolder(betaConfig.folders[0]);
  assert.equal(betaEdit.ok, true, betaEdit.error);
  const betaStatus = beta.statusOf(betaConfig.folders[0]);
  assert.equal(betaStatus.conflicts.length, 1);
  assert.deepEqual(betaStatus.conflicts[0].files, ["a.txt"]);
  assert.equal(readFileSync(join(home, "Work", "shared-beta", "a.txt"), "utf8"), "beta\n");
  assert.equal(sh(join(home, "Work", "shared-beta"), "status", "--porcelain"), "");

  const resolved = await beta.resolve(betaConfig.folders[0].id, "theirs", betaStatus.conflicts[0].ref);
  assert.equal(resolved.ok, true, resolved.error);
  assert.equal(readFileSync(join(home, "Work", "shared-beta", "a.txt"), "utf8"), "alpha\n");
  assert.equal(beta.statusOf(betaConfig.folders[0]).conflicts.length, 0);
});
