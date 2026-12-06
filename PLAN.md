# Nostr Sync: seamless machine-swapping plan

Baseline: v0.7.2 (imported unchanged in the first commit of this repo).
Dev copy lives here because `~/.config/omarchy/plugins/lostcause.nostr-sync` is
npack-managed and is wiped on update.

## Where we are

Already syncs: identity vault, look & feel, agent identities, AI/MCP configs,
a 6-file dotfile allowlist, clipboard/file/screenshot drops, git WIP handoff,
snapshots, key/value store, Blossom blobs. Transport is a LAN-only Nostr relay.

Sync today means "keep settings equal". Swapping machines also needs:
1. pick up where I left off,
2. a new machine that matches the old one,
3. reachability away from the LAN.

## Gaps (ranked)

1. No session continuity. Handoff is manual and git-only; `git diff HEAD` has no
   `--binary`, no base-HEAD check, no unpushed commits, no workspace state.
2. No software parity (pacman, AUR, webapps, themes, fonts).
3. LAN-only; host must be up; no outbox queue. Daemon restart churn in the log.
4. Dotfiles: hardcoded allowlist, no per-host sections, no diff or merge.
5. Last-write-wins on device clocks; no visible conflicts; no one-click undo.
6. Pairing by pasting an nsec; shared key unlocks every identity; revoking a
   device means rotating the group; NIP-42 not implemented.
7. `engine.mjs` (~2k lines) and `SyncPopup.qml` (~104 KB) need splitting.

## Phase 0: Hardening

- [x] Handoff: `git diff --binary HEAD`, `--3way` fallback, base-HEAD mismatch
      reported, tests in `daemon/test/handoff.test.mjs`. (staged-vs-unstaged still open)
- [ ] Handoff: bundle unpushed commits via `git bundle` (optional field).
- [~] Diagnose daemon restart churn. Finding: restarts come in pairs (start, then
      "shutting down" 1 s later, then start again), consistent with two Service
      instances overlapping on a shell/plugin reload and fighting over the control
      socket. Not yet reproduced; next step is logging pid and ppid at startup.
- [ ] "Applied look from <device>. Undo" notification backed by snapshots.
- [~] Restore `daemon/test/` (started: handoff tests only; crypto/relay/engine tests still missing) (README references it; absent in the shipped copy).
- [ ] Split `SyncPopup.qml` into per-card components.

## Phase 1: "Continue on..." (session handoff)

- New `session:<device>` document: Hyprland workspace/client layout
  (`hyprctl clients -j`), terminal cwds, repos (branch, dirty, unpushed),
  recent Claude Code session ids, ncc-browser tabs if exposed.
- Push manually (bar action + hotkey "Send to <device>") or on lock/suspend.
- Target shows "Continue from <device>?". Accept: apply repo state, open
  terminals in the right cwds, offer `claude --resume`.
- Repos are discovered from terminal cwds; no per-repo configuration.

## Phase 2: Machine parity

- Manifests for `pacman -Qqe`, foreign packages, webapps, custom themes, fonts.
- Panel shows "Missing here: N" with a reviewable list and an Install button.
  Never installs automatically.
- Machine profiles (laptop/desktop) with per-profile exclusions.
- Manifest-driven dotfiles, diff preview, merge instead of overwrite, per-host
  sections for monitors/input/GPU.

## Phase 3: Reachability and trust

- Multiple relays; LAN preferred, remote relay carries ciphertext as fallback.
- Local outbox queue; presence over remote relays.
- Per-device wrapped group key (NIP-44 to device pubkey); single-device revoke.
- NIP-42 relay auth.
- Short pairing code approved on the host instead of pasting an nsec.
- Hybrid logical clocks instead of device-clock LWW; conflicts shown in panel.

Do this before relying on the plugin off-LAN.

## Phase 4: Polish

- Activity feed (what changed, from where, Undo).
- Opt-in live clipboard sync.
- Omarchy menu entry.
- "Welcome back" / "parked" notifications tied to lock and unlock.

## Open questions

1. Home LAN only, or remote too? (decides when Phase 3 lands)
2. Is session resume or fresh-machine parity the bigger pain?
3. Comfortable with a VPS/public relay carrying ciphertext?
