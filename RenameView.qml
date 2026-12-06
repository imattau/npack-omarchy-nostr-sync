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
  height: renameCol.implicitHeight + Style.space(28)
  radius: Style.space(12)
  color: root.bgCard
  border.width: 1
  border.color: root.borderSubtle

  Column {
    id: renameCol
    anchors.fill: parent
    anchors.margins: Style.space(14)
    spacing: Style.space(10)

    TextField {
      width: parent.width
      placeholderText: "New signer label"
      text: root.renameLabel
      onTextChanged: root.renameLabel = text
      onAccepted: root.submitRename()
    }
    Button { text: "Save Label"; bordered: true; onClicked: root.submitRename() }
  }
}
