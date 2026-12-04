pragma ComponentBehavior: Bound
pragma Singleton
import QtQuick

// 设备像素网格单一事实源（WebEngine 文本发糊的治本吸附）。
// Chromium 视口是 QRectF::toRect() 取整的整数 DIP，合成纹理恒为整数物理
// 像素；而 Quick 委托按 sourceRect = item 尺寸 × dpr 采样（render_widget_
// host_view_qt_delegate_item.cpp）。矩形若落在小数物理像素上，整页纹理
// 被双线性重采样，文本随宽高的小数部分周期性发糊。1:1 采样的充要条件：
// 尺寸是整数逻辑像素（视口 DIP == item 尺寸，取整不再改写）且 ×dpr 为
// 整数（纹理 == sourceRect），位置同理。故吸附单元取 dpr 最简分数的分母
// （1/2/3 → 1px，1.5/2.5 → 2px，1.25/1.75 → 4px）。
// 消费方：CanvasView（sheet 投影几何）、WebSheet（内嵌 chrome 偏移）、
// Main.qml（侧栏宽落点归整，闭环画布原点祖先链）。
// dpr 由场景内 CanvasView 经 Binding 喂入——Screen 附着属性只在场景内
// Item 上读得到真实窗口，单例自身不在场景图里。
QtObject {
    property real dpr: 1

    readonly property real snapUnit: {
        for (let d = 1; d <= 16; d++) {
            const n = Math.round(dpr * d)
            if (Math.abs(dpr * d - n) < 1e-6) {
                let a = n, b = d
                while (b > 0) { const t = b; b = a % b; a = t }
                return d / a
            }
        }
        // 16 以内无分数表示的冷门 dpr：退化为整数逻辑吸附——「视口 == item」
        // 保住、「×dpr 整数」失效，残留 ≤1 物理像素的轻度重采样（合理降级；
        // 目标平台常见 dpr 1/1.25/1.5/1.75/2/2.5/3 的分母均 ≤4）
        return 1
    }

    function snap(v) { return Math.round(v / snapUnit) * snapUnit }
}