pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic

// 菜单分隔线：左右各缩进 7、上下各留 4，1pt Theme.line。
// 同 StyledMenuItem：内联声明不走 delegate，调用点要显式用本组件
MenuSeparator {
    id: sep

    leftPadding: 7
    rightPadding: 7
    topPadding: 4
    bottomPadding: 4

    contentItem: Rectangle {
        implicitWidth: 0 // 不参与撑开菜单宽度
        implicitHeight: 1
        color: Theme.line
    }
}
