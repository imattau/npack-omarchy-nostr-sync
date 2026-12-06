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
- [x] Handoff: unpushed commits via `git bundle` (fast-forward, or kept on `refs/nostr-sync/handoff-*` when diverged); staged vs unstaged restored.
- [x] Diagnose daemon restart churn. Root cause: not the daemon. The shell
      watches the plugin folder ("Local plugin changed" x~30 per replacement) and
      recreates Service.qml, which kills and restarts the daemon. An npack
      install/activation rewrites the folder (the activate script does
      `rm -rf` then `mv`), producing shutdown/start pairs. A separate 55-minute
      window (10:40-11:35) crash-looped 810 times on a missing `blossom.mjs`
      (partial install). Not host-election flapping: a yield never logs
      "shutting down".
- [x] Service.qml: exponential backoff (4s up to 5 min, reset after a 30s run)
      instead of a fixed 4s retry loop.
- [x] Reap orphaned `avahi-publish-service` (pidfile + cmdline check). Found one
      still advertising a dead relay under an old identity, parented to systemd.
- [x] npack activate / post-install: atomic swap (`mv --exchange -T`, falling back
      to move-aside with rollback) and build+validate the replacement *before*
      touching the live copy (previously a failed copy/validate after `rm -rf`
      left no plugin). Sources and sandbox tests in `packaging/` (`./test.sh`).
      The npack package must ship these for the fix to survive `npack update`.
- [x] A starting daemon now waits up to 4 s for a shutting-down predecessor instead of exiting 0 (which cost a 10 s retry). The Service still restarts the daemon on reload; avoiding the restart entirely was judged not worth detaching the daemon from the shell.
- [x] "Applied <look|ai-config|dotfile> from <device>. Undo" notification backed by snapshots (look only when it actually changed). Test sandbox escaped once and overwrote the real ~/.config/starship.toml; restored from Omarchy's stock file, test now refuses to run outside its sandbox.
- [x] Restore `daemon/test/`: crypto (BIP-340 vector 0, NIP-19 vectors, NIP-44 round trip/tamper), relay (store, forged event, replaceable, live), handoff, session, undo, autopush, plus e2e scripts. Found: relay sends EVENT frames in non-NIP-01 order (event before subId); fixed behind `relay.standardFrames` (opt-in, engine client now reads both) so a mixed-version fleet keeps syncing.
- [x] Split `SyncPopup.qml` (2621 -> 1205 lines) into 5 tab and 5 subview files; loads with no binding errors under `omarchy agent look plugin` (clicks and visuals not verified).

## Phase 1: "Continue on..." (session handoff)

Built (`daemon/session.mjs`, `omarchy-nostr-sync session ...`):
- [x] Capture: Hyprland windows + workspaces, per-window process tree from /proc
      (works for any terminal, including `org.omarchy.agent`), watched programs
      (claude, nvim, ...) and shell cwds, newest Claude Code session id per
      directory, git repo state (branch, HEAD, dirty files, unpushed, remote with
      credentials stripped). No argv, no file contents.
- [x] Publish as `session:<device>` (NIP-44 encrypted, one doc per device,
      replaced on each push, republished on reconnect). `sync.session` flag.
- [x] `session push|list|show|resume [device] [--dry-run]`; resume plans
      terminals with `omarchy-launch-terminal --dir=... -- claude --resume <id>`
      placed on the original workspace; skips missing dirs and non-terminals.
- [x] Tests: `daemon/test/session.test.mjs` (fake /proc, real git) and
      `daemon/test/e2e-session.sh` (two real daemons on localhost).

Not built yet:
- [x] Repo state transfer on resume: session push attaches a handoff per dirty/unpushed repo; resume applies it before launching, only to a clean checkout. e2e: `test/e2e-session-repos.sh`.
- [x] Automatic by default (0.8.3): publish on start and whenever the session changed (every 2 min, no repo uploads); lock/suspend pushes also upload dirty repos. e2e: `test/e2e-session-auto.sh`. Auto-push on lock/suspend (`session auto on|off`), "Continue from <device>?" notification with a Continue button (fresh sessions only), "Welcome back" on unlock. Hotkey/menu: see Phase 4.
- [x] Sessions tab: list, Send my session, Continue, auto-push and notify toggles (loads clean; not visually verified).
- [~] Real two-desktop session crossing verified (2026-12-06): the other desktop's session arrived and `session resume --dry-run` planned it. Its only window was `org.omarchy.agent` with no shell or watched program found, so the plan had no actions; a real resume (opening terminals) has still not been exercised. Open question: why the capture found no processes inside the agent window.
- [x] Decision: transcripts are NOT synced (large, private). Resume uses `--resume <id>` only if the transcript exists here, otherwise starts a fresh `claude` in the same directory.
- [x] Window floating/size captured (informational; not re-applied).
- [ ] ncc-browser tabs: not built.

