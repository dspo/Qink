#pragma once

#include <cmath>

// 就地看图器几何（issues-1222 #3 段三，C）：缩放/平移的纯函数，与 pi-app
// image-viewer.tsx 同式（行为规格，不移植代码）。全部 double、无 Qt 依赖，可单测。
//
// 坐标约定（与 pi-app 同）：**舞台中心为原点**；图像以 zoom 倍居中放在舞台中央，offset
// 是图像相对居中位置的额外平移（0,0 = 居中）；zoomAt 的 point 是相对舞台中心的坐标
//（QML 侧按 (mouseX - width/2, mouseY - height/2) 换算）。zoom=1 时图像按原始像素显示。
namespace steer::thinking::viewer {

struct Size {
    double width = 0;
    double height = 0;
};

struct Point {
    double x = 0;
    double y = 0;
};

struct ZoomState {
    double zoom = 1;
    double offsetX = 0;
    double offsetY = 0;
};

constexpr double kMinZoom = 0.5;
constexpr double kMaxZoom = 3.0;
// 滚轮灵敏度：QML WheelEvent.angleDelta.y 单位是 1/8 度（120 = 一格）；pi-app 用像素
// deltaY × 0.0015，浏览器一格 ≈ 100px → 0.15；这里按角度换算：一格 15°(120/8) → 0.15，
// 即 rate = 0.01/度。
//
// **方向约定（Qt）**：angleDelta.y 向上滚为正（+120/格），与浏览器 deltaY（向下为正）
// 相反。本函数以 Qt 约定为准——正增量 = 放大（仓内 TerminalItem.cpp 的 `up = angleY > 0`
// 同口径）；pi-app 的浏览器式公式 `zoom*exp(-deltaY*rate)` 在此为 `zoom*exp(+deg*rate)`。
constexpr double kWheelRatePerDegree = 0.01;
constexpr ZoomState kInitial{1, 0, 0};

/** 缩放夹在 [kMinZoom, kMaxZoom]；非法值回到 1。 */
[[nodiscard]] constexpr double clampZoom(double zoom) noexcept {
    if (!std::isfinite(zoom)) return 1;
    return zoom < kMinZoom ? kMinZoom : (zoom > kMaxZoom ? kMaxZoom : zoom);
}

/** 滚轮增量（Qt angleDelta.y 换算的角度，向上滚为正）→ 新的缩放（指数曲线：同样滚动量
 *  给同样缩放比；正 = 放大）。 */
[[nodiscard]] inline double zoomAfterWheel(double zoom, double angleDeltaDegrees) noexcept {
    return clampZoom(zoom * std::exp(angleDeltaDegrees * kWheelRatePerDegree));
}

/** 缩放后的溢出量：图比舞台大多少（0 表示该轴装得下，该轴不能平移）。 */
[[nodiscard]] constexpr Size overflowOf(double zoom, Size base, Size viewport) noexcept {
    return {
        (base.width * zoom - viewport.width) / 2 > 0 ? (base.width * zoom - viewport.width) / 2 : 0,
        (base.height * zoom - viewport.height) / 2 > 0 ? (base.height * zoom - viewport.height) / 2
                                                       : 0};
}

/** 平移夹到边界内：图边不越过舞台边（未溢出的轴 offset 归零）。 */
[[nodiscard]] constexpr Point clampOffset(Point offset, double zoom, Size base,
                                          Size viewport) noexcept {
    const Size limit = overflowOf(zoom, base, viewport);
    return {
        offset.x < -limit.width ? -limit.width : (offset.x > limit.width ? limit.width : offset.x),
        offset.y < -limit.height ? -limit.height
                                 : (offset.y > limit.height ? limit.height : offset.y)};
}

/**
 * 指针锚定缩放：舞台坐标 point 下的图像点保持不动（先换算再夹边界；夹边界可能牺牲
 * 锚点，但图到底了就该停）。
 */
[[nodiscard]] constexpr ZoomState zoomAt(ZoomState state, double nextZoom, Point point, Size base,
                                         Size viewport) noexcept {
    const double zoom = clampZoom(nextZoom);
    const double imageX = (point.x - state.offsetX) / state.zoom;
    const double imageY = (point.y - state.offsetY) / state.zoom;
    const Point offset =
        clampOffset({point.x - imageX * zoom, point.y - imageY * zoom}, zoom, base, viewport);
    return {zoom, offset.x, offset.y};
}

/** 拖拽平移（delta 是屏幕像素）。 */
[[nodiscard]] constexpr ZoomState panBy(ZoomState state, Point delta, Size base,
                                        Size viewport) noexcept {
    const Point offset =
        clampOffset({state.offsetX + delta.x, state.offsetY + delta.y}, state.zoom, base, viewport);
    return {state.zoom, offset.x, offset.y};
}

/** 该 zoom 下是否可拖拽（任一轴溢出）。 */
[[nodiscard]] constexpr bool canPan(double zoom, Size base, Size viewport) noexcept {
    const Size limit = overflowOf(zoom, base, viewport);
    return limit.width > 0 || limit.height > 0;
}

}  // namespace steer::thinking::viewer
