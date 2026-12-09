pragma ComponentBehavior: Bound
import QtQuick

// Host appearance authority: settings.json host.appearance (light/dark/system)
// resolves to Theme.dark; system mode tracks the OS color scheme live.
// Theme.dark stays a writable test seam (fixtures assign it directly) — this
// controller writes only when the resolved value changes and never holds a
// binding on it, so fixture writes are not fought back.
QtObject {
    id: controller

    property string mode: "system"

    // styleHints is exposed on Qt.application at runtime (Qt 6.5+) but absent
    // from the QQmlApplication qmltypes qmllint reads.
    // qmllint disable missing-property
    readonly property bool systemDark: Qt.application.styleHints.colorScheme === Qt.Dark
    // qmllint enable missing-property
    readonly property bool resolvedDark: mode === "dark" || (mode === "system" && systemDark)

    function refresh() {
        const v = String(SettingsStore.get("host").appearance)
        mode = (v === "light" || v === "dark") ? v : "system"
    }

    onResolvedDarkChanged: Theme.dark = resolvedDark

    Component.onCompleted: {
        refresh()
        Theme.dark = resolvedDark
    }

    property Connections settingsWatch: Connections {
        target: SettingsStore
        function onSettingsChanged(appId) {
            if (appId === "host")
                controller.refresh()
        }
    }
}