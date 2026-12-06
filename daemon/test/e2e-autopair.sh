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
c.relay.mode = mode; c.relay.port = Number(port); c.deviceName = device;
if (mode === "join") c.relay.url = \`ws://127.0.0.1:\${port}\`;
const file = path.join(home, ".config", "omarchy", "nostr-sync", "config.json");
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(c), { mode: 0o600 });
JS
PORT=${PORT:-7811}
node "$T/mk.mjs" "$T/Ahome" host laptop $PORT && node "$T/mk.mjs" "$T/Bhome" join desktop $PORT "$T/Ahome/.config/omarchy/nostr-sync/config.json" || exit 1
run() { local d=$1; shift; env -i HOME="$T/${d}home" PATH="$T/${d}bin:/usr/bin" OMARCHY_SYNC_SOCKET="$T/$d.sock" OMARCHY_SYNC_NO_WATCHDOG=1 \
  OMARCHY_SYNC_NO_NOTIFY=1 OMARCHY_SYNC_NO_WATCHERS=1 OMARCHY_SYNC_SESSION_TEST=1 OMARCHY_SYNC_SESSION_INTERVAL_MS=3000 OMARCHY_SYNC_AVAHI_PID="$T/$d.pid" XDG_RUNTIME_DIR="$T" "$@"; }
cli() { local d=$1; shift; run "$d" node "$repo/bin/omarchy-nostr-sync.mjs" "$@"; }
reap_test_daemons() { local p; for p in $(pgrep -f "sync-daemon.mjs"); do tr "\0" "\n" < /proc/$p/environ 2>/dev/null | grep -qx "HOME=$T.*" && kill $p 2>/dev/null; done; }
(run A node "$repo/daemon/sync-daemon.mjs" >"$T/A.log" 2>&1 &); sleep 2
(run B node "$repo/daemon/sync-daemon.mjs" >"$T/B.log" 2>&1 &); sleep 4

# nobody runs `pair`: each desktop should list the other, and sessions flow
bnpub=$(cli B pair 2>&1 | grep -o 'npub1[a-z0-9]*' | head -1)
anpub=$(cli A pair 2>&1 | grep -o 'npub1[a-z0-9]*' | head -1)
[ -n "$bnpub" ] && [ -n "$anpub" ] || fail "no npubs: $bnpub / $anpub"
for i in $(seq 1 20); do
  ainfo=$(cli A pair 2>&1); binfo=$(cli B pair 2>&1)
  echo "$ainfo" | grep -q "\"$bnpub\"" && echo "$binfo" | grep -q "\"$anpub\"" && break
  sleep 1
done
echo "$ainfo" | grep -q "\"$bnpub\"" || fail "A never auto-paired B: $ainfo"
echo "$binfo" | grep -q "\"$anpub\"" || fail "B never auto-paired A: $binfo"
# a revoked desktop must not be paired again automatically
cli A pair revoke "$bnpub" >/dev/null 2>&1
sleep 8
echo "$(cli A pair 2>&1)" | grep -q "\"$bnpub\"" && fail "revoked desktop was auto-paired again"
echo "ok - desktops on the same npub pair themselves; a revoked one stays out"
