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
c.relay.requireAuth = process.env.AUTH === "1"; c.relay.mode = mode; c.relay.port = Number(port); c.deviceName = device;
if (mode === "join") c.relay.url = \`ws://127.0.0.1:\${port}\`;
const file = path.join(home, ".config", "omarchy", "nostr-sync", "config.json");
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(c), { mode: 0o600 });
JS
PORT=${PORT:-7793}
node "$T/mk.mjs" "$T/Ahome" host laptop $PORT && node "$T/mk.mjs" "$T/Bhome" join desktop $PORT "$T/Ahome/.config/omarchy/nostr-sync/config.json" || exit 1
run() { local d=$1; shift; env -i HOME="$T/${d}home" PATH="$T/${d}bin:/usr/bin" OMARCHY_SYNC_SOCKET="$T/$d.sock" OMARCHY_SYNC_NO_WATCHDOG=1 \
  OMARCHY_SYNC_NO_NOTIFY=1 OMARCHY_SYNC_NO_WATCHERS=1 OMARCHY_SYNC_AVAHI_PID="$T/$d.pid" XDG_RUNTIME_DIR="$T" "$@"; }
cli() { local d=$1; shift; run "$d" node "$repo/bin/omarchy-nostr-sync.mjs" "$@"; }
reap_test_daemons() { local p; for p in $(pgrep -f "sync-daemon.mjs"); do tr "\0" "\n" < /proc/$p/environ 2>/dev/null | grep -qx "HOME=$T.*" && kill $p 2>/dev/null; done; }
trap 'for d in A B; do run $d node "$repo/daemon/sync-daemon.mjs" --stop; done; reap_test_daemons; rm -rf "$T"' EXIT
fail() { echo "FAIL - $*"; exit 1; }
(run A node "$repo/daemon/sync-daemon.mjs" >"$T/A.log" 2>&1 &); sleep 2
(run B node "$repo/daemon/sync-daemon.mjs" >"$T/B.log" 2>&1 &); sleep 4

cli A inventory push | grep -q '"ok": true' || fail "push"
sleep 3
cli B inventory list | grep -q '"device": "laptop"' || fail "desktop never received laptop's inventory"
diff=$(cli B inventory diff)
echo "$diff" | grep -q '"neovim"' && echo "$diff" | grep -q '"ripgrep"' || fail "missing packages not reported: $diff"
echo "$diff" | grep -q 'amd-ucode' && fail "hardware package was suggested"
echo "$diff" | grep -q '"name": "Notes"' || fail "webapp not reported"
echo "$diff" | grep -q 'jq' && fail "already-installed package reported as missing"

plan=$(cli B inventory install)
echo "$plan" | grep -q '"confirmed": false' || fail "install without --yes must not run: $plan"
[ ! -e "$T/launch.args" ] || fail "terminal launched without confirmation"
echo "$plan" | grep -q 'evil' && fail "hostile package name reached the plan"

cli B inventory install --yes --only=packages | grep -q '"launched": true' || fail "confirmed install did not launch"
script=$(cat "$T/launch.args")
echo "$script" | grep -q "'omarchy-pkg-add' 'neovim'" && echo "$script" | grep -q "'omarchy-pkg-add' 'ripgrep'" || fail "script missing the per-package commands: $script"
echo "$script" | grep -q 'omarchy-webapp-install' && fail "--only=packages should not include the webapp"
echo "ok - inventory crossed devices; diff excludes hardware/hostile names; install needs --yes and only runs validated argv"
