#!/usr/bin/env bash
# Two daemons with different (fake) package sets. Nothing is installed: the
# fake terminal launcher only records what it was asked to run.
set -uo pipefail
repo=$(cd "$(dirname "$0")/../.." && pwd)
T=$(mktemp -d)
for d in A B C; do mkdir -p "$T/${d}bin" "$T/${d}home/.local/share/applications"; ln -s "$(command -v git)" "$T/${d}bin/git"; done
fake() { # fake <dir> <name> <stdout>
  printf '#!/bin/sh\ncat <<"EOF2"\n%s\nEOF2\n' "$3" > "$1/$2"; chmod +x "$1/$2"; }
for d in A B C; do fake "$T/${d}bin" omarchy-pkg-defaults "base"; fake "$T/${d}bin" pacman ""; done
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
PORT=${PORT:-7799}
node "$T/mk.mjs" "$T/Ahome" host laptop $PORT && node "$T/mk.mjs" "$T/Bhome" join desktop $PORT && node "$T/mk.mjs" "$T/Chome" join tablet $PORT || exit 1
run() { local d=$1; shift; env -i HOME="$T/${d}home" PATH="$T/${d}bin:/usr/bin" OMARCHY_SYNC_SOCKET="$T/$d.sock" OMARCHY_SYNC_NO_WATCHDOG=1 \
  OMARCHY_SYNC_NO_NOTIFY=1 OMARCHY_SYNC_NO_WATCHERS=1 OMARCHY_SYNC_AVAHI_PID="$T/$d.pid" XDG_RUNTIME_DIR="$T" "$@"; }
cli() { local d=$1; shift; run "$d" node "$repo/bin/omarchy-nostr-sync.mjs" "$@"; }
reap_test_daemons() { local p; for p in $(pgrep -f "sync-daemon.mjs"); do tr "\0" "\n" < /proc/$p/environ 2>/dev/null | grep -qx "HOME=$T.*" && kill $p 2>/dev/null; done; }
trap 'for d in A B C; do run $d node "$repo/daemon/sync-daemon.mjs" --stop; done; reap_test_daemons; rm -rf "$T"' EXIT
fail() { echo "FAIL - $*"; exit 1; }
(run A node "$repo/daemon/sync-daemon.mjs" >"$T/A.log" 2>&1 &); sleep 2
(run B node "$repo/daemon/sync-daemon.mjs" >"$T/B.log" 2>&1 &); (run C node "$repo/daemon/sync-daemon.mjs" >"$T/C.log" 2>&1 &); sleep 4



npub() { cli "$1" pair | grep -o 'npub1[a-z0-9]*' | head -1; }
gid() { node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1]));console.log(c.defaultIdentity)' "$T/$1home/.config/omarchy/nostr-sync/config.json"; }
anpub=$(npub A); bnpub=$(npub B); cnpub=$(npub C)
for d in B C; do n=$([ $d = B ] && echo $bnpub || echo $cnpub)
  (cli $d pair join "ws://127.0.0.1:$PORT" "$anpub" > "$T/join$d.out" 2>&1 &); sleep 1
  cli A pair add "$n" $d | grep -q '"ok": true' || fail "add $d"
done
for i in $(seq 1 25); do grep -q '"ok": true' "$T/joinB.out" && grep -q '"ok": true' "$T/joinC.out" && break; sleep 1; done
old=$(gid A); [ "$(gid B)" = "$old" ] && [ "$(gid C)" = "$old" ] || fail "B and C should have joined A's group"
sleep 4
cli A pair revoke "$cnpub" | grep -q '"ok": true' || fail revoke
out=$(cli A pair rotate); echo "$out" | grep -q '"delivered": 1' || fail "rotate should deliver to exactly one desktop: $out"
sleep 10
new=$(gid A)
[ "$new" != "$old" ] || fail "host did not rotate"
[ "$(gid B)" = "$new" ] || fail "paired desktop B did not follow the rotation (has $(gid B), want $new)"
[ "$(gid C)" = "$old" ] || fail "revoked desktop C must not receive the new key"
cli B inventory push | grep -q '"ok": true' || fail "B push"
cli C inventory push >/dev/null
sleep 6
list=$(cli A inventory list)
echo "$list" | grep -q '"device": "desktop"' || fail "paired B no longer syncs after rotation"
echo "$list" | grep -q '"device": "tablet"' && fail "revoked C still syncs after rotation"
echo "ok - rotation: host moved to a new group key, still-paired desktop followed, revoked desktop did not"
