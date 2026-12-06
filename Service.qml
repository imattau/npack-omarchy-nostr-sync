import QtQuick
import Quickshell
import Quickshell.Io

// Supervises the per-session sync daemon. The daemon owns the relay, the
// control socket, and all networking; this service only keeps it alive and
// makes sure it dies with the shell.
Item {
  id: root
  visible: false

  property var manifest: null
  property var shell: null

  readonly property string pluginDir: manifest && manifest.__sourceDir ? String(manifest.__sourceDir) : ""
  readonly property string launcher: pluginDir + "/daemon/run.sh"

  // A daemon exits 0 when another instance already owns the control socket
  // (for example during a plugin reload); wait before trying again.
  property int exitDelay: 4000
  property bool started: false
  // Consecutive short-lived crashes. A run that survives 30s resets it, so a
  // broken or half-installed plugin backs off to one retry per 5 minutes
  // instead of respawning (and logging a stack trace) every 4 seconds.
  property int failures: 0
  property double startedAtMs: 0

  function startDaemon() {
    if (root.started || root.pluginDir === "") return
    daemon.command = ["/bin/sh", root.launcher]
    root.started = true
    root.startedAtMs = Date.now()
    daemon.running = true
  }

  onPluginDirChanged: Qt.callLater(root.startDaemon)

  Process {
    id: daemon
    running: false

    stdout: SplitParser {
      onRead: function(line) { if (line.trim() !== "") console.log("nostr-sync:", line) }
    }
    stderr: SplitParser {
      onRead: function(line) { if (line.trim() !== "") console.warn("nostr-sync:", line) }
    }

    onExited: function(exitCode, exitStatus) {
      root.started = false
      if (exitCode === 0) {
        root.exitDelay = 10000
      } else {
        root.failures = (Date.now() - root.startedAtMs > 30000) ? 1 : root.failures + 1
        root.exitDelay = Math.min(300000, 4000 * Math.pow(2, Math.min(root.failures - 1, 6)))
      }
      restartTimer.restart()
      if (exitCode !== 0) console.warn("nostr-sync: daemon exited with", exitCode)
    }
  }

  Timer {
    id: restartTimer
    interval: root.exitDelay
    repeat: false
    onTriggered: root.startDaemon()
  }

  Component.onCompleted: Qt.callLater(root.startDaemon)

  Component.onDestruction: {
    restartTimer.stop()
    root.started = false
    daemon.running = false
  }
}
