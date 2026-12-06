import QtQuick
import QtQuick.Controls as Controls
import Quickshell
import Quickshell.Io
import qs.Commons
import qs.Commons as Commons
import qs.Ui

Rectangle {
  property var root: null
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
      text: "Mesh & Relay Configuration"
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
