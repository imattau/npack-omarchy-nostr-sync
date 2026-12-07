#!/usr/bin/env bash
# End-to-end test for remote nostr-sync over public relays using NIP-59
# gift-wrapped events, NAT/external IP service fallback, and Home/Remote switch.
set -uo pipefail
repo=$(cd "$(dirname "$0")/../.." && pwd)
T=$(mktemp -d)
for d in A B; do mkdir -p "$T/${d}bin" "$T/${d}home"; done

# 1. Start a mock public Nostr relay (NIP-01 standard frames) + HTTP IP-echo server
cat > "$T/pubrelay.mjs" <<JS
import { Relay } from "$repo/daemon/relay.mjs";
import { createWebSocketServer } from "$repo/daemon/ws.mjs";
import http from "node:http";

const relayPort = Number(process.argv[2]);
const echoPort = Number(process.argv[3]);
const relay = new Relay({ path: "$T/pub-events.json", standardFrames: true });
await relay.load();
await createWebSocketServer({ port: relayPort, host: "127.0.0.1", onConnection: (ws) => relay.attach(ws) });

const echoSrv = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("198.51.100.42\\n");
});
await new Promise((r) => echoSrv.listen(echoPort, "127.0.0.1", r));
console.log("READY");
setInterval(() => {}, 60000);
JS

PUB_PORT=${PUB_PORT:-17781}
ECHO_PORT=${ECHO_PORT:-17782}
A_PORT=${A_PORT:-17783}
B_PORT=${B_PORT:-17784}

node "$T/pubrelay.mjs" "$PUB_PORT" "$ECHO_PORT" > "$T/pub.log" 2>&1 &
PUB_PID=$!
for i in $(seq 1 20); do grep -q "READY" "$T/pub.log" 2>/dev/null && break; sleep 0.2; done
grep -q "READY" "$T/pub.log" || { echo "FAIL - mock public relay did not start"; cat "$T/pub.log"; exit 1; }

