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
  height: nip65Col.implicitHeight + Style.space(28)
  radius: Style.space(12)
  color: root.bgCard
  border.width: 1
  border.color: root.borderSubtle

  Column {
    id: nip65Col
    anchors.fill: parent
    anchors.margins: Style.space(14)
    spacing: Style.space(10)

    Row {
      width: parent.width
      spacing: Style.space(8)

      Column {
        width: Math.max(Style.space(180), parent.width - Style.space(170))
        spacing: Style.space(2)
        PlainText {
          text: root.nip65TargetLabel
          color: root.fg
          font.family: Style.font.family
          font.pixelSize: Style.font.body
          font.bold: true
        }
        PlainText {
          text: root.shortNpub(root.nip65TargetNpub)
          color: root.muted
          font.family: Style.font.monospace || Style.font.family
          font.pixelSize: Style.font.caption - 1
        }
      }

      Button {
        text: "Fetch kind:10002"
        bordered: true
        onClicked: root.request("nip65.fetch", { pubkey: root.nip65TargetPubkey })
      }
    }

    PlainText {
      visible: root.nip65DraftRelays.length === 0
      text: "No external NIP-65 relays configured for this signer yet."
      color: root.faint
      font.family: Style.font.family
      font.pixelSize: Style.font.caption
    }

    Repeater {
      model: root.nip65DraftRelays

      delegate: Rectangle {
        width: parent.width
        height: Style.space(38)
        radius: Style.space(8)
        color: root.bgBase
        border.width: 1
        border.color: root.borderSubtle

        Row {
          anchors.fill: parent
          anchors.margins: Style.space(8)
          spacing: Style.space(8)

          PlainText {
            width: Math.max(Style.space(140), parent.width - Style.space(165))
            text: modelData.url
            color: root.fg
            font.family: Style.font.monospace || Style.font.family
            font.pixelSize: Style.font.caption
            elide: Text.ElideRight
            anchors.verticalCenter: parent.verticalCenter
          }

          Rectangle {
            height: Style.space(22)
            width: Style.space(48)
            radius: Style.space(6)
            color: modelData.read ? Commons.Util.alpha(root.emerald, 0.16) : root.bgCard
            border.width: 1
            border.color: modelData.read ? root.emerald : root.borderSubtle
            anchors.verticalCenter: parent.verticalCenter
            PlainText {
              anchors.centerIn: parent
              text: "Read"
              color: modelData.read ? root.emerald : root.faint
              font.family: Style.font.family
              font.pixelSize: Style.font.caption - 2
            }
            MouseArea {
              anchors.fill: parent
              cursorShape: Qt.PointingHandCursor
              onClicked: root.toggleNip65Flag(index, "read")
            }
          }

          Rectangle {
            height: Style.space(22)
            width: Style.space(50)
            radius: Style.space(6)
            color: modelData.write ? Commons.Util.alpha(root.cyan, 0.16) : root.bgCard
            border.width: 1
            border.color: modelData.write ? root.cyan : root.borderSubtle
            anchors.verticalCenter: parent.verticalCenter
            PlainText {
              anchors.centerIn: parent
              text: "Write"
              color: modelData.write ? root.cyan : root.faint
              font.family: Style.font.family
              font.pixelSize: Style.font.caption - 2
            }
            MouseArea {
              anchors.fill: parent
              cursorShape: Qt.PointingHandCursor
              onClicked: root.toggleNip65Flag(index, "write")
            }
          }

          PlainText {
            text: "✕"
            color: root.muted
            font.family: Style.font.family
            font.pixelSize: Style.font.caption
            anchors.verticalCenter: parent.verticalCenter
            MouseArea {
              anchors.fill: parent
              cursorShape: Qt.PointingHandCursor
              onClicked: root.removeNip65Relay(index)
            }
          }
        }
      }
    }

    Row {
      id: nip65AddRow
      width: parent.width
      spacing: Style.space(8)

      TextField {
        width: Math.max(Style.space(160), nip65AddRow.width - readDraftButton.width - writeDraftButton.width - addRelayDraftButton.width - Style.space(24))
        placeholderText: "wss://relay.damus.io"
        text: root.nip65UrlDraft
        onTextChanged: root.nip65UrlDraft = text
        onAccepted: root.addNip65Relay()
      }
      Button {
        id: readDraftButton
        text: root.nip65ReadDraft ? "R: On" : "R: Off"
        bordered: true
        onClicked: root.nip65ReadDraft = !root.nip65ReadDraft
      }
      Button {
        id: writeDraftButton
        text: root.nip65WriteDraft ? "W: On" : "W: Off"
        bordered: true
        onClicked: root.nip65WriteDraft = !root.nip65WriteDraft
      }
      Button { id: addRelayDraftButton; text: "+ Add"; bordered: true; onClicked: root.addNip65Relay() }
    }

    Row {
      width: parent.width
      spacing: Style.space(8)

      Rectangle {
        width: Style.space(200)
        height: Style.space(34)
        radius: Style.space(8)
        gradient: Gradient {
          orientation: Gradient.Horizontal
          GradientStop { position: 0.0; color: root.violet }
          GradientStop { position: 1.0; color: root.cyan }
        }
        PlainText {
          anchors.centerIn: parent
          text: "Save & Publish NIP-65"
          color: "#FFFFFF"
          font.family: Style.font.family
          font.pixelSize: Style.font.body
          font.bold: true
        }
        MouseArea {
          anchors.fill: parent
          cursorShape: Qt.PointingHandCursor
          onClicked: root.saveNip65()
        }
      }
    }
  }
}
