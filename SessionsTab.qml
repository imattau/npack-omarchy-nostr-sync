import QtQuick
import qs.Commons
import qs.Ui

// "Continue where I left off": sessions published by this and other desktops.
// Instantiated by SyncPopup.qml, which passes itself as `root` so this file
// reads the same status slices and sends commands through the same channel.
Rectangle {
  id: tab
  property var root: null

  readonly property var sessions: root && root.status && root.status.sessions ? root.status.sessions : []
  readonly property var settings: root && root.status && root.status.sessionSettings ? root.status.sessionSettings : ({})

  width: parent ? parent.width : 0
  height: col.implicitHeight + Style.space(28)
  radius: Style.space(12)
  color: root.bgCard
  border.width: 1
  border.color: root.borderSubtle

  function ago(ms) {
    var minutes = Math.max(0, Math.round((Date.now() - Number(ms)) / 60000))
    if (minutes < 1) return "just now"
    if (minutes < 60) return minutes + " min ago"
    var hours = Math.round(minutes / 60)
    if (hours < 48) return hours + " h ago"
    return Math.round(hours / 24) + " d ago"
  }

  Column {
    id: col
    anchors.fill: parent
    anchors.margins: Style.space(14)
    spacing: Style.space(12)

    PlainText {
      text: "Sessions"
      color: root.fg
      font.family: Style.font.family
      font.pixelSize: Style.font.subtitle
      font.bold: true
    }

    PlainText {
      width: parent.width
      wrapMode: Text.WordWrap
      text: "Park what is open here (terminals, Claude Code sessions, repo state) and pick it up on another desktop."
      color: root.muted
      font.family: Style.font.family
      font.pixelSize: Style.font.caption
    }

    Row {
      spacing: Style.space(8)
      Button {
        text: "Send my session"
        bordered: true
        foreground: root.cyan
        onClicked: root.request("session.push", { note: "" })
      }
      Button {
        text: tab.settings.autoPush ? "Auto-push on lock: ON" : "Auto-push on lock: OFF"
        bordered: true
        foreground: tab.settings.autoPush ? root.emerald : root.muted
        onClicked: root.request("session.auto", { enabled: !tab.settings.autoPush })
      }
      Button {
        text: tab.settings.notify ? "Notify: ON" : "Notify: OFF"
        bordered: true
        foreground: tab.settings.notify ? root.emerald : root.muted
        onClicked: root.request("session.auto", { notify: !tab.settings.notify })
      }
    }

    PlainText {
      visible: tab.sessions.length === 0
      text: "No sessions yet. Send one from this desktop, or from another."
      color: root.faint
      font.family: Style.font.family
      font.pixelSize: Style.font.caption
    }

    Repeater {
      model: tab.sessions
      delegate: Rectangle {
        width: col.width
        height: Style.space(52)
        radius: Style.space(8)
        color: root.bgBase
        border.width: 1
        border.color: root.borderSubtle

        Row {
          anchors.fill: parent
          anchors.margins: Style.space(8)
          spacing: Style.space(8)

          Column {
            width: parent.width - actionButton.width - Style.space(8)
            anchors.verticalCenter: parent.verticalCenter
            spacing: Style.space(2)
            PlainText {
              width: parent.width
              elide: Text.ElideRight
              text: modelData.device + (modelData.local ? " (this desktop)" : "")
              color: root.fg
              font.family: Style.font.family
              font.pixelSize: Style.font.body
              font.bold: true
            }
            PlainText {
              width: parent.width
              elide: Text.ElideRight
              text: tab.ago(modelData.capturedAt) + " · " + modelData.windows + " windows · " + modelData.repos + " repos" + (modelData.note ? " · " + modelData.note : "")
              color: root.muted
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
            }
          }

          Button {
            id: actionButton
            visible: !modelData.local
            text: "Continue"
            bordered: true
            foreground: root.emerald
            anchors.verticalCenter: parent.verticalCenter
            onClicked: root.request("session.resume", { device: modelData.device, notify: true })
          }
        }
      }
    }
  }
}
