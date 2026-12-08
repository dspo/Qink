import QtQuick

// 对照组：parent 经 as 转成带声明属性的宿主类型
Item {
    id: self
    property string sheetId: (parent as SheetBodyHost).sheetId
    property var seed: (parent as SheetBodyHost).seed
}
