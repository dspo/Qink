// 悬浮与签名帮助控制器（QI-012）：鼠标悬停/快捷键触发 lsp_hover，
// 输入 '(' / ',' 触发并刷新 lsp_signature_help；结果以纯文本/Markdown/富文本
// 暴露给 QML 弹层，定位由 QML 按光标/悬停偏移映射。
#pragma once

#include <QtQmlIntegration/qqmlintegration.h>

#include <QEvent>
#include <QJsonObject>
#include <QObject>
#include <QString>
#include <QTimer>

namespace quickidea {

class LspClient;

class HoverController : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_UNCREATABLE("HoverController 由 WorkbenchController 持有")
    Q_PROPERTY(bool hoverVisible READ hoverVisible NOTIFY hoverChanged)
    Q_PROPERTY(QString hoverText READ hoverText NOTIFY hoverChanged)
    // ⌘/Ctrl 悬浮链接态（对标 OpenIDEA navigation.ts:329-357 linkField）：命中可导航符号时
    // 下划线范围与精简签名；无导航目标时不显示（如 IDEA）。
    Q_PROPERTY(bool linkVisible READ linkVisible NOTIFY linkChanged)
    Q_PROPERTY(int linkFrom READ linkFrom NOTIFY linkChanged)
    Q_PROPERTY(int linkTo READ linkTo NOTIFY linkChanged)
    Q_PROPERTY(QString linkInfo READ linkInfo NOTIFY linkChanged)
    Q_PROPERTY(int hoverOffset READ hoverOffset NOTIFY hoverChanged)
    Q_PROPERTY(bool signatureVisible READ signatureVisible NOTIFY signatureChanged)
    Q_PROPERTY(QString signatureLabel READ signatureLabel NOTIFY signatureChanged)
    Q_PROPERTY(QString signatureHtml READ signatureHtml NOTIFY signatureChanged)
    Q_PROPERTY(QString signatureDocumentation READ signatureDocumentation NOTIFY signatureChanged)
    Q_PROPERTY(int signatureActiveSignature READ signatureActiveSignature NOTIFY signatureChanged)
    Q_PROPERTY(int signatureActiveParameter READ signatureActiveParameter NOTIFY signatureChanged)
    Q_PROPERTY(QString statusText READ statusText NOTIFY statusTextChanged)

public:
    explicit HoverController(LspClient *lsp, QObject *parent = nullptr);

    [[nodiscard]] bool hoverVisible() const { return m_hoverVisible; }
    [[nodiscard]] QString hoverText() const { return m_hoverText; }
    [[nodiscard]] int hoverOffset() const { return m_hoverOffset; }
    [[nodiscard]] bool linkVisible() const { return m_linkVisible; }
    [[nodiscard]] int linkFrom() const { return m_linkFrom; }
    [[nodiscard]] int linkTo() const { return m_linkTo; }
    [[nodiscard]] QString linkInfo() const { return m_linkInfo; }
    [[nodiscard]] bool signatureVisible() const { return m_signatureVisible; }
    [[nodiscard]] QString signatureLabel() const { return m_signatureLabel; }
    [[nodiscard]] QString signatureHtml() const { return m_signatureHtml; }
    [[nodiscard]] QString signatureDocumentation() const { return m_signatureDocumentation; }
    [[nodiscard]] int signatureActiveSignature() const { return m_signatureActiveSignature; }
    [[nodiscard]] int signatureActiveParameter() const { return m_signatureActiveParameter; }
    [[nodiscard]] QString statusText() const { return m_statusText; }

    void setContext(int docId, const QString &text, int cursor);
    void clearContext();
    void handleEdit(const QString &text, int cursor, const QString &insertedText);

    Q_INVOKABLE void requestHoverAt(int offset);
    Q_INVOKABLE void requestHoverAtCursor();
    Q_INVOKABLE void clearHover();
    // ⌘/Ctrl 悬浮：探测 offset 处是否有导航目标，有则显示链接态（下划线 + 精简签名）。
    Q_INVOKABLE void requestLinkAt(int offset);
    Q_INVOKABLE void clearLink();

