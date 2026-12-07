import QtQuick
import QtQuick.Controls as Controls
import Quickshell
import Quickshell.Io
import qs.Commons
import qs.Commons as Commons
import qs.Ui

Rectangle {
  property var root: null
  property string publicRelayDraft: ""
  readonly property bool isRemoteMode: (root && root.relay && root.relay.networkMode || "home") === "remote"
  readonly property var natInfo: root && root.relay && root.relay.nat ? root.relay.nat : ({})
  readonly property var publicRelayStatus: root && root.relay && root.relay.publicRelayStatus ? root.relay.publicRelayStatus : []
  function friendlyNatMethod(method) {
    var m = String(method || "none")
    if (m === "upnp") return "Router UPnP"
    if (m === "nat-pmp") return "Router NAT-PMP"
    if (m === "upnp+stun") return "Router UPnP + STUN"
    if (m === "nat-pmp+stun") return "Router NAT-PMP + STUN"
    if (m === "upnp+http-ip") return "Router UPnP + IP Lookup"
    if (m === "nat-pmp+http-ip") return "Router NAT-PMP + IP Lookup"
    if (m === "stun") return "STUN (no port map)"
    if (m === "http-ip") return "IP Lookup (no port map)"
    if (m === "manual") return "Manual Endpoint"
    if (m === "relay-only") return "Public Relays Only"
    return m
  }
  width: parent.width
  height: meshCol.implicitHeight + Style.space(28)
  radius: Style.space(12)
  color: root.bgCard
  border.width: 1
  border.color: root.borderSubtle

  Column {
    id: meshCol
    anchors.fill: parent
    anchors.margins: Style.space(14)
    spacing: Style.space(12)

    PlainText {
      text: "Location Profile (Laptops & Remote Sync)"
      color: root.fg
      font.family: Style.font.family
      font.pixelSize: Style.font.subtitle
      font.bold: true
    }

    Row {
      spacing: Style.space(8)
      Button {
        text: "Home (LAN + UPnP)"
        bordered: true
        foreground: !isRemoteMode ? root.cyan : root.fg
        onClicked: root.request("relay.set", { networkMode: "home" })
      }
      Button {
        text: "Remote (Public Relays)"
        bordered: true
        foreground: isRemoteMode ? root.violet : root.fg
        onClicked: root.request("relay.set", { networkMode: "remote" })
      }
      Button {
        visible: !isRemoteMode
        text: root.relay.allowRemoteAccess !== false ? "Remote Access: ON" : "Remote Access: OFF"
        bordered: true
        foreground: root.relay.allowRemoteAccess !== false ? root.emerald : root.muted
        onClicked: root.request("relay.set", { allowRemoteAccess: !(root.relay.allowRemoteAccess !== false) })
      }
    }

    PlainText {
      width: parent.width
      text: isRemoteMode
        ? "Remote mode disables LAN hosting and syncs over public Nostr relays using NIP-59 gift-wrapped events."
        : "Home mode uses LAN discovery and optionally maps your port via UPnP/NAT-PMP + external IP lookup for remote laptops."
      color: root.muted
      font.family: Style.font.family
      font.pixelSize: Style.font.caption
      wrapMode: Text.Wrap
    }

    Rectangle {
      visible: !isRemoteMode
      width: parent.width
      height: natRow.implicitHeight + Style.space(16)
      radius: Style.space(8)
      color: root.bgBase
      border.width: 1
      border.color: root.borderSubtle

      Row {
        id: natRow
        anchors.fill: parent
        anchors.margins: Style.space(8)
        spacing: Style.space(8)

        PlainText {
          width: parent.width - Style.space(120)
          text: "External IP: " + (natInfo.externalIp || "not detected")
            + " · " + friendlyNatMethod(natInfo.method)
            + (natInfo.mapped ? " · Port " + natInfo.externalPort + " mapped" : "")
          color: natInfo.externalIp ? root.fg : root.muted
          font.family: Style.font.monospace || Style.font.family
          font.pixelSize: Style.font.caption
          wrapMode: Text.Wrap
          anchors.verticalCenter: parent.verticalCenter
        }

        Button {
          text: "Refresh NAT"
          bordered: true
          onClicked: root.request("relay.nat.refresh")
        }
      }
    }

    PlainText {
      text: "Public Gift-Wrap Relays (NIP-59 + NIP-65)"
      color: root.muted
      font.family: Style.font.family
      font.pixelSize: Style.font.caption
      font.bold: true
    }

    Repeater {
      model: publicRelayStatus
      delegate: Rectangle {
        width: parent.width
        height: Style.space(32)
        radius: Style.space(8)
        color: root.bgBase
        border.width: 1
        border.color: root.borderSubtle

        Row {
          anchors.fill: parent
          anchors.margins: Style.space(6)
          spacing: Style.space(8)

          Rectangle {
            width: Style.space(8)
            height: Style.space(8)
            radius: Style.space(4)
            color: modelData.connected ? root.emerald : root.amber
            anchors.verticalCenter: parent.verticalCenter
          }

          PlainText {
            width: parent.width - Style.space(100)
            text: modelData.url + (modelData.queued ? " (" + modelData.queued + " queued)" : "")
            color: root.fg
            font.family: Style.font.monospace || Style.font.family
            font.pixelSize: Style.font.caption
            anchors.verticalCenter: parent.verticalCenter
          }

          Button {
            text: "Remove"
            bordered: true
            onClicked: root.request("relay.public", { action: "remove", url: modelData.url })
          }
        }
      }
    }

    Row {
      width: parent.width
      spacing: Style.space(8)

      Rectangle {
        width: parent.width - Style.space(90)
        height: Style.space(32)
        radius: Style.space(8)
        color: root.bgBase
        border.width: 1
        border.color: root.borderSubtle

        Controls.TextField {
          anchors.fill: parent
          anchors.margins: Style.space(4)
          text: publicRelayDraft
          placeholderText: "wss://relay.example.com"
          placeholderTextColor: root.faint
          color: root.fg
          font.family: Style.font.monospace || Style.font.family
          font.pixelSize: Style.font.caption
          background: Item {}
          onTextChanged: publicRelayDraft = text
        }
      }

      Button {
        text: "Add Relay"
        bordered: true
        onClicked: {
          if (publicRelayDraft.trim()) {
            root.request("relay.public", { action: "add", url: publicRelayDraft.trim() })
            publicRelayDraft = ""
          }
        }
      }
    }

    PlainText {
      text: "Mesh & Relay Configuration" + (isRemoteMode ? " (Paused in Remote Mode)" : "")
      color: root.fg
      font.family: Style.font.family
      font.pixelSize: Style.font.subtitle
      font.bold: true
    }

    Row {
      spacing: Style.space(8)
      Repeater {
        model: [
          { id: "auto", label: "Auto" },
          { id: "host", label: "Host" },
          { id: "join", label: "Join" },
          { id: "off",  label: "Off" }
        ]
        delegate: Button {
          text: modelData.label
          bordered: true
          foreground: root.relay.mode === modelData.id ? root.cyan : root.fg
          onClicked: root.request("relay.set", { mode: modelData.id })
        }
      }
      Button {
        text: root.relay.autoConnect ? "Auto-Connect: ON" : "Auto-Connect: OFF"
        bordered: true
        foreground: root.relay.autoConnect ? root.emerald : root.muted
        onClicked: root.request("relay.set", { autoConnect: !root.relay.autoConnect })
      }
    }

    Row {
      spacing: Style.space(8)
      Button { text: "Invite Another Desktop"; bordered: true; onClicked: root.openView("invite") }
      Button { text: "Join a Sync Group"; bordered: true; onClicked: root.openView("join") }
      Button { text: "Scan LAN"; bordered: true; onClicked: root.request("relay.discover") }
    }

    PlainText {
      visible: root.discovered.length > 0
      text: "Discovered LAN Relays"
      color: root.muted
      font.family: Style.font.family
      font.pixelSize: Style.font.caption
      font.bold: true
    }

    Repeater {
      model: root.discovered
      delegate: Rectangle {
        width: parent.width
        height: Style.space(36)
        radius: Style.space(8)
        color: root.bgBase
        border.width: 1
        border.color: root.borderSubtle

        Row {
          anchors.fill: parent
          anchors.margins: Style.space(8)
          spacing: Style.space(8)
          PlainText {
            width: parent.width - Style.space(90)
            text: (modelData.device || "Desktop") + " · ws://" + modelData.address + ":" + modelData.port
            color: root.fg
            font.family: Style.font.monospace || Style.font.family
            font.pixelSize: Style.font.caption
            anchors.verticalCenter: parent.verticalCenter
          }
          Button {
            text: "Join"
            bordered: true
            onClicked: root.request("relay.set", { mode: "join", url: "ws://" + modelData.address + ":" + modelData.port })
          }
        }
      }
    }
  }
}