## Phase 1b: git transport for repo state (ngit / NIP-34) — folder sync

Built (0.10.0). `daemon/folders.mjs`, `daemon/foldersync.mjs`, `daemon/grasp.mjs`,
`FoldersTab.qml`. The Synced Folders tab selects folders; each folder is a git
work tree whose WIP snapshots go to `refs/heads/nostr-sync/<device>` on a local
GRASP server and whose peers are merged back when the work tree is clean.
- [x] Folder list synced as encrypted `folder:<id>` documents; two-way, push or
      pull per folder; auto sync; excludes; per-desktop opt-in; conflicts with
      Keep mine / Use theirs / Try again.
- [x] Local GRASP-01 core on the relay port (with NIP-98 access): NIP-11,
      git smart HTTP via `git http-backend`, repository creation from folder
      documents or signed announcements, HEAD from repository state. No extra
      port/firewall rule.
- [x] NIP-34 announcement (30617) and state (30618) events published to the LAN
      relay; the git server is private to paired desktops.
- [x] Tests: `test/folders.test.mjs`, `test/foldersync.test.mjs` (real GRASP,
      push/fetch/auth, conflict abort and resolution), `test/e2e-folders.sh`
      (two real daemons).
- [ ] Public/extra GRASP servers are not wired up; the local server is the only
      one. Announcements stay on the LAN relay.
- [ ] Real two-desktop hardware run not done; tests use two configs on one host.
- Constraints kept: git data is NIP-98 authenticated but not NIP-44 encrypted;
      it is plain HTTP on the LAN. Paths are home-relative and identical on every
      desktop. The first snapshot of a non-git folder is committed to its branch.

## Phase 2: Machine parity

- [x] Inventory (`inventory.mjs`): user-chosen packages (Omarchy's stock set via
      `omarchy-pkg-defaults` subtracted), AUR, webapps, custom themes. Published as
      `inventory:<device>`; `inventory push|list|diff|install`. Hardware/boot
      packages (ucode, linux*, nvidia*, mesa*, tlp*, ...) excluded by default.
      Everything reaching a command line is validated; install is argv-only, needs
      `--yes` (or the panel button), and the terminal shows the plan and asks y/N.
      Fonts are covered by the package list and look sync.
- [x] Profiles: tags + per-machine exclusions (`profile tag|exclude|system`).
- [x] Parity & Conflicts tab (counts per desktop, Review & install, conflict buttons).
- [x] Verified across two real desktops (2026-12-06): the second desktop's inventory (58 packages) reached this one and `inventory diff` listed the 8 it lacks; `inventory install` without `--yes` only showed the plan. Real installs were never run. Both desktops share the device name `omarchy`, which exposed (and led to fixing) a name-collision bug.
- Git-backed config history: a local git repo of synced config (not secrets)
  replaces the 5-snapshot limit; gives unlimited undo, diffs, and the merge
  base for three-way merge after offline divergence. Optional ngit mirror only
  for non-secret parts.
- [x] Dotfile apply is plan-driven (`dotmerge.mjs`): fast-forward / skip /
      three-way merge via `git merge-file` / conflict (local file kept, conflict
      recorded). Host sections (`# sync:host laptop` ... `# sync:end`) stay local.
      Config history in a private git repo (`history.mjs`); `dotfiles diff|history|
      conflicts|resolve`. Extra user-defined targets with a secrets deny-list.
- [x] Optional AI conflict help (`aiconflict.mjs`, `dotfiles ai off|ask|auto`):
      uses Omarchy's default agent (claude/codex/opencode headless, tools off or
      read-only, empty temp dir, prompt on stdin). Off by default (it sends the
      file to the provider). Refuses files that look like secrets, validates the
      answer (no markers, host sections intact), snapshots before applying so
      Undo works. Verified once against the real `claude` with a dummy conflict.
