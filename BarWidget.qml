import QtQuick
import Quickshell
import Quickshell.Io
import qs.Commons
import qs.Commons as Commons
import qs.Ui

// Bar entry and control-socket client for the sync daemon. All networking is
// in the daemon; this widget draws state and sends small JSON commands over a
// per-user Unix socket.
BarWidget {
  id: root
  moduleName: "lostcause.nostr-sync"

  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  property var status: ({})
  property bool daemonUp: false
  property string actionError: ""
  property var inviteInfo: null
  property var publishInfo: null
  property bool popupOpen: false
  property int sequence: 0
  property double lastMessageAt: 0

  readonly property var relay: status && status.relay ? status.relay : ({})
  readonly property var sync: status && status.sync ? status.sync : ({})
  readonly property int identityCount: status && status.identities ? status.identities.length : 0
  readonly property string relayMode: relay.mode || ""
  readonly property string networkMode: relay.networkMode || "home"
  readonly property bool hasError: !!(relay.error || sync.lastError || actionError)
  readonly property bool relayUp: relay.connected === true
  readonly property bool synced: sync.synced === true
  readonly property string socketPath: (Quickshell.env("XDG_RUNTIME_DIR") || "/tmp") + "/omarchy-nostr-sync.sock"

  Translations { id: strings; directory: Qt.resolvedUrl("i18n") }

  function command(name, extra) {
    if (!control.connected) return 0
    var payload = { id: ++root.sequence, cmd: String(name) }
    if (extra) for (var key in extra) if (key !== "cmd") payload[key] = extra[key]
    control.write(JSON.stringify(payload) + "\n")
    control.flush()
    return payload.id
  }

  function handleLine(line) {
    if (!line) return
    var message
    try {
      message = JSON.parse(line)
    } catch (error) {
      return
    }
    if (!message || typeof message !== "object") return
    root.lastMessageAt = Date.now()

    if (message.event === "hello") {
      root.daemonUp = true
      return
    }
    if (message.event === "status") {
      root.daemonUp = true
      if (message.data && typeof message.data === "object") root.status = message.data
      return
    }

    if (message.ok === false) {
      root.actionError = String(message.error || "")
      return
    }

    root.actionError = ""
    if (message.nsec && message.npub) root.inviteInfo = message
    if (message.data && typeof message.data === "object" && message.data.eventId) root.publishInfo = message.data
    if (message.data && typeof message.data === "object" && message.data.identities) root.status = message.data
  }

  function copyText(text) {
    if (!text) return
    Quickshell.execDetached(["wl-copy", String(text)])
  }

  function close() { root.popupOpen = false }
  function openPanel() {
    if (popupLoader.item) popupLoader.item.back()
    root.popupOpen = true
    root.command("status")
  }
  function togglePanel() {
    if (root.popupOpen) root.close()
    else root.openPanel()
  }

  readonly property bool opened: root.popupOpen

  function syncNow() {
    root.command("sync.now")
  }

  WidgetButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    text: root.hasError ? "󰀦" : "󰓦"
    active: root.hasError
    dimmed: !root.hasError && (!root.daemonUp || root.relayMode === "off")
    tooltipText: !root.daemonUp
      ? strings.t("tooltip.offline")
      : root.hasError
        ? strings.t("tooltip.error")
        : root.relayMode === "off"
          ? strings.t("tooltip.paused")
          : (root.synced
              ? strings.tn("tooltip.synced", root.identityCount).arg(Commons.I18n.formatNumber(root.identityCount))
              : strings.t("tooltip.connecting")) + (root.networkMode === "remote" ? " · Remote" : " · Home")
    onPressed: function(mouseButton) {
      if (mouseButton === Qt.RightButton) root.syncNow()
      else root.togglePanel()
    }
  }

  Loader {
    id: popupLoader
    active: true
    source: Qt.resolvedUrl("SyncPopup.qml")
    visible: false
    asynchronous: false
    onLoaded: {
      var popup = popupLoader.item
      if (!popup) return
      popup.anchorItem = button
      popup.bar = root.bar
      popup.status = Qt.binding(function() { return root.status })
      popup.actionError = Qt.binding(function() { return root.actionError })
      popup.inviteInfo = Qt.binding(function() { return root.inviteInfo })
      popup.publishInfo = Qt.binding(function() { return root.publishInfo })
      popup.open = Qt.binding(function() { return root.popupOpen })
      // The bar is injected after the loader's first pass on some monitors.
      Qt.callLater(function() {
        var late = popupLoader.item
        if (!late) return
        late.anchorItem = button
        late.bar = root.bar
      })
    }
  }

  Connections {
    target: popupLoader.item
    ignoreUnknownSignals: true
    function onSend(payload) {
      if (payload && payload.cmd) root.command(payload.cmd, payload)
    }
    function onCopy(text) {
      root.copyText(text)
    }
    function onClosed() {
      root.close()
    }
    function onReopen() {
      root.popupOpen = true
    }
  }

  Socket {
    id: control
    path: root.socketPath
    parser: SplitParser {
      onRead: function(line) { root.handleLine(line) }
    }
    onConnectionStateChanged: {
      root.daemonUp = connected
      if (connected) {
        root.lastMessageAt = Date.now()
        root.command("status")
      } else {
        root.status = ({})
      }
    }
  }

  // A Socket that lost its server can keep reporting `connected` true, or
  // ignore a plain `connected = true` after a failed attempt. Toggle both
  // ways so a daemon restart (for example after a plugin save) heals without
  // a shell restart.
  function reconnect() {
    control.connected = false
    Qt.callLater(function() {
      control.path = root.socketPath
      control.connected = true
    })
  }

  Timer {
    id: retry
    interval: 4000
    repeat: true
    running: !control.connected
    onTriggered: root.reconnect()
  }

  Timer {
    id: heartbeat
    interval: 15000
    repeat: true
    running: control.connected
    onTriggered: {
      if (Date.now() - root.lastMessageAt > 45000) {
        root.reconnect()
        return
      }
      root.command("status")
    }
  }

  ShellIpc {
    target: "lostcause.nostr-sync"

    function open(): void { root.openPanel() }
    function close(): void { root.close() }
    function show(): void { root.openPanel() }
    function hide(): void { root.close() }
    function toggle(): void { root.togglePanel() }
    function syncNow(): void { root.syncNow() }
    function invite(): void {
      root.openPanel()
      if (popupLoader.item) popupLoader.item.openView("invite")
    }
    function addIdentity(): void {
      root.openPanel()
      if (popupLoader.item) popupLoader.item.openView("add")
    }
    function importIdentity(): void {
      root.addIdentity()
    }
    function join(): void {
      root.openPanel()
      if (popupLoader.item) popupLoader.item.openView("join")
    }
    function rename(): void {
      root.openPanel()
      if (!popupLoader.item) return
      var list = root.status && root.status.identities ? root.status.identities : []
      for (var i = 0; i < list.length; i++) {
        if (list[i].isDefault === true) {
          popupLoader.item.openRename(list[i])
          return
        }
      }
    }
    function status(): void { console.log(JSON.stringify(root.status)) }
  }

  Component.onCompleted: root.reconnect()
  Component.onDestruction: control.connected = false
}
