#pragma once

#include <QtQuick/QQuickItem>
#include <QtQuick/QQuickRhiItem>

#include "GlyphAtlas.h"

// vendored key.h 同样漏了 extern "C" 包裹（TerminalSession.h 顶部注释同款
// 问题）——消费侧包装；若本类先于 TerminalSession.h 被包含，裸 include 会让
// 声明带 C++ 链接
extern "C" {
#include <ghostty/vt/key.h>
}

class QKeyEvent;
class TerminalRenderer;
class TerminalSession;

// 集成终端渲染入口 item（PR4a，docs/terminal-architecture.md §6/§8）：
//   * QQuickRhiItem 子类（GUI 线程，QML_ELEMENT），createRenderer() 给出
//     TerminalRenderer；几何变化按字形度量折算 cols/rows → session.resize +
//     setCellPixelSize；session.frameReady → update()。
//   * 拥有 GlyphAtlas（GUI 线程光栅化）与 TerminalSession（子对象）；渲染
//     线程只在 synchronize（GUI 阻塞期）经 renderState() 建帧 + consumeFrame
//     消脏，其余时刻绝不触碰。
//   * 键盘：KeyPress/KeyRelease → mapKey/mapModifiers → session.sendKey
//     （Qt::Key 是布局相关逻辑键，GhosttyKey 是物理键——映射表覆盖 US 布局
//     主键位，非常规键位 fallback UNIDENTIFIED + 平台文本兜底）。
//   * IME：ItemAcceptsInputMethod 已开；inputMethodQuery/Event 只留最小
//     stub（ImEnabled/ImHints），ImCursorRectangle 候选框跟随 + preedit
//     overlay 是 PR4b 完整实现（§6.4）。
//   * software 后备：QQuickRhiItem 在 QT_QUICK_BACKEND=software 下不工作
//     （§6.3）——检测到即置 softwareFallback 标记并告警，PR5 落占位 UI。
class TerminalItem : public QQuickRhiItem
{
    Q_OBJECT
    QML_ELEMENT

    Q_PROPERTY(int cols READ cols NOTIFY colsChanged)
    Q_PROPERTY(int rows READ rows NOTIFY rowsChanged)
    Q_PROPERTY(int cellWidth READ cellWidth NOTIFY cellMetricsChanged)
    Q_PROPERTY(int cellHeight READ cellHeight NOTIFY cellMetricsChanged)
    Q_PROPERTY(qreal fontSize READ fontSize WRITE setFontSize NOTIFY fontSizeChanged)
    Q_PROPERTY(QString title READ title NOTIFY titleChanged)
    Q_PROPERTY(bool softwareFallback READ softwareFallback NOTIFY softwareFallbackChanged)

public:
    explicit TerminalItem(QQuickItem *parent = nullptr);
    ~TerminalItem() override;

    // ---- 渲染器协作（synchronize 的 GUI 阻塞期调用）----
    TerminalSession *session() const { return m_session; }
    GlyphAtlas *glyphAtlas() { return &m_atlas; }
    void consumeFrame(); // markFrameConsumed 转发（TerminalSession 前置声明）

    // 起 shell（cols/rows 就绪前调用会挂起到首帧网格就位后执行）
    Q_INVOKABLE void start(const QString &shellPath, const QString &cwd = {});

    // ---- 属性 ----
    int cols() const { return m_cols; }
    int rows() const { return m_rows; }
    int cellWidth() const { return m_atlas.cellWidth(); }
    int cellHeight() const { return m_atlas.cellHeight(); }
    qreal fontSize() const { return m_fontSize; }
    void setFontSize(qreal pointSize);
    QString title() const { return m_title; }
    bool softwareFallback() const { return m_softwareFallback; }

    // ---- Qt 键位 → GhosttyKey 映射（纯函数，headless 测试直接断言）----
    static GhosttyKey mapKey(Qt::Key key);
    static GhosttyMods mapModifiers(Qt::KeyboardModifiers modifiers);

signals:
    void colsChanged();
    void rowsChanged();
    void cellMetricsChanged();
    void fontSizeChanged();
    void titleChanged();
    void softwareFallbackChanged();

protected:
    QQuickRhiItemRenderer *createRenderer() override;
    void geometryChange(const QRectF &newGeometry, const QRectF &oldGeometry) override;
    void keyPressEvent(QKeyEvent *event) override;
    void keyReleaseEvent(QKeyEvent *event) override;
    // IME 接口预留（PR4b 完整实现，见类注释）
    QVariant inputMethodQuery(Qt::InputMethodQuery query) const override;
    void inputMethodEvent(QInputMethodEvent *event) override;

private:
    void applyFontMetrics();  // atlas.configure（含 DPR 折算）
    void syncGridSize();      // 几何 × 字形度量 → cols/rows → session resize
    void sendKeyEvent(GhosttyKeyAction action, QKeyEvent *event);
    void checkSoftwareBackend();

    GlyphAtlas m_atlas;
    TerminalSession *m_session = nullptr; // 子对象：析构由 QObject 层收尸
    QString m_title;
    qreal m_fontSize = 12.0;
    int m_cols = 0;
    int m_rows = 0;
    bool m_softwareFallback = false;
    // start 前网格未就绪的挂起参数（QML Component.onCompleted 早于布局时）
    QString m_pendingShellPath;
    QString m_pendingCwd;
    bool m_startRequested = false;
};