- Manifest-driven dotfiles, diff preview, merge instead of overwrite, per-host
  sections for monitors/input/GPU.

## Phase 3: Reachability and trust

- [x] Extra relays (`relay mirror add|remove <wss://…>`, max 5, `mirror.mjs`): same ciphertext published to every relay and subscribed from each; LAN stays primary. Persistent outbox (`outbox.mjs`, newest event per document per relay) drains on reconnect. Tested against a real relay that starts late (unit level); not tested through two full daemons or over the internet.
- [x] Pairing by npub (`pairing.mjs`): the new desktop shows its machine npub; `pair add <npub>` on the host publishes the group key wrapped (NIP-44) to it, signed by the host; `pair join <ws-url> <host-npub>` accepts only a wrap from that host. Paired desktops authenticate to the relay with their own machine key; `pair enforce on` closes the relay to the shared group key, and `pair revoke <npub>` removes a device's relay access. Two-daemon e2e: `test/e2e-pairing.sh`. LIMITS: the group key is still shared, so a revoked desktop keeps what it already holds and can read ciphertext from any other relay; `pair rotate` (after `revoke`) moves the group to a new identity wrapped only to still-paired desktops; paired desktops follow automatically, a revoked one stays on the old key and is locked out of the relay (e2e: `test/e2e-rotate.sh`). Rotation does not un-read what the revoked desktop already copied. The e2e restarts both daemons after enforce+revoke and confirms the revoked desktop is refused by the relay. Existing desktops must re-pair before you turn enforcement on.
- [x] NIP-42 relay auth, opt-in (`relay.requireAuth: true` in config.json on the host; no CLI toggle, needs a daemon restart). Clients prove they hold a group identity key; relay refuses EVENT/REQ until then. Off by default because older desktops cannot answer the challenge. Tested at relay level and in a two-daemon e2e with AUTH=1. Anyone with the group key still passes: this is not per-device.
- [x] Hybrid logical clocks (`hlc.mjs`) for store writes: a write after seeing a remote one always orders after it, and a peer >24 h ahead is ignored. Writes carry the version they replaced, so concurrent edits are detected, both values kept (`store conflicts|resolve`), newer wins meanwhile; shown in the Parity & Conflicts tab. Old clients (no parent) fall back to plain LWW. Limit: a machine with a wrong clock can still win a *concurrent* edit; the conflict is recorded so nothing is lost.

Do this before relying on the plugin off-LAN.

## Phase 4: Polish

- [x] Activity feed: `activity` / `activity undo [n]` (last 50 applied changes with snapshot-backed undo). CLI only, no panel view.
- Opt-in live clipboard sync.
- [x] Hotkey documented in README (not auto-installed). No Omarchy menu entry.
- [x] Opt-in live clipboard sync (`clipboard.mjs`, `clipboard send|receive on|off`, panel switches). Off by default, separate send/receive. Text only, <=4 KB; refuses secret patterns, password-looking tokens, private keys and password-manager copies; received clips must be <30 s old. Heuristic, not a guarantee: a password it does not recognise would still be sent while sending is on. e2e: `test/e2e-clipboard.sh` (fake wl-paste/wl-copy).
- "Welcome back" / "parked" notifications tied to lock and unlock.

## Open questions

1. Home LAN only, or remote too? (decides when Phase 3 lands)
2. Is session resume or fresh-machine parity the bigger pain?
3. Comfortable with a VPS/public relay carrying ciphertext?

## Final status (2026-12-06)

Built and tested: everything above marked [x]. Panel: Sessions tab, "Parity, Pairing & Conflicts" tab (parity, conflicts, store conflicts, pairing with add/revoke/rotate, clipboard switches).

Deliberately not built:
- Omarchy menu entry (a documented hotkey instead; the plugin does not edit bindings).
- ncc-browser tab transfer (needs a tab API this plugin does not have).
- Public/extra GRASP servers for Synced Folders (the local GRASP is the only git
  server; announcements stay on the LAN relay).

Known limits: QML click handlers and visuals were never exercised by a person; real resume and real installs were never run on hardware; the cross-desktop flows were tested with fake desktops on one machine, not across two real ones; npack must ship `packaging/` for atomic activation to survive `npack update`.
