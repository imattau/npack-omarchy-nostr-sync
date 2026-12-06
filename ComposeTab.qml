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
  height: fullComposeCol.implicitHeight + Style.space(28)
  radius: Style.space(12)
  color: root.bgCard
  border.width: 1
  border.color: root.borderSubtle

  Column {
    id: fullComposeCol
    anchors.fill: parent
    anchors.margins: Style.space(14)
    spacing: Style.space(10)

    PlainText {
      text: "Compose & Broadcast Note"
      color: root.fg
      font.family: Style.font.family
      font.pixelSize: Style.font.subtitle
      font.bold: true
    }

    Flow {
      width: parent.width
      spacing: Style.space(6)

      PlainText {
        text: "Signer:"
        color: root.muted
        font.family: Style.font.family
        font.pixelSize: Style.font.caption
        height: Style.space(26)
        verticalAlignment: Text.AlignVCenter
      }

      Repeater {
        model: root.identities

        delegate: Rectangle {
          readonly property bool isChosen: root.activeSigner && root.activeSigner.pubkey === modelData.pubkey
          height: Style.space(26)
          width: fcSignerTxt.implicitWidth + Style.space(18)
          radius: Style.space(13)
          color: isChosen ? Commons.Util.alpha(root.cyan, 0.16) : root.bgBase
          border.width: 1
          border.color: isChosen ? root.cyan : root.borderSubtle

          PlainText {
            id: fcSignerTxt
            anchors.centerIn: parent
            text: (modelData.label || root.shortNpub(modelData.npub)) + (isChosen ? " ✓" : "")
            color: isChosen ? root.cyan : root.fg
            font.family: Style.font.family
            font.pixelSize: Style.font.caption
            font.bold: isChosen
          }

          MouseArea {
            anchors.fill: parent
            cursorShape: Qt.PointingHandCursor
            onClicked: root.composerPubkey = modelData.pubkey
          }
        }
      }
    }

    Rectangle {
      width: parent.width
      height: Style.space(150)
      radius: Style.space(8)
      color: root.bgBase
      border.width: 1
      border.color: root.borderSubtle

      Flickable {
        anchors.fill: parent
        anchors.margins: Style.space(8)
        contentWidth: width
        contentHeight: fcNoteInput.implicitHeight
        clip: true

        Controls.TextArea {
          id: fcNoteInput
          width: parent.width
          text: root.noteDraft
          placeholderText: "Compose a longer note, attach Blossom media, and add custom wss:// relays..."
          placeholderTextColor: root.faint
          color: root.fg
          font.family: Style.font.family
          font.pixelSize: Style.font.body
          wrapMode: Text.Wrap
          background: Item {}
          onTextChanged: root.noteDraft = text
        }
      }
    }

    Row {
      id: composeTools
      width: parent.width
      spacing: Style.space(8)

      TextField {
        width: Style.space(200)
        placeholderText: "Add #tag"
        text: root.tagDraft
        onTextChanged: root.tagDraft = text
        onAccepted: root.addTag()
      }
      Button { id: addTagButton; text: "+ Tag"; bordered: true; onClicked: root.addTag() }

      TextField {
        width: Math.max(Style.space(160), composeTools.width - Style.space(200) - addTagButton.width - addRelayButton.width - publishButton.width - Style.space(32))
        placeholderText: "wss://relay.example.com"
        text: root.customRelayDraft
        onTextChanged: root.customRelayDraft = text
        onAccepted: root.addExtraRelay()
      }
      Button { id: addRelayButton; text: "+ Relay"; bordered: true; onClicked: root.addExtraRelay() }

      Rectangle {
        id: publishButton
        width: Style.space(120)
        height: Style.space(34)
        radius: Style.space(8)
        gradient: Gradient {
          orientation: Gradient.Horizontal
          GradientStop { position: 0.0; color: root.violet }
          GradientStop { position: 1.0; color: root.cyan }
        }
        PlainText {
          anchors.centerIn: parent
          text: "Publish Note"
          color: "#FFFFFF"
          font.family: Style.font.family
          font.pixelSize: Style.font.body
          font.bold: true
        }
        MouseArea {
          anchors.fill: parent
          cursorShape: Qt.PointingHandCursor
          onClicked: root.publishNote()
        }
      }
    }
  }
}
