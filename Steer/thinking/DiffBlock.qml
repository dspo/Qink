pragma ComponentBehavior: Bound
import QtQuick
import Steer

// unified diff 红绿块（P2 生产化，方案 §3.5）：clean-room unified 解析行为
// 移植（自 codespace-app diff 泳道），旧/新双行号 gutter + hunk 头 + 逐行
// 着色。增删底色 token 化：up / destructive 语义色加透明底，不引第三方 diff
// 主题。tree-sitter-diff 不引（行类型着色无需语法库）。
Rectangle {
    id: root

    required property string diffText

    // BND-1 豁免：解析产物是异构行对象数组（type/oldNo/newNo/text），
    // 类型化属性无法表达；readonly 绑定只在 diffText 变更时重算（非热路径）
    readonly property var lines: {
        const out = [];
        let oldNo = 0;
        let newNo = 0;
        let inHunk = false;
        // I-7：hunk 行数账（@@ 头 -l,c +l,c 的计数）——计数耗尽即 hunk 结束，
        // 节间空行（在下一文件 diff --git 头之前）不再误计 ctx
        let oldLeft = 0;
        let newLeft = 0;
        const src = diffText.split("\n");
        for (let i = 0; i < src.length; i++) {
            const line = src[i];
            if (line.startsWith("@@")) {
                const m = line.match(/@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
                if (m) {
                    oldNo = parseInt(m[1], 10);
                    newNo = parseInt(m[3], 10);
                    oldLeft = m[2] !== undefined ? parseInt(m[2], 10) : 1;
                    newLeft = m[4] !== undefined ? parseInt(m[4], 10) : 1;
                }
                inHunk = true;
                out.push({ type: "hunk", oldNo: "", newNo: "", text: line });
            } else if (line.startsWith("\\")) {
                // I-705：no-newline 标记行——不渲染正文占位、不占行号（原落
                // ctx 分支 slice 掉首字符还各进一号，后续行全部漂移）
                out.push({ type: "meta", oldNo: "", newNo: "", text: line });
            } else if (line.startsWith("+++") || line.startsWith("---")) {
                // 文件头也是 hunk 边界（I-7）：无 git 头的拼接 unified 语料
                // 同样在此复位，节间空行不再误计 ctx
                inHunk = false;
                out.push({ type: "meta", oldNo: "", newNo: "", text: line });
            } else if (line.startsWith("diff --git")) {
                // I-7：多文件 diff 的文件边界——inHunk 复位，节间空行/文件头
                // （index/mode/rename 等）不再误计 ctx 行（错位行号根因）
                inHunk = false;
                out.push({ type: "meta", oldNo: "", newNo: "", text: line });
            } else if (line.startsWith("+")) {
                out.push({ type: "add", oldNo: "", newNo: String(newNo++), text: line.slice(1) });
                newLeft--;
                if (oldLeft <= 0 && newLeft <= 0) inHunk = false;
            } else if (line.startsWith("-")) {
                out.push({ type: "del", oldNo: String(oldNo++), newNo: "", text: line.slice(1) });
                oldLeft--;
                if (oldLeft <= 0 && newLeft <= 0) inHunk = false;
            } else if (inHunk && (line.length > 0 || i < src.length - 1)) {
                // I-705：真空上下文行（hunk 内裸空行，部分工具剥掉前导空格）
                // 同样占行号，不再漏计；末尾 split("") 是换行尾随伪影，不算行
                out.push({ type: "ctx", oldNo: String(oldNo++), newNo: String(newNo++),
                    text: line.length > 0 ? line.slice(1) : "" });
                oldLeft--;
                newLeft--;
                if (oldLeft <= 0 && newLeft <= 0) inHunk = false;
            } else if (line.length > 0) {
                // hunk 外非空行（index/mode/rename/Binary 等文件头）：meta
                // 渲染不占行号（I-7：旧行为一律落 ctx 进号，多文件行号漂移）
                out.push({ type: "meta", oldNo: "", newNo: "", text: line });
            }
        }
        return out;
    }

    // 增删底色 token 化：语义色 + 10% alpha 底，深浅两套主题各自成立
    readonly property color addBg: Qt.alpha(Theme.up, 0.10)
    readonly property color delBg: Qt.alpha(Theme.destructive, 0.10)

    implicitWidth: 400
    implicitHeight: col.implicitHeight + 12
    radius: Theme.radiusControl
    color: Theme.inset
    border.width: 1
    border.color: Theme.borderColor

    Column {
        id: col
        x: 6
        y: 6
        width: parent.width - 12
        spacing: 0

        Repeater {
            model: root.lines

            Rectangle {
                id: rowDel
                required property var modelData

                width: col.width
                height: 20
                radius: Theme.radiusSmall
                color: rowDel.modelData.type === "add" ? root.addBg
                    : rowDel.modelData.type === "del" ? root.delBg
                    : "transparent"

                Row {
                    anchors.fill: parent
                    anchors.leftMargin: Theme.space2
                    spacing: Theme.space3

                    Text {
                        width: 34
                        text: rowDel.modelData.oldNo
                        color: Theme.faint
                        font {
                            family: ThinkTokens.mono
                            pixelSize: ThinkTokens.xsSize
                            weight: ThinkTokens.regular
                            preferShaping: false // I-207：纯数字 gutter 跳过整形
                        }
                        lineHeightMode: Text.FixedHeight
                        lineHeight: ThinkTokens.xsLeading
                        horizontalAlignment: Text.AlignRight
                        anchors.verticalCenter: parent.verticalCenter
                    }
                    Text {
                        width: 34
                        text: rowDel.modelData.newNo
                        color: Theme.faint
                        font {
                            family: ThinkTokens.mono
                            pixelSize: ThinkTokens.xsSize
                            weight: ThinkTokens.regular
                            preferShaping: false
                        }
                        lineHeightMode: Text.FixedHeight
                        lineHeight: ThinkTokens.xsLeading
                        horizontalAlignment: Text.AlignRight
                        anchors.verticalCenter: parent.verticalCenter
                    }
                    Text {
                        width: parent.width - 86
                        text: rowDel.modelData.text
                        color: rowDel.modelData.type === "add" ? Theme.up
                            : rowDel.modelData.type === "del" ? Theme.destructive
                            : rowDel.modelData.type === "ctx" ? Theme.mutedForeground
                            : Theme.faint
                        font.family: ThinkTokens.mono
                        font.pixelSize: ThinkTokens.monoSize
                        font.weight: ThinkTokens.regular
                        lineHeightMode: Text.FixedHeight
                        lineHeight: ThinkTokens.monoLeading
                        elide: Text.ElideRight
                        anchors.verticalCenter: parent.verticalCenter
                    }
                }
            }
        }
    }
}
