#!/usr/bin/env bash
# A daemon started while the previous one is still shutting down must take over
# instead of exiting; a daemon started next to a healthy one must still yield.
set -uo pipefail
repo=$(cd "$(dirname "$0")/../.." && pwd)
T=$(mktemp -d); mkdir -p "$T/cfg/omarchy/nostr-sync"
cat > "$T/mk.mjs" <<JS
import { defaultConfig } from "$repo/daemon/state.mjs"; import fs from "node:fs";
const c = defaultConfig(); c.relay.mode = "off"; c.deviceName = "takeover";
fs.writeFileSync(process.argv[2], JSON.stringify(c), { mode: 0o600 });
JS
node "$T/mk.mjs" "$T/cfg/omarchy/nostr-sync/config.json" || exit 1
run() { env -i HOME="$T" PATH=/usr/bin XDG_CONFIG_HOME="$T/cfg" XDG_STATE_HOME="$T/state" OMARCHY_SYNC_SOCKET="$T/s.sock" \
  OMARCHY_SYNC_NO_WATCHDOG=1 OMARCHY_SYNC_NO_WATCHERS=1 OMARCHY_SYNC_NO_NOTIFY=1 "$@"; }
alive() { run node "$repo/bin/omarchy-nostr-sync.mjs" status 2>/dev/null | grep -q '"ok": true'; }
cleanup() { run node "$repo/daemon/sync-daemon.mjs" --stop; sleep 0.5; pkill -f "$T" 2>/dev/null; rm -rf "$T"; }
trap cleanup EXIT
fail() { echo "FAIL - $*"; exit 1; }

(run node "$repo/daemon/sync-daemon.mjs" >"$T/1.log" 2>&1 &); sleep 2
alive || fail "first daemon did not start"
P1=$(pgrep -f "$T/s.sock|sync-daemon.mjs" | head -1)

# healthy owner: second daemon must yield (and not fight for the socket)
OMARCHY_SYNC_TAKEOVER_MS=1000 run node "$repo/daemon/sync-daemon.mjs" >"$T/2.log" 2>&1
grep -q "another instance is already running" "$T/2.log" || fail "second daemon should have yielded: $(cat "$T/2.log")"
alive || fail "healthy owner was disturbed"

# replacement: ask the owner to stop and start the successor immediately
run node "$repo/daemon/sync-daemon.mjs" --stop
(run node "$repo/daemon/sync-daemon.mjs" >"$T/3.log" 2>&1 &)
for i in 1 2 3 4 5 6 7 8; do sleep 1; alive && break; done
alive || fail "successor did not take over: $(cat "$T/3.log")"
grep -q "another instance" "$T/3.log" && fail "successor gave up instead of waiting"
echo "ok - healthy owner is respected, and a successor takes over within the grace period"
