import QtQuick

// Every string in this plugin's UI goes through this component. Anything that
// can arrive from the relay (identity labels, errors) is untrusted text and
// must never be interpreted as rich text.
Text {
  textFormat: Text.PlainText
}
