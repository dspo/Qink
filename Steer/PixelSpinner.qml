pragma ComponentBehavior: Bound
import QtQuick

// 像素点阵 spinner（自有 manox-app pixel_spinner.rs 的 QML 移植）：16px 框内
// 3×3 点阵、方点 2px（radius 0，issue_5 圆改方低分辨率不糊）、间距 4px。三变体：
//   working — 九点各自「格位上方升起→点亮→坠出框外」硬切步进（Grid，1820ms）
//   waiting — 九点低透明驻留 + 高亮顺时针扫（Ring，1200ms）
//   error   — 九点 destructive 色呼吸脉冲（1200ms）
// 相位锁：相位由 Date.now() 推导而非各实例自己的挂载时刻，全 app 的实例
// 同帧跳动（一屏多行 spinner 同步起落）；Timer 只做 12fps 限帧重算。
// 实现：Rectangle 点阵 + 步进算术（无 Canvas 逐帧重绘），步进硬切无 Behavior。
Item {
    id: root

    // working | waiting | error（点色分别取 Theme.brand / info / destructive）
    property string variant: "working"
    // 16px 原生框的缩放目标边长（zoom = size/16，1 = 原生）
    property real size: 16
    // 时钟倍率，1 = 原生速率；相位仍从全局时钟推导，多实例不脱拍
    property real speed: 1
    // 动画开关；隐藏（含 ListView 池化）时 Timer 自动停，不烧帧
    property bool running: true

    readonly property real zoom: size > 0 ? size / 16 : 1

    implicitWidth: size
    implicitHeight: size
    width: size
    height: size

    // 纯装饰，不进入读屏树
    Accessible.ignored: true

    // ---- 移植常量（pixel_spinner.rs FRAME/DOT/PITCH/GRID_X/GRID_Y/RISE/FALL）----
    readonly property real dotPx: 2 * zoom
    readonly property real pitchPx: 4 * zoom
    // 三列 span 10（2×pitch+dot）居中：(16-10)/2 = 3（issue_5 两列改三列）
    readonly property real gridXPx: 3 * zoom
    readonly property real gridYPx: 3 * zoom
    readonly property real risePx: -4 * zoom
    readonly property real fallPx: 7 * zoom

    // ---- 移植常量（周期 / 相位表）----
    // Grid 单周期（monaco-pixel-spinner-dot-cycle）/ Ring 单周期（ring-pulse）
    readonly property int gridPeriodMs: 1820
    readonly property int ringPeriodMs: 1200
    // error 呼吸脉冲单周期
    readonly property int errorPeriodMs: 1200
    // 升起段结束相位（各 Grid 变体一致）
    readonly property real riseEnd: 0.0934
    // Ring 点的驻留透明度；高亮扫过时抬到 1 再衰减
    readonly property real ringBaseAlpha: 0.25
    // 每点 [起点延迟 ms, hold 结束相位, fall 结束相位]——GRID_DOTS 交错表与
    // GridHold::ends（cycle/long/short）合写，spread 让级联不机械。
    // 3×3 沿用 130ms spread：底行左→右 0/130/260，中行 390/520/650，
    // 顶行 780/910/1040（自下而上的升起波，与改前同语言）；首点长 hold、
    // 次点短 hold 打破机械感
    readonly property var gridDots: [
        [780,  0.5714, 0.6648],
        [910,  0.5714, 0.6648],
        [1040, 0.5714, 0.6648],
        [390,  0.5714, 0.6648],
        [520,  0.5714, 0.6648],
        [650,  0.5714, 0.6648],
        [0,    0.6429, 0.7363],
        [130,  0.5,    0.5934],
        [260,  0.5714, 0.6648]
    ]
    // Ring 每点起点延迟（ms）：绕 3×3 外圈顺时针八停（1200/9 均布）+ 中心收尾
    readonly property var ringDots: [0, 133, 267, 933, 1067, 400, 800, 667, 533]

    // 点色按变体走 Theme token
    readonly property color tint: variant === "waiting" ? Theme.info
        : variant === "error" ? Theme.destructive : Theme.brand

    // 相位源：全局时钟。Timer 只驱动重算（12fps 限帧），不参与相位推导——
    // 各实例不共享 Timer 也天然同相；初始帧取挂载时刻的相位，不闪零帧
    property real nowMs: 0
    Component.onCompleted: root.nowMs = Date.now()
    // reduceMotion 时 waiting 环静止驻留（issue_14 a11y）：不拉 Timer、不烧帧；
    // 其余变体的动效语言不变（本家语义，不在此扩大）
    readonly property bool waitingStill: root.variant === "waiting" && Theme.reduceMotion
    Timer {
        interval: 83
        repeat: true
        running: root.running && root.visible && !root.waitingStill
        onTriggered: root.nowMs = Date.now()
    }

    // steps(n, jump-none)：段进度吸附到 n 个均布停靠点（两端点含），硬切无插值
    function segment(progress, stops) {
        const p = Math.max(0, Math.min(1, progress))
        return Math.min(Math.floor(p * stops), stops - 1) / (stops - 1)
    }

    function mod(a, b) {
        return ((a % b) + b) % b
    }

    // Grid 单点相位 → [dy, alpha]：升起（透明）→ 格内点亮 → 坠出（渐隐）。
    // 升起末停靠点恰好进格、坠出首停靠点恰好离格，周期首尾无缝
    function gridPhase(u, holdEnd, fallEnd) {
        if (u < root.riseEnd) {
            const f = root.segment(u / root.riseEnd, 6)
            return [root.risePx * (1 - f), f]
        }
        if (u < holdEnd)
            return [0, 1]
        if (u < fallEnd) {
            const f = root.segment((u - holdEnd) / (fallEnd - holdEnd), 6)
            return [root.fallPx * f, 1 - f]
        }
        return [root.fallPx, 0]
    }

    // Ring 单点相位 → alpha：前 1/6 周期 steps 升满，其余 steps 衰回驻留
    function ringAlpha(u) {
        const peak = 1 / 6
        if (u < peak)
            return root.ringBaseAlpha + (1 - root.ringBaseAlpha) * root.segment(u / peak, 4)
        return 1 - (1 - root.ringBaseAlpha) * root.segment((u - peak) / (1 - peak), 4)
    }

    // 第 i 点在虚拟时刻 virtualMs 的 [dy, alpha]（speed 倍率作用于虚拟钟）
    function dotState(i, virtualMs) {
        if (root.variant === "error") {
            const breathe = 0.5 - 0.5 * Math.cos(2 * Math.PI * virtualMs / root.errorPeriodMs)
            return [0, 0.35 + 0.65 * breathe]
        }
        if (root.variant === "waiting") {
            // 静止驻留：首点常亮作方位锚，其余驻留透明度——同一家族的环形
            // 语言，只是把扫描冻结在一帧（reduceMotion）
            if (root.waitingStill)
                return [0, i === 0 ? 1 : root.ringBaseAlpha]
            const u = root.mod(virtualMs - root.ringDots[i], root.ringPeriodMs) / root.ringPeriodMs
            return [0, root.ringAlpha(u)]
        }
        const dot = root.gridDots[i]
        const u = root.mod(virtualMs - dot[0], root.gridPeriodMs) / root.gridPeriodMs
        return root.gridPhase(u, dot[1], dot[2])
    }

    // 升起/坠出越出框的部分按设计裁掉（参考实现的 overflow_hidden 是造型的一部分）
    clip: true

    Repeater {
        model: 9

        Rectangle {
            id: dot
            required property int index

            readonly property int col: index % 3
            readonly property int row: Math.floor(index / 3)
            readonly property var phase: root.dotState(index, root.nowMs * root.speed)

            x: root.gridXPx + dot.col * root.pitchPx
            y: root.gridYPx + dot.row * root.pitchPx + dot.phase[0]
            width: root.dotPx
            height: root.dotPx
            radius: 0
            color: Qt.rgba(root.tint.r, root.tint.g, root.tint.b, root.tint.a * dot.phase[1])
        }
    }
}
