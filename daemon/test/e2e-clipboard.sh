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

b64() { printf %s "$1" | base64 -w0; }
cat > "$T/Abin/wl-paste" <<SH
#!/bin/sh
case "\$*" in
  *--list-types*) echo text/plain ;;
  *--watch*) sleep 3
    echo $(b64 "hello from the laptop")
    echo $(b64 "ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
    echo $(b64 "Tr0ub4dor&3")
    echo $(b64 "second safe line")
    sleep 60 ;;
esac
SH
chmod +x "$T/Abin/wl-paste"
printf '#!/bin/sh\ncat >> "%s/clip.out"; echo >> "%s/clip.out"\n' "$T" "$T" > "$T/Bbin/wl-copy"; chmod +x "$T/Bbin/wl-copy"

cat > "$T/mk.mjs" <<JS
import { defaultConfig, newIdentity } from "$repo/daemon/state.mjs";
import fs from "node:fs"; import path from "node:path";
const [,, home, mode, device, port, shareFrom] = process.argv;
let c = defaultConfig();
if (shareFrom) { const a = JSON.parse(fs.readFileSync(shareFrom)); const m = newIdentity("m"); c = { ...a, machine: { nsec: m.nsec, pubkey: m.pubkey } }; }
c.relay.mode = mode; c.relay.port = Number(port); c.deviceName = device;
if (mode === "join") c.relay.url = \`ws://127.0.0.1:\${port}\`;
const file = path.join(home, ".config", "omarchy", "nostr-sync", "config.json");
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(c), { mode: 0o600 });
JS
PORT=${PORT:-7801}
node "$T/mk.mjs" "$T/Ahome" host laptop $PORT && node "$T/mk.mjs" "$T/Bhome" join desktop $PORT "$T/Ahome/.config/omarchy/nostr-sync/config.json" || exit 1
run() { local d=$1; shift; env -i HOME="$T/${d}home" PATH="$T/${d}bin:/usr/bin" OMARCHY_SYNC_SOCKET="$T/$d.sock" OMARCHY_SYNC_NO_WATCHDOG=1 \
  OMARCHY_SYNC_NO_NOTIFY=1 OMARCHY_SYNC_NO_WATCHERS=1 OMARCHY_SYNC_CLIPBOARD_TEST=1 OMARCHY_SYNC_AVAHI_PID="$T/$d.pid" XDG_RUNTIME_DIR="$T" "$@"; }
cli() { local d=$1; shift; run "$d" node "$repo/bin/omarchy-nostr-sync.mjs" "$@"; }
reap_test_daemons() { local p; for p in $(pgrep -f "sync-daemon.mjs"); do tr "\0" "\n" < /proc/$p/environ 2>/dev/null | grep -qx "HOME=$T.*" && kill $p 2>/dev/null; done; }
trap 'for d in A B; do run $d node "$repo/daemon/sync-daemon.mjs" --stop; done; reap_test_daemons; rm -rf "$T"' EXIT
fail() { echo "FAIL - $*"; exit 1; }
(run A node "$repo/daemon/sync-daemon.mjs" >"$T/A.log" 2>&1 &); sleep 2
(run B node "$repo/daemon/sync-daemon.mjs" >"$T/B.log" 2>&1 &); sleep 4


# receiving off by default: nothing is written
cli A clipboard send on | grep -q '"send": true' || fail "send on"
sleep 8
[ ! -e "$T/clip.out" ] || fail "B wrote its clipboard without receive being enabled: $(cat $T/clip.out)"
echo "ok - receive off by default"
cli A clipboard send off >/dev/null
cli B clipboard receive on | grep -q '"receive": true' || fail "receive on"
sleep 1
cli A clipboard send on >/dev/null
sleep 9
got=$(cat "$T/clip.out" 2>/dev/null)
echo "$got" | grep -q "hello from the laptop" || fail "safe text did not arrive: [$got]"
echo "$got" | grep -q "second safe line" || fail "second safe line missing: [$got]"
echo "$got" | grep -q "ghp_" && fail "a token was synced"
echo "$got" | grep -q "Tr0ub4dor" && fail "a password-looking string was synced"
echo "ok - clipboard: safe text crossed, token and password never left the laptop"