# 2. Configure two daemons (A = Home desktop, B = Remote laptop) sharing the same group identity
cat > "$T/mk.mjs" <<JS
import { defaultConfig, newIdentity } from "$repo/daemon/state.mjs";
import fs from "node:fs"; import path from "node:path";
const [,, home, device, port, pubUrl, echoUrl, shareFrom] = process.argv;
let c = defaultConfig();
if (shareFrom) {
  const a = JSON.parse(fs.readFileSync(shareFrom));
  const m = newIdentity("m");
  c = { ...a, machine: { nsec: m.nsec, pubkey: m.pubkey } };
}
c.deviceName = device;
c.relay.mode = "host";
c.relay.networkMode = "home";
c.relay.port = Number(port);
c.relay.allowRemoteAccess = true;
c.relay.publicRelays = [pubUrl];
c.relay.stunServers = ["127.0.0.1:1"]; // force fallback to IP echo service
c.relay.ipEchoUrls = [echoUrl];
if (device === "homebox") c.relay.publicEndpoint = \`ws://127.0.0.1:\${port}\`;
c.folders = [{ id: "f-e2e", name: "syncbox", path: "~/syncbox", mode: "two-way", auto: true, updatedAt: Date.now(), repo: { npub: "npub1e2e", identifier: "syncbox" }, excludes: [] }];
fs.mkdirSync(path.join(home, "syncbox"), { recursive: true });
const file = path.join(home, ".config", "omarchy", "nostr-sync", "config.json");
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(c), { mode: 0o600 });
JS

node "$T/mk.mjs" "$T/Ahome" homebox "$A_PORT" "ws://127.0.0.1:$PUB_PORT" "http://127.0.0.1:$ECHO_PORT" || exit 1
node "$T/mk.mjs" "$T/Bhome" laptop "$B_PORT" "ws://127.0.0.1:$PUB_PORT" "http://127.0.0.1:$ECHO_PORT" "$T/Ahome/.config/omarchy/nostr-sync/config.json" || exit 1

run() {
  local d=$1; shift
  env -i HOME="$T/${d}home" PATH="$T/${d}bin:/usr/bin:/bin" OMARCHY_SYNC_SOCKET="$T/$d.sock" OMARCHY_SYNC_NO_WATCHDOG=1 \
    OMARCHY_SYNC_NO_NOTIFY=1 OMARCHY_SYNC_NO_WATCHERS=1 OMARCHY_SYNC_NO_ROUTER_NAT=1 OMARCHY_SYNC_AVAHI_PID="$T/$d.pid" XDG_RUNTIME_DIR="$T" "$@"
}
cli() { local d=$1; shift; run "$d" node "$repo/bin/omarchy-nostr-sync.mjs" "$@"; }
reap_test_daemons() { local p; for p in $(pgrep -f "sync-daemon.mjs"); do tr "\0" "\n" < /proc/$p/environ 2>/dev/null | grep -qx "HOME=$T.*" && kill "$p" 2>/dev/null; done; }
trap 'for d in A B; do run $d node "$repo/daemon/sync-daemon.mjs" --stop; done; kill "$PUB_PID" 2>/dev/null; reap_test_daemons; rm -rf "$T"' EXIT
fail() { echo "FAIL - $*"; exit 1; }

(run A node "$repo/daemon/sync-daemon.mjs" >"$T/A.log" 2>&1 &)
(run B node "$repo/daemon/sync-daemon.mjs" >"$T/B.log" 2>&1 &)
sleep 3

# 3. Switch laptop B to Remote mode via CLI and verify LAN hosting stops while public relay connects
cli B relay remote | grep -q '"ok": true' || fail "relay remote failed"
sleep 2
stB=$(cli B status)
echo "$stB" | grep -q '"networkMode": "remote"' || fail "B not in remote mode: $stB"
echo "$stB" | grep -q '"hosting": false' || fail "B still hosting in remote mode"
echo "$stB" | grep -q '"publicConnected": true' || fail "B did not connect to public relay: $stB"

# 4. Refresh NAT / external IP on Home A and verify fallback IP echo service detected 198.51.100.42
natA=$(cli A relay nat refresh)
echo "$natA" | grep -q '"externalIp": "198.51.100.42"' || fail "A did not detect external IP via fallback service: $natA"

# 5. Sync data from Home A -> Remote B and Remote B -> Home A across the public relay
cli A store set remote-key from-home | grep -q '"ok": true' || fail "A store set"
cli B store set laptop-key from-remote | grep -q '"ok": true' || fail "B store set"

for i in $(seq 1 20); do
  sA=$(cli A store get laptop-key)
  sB=$(cli B store get remote-key)
  echo "$sA" | grep -q "from-remote" && echo "$sB" | grep -q "from-home" && break
  sleep 0.5
done
cli A store get laptop-key | grep -q "from-remote" || fail "A did not receive gift-wrapped store update from B"
cli B store get remote-key | grep -q "from-home" || fail "B did not receive gift-wrapped store update from A"

# 6. Verify Remote B automatically discovered Home A's exposed GRASP/Relay/Blossom endpoint
for i in $(seq 1 20); do
  stB2=$(cli B status)
  echo "$stB2" | grep -q "\"url\": \"http://127.0.0.1:$A_PORT\"" && break
  sleep 0.5
done
stB2=$(cli B status)
echo "$stB2" | grep -q "\"url\": \"ws://127.0.0.1:$A_PORT\"" || fail "B did not auto-wire Home A's direct relay endpoint: $stB2"
echo "$stB2" | grep -q "\"url\": \"http://127.0.0.1:$A_PORT\"" || fail "B did not auto-wire Home A's GRASP endpoint: $stB2"

# 7. Verify the public relay ONLY holds kind 1059 gift-wrapped events (never kind 30078 metadata)
sleep 1
node -e '
const fs = require("fs");
const raw = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const events = raw.events || [];
if (events.length === 0) { console.error("no events on public relay"); process.exit(1); }
const non1059 = events.filter((e) => e.kind !== 1059);
if (non1059.length > 0) { console.error("unexpected non-1059 events:", non1059.map(e => e.kind)); process.exit(1); }
' "$T/pub-events.json" || fail "public relay stored non-giftwrap events"

# 7. Switch laptop B back to Home mode via CLI
cli B relay home | grep -q '"ok": true' || fail "relay home failed"
sleep 1
cli B status | grep -q '"networkMode": "home"' || fail "B did not switch back to home mode"

echo "ok - e2e remote sync: Home/Remote switch, NAT external IP fallback, and kind 1059 gift-wrapped sync over public relay"
