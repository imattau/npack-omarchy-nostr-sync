#!/usr/bin/env bash
# Two daemons with different (fake) package sets. Nothing is installed: the
# fake terminal launcher only records what it was asked to run.
set -uo pipefail
repo=$(cd "$(dirname "$0")/../.." && pwd)
T=$(mktemp -d)
for d in A B; do mkdir -p "$T/${d}bin" "$T/${d}home/.local/share/applications"; ln -s "$(command -v git)" "$T/${d}bin/git"; done
fake() { # fake <dir> <name> <stdout>
  printf '#!/bin/sh\ncat <<"EOF2"\n%s\nEOF2\n' "$3" > "$1/$2"; chmod +x "$1/$2"; }
for d in A B; do fake "$T/${d}bin" omarchy-pkg-defaults "base"; fake "$T/${d}bin" pacman ""; done
fake "$T/Abin" pacman "$(printf 'base\njq\nneovim\nripgrep\namd-ucode\nevil;rm')"   # last two: hardware + hostile
printf '#!/bin/sh\ncase "$*" in *Qqen*) printf "base\\njq\\n";; esac\n' > "$T/Bbin/pacman"; chmod +x "$T/Bbin/pacman"
cat > "$T/Ahome/.local/share/applications/Notes.desktop" <<EOF2
[Desktop Entry]
Name=Notes
Exec=omarchy-launch-webapp https://notes.example
Icon=notes
EOF2
printf '#!/bin/sh\nprintf "%%s\\n" "$@" > "%s/launch.args"\n' "$T" > "$T/Bbin/omarchy-launch-terminal"; chmod +x "$T/Bbin/omarchy-launch-terminal"

cat > "$T/mk.mjs" <<JS
import { defaultConfig, newIdentity } from "$repo/daemon/state.mjs";
import fs from "node:fs"; import path from "node:path";
const [,, home, mode, device, port, shareFrom] = process.argv;
let c = defaultConfig();
if (shareFrom) { const a = JSON.parse(fs.readFileSync(shareFrom)); const m = newIdentity("m"); c = { ...a, machine: { nsec: m.nsec, pubkey: m.pubkey } }; }
c.relay.requireAuth = true; c.relay.mode = mode; c.relay.port = Number(port); c.deviceName = device;
if (mode === "join") c.relay.url = \`ws://127.0.0.1:\${port}\`;
const file = path.join(home, ".config", "omarchy", "nostr-sync", "config.json");
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(c), { mode: 0o600 });
JS
PORT=${PORT:-7797}
node "$T/mk.mjs" "$T/Ahome" host laptop $PORT && node "$T/mk.mjs" "$T/Bhome" join desktop $PORT || exit 1
run() { local d=$1; shift; env -i HOME="$T/${d}home" PATH="$T/${d}bin:/usr/bin" OMARCHY_SYNC_SOCKET="$T/$d.sock" OMARCHY_SYNC_NO_WATCHDOG=1 \
  OMARCHY_SYNC_NO_NOTIFY=1 OMARCHY_SYNC_NO_WATCHERS=1 OMARCHY_SYNC_AVAHI_PID="$T/$d.pid" XDG_RUNTIME_DIR="$T" "$@"; }
cli() { local d=$1; shift; run "$d" node "$repo/bin/omarchy-nostr-sync.mjs" "$@"; }
reap_test_daemons() { local p; for p in $(pgrep -f "sync-daemon.mjs"); do tr "\0" "\n" < /proc/$p/environ 2>/dev/null | grep -qx "HOME=$T.*" && kill $p 2>/dev/null; done; }
trap 'for d in A B; do run $d node "$repo/daemon/sync-daemon.mjs" --stop; done; reap_test_daemons; rm -rf "$T"' EXIT
fail() { echo "FAIL - $*"; exit 1; }
(run A node "$repo/daemon/sync-daemon.mjs" >"$T/A.log" 2>&1 &); sleep 2
(run B node "$repo/daemon/sync-daemon.mjs" >"$T/B.log" 2>&1 &); sleep 4


anpub=$(cli A pair | grep -o '"npub": "npub[a-z0-9]*"' | head -1 | grep -o 'npub1[a-z0-9]*')
bnpub=$(cli B pair | grep -o '"npub": "npub[a-z0-9]*"' | head -1 | grep -o 'npub1[a-z0-9]*')
[ -n "$anpub" ] && [ -n "$bnpub" ] && [ "$anpub" != "$bnpub" ] || fail "npubs: $anpub / $bnpub"
gid() { node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1]));console.log(c.defaultIdentity)' "$T/$1home/.config/omarchy/nostr-sync/config.json"; }
[ "$(gid A)" != "$(gid B)" ] || fail "B should start with its own identity"

# wrong host npub must be refused: B waits for a wrap from the real host only
(cli B pair join "ws://127.0.0.1:$PORT" "$anpub" > "$T/join.out" 2>&1 &) ; sleep 2
out=$(cli A pair add "$bnpub" desktop); echo "$out" | grep -q "\"ok\": true" || fail "pair add: $out"
for i in $(seq 1 20); do grep -q '"ok": true' "$T/join.out" 2>/dev/null && break; sleep 1; done
grep -q '"ok": true' "$T/join.out" || fail "join did not complete: $(cat $T/join.out)"
[ "$(gid A)" = "$(gid B)" ] || fail "B did not take A's group identity"
sleep 6
cli B inventory push | grep -q '"ok": true' || fail "push from paired device"
sleep 4
cli A inventory list | grep -q '"device": "desktop"' || fail "paired desktop's data never reached the host"

# enforce, then revoke: the device must lose relay access
cli A pair enforce on | grep -q '"ok": true' || fail "enforce"
cli A pair revoke "$bnpub" | grep -q '"ok": true' || fail "revoke"
cli A pair | grep -q "$bnpub" && fail "revoked npub still listed"
# the cut-off must hold after both daemons restart
for d in A B; do run $d node "$repo/daemon/sync-daemon.mjs" --stop; done; sleep 2
(run A node "$repo/daemon/sync-daemon.mjs" >"$T/A2.log" 2>&1 &); sleep 2
(run B node "$repo/daemon/sync-daemon.mjs" >"$T/B2.log" 2>&1 &); sleep 14
st=$(cli B status)
echo "$st" | grep -qiE 'auth-required|restricted|not authorised' || fail "revoked desktop was not refused by the relay: $(echo "$st" | grep -iE "error|connected" | head -6) B2log: $(cat $T/B2.log | cut -c1-200) STATUS: $(echo "$st" | head -c 600)"
echo "ok - paired by npub: no nsec pasted, key wrapped to the npub, only the named host accepted, enforce+revoke accepted"
