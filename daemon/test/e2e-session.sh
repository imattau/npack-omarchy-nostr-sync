#!/usr/bin/env bash
# Two real daemons (host + joiner, one shared throwaway identity) on localhost:
# "laptop" pushes a session, "desktop" must receive and plan it. Needs a running
# Hyprland session for window capture. Avahi is hidden from PATH so nothing is
# advertised on the LAN; all state lives in a temp dir.
set -uo pipefail
repo=$(cd "$(dirname "$0")/../.." && pwd)
T=$(mktemp -d); mkdir -p "$T/bin"
for b in git hyprctl; do ln -s "$(command -v $b)" "$T/bin/$b"; done
cat > "$T/mk.mjs" <<JS
import { defaultConfig, newIdentity } from "$repo/daemon/state.mjs";
import fs from "node:fs"; import path from "node:path";
const [,, root, mode, device, port, shareFrom] = process.argv;
let c = defaultConfig();
if (shareFrom) { const a = JSON.parse(fs.readFileSync(shareFrom)); const m = newIdentity("m"); c = { ...a, machine: { nsec: m.nsec, pubkey: m.pubkey } }; }
c.relay.mode = mode; c.relay.port = Number(port); c.deviceName = device;
if (mode === "join") c.relay.url = \`ws://127.0.0.1:\${port}\`;
const file = path.join(root, "cfg", "omarchy", "nostr-sync", "config.json");
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(c), { mode: 0o600 });
JS
PORT=${PORT:-7791}
node "$T/mk.mjs" "$T/A" host laptop $PORT && node "$T/mk.mjs" "$T/B" join desktop $PORT "$T/A/cfg/omarchy/nostr-sync/config.json" || exit 1
[ -f "$T/B/cfg/omarchy/nostr-sync/config.json" ] || { echo "config not written"; exit 1; }
run() { local d=$1; shift; env -i HOME="$HOME" PATH="$T/bin:/usr/bin" XDG_CONFIG_HOME="$T/$d/cfg" XDG_STATE_HOME="$T/$d/state" \
  OMARCHY_SYNC_SOCKET="$T/$d.sock" OMARCHY_SYNC_NO_WATCHDOG=1 OMARCHY_SYNC_NO_NOTIFY=1 OMARCHY_SYNC_NO_WATCHERS=1 OMARCHY_SYNC_AVAHI_PID="$T/$d.pid" \
  HYPRLAND_INSTANCE_SIGNATURE="${HYPRLAND_INSTANCE_SIGNATURE:-}" XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp}" "$@"; }
cli() { local d=$1; shift; run "$d" node "$repo/bin/omarchy-nostr-sync.mjs" "$@"; }
stop() { for d in A B; do run $d node "$repo/daemon/sync-daemon.mjs" --stop; done; rm -rf "$T"; }
trap stop EXIT
(run A node "$repo/daemon/sync-daemon.mjs" >"$T/A.log" 2>&1 &); sleep 2
(run B node "$repo/daemon/sync-daemon.mjs" >"$T/B.log" 2>&1 &); sleep 4
cli A session push "e2e" | grep -q '"published": true' || { echo "FAIL push"; exit 1; }
sleep 3
cli B session list | grep -q '"device": "laptop"' || { echo "FAIL desktop did not receive the session"; exit 1; }
cli B session resume --dry-run | grep -q '"dryRun": true' || { echo "FAIL resume plan"; exit 1; }
echo "ok - session crossed devices and produced a resume plan"
