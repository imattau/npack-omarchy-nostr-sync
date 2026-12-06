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
  height: joinCol.implicitHeight + Style.space(28)
  radius: Style.space(12)
  color: root.bgCard
  border.width: 1
  border.color: root.borderSubtle

  Column {
    id: joinCol
    anchors.fill: parent
    anchors.margins: Style.space(14)
    spacing: Style.space(10)

    TextField {
      width: parent.width
      placeholderText: "Sync nsec1... from host desktop"
      echoMode: TextInput.Password
      text: root.joinNsec
      onTextChanged: root.joinNsec = text
    }
    TextField {
      width: parent.width
      placeholderText: "Optional relay URL (ws://192.168.x.x:7777)"
      text: root.urlDraft
      onTextChanged: root.urlDraft = text
      onAccepted: root.submitJoin()
    }
    Button { text: "Join Sync Group"; bordered: true; onClicked: root.submitJoin() }
  }
}