    // ---- 悬浮调度（对标 OpenIDEA hover.ts:143-147 hoverYields 与 navigation.ts 链接态）----
    // 两个正交状态：pointerInside（指针是否在编辑器内）与 modifierHeld（主修饰键是否按住），
    // 任意事件顺序下的迁移都是确定的，不依赖 QML 两个 handler 的信号先后：
    //   pointerMoved(offset)     指针在编辑器内移动/进入 → 按当前 modifierHeld 重启对应计时器；
    //   modifiersChanged(mods)    键盘事件（按下/松开修饰键，含 release 与窗口失焦复位）推入的
    //                             修饰键状态：held 变化时迁移（见下表），未变则无操作；
    //   pointerLeft()            指针真正离开 → 停两计时器、清悬浮与链接态、modifierHeld 复位。
    // 修饰键必须由键盘事件显式推送：指针静止时按/松 ⌘ 不产生 HoverHandler point 事件
    // （Qt 6.12 实测），仅靠 pointer 事件无法迁移状态。
    //   held 真 → modifierHeld=true：停 500ms 普通悬浮、清文档弹窗（hover.ts:227 让位）、
    //             若 pointerInside 则启 150ms 链接探测；
    //   held 假 → modifierHeld=false：停 150ms 链接探测、清链接态、若 pointerInside 则重启
    //             500ms 普通悬浮（松开 ⌘ 后文档弹窗自动恢复）。
    // 切文档 / 编辑文本时停计时器并清 pending（旧 offset 不得对新文档发起请求）。
    Q_INVOKABLE void pointerMoved(int offset);
    // modifiersChanged 由窗口级 eventFilter 驱动（装在 QQuickWindow 上，焦点在任何控件时都
    // 能收到）；也可由测试/宿主直接推送。
    Q_INVOKABLE void modifiersChanged(int modifiers);
    Q_INVOKABLE void pointerLeft();

protected:
    // 窗口级事件过滤器：KeyPress/KeyRelease（修饰键跟踪）、WindowDeactivate（复位）。
    bool eventFilter(QObject *watched, QEvent *event) override;

public:
    // 仅复位 modifierHeld（键盘事件之外唯一改它的入口）。
    Q_INVOKABLE void modifiersReset();
    // 窗口失活的完整交互复位：pointerInside=false → modifierHeld=false → 停计时器、清 pending
    // 与可见态，不启动任何新计时（后台不发起 hover/link 请求）。
    Q_INVOKABLE void windowDeactivated();
    Q_INVOKABLE void requestSignature();
    Q_INVOKABLE void clearSignature();
    Q_INVOKABLE void dismiss();

    // 测试探针。
    [[nodiscard]] int hoverRequestCount() const { return m_hoverRequestCount; }
    [[nodiscard]] int signatureRequestCount() const { return m_signatureRequestCount; }

signals:
    void hoverChanged();
    void linkChanged();
    void signatureChanged();
    void statusTextChanged();
    void errorOccurred(const QString &message);

private:
    void applySignatureResult(const QJsonObject &result);
    void setStatus(const QString &status);
    void setLink(bool visible, int from, int to, const QString &info);
    void applyModifierHeld(bool held);
    void fireHoverTimer();
    void fireNavHoverTimer();
    // 上下文变化（切文档 / 编辑）时停两计时器并清 pending，避免旧 offset 发起新请求。
    void resetHoverSchedule();

    LspClient *m_lsp = nullptr;
    int m_docId = -1;
    QString m_text;
    int m_cursor = 0;

    bool m_hoverVisible = false;
    QString m_hoverText;
    int m_hoverOffset = 0;
    quint64 m_hoverGeneration = 0;

    bool m_signatureVisible = false;
    QString m_signatureLabel;
    QString m_signatureHtml;
    QString m_signatureDocumentation;
    int m_signatureActiveSignature = 0;
    int m_signatureActiveParameter = 0;
    quint64 m_signatureGeneration = 0;

    QString m_statusText;
    // 悬浮调度（去抖 + 让位状态机）。普通悬浮 500ms（hover.ts:206 hoverTime），
    // 链接态探测 150ms。
    QTimer m_hoverTimer;
    QTimer m_navHoverTimer;
    int m_pendingHoverOffset = -1;
    int m_pendingNavOffset = -1;
    bool m_pointerInside = false;
    bool m_navHeld = false;
    bool m_linkVisible = false;
    int m_linkFrom = 0;
    int m_linkTo = 0;
    QString m_linkInfo;
    quint64 m_linkGeneration = 0;
    int m_hoverRequestCount = 0;
    int m_signatureRequestCount = 0;
};

}  // namespace quickidea
