import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reapStaleAvahiPublisher } from "../discovery.mjs";

test("reaps a leftover publisher recorded in the pid file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "av-"));
  const pidFile = join(dir, "pid");
  // A stand-in whose cmdline looks like the real publisher.
  const child = spawn("bash", ["-c", "exec -a \"avahi-publish-service _omarchy-sync._tcp\" sleep 30"], { stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 150));
  writeFileSync(pidFile, String(child.pid));
  const exited = new Promise((r) => child.on("exit", r));
  assert.equal(reapStaleAvahiPublisher(pidFile), true);
  await exited;
  assert.equal(existsSync(pidFile), false);
});

test("does not kill an unrelated process that reused the pid", async () => {
  const dir = mkdtempSync(join(tmpdir(), "av-"));
  const pidFile = join(dir, "pid");
  const child = spawn("sleep", ["30"], { stdio: "ignore" });
  writeFileSync(pidFile, String(child.pid));
  assert.equal(reapStaleAvahiPublisher(pidFile), false);
  assert.equal(child.exitCode, null);
  child.kill();
});

test("missing pid file is a no-op", () => {
  assert.equal(reapStaleAvahiPublisher("/nonexistent/pid"), false);
});
