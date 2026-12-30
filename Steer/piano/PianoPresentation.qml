pragma ComponentBehavior: Bound
import QtQuick

// Internal presets. Each default binding can be overridden independently.
QtObject {
    enum Preset { Compact, Detailed }
    property int preset: PianoPresentation.Compact
    property bool compactThoughts: preset === PianoPresentation.Compact
    property bool foldWork: preset === PianoPresentation.Compact
    property bool paced: true
    property bool compactTools: preset === PianoPresentation.Compact
    property int columnWidth: 944
}
