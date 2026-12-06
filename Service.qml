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

  function startDaemon() {
    if (root.started || root.pluginDir === "") return
    daemon.command = ["/bin/sh", root.launcher]
    root.started = true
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
      root.exitDelay = exitCode === 0 ? 10000 : 4000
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
