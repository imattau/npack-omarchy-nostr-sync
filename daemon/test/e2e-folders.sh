#!/usr/bin/env bash
# Hermetic: two daemons with separate HOMEs and the same group identity. The
# host adds a folder; the joining desktop receives the folder document, pulls
# the git data from the host's GRASP server, pushes its own change back, and
# reports a real conflict that it can resolve.
set -uo pipefail
repo=$(cd "$(dirname "$0")/../.." && pwd)
T=$(mktemp -d)
PORT=${PORT:-7794}
mkdir -p "$T/bin" "$T/Ahome/Work/shared" "$T/Bhome/Work"
for b in git node; do ln -s "$(command -v $b)" "$T/bin/$b"; done

cat > "$T/mk.mjs" <<JS
import { defaultConfig, newIdentity } from "$repo/daemon/state.mjs";
import fs from "node:fs"; import path from "node:path";
const [,, home, mode, device, port, shareFrom] = process.argv;
let c = defaultConfig();
if (shareFrom) {
  const a = JSON.parse(fs.readFileSync(shareFrom));
  const m = newIdentity("m");
  c = { ...a, machine: { nsec: m.nsec, pubkey: m.pubkey } };
}
c.relay.mode = mode;
c.relay.port = Number(port);
c.deviceName = device;
if (mode === "join") c.relay.url = \`ws://127.0.0.1:\${port}\`;
const file = path.join(home, ".config", "omarchy", "nostr-sync", "config.json");
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(c), { mode: 0o600 });
JS
node "$T/mk.mjs" "$T/Ahome" host alpha "$PORT" \
  && node "$T/mk.mjs" "$T/Bhome" join beta "$PORT" "$T/Ahome/.config/omarchy/nostr-sync/config.json" \
  || { echo "FAIL - could not write configs"; rm -rf "$T"; exit 1; }

run() { local d=$1; shift; env -i HOME="$T/${d}home" PATH="$T/bin:/usr/bin" \
  OMARCHY_SYNC_SOCKET="$T/$d.sock" OMARCHY_SYNC_NO_WATCHDOG=1 OMARCHY_SYNC_NO_WATCHERS=1 \
  OMARCHY_SYNC_AVAHI_PID="$T/$d.pid" XDG_RUNTIME_DIR="$T" "$@"; }
cli() { local d=$1; shift; run "$d" node "$repo/bin/omarchy-nostr-sync.mjs" "$@"; }
stop() {
  for d in A B; do run $d node "$repo/daemon/sync-daemon.mjs" --stop >/dev/null 2>&1; done
  [ "${KEEP:-}" = 1 ] || rm -rf "$T"
}
trap stop EXIT
fail() { echo "FAIL - $*"; echo "T=$T"; echo "--- A log"; tail -30 "$T/A.log" 2>/dev/null; echo "--- B log"; tail -30 "$T/B.log" 2>/dev/null; echo "--- B folders"; cli B folders 2>/dev/null | head -80; exit 1; }

echo hello > "$T/Ahome/Work/shared/a.txt"
(run A node "$repo/daemon/sync-daemon.mjs" >"$T/A.log" 2>&1 &)
sleep 2
(run B node "$repo/daemon/sync-daemon.mjs" >"$T/B.log" 2>&1 &)
sleep 4

cli A folders add "~/Work/shared" --name Shared > "$T/add.json" || fail "folders add failed"
grep -q '"ok": true' "$T/add.json" || fail "folders add returned $(cat "$T/add.json")"

# Wait for the folder document (and B's auto-pairing from presence) to land.
for i in $(seq 1 30); do
  cli B folders 2>/dev/null | grep -q '"name": "Shared"' && break
  sleep 1
done
cli B folders | grep -q '"name": "Shared"' || fail "folder document did not reach the joining desktop"

# A's first push may still be in flight; retry like the three-minute tick would.
for i in $(seq 1 15); do
  cli B folders sync > "$T/bsync.json" 2>/dev/null
  [ -f "$T/Bhome/Work/shared/a.txt" ] && break
  sleep 1
done
[ -f "$T/Bhome/Work/shared/a.txt" ] || fail "joining desktop did not create and pull the folder: $(cat "$T/bsync.json")"
[ "$(cat "$T/Bhome/Work/shared/a.txt")" = hello ] || fail "file content did not arrive"

echo from-beta > "$T/Bhome/Work/shared/b.txt"
( cd "$T/Bhome/Work/shared" && git add b.txt && git -c user.name=t -c user.email=t@t commit -qm "add b" )
cli B folders sync > /dev/null || fail "beta push failed"
cli A folders sync > /dev/null || fail "alpha pull failed"
[ -f "$T/Ahome/Work/shared/b.txt" ] || fail "alpha did not receive beta's new file"

# A real conflict: both sides commit a change to the same line.
( cd "$T/Ahome/Work/shared" && printf 'alpha\n' > a.txt && git -c user.name=t -c user.email=t@t commit -qam "alpha edit" )
cli A folders sync > /dev/null || fail "alpha edit did not sync"
( cd "$T/Bhome/Work/shared" && printf 'beta\n' > a.txt && git -c user.name=t -c user.email=t@t commit -qam "beta edit" )
cli B folders sync > /dev/null || fail "beta edit sync failed"
cli B folders > "$T/blist.json"
node -e '
const fs=require("fs"); const j=JSON.parse(fs.readFileSync(process.argv[1]));
const f=j.data.folders.find(x=>x.name==="Shared");
if (!f || !f.status.conflicts || f.status.conflicts.length!==1) {
  console.error("no conflict recorded", JSON.stringify(f && f.status)); process.exit(1);
}
if (!f.status.conflicts[0].files.includes("a.txt")) process.exit(1);
' "$T/blist.json" || fail "beta did not record the expected conflict"
[ "$(cd "$T/Bhome/Work/shared" && git status --porcelain)" = "" ] || fail "conflicted merge was not aborted cleanly"

id=$(node -e 'const j=require(process.argv[1]);console.log(j.data.folders.find(x=>x.name==="Shared").id)' "$T/blist.json")
resolve=$(cli B folders resolve "$id" theirs 2>&1) || fail "conflict resolution failed: $resolve"
[ "$(cat "$T/Bhome/Work/shared/a.txt")" = alpha ] || fail "Use theirs did not take the peer version"

# Let the debounced NIP-34 state publication run before the daemons stop.
sleep 1
echo "ok - folder document, initial pull, push, pull and conflict resolution cross two daemons"
