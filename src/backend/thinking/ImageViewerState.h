#pragma once

#include <QtQml/qqmlregistration.h>

#include <QHash>
#include <QObject>
#include <QString>
#include <QVariantList>
#include <QVariantMap>

class QQmlEngine;
class QJSEngine;

// 看图器开合位（issues-1222 #3 段三，C/D）：按 user 行 rowId 记「哪条消息的查看器开着、
// 正看第几张」。状态活在 C++ 而非行 delegate——ListView 行会被虚拟化回收，行内属性随行
// 销毁；滚出再滚回时 Loader 按 indexFor(rowId) 重新激活并恢复到同一张，但不抢焦点
//（pi-app focusPending 语义：只有用户主动打开那次才把焦点送进查看器）。
//
// 约束：一行同时只开一个查看器（同一消息多图靠 index 切换）；close(rowId) 不存在的行
// 为 no-op；indexFor 未开 → -1（QML 侧 `!== -1` 判开）。QML_SINGLETON：所有 sheet 共享
// 一份（同一会话转录不会在两个 sheet 同时打开；若将来多 sheet 分屏同一会话，开合位
// 一致也是合理语义）。
namespace steer::thinking {

class ImageViewerState : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON
    // 开合位版本号：每次 open/close/reset 翻转。QML 绑定读 indexFor(rowId) 是方法调用、
    // 不带 NOTIFY，不会因状态变化重算——绑定须同时引用本属性（NOTIFY revisionChanged）
    // 才能在开合后重新求值（行 delegate 的 viewerIndex 即此用法）。
    Q_PROPERTY(int revision READ revision NOTIFY revisionChanged)

public:
    static constexpr int kClosed = -1;
    [[nodiscard]] int revision() const { return m_revision; }

    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit ImageViewerState(QObject *parent = nullptr);

    /** 打开 rowId 的第 index 张（越界由调用方保证；重开同一行只改 index）。 */
    Q_INVOKABLE void open(const QString &rowId, int index);
    /** 关闭 rowId（未开 → no-op）。 */
    Q_INVOKABLE void close(const QString &rowId);
    /** 改写已开 rowId 的当前索引（看图器切图同步行外状态；未开 → no-op；同值不翻转 revision）。 */
    Q_INVOKABLE void setIndex(const QString &rowId, int index);
    /** rowId 当前查看器索引；未开 → kClosed(-1)。 */
    Q_INVOKABLE int indexFor(const QString &rowId) const;
    /** 全部关闭（会话切换 / 组件销毁前）。 */
    Q_INVOKABLE void reset();
    /**
     * 转录行 imagesJson → 引用数组 [{id,mimeType,width,height,byteLength}]（JSON 契约边界
     * 解析进 C++，QML 不 JSON.parse）；坏 JSON / 空串 → 空表；id 非 "img:" 前缀的项丢弃。
     */
    Q_INVOKABLE static QVariantList parseImageRefs(const QString &json);

    // ---- 看图器几何（纯函数 ImageViewerGeometry.h 的 QML 面；坐标系：舞台中心为原点）----
    // state = {zoom, offsetX, offsetY}；返回同形 map。
    /** 缩放夹在 [0.5, 3]；非法值回 1。 */
    Q_INVOKABLE static double clampZoom(double zoom);
    /** 滚轮增量（Qt angleDelta.y 换算的角度，上滚为正 = 放大）→ 新缩放（指数曲线）。 */
    Q_INVOKABLE static double zoomAfterWheel(double zoom, double angleDeltaDegrees);
    /** 指针锚定缩放：point 为相对舞台中心的坐标；base 原图尺寸；viewport 舞台尺寸。 */
    Q_INVOKABLE static QVariantMap zoomAt(QVariantMap state, double nextZoom, double px, double py,
                                          double baseW, double baseH, double vpW, double vpH);
    /** 拖拽平移（delta 屏幕像素）。 */
    Q_INVOKABLE static QVariantMap panBy(QVariantMap state, double dx, double dy, double baseW,
                                         double baseH, double vpW, double vpH);
    /** 该缩放下是否可拖拽（任一轴溢出）。 */
    Q_INVOKABLE static bool canPan(double zoom, double baseW, double baseH, double vpW, double vpH);
    /**
     * 看图器键道决策：返回 "close"（Esc）/ "prev"（← 且 index>0）/ "next"（→ 且 index<count-1）
     * / "none"（其余：不消费）。QML 侧只按结果分派，不写条件逻辑。
     */
    Q_INVOKABLE static QString viewerKeyAction(int key, int index, int count);
    /**
     * 滚轮缩放一步到位：角度增量优先（angleDelta.y/8 → 度），否则像素增量（触控板
     * pixelDelta，方向同 Qt 约定：正 = 上/放大）；指针 (x,y) 为舞台坐标（内部换算到中心系）；
     * 返回新 {zoom,offsetX,offsetY}。delta 为 0 原样返回。
     */
    Q_INVOKABLE static QVariantMap wheelZoom(QVariantMap state, int angleDeltaY, int pixelDeltaY,
                                             double x, double y, double baseW, double baseH,
                                             double vpW, double vpH);

signals:
    void changed();
    void revisionChanged();

private:
    QHash<QString, int> m_open;
    int m_revision = 0;
};

}  // namespace steer::thinking
