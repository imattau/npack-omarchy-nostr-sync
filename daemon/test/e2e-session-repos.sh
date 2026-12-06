#!/usr/bin/env bash
# Hermetic: two daemons, separate HOMEs, fake hyprctl. "laptop" has a repo with
# an unpushed commit + staged + unstaged + untracked work open in a terminal;
# "desktop" has a clean clone. Resuming on desktop must rebuild that state.
set -uo pipefail
repo=$(cd "$(dirname "$0")/../.." && pwd)
T=$(mktemp -d); mkdir -p "$T/bin" "$T/Ahome/Work" "$T/Bhome/Work"
for b in git; do ln -s "$(command -v $b)" "$T/bin/$b"; done
g() { git -c user.email=t@t -c user.name=t "$@"; }

# repos: bare origin, laptop's working copy with local work, desktop's clean clone
g init -q --bare "$T/origin.git"
g clone -q "$T/origin.git" "$T/Ahome/Work/proj" 2>/dev/null
( cd "$T/Ahome/Work/proj" && echo one > a.txt && echo bee > b.txt && g add -A && g commit -qm init && g push -q origin HEAD )
g clone -q "$T/origin.git" "$T/Bhome/Work/proj" 2>/dev/null
( cd "$T/Ahome/Work/proj" \
  && echo "unpushed" >> a.txt && g commit -qam "unpushed work" \
  && echo "staged" >> b.txt && g add b.txt \
  && echo "unstaged" >> a.txt && echo "new" > c.txt )

# a "terminal": sh (window pid) -> bash (shell) with cwd in the repo
( cd "$T/Ahome/Work/proj" && exec sh -c 'bash -c "sleep 120; :"; :' ) & WIN=$!
sleep 0.5
cat > "$T/bin/hyprctl" <<SH
#!/bin/sh
case "\$1" in
  clients) echo '[{"pid":$WIN,"class":"fake-term","title":"t","mapped":true,"workspace":{"name":"1"}}]';;
  *) echo '{"name":"1"}';;
esac
SH
chmod +x "$T/bin/hyprctl"

cat > "$T/mk.mjs" <<JS
import { defaultConfig, newIdentity } from "$repo/daemon/state.mjs";
import fs from "node:fs"; import path from "node:path";
const [,, home, mode, device, port, shareFrom] = process.argv;
let c = defaultConfig();
if (shareFrom) { const a = JSON.parse(fs.readFileSync(shareFrom)); const m = newIdentity("m"); c = { ...a, machine: { nsec: m.nsec, pubkey: m.pubkey } }; }
c.relay.mode = mode; c.relay.port = Number(port); c.deviceName = device; if (process.env.STANDARD) c.relay.standardFrames = true;
if (mode === "join") c.relay.url = \`ws://127.0.0.1:\${port}\`;
const file = path.join(home, ".config", "omarchy", "nostr-sync", "config.json");
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(c), { mode: 0o600 });
JS
PORT=${PORT:-7792}
node "$T/mk.mjs" "$T/Ahome" host laptop $PORT && node "$T/mk.mjs" "$T/Bhome" join desktop $PORT "$T/Ahome/.config/omarchy/nostr-sync/config.json" || exit 1
run() { local d=$1; shift; env -i HOME="$T/${d}home" PATH="$T/bin:/usr/bin" OMARCHY_SYNC_SOCKET="$T/$d.sock" OMARCHY_SYNC_NO_WATCHDOG=1 \
  OMARCHY_SYNC_NO_LAUNCH=1 OMARCHY_SYNC_NO_WATCHERS=1 ${NOTIFY_ENV:-OMARCHY_SYNC_NO_NOTIFY=1} OMARCHY_SYNC_AVAHI_PID="$T/$d.pid" XDG_RUNTIME_DIR="$T" "$@"; }
cli() { local d=$1; shift; run "$d" node "$repo/bin/omarchy-nostr-sync.mjs" "$@"; }
stop() { for d in A B; do run $d node "$repo/daemon/sync-daemon.mjs" --stop; done; for c in $(pgrep -P $WIN); do pkill -P $c; done; pkill -P $WIN 2>/dev/null; kill $WIN 2>/dev/null; rm -rf "$T"; }
trap stop EXIT
fail() { echo "FAIL - $*"; exit 1; }
(run A node "$repo/daemon/sync-daemon.mjs" >"$T/A.log" 2>&1 &); sleep 2
(run B node "$repo/daemon/sync-daemon.mjs" >"$T/B.log" 2>&1 &); sleep 4

if [ "${NOTIFY:-off}" = auto ]; then
  # Fake notify-send: records the call and "clicks" Continue.
  printf '#!/bin/sh\necho "$@" >> "%s/notify.log"\necho continue\n' "$T" > "$T/bin/notify-send"; chmod +x "$T/bin/notify-send"
fi
out=$(cli A session push "e2e")
echo "$out" | grep -q '"handoffId"' || fail "push did not attach a repo handoff: $out"
sleep 4
cli B session list | grep -q '"device": "laptop"' || fail "session did not reach desktop"

if [ "${NOTIFY:-off}" = auto ]; then
  for i in 1 2 3 4 5 6; do grep -q . "$T/notify.log" 2>/dev/null && break; sleep 1; done
  grep -q "Continue from laptop?" "$T/notify.log" || fail "no Continue notification on desktop"
  sleep 2
  [ "$(git -C "$T/Bhome/Work/proj" rev-parse HEAD)" = "$(git -C "$T/Ahome/Work/proj" rev-parse HEAD)" ] || fail "clicking Continue did not rebuild the repo"
  [ "$(cat "$T/Bhome/Work/proj/c.txt")" = new ] || fail "untracked file missing after Continue"
  echo "ok - notification arrived, Continue rebuilt the repo with no manual resume"
  exit 0
fi
dry=$(cli B session resume --dry-run)
echo "$dry" | grep -q '"would-apply"' || fail "dry run should plan to apply the repo: $dry"
[ -z "$(git -C "$T/Bhome/Work/proj" status --porcelain)" ] || fail "dry run modified the repo"

real=$(cli B session resume)
echo "$real" | grep -q '"status": "applied"' || fail "repo not applied: $real"
cd "$T/Bhome/Work/proj"
[ "$(git rev-parse HEAD)" = "$(git -C "$T/Ahome/Work/proj" rev-parse HEAD)" ] || fail "unpushed commit not fast-forwarded"
[ "$(git diff --cached --name-only)" = "b.txt" ] || fail "staged change not restored as staged"
[ "$(git diff --name-only)" = "a.txt" ] || fail "unstaged change not restored as unstaged"
[ "$(cat c.txt)" = "new" ] || fail "untracked file missing"
# a second resume must now leave the (dirty) checkout alone
again=$(cli B session resume)
echo "$again" | grep -q 'local changes' || fail "second resume should refuse a dirty checkout: $again"
echo "ok - unpushed commit, staged, unstaged and untracked state rebuilt on desktop"
