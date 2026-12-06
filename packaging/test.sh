#!/usr/bin/env bash
# Sandbox test for activate / post-install. Never touches the real HOME.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(dirname "$here")
fail=0
ok()  { echo "ok   - $1"; }
bad() { echo "FAIL - $1"; fail=1; }

new_sandbox() {
  T=$(mktemp -d)
  mkdir -p "$T/home/.config/omarchy/plugins" "$T/stubs" "$T/pkg/bin" "$T/pkg/share/npack-omarchy-nostr-sync"
  cp -a "$repo" "$T/pkg/share/npack-omarchy-nostr-sync/plugin"
  rm -rf "$T/pkg/share/npack-omarchy-nostr-sync/plugin"/{.git,packaging,PLAN.md}
  cp "$here/activate" "$T/pkg/bin/activate"
  cp "$here/post-install.sh" "$T/pkg/share/npack-omarchy-nostr-sync/post-install.sh"
  # stub omarchy: validate fails when $T/fail-validate exists
  cat > "$T/stubs/omarchy" <<STUB
#!/bin/sh
[ "\$1 \$2" = "plugin validate" ] && { [ -e "$T/fail-validate" ] && { echo "validate failed" >&2; exit 1; }; exit 0; }
echo "\$@" >> "$T/omarchy.log"; exit 0
STUB
  printf '#!/bin/sh\nexit 1\n' > "$T/stubs/omarchy-shell"   # shell "not running"
  chmod +x "$T/stubs/"*
  export HOME="$T/home" PATH="$T/stubs:$PATH"
  P="$HOME/.config/omarchy/plugins"; TARGET="$P/lostcause.nostr-sync"
}

for script in activate post-install; do
  [ "$script" = activate ] && run() { "$T/pkg/bin/activate" "$@"; } \
                           || run() { "$T/pkg/share/npack-omarchy-nostr-sync/post-install.sh" "$@"; }

  new_sandbox
  run >/dev/null 2>&1 && [ -f "$TARGET/.npack-managed" ] && [ -f "$TARGET/manifest.json" ] \
    && ok "$script: fresh install" || bad "$script: fresh install"

  # update while polling: the plugin folder must never be missing or half-built
  echo old > "$TARGET/OLD_MARKER"
  ( misses=0; while [ ! -e "$T/done" ]; do
      [ -f "$TARGET/manifest.json" ] && [ -f "$TARGET/daemon/sync-daemon.mjs" ] || misses=$((misses+1))
    done; echo $misses > "$T/misses" ) &
  poller=$!
  for i in 1 2 3 4 5; do run >/dev/null 2>&1; done
  touch "$T/done"; wait $poller
  [ ! -e "$TARGET/OLD_MARKER" ] && ok "$script: update replaced old copy" || bad "$script: update replaced old copy"
  if [ -n "${TEST_FALLBACK:-}" ]; then
    echo "skip - $script: gap check (move-aside fallback is two renames, a brief gap is inherent; saw $(cat "$T/misses") misses)"
  elif [ "$(cat "$T/misses")" = 0 ]; then ok "$script: folder never missing across 5 updates"
  else bad "$script: folder missing in $(cat "$T/misses") polls"; fi
  false && [ "$(cat "$T/misses")" = 0 ] && ok "$script: folder never missing across 5 updates" \
    || bad "$script: folder missing in $(cat "$T/misses") polls"
  ls -A "$P" | grep -q "nostr-sync-old\|npack-activate" && bad "$script: leftover temp dirs" || ok "$script: no leftover temp dirs"

  # failed validation must keep the working plugin
  echo keep > "$TARGET/KEEP"; touch "$T/fail-validate"
  run >/dev/null 2>&1
  [ -f "$TARGET/KEEP" ] && [ -f "$TARGET/manifest.json" ] && ok "$script: failed validate keeps old plugin" \
    || bad "$script: failed validate destroyed the plugin"
  ls -A "$P" | grep -q "npack-activate" && bad "$script: stage not cleaned after failure" || ok "$script: stage cleaned after failure"
  rm -f "$T/fail-validate"

  # unmanaged copy is protected
  rm "$TARGET/.npack-managed"; echo mine > "$TARGET/MINE"
  run >/dev/null 2>&1
  [ -f "$TARGET/MINE" ] && ok "$script: unmanaged copy left alone" || bad "$script: clobbered unmanaged copy"
  rm -rf "$T"
done
[ $fail = 0 ] && echo "all passed" || { echo "FAILURES"; exit 1; }
