#include "hover_controller.h"

#include <QJsonArray>
#include <QJsonObject>
#include <QJsonValue>
#include <QKeyEvent>
#include <QRegularExpression>
#include <algorithm>

#include "location_model.h"
#include "lsp_client.h"
#include "navigation_modifiers.h"
#include "text_positions.h"

namespace quickidea {

namespace {

// 首个 Markdown 围栏代码块（``` 或 ~~~，可选语言标签），对标 OpenIDEA
// markdown.ts:78 的 /^\s*(```|~~~)[ \t]*([\w+#.-]*)[^\n]*\n([\s\S]*?)\n\s*\1/m。
// 函数内惰性构造，规避静态初始化期可能抛出（BND-SYS 口径）。
[[nodiscard]] const QRegularExpression &fencePattern() {
    static const QRegularExpression pattern(
        QStringLiteral("^\\s*(```|~~~)[ \\t]*([\\w+#.-]*)[^\\n]*\\n([\\s\\S]*?)\\n\\s*\\1"),
        QRegularExpression::MultilineOption);
    return pattern;
}

// 悬浮去抖时长（hover.ts:206 hoverTime 默认 500ms）与链接态探测去抖。
constexpr int kHoverDelayMs = 500;
constexpr int kNavHoverDelayMs = 150;

// 对标 OpenIDEA markdown.ts:75-100 declarationSummary：取首个围栏代码块（≤ kSummaryMaxLines
// 行，超出截断并追加 …）；无围栏时回退到首段纯文本（≤ 200 字符）。用于链接态精简签名。
[[nodiscard]] QString declarationSummary(const QString &text) {
    const QRegularExpressionMatch fence = fencePattern().match(text);
    if (fence.hasMatch()) {
        const QStringList lines = fence.captured(3).trimmed().split(QLatin1Char('\n'));
        constexpr qsizetype kSummaryMaxLines = 6;
        QStringList shown;
        for (qsizetype i = 0; i < lines.size() && i < kSummaryMaxLines; ++i) {
            shown.append(lines.at(i));
        }
        QString out = shown.join(QLatin1Char('\n'));
        if (lines.size() > kSummaryMaxLines) {
            out += QLatin1Char('\n');
            out += QStringLiteral("…");
        }
        return out;
    }
    const QString para =
        text.trimmed().split(QRegularExpression(QStringLiteral("\\n\\s*\\n"))).first().trimmed();
    return para.size() > 200 ? para.left(199) + QStringLiteral("…") : para;
}

[[nodiscard]] QString markupText(const QJsonValue &value) {
    if (value.isString()) {
        return value.toString();
    }
    if (value.isObject()) {
        return value.toObject().value(QStringLiteral("value")).toString();
    }
    return {};
}

[[nodiscard]] QString markupContents(const QJsonValue &value) {
    if (value.isArray()) {
        QStringList parts;
        for (const auto &item : value.toArray()) {
            const QString text = markupText(item);
            if (!text.isEmpty()) {
                parts.append(text);
            }
        }
        return parts.join(QLatin1Char('\n'));
    }
    return markupText(value);
}

[[nodiscard]] bool isSignatureTrigger(const QString &inserted) {
    if (inserted.isEmpty()) {
        return false;
    }
    const QChar last = inserted.at(inserted.size() - 1);
    return inserted.contains(QLatin1Char('(')) || last == QLatin1Char(',');
}

}  // namespace

HoverController::HoverController(LspClient *lsp, QObject *parent) : QObject(parent), m_lsp(lsp) {
    m_hoverTimer.setSingleShot(true);
    m_hoverTimer.setInterval(kHoverDelayMs);
    m_navHoverTimer.setSingleShot(true);
    m_navHoverTimer.setInterval(kNavHoverDelayMs);
    connect(&m_hoverTimer, &QTimer::timeout, this, &HoverController::fireHoverTimer);
    connect(&m_navHoverTimer, &QTimer::timeout, this, &HoverController::fireNavHoverTimer);
}

void HoverController::setStatus(const QString &status) {
    if (m_statusText == status) {
        return;
    }
    m_statusText = status;
    emit statusTextChanged();
}

void HoverController::setContext(const DocumentContext &context) {
    const int clampedCursor = std::clamp(context.cursor, 0, std::max(0, context.documentLength()));
    if (context.docId != m_context.docId || context.path != m_context.path ||
        context.version != m_context.version) {
        clearHover();
        clearSignature();
        // 切换文档：停掉旧文档的悬浮/链接计时器与 pending（否则旧 offset 会对新文档发起请求）；
        // 链接态下划线/提示不得残留到新文档（上游 linkField 在 docChanged 时清空）。
        resetHoverSchedule();
        clearLink();
        m_context = context;
        m_context.cursor = clampedCursor;
        return;
    }
    const bool cursorChanged = clampedCursor != m_context.cursor;
    m_context = context;
    m_context.cursor = clampedCursor;
    if (cursorChanged && m_signatureVisible) {
        clearSignature();
    }
}

void HoverController::clearContext() {
    clearHover();
    clearSignature();
    resetHoverSchedule();
    clearLink();
    m_context = DocumentContext{};
}

void HoverController::handleEdit(int cursor, quint64 version, const QString &insertedText) {
    m_context.cursor = std::clamp(cursor, 0, std::max(0, m_context.documentLength()));
    m_context.version = version;
    if (m_hoverVisible) {
        clearHover();
    }
    // 文档编辑后旧的词边界下划线已错位（上游 linkField：docChanged → null）；
    // 编辑前的悬浮/链接计时器与 pending 一并作废，避免用旧 offset 对新文本发起请求。
    resetHoverSchedule();
    clearLink();
    if (isSignatureTrigger(insertedText)) {
        requestSignature();
    } else if (m_signatureVisible) {
        // 输入其他字符（含换行/')'）不再刷新的情况下关闭签名；继续输入逗号/空格
        // 参数仍由上面的触发分支刷新。
        if (insertedText.contains(QLatin1Char('\n')) || insertedText.contains(QLatin1Char(')')) ||
            insertedText.isEmpty()) {
            clearSignature();
        }
    }
}

void HoverController::requestHoverAt(int offset) {
    if (m_lsp == nullptr || m_context.docId < 0) {
        return;
    }
    const int clamped = std::clamp(offset, 0, std::max(0, m_context.documentLength()));
    const TextPosition position = m_context.positionAt(clamped);
    const quint64 generation = ++m_hoverGeneration;
    ++m_hoverRequestCount;
    setStatus(QStringLiteral("查询悬浮…"));
    m_lsp->hover(m_context.docId, position.line, position.col,
                 [this, generation, clamped](const RpcResult &result) {
                     if (generation != m_hoverGeneration) {
                         return;
                     }
                     setStatus({});
                     if (!result.ok || !result.result.isObject()) {
                         clearHover();
                         return;
                     }
                     const QJsonObject object = result.result.toObject();
                     const QString text =
                         markupContents(object.value(QStringLiteral("contents"))).trimmed();
                     if (text.isEmpty()) {
                         clearHover();
                         return;
                     }
                     m_hoverText = text;
                     m_hoverOffset = clamped;
                     m_hoverVisible = true;
                     emit hoverChanged();
                 });
}

void HoverController::requestHoverAtCursor() { requestHoverAt(m_context.cursor); }

void HoverController::clearHover() {
    ++m_hoverGeneration;
    if (!m_hoverVisible && m_hoverText.isEmpty()) {
        return;
    }
    m_hoverVisible = false;
    m_hoverText.clear();
    emit hoverChanged();
}

void HoverController::requestSignature() {
    if (m_lsp == nullptr || m_context.docId < 0) {
        return;
    }
    const TextPosition position = m_context.positionAt(m_context.cursor);
    const quint64 generation = ++m_signatureGeneration;
    ++m_signatureRequestCount;
    m_lsp->signatureHelp(m_context.docId, position.line, position.col,
                         [this, generation](const RpcResult &result) {
                             if (generation != m_signatureGeneration) {
                                 return;
                             }
                             if (!result.ok || !result.result.isObject()) {
                                 clearSignature();
                                 return;
                             }
                             applySignatureResult(result.result.toObject());
                         });
}

void HoverController::applySignatureResult(const QJsonObject &result) {
    const QJsonArray signatures = result.value(QStringLiteral("signatures")).toArray();
    if (signatures.isEmpty()) {
        clearSignature();
        return;
    }
    int active = result.value(QStringLiteral("activeSignature")).toInt(0);
    if (active < 0 || active >= signatures.size()) {
        active = 0;
    }
    const QJsonObject signature = signatures.at(active).toObject();
    const QString label = signature.value(QStringLiteral("label")).toString();
    if (label.isEmpty()) {
        clearSignature();
        return;
    }
    int activeParam = result.value(QStringLiteral("activeParameter")).toInt(0);
    const QJsonArray parameters = signature.value(QStringLiteral("parameters")).toArray();
    if (activeParam < 0 || activeParam >= parameters.size()) {
        activeParam = 0;
    }
    QString html = escapeHtml(label);
    if (!parameters.isEmpty()) {
        const QJsonArray range = parameters.at(activeParam).toArray();
        if (range.size() >= 2) {
            const int start = std::clamp(range.at(0).toInt(), 0, static_cast<int>(label.size()));
            const int end = std::clamp(range.at(1).toInt(), start, static_cast<int>(label.size()));
            html = escapeHtml(label.left(start)) + QStringLiteral("<b>") +
                   escapeHtml(label.mid(start, end - start)) + QStringLiteral("</b>") +
                   escapeHtml(label.mid(end));
        }
    }
    m_signatureLabel = label;
    m_signatureHtml = html;
    m_signatureDocumentation = markupText(signature.value(QStringLiteral("documentation")));
    m_signatureActiveSignature = active;
    m_signatureActiveParameter = activeParam;
    m_signatureVisible = true;
    emit signatureChanged();
}

void HoverController::clearSignature() {
    ++m_signatureGeneration;
    if (!m_signatureVisible && m_signatureLabel.isEmpty()) {
        return;
    }
    m_signatureVisible = false;
    m_signatureLabel.clear();
    m_signatureHtml.clear();
    m_signatureDocumentation.clear();
    m_signatureActiveSignature = 0;
    m_signatureActiveParameter = 0;
    emit signatureChanged();
}

void HoverController::dismiss() {
    clearHover();
    clearSignature();
    clearLink();
}

// ---- 悬浮调度（去抖 + 让位状态机）----
// 两个正交状态 pointerInside / modifierHeld：QML 用单个 HoverHandler（接受任意修饰键）
// 透传 pointerMoved(offset, modifiers) 与 pointerLeft()，修饰键从事件点读取，不依赖两个
// 互斥 handler 的信号顺序。对标 OpenIDEA hover.ts:143 hoverYields（按住主修饰键时文档弹窗
// 让位）与 navigationModifier.ts（held 与 pointer 各自独立维护）。

void HoverController::resetHoverSchedule() {
    m_hoverTimer.stop();
    m_navHoverTimer.stop();
    m_pendingHoverOffset = -1;
    m_pendingNavOffset = -1;
}

// 修饰键让位迁移：进入/退出链接态（hover.ts:227 hoverYieldsToNavigation 对称）。
void HoverController::applyModifierHeld(bool held) {
    if (held == m_navHeld) {
        return;
    }
    m_navHeld = held;
    if (held) {
        m_hoverTimer.stop();
        clearHover();
        if (m_pointerInside && m_pendingNavOffset >= 0) {
            m_navHoverTimer.start();
        }
    } else {
        m_navHoverTimer.stop();
        clearLink();
        if (m_pointerInside && m_pendingHoverOffset >= 0) {
            m_hoverTimer.start();
        }
    }
}

void HoverController::pointerMoved(int offset) {
    m_pointerInside = true;
    // 指针事件也携带位置：两种状态下的 pending 都更新，修饰键切换时才能立即用上。
    m_pendingHoverOffset = offset;
    m_pendingNavOffset = offset;
    if (m_navHeld) {
        m_navHoverTimer.start();
    } else {
        m_hoverTimer.start();
    }
}

void HoverController::modifiersChanged(int modifiers) {
    // 与鼠标导航手势同一口径（navigation_modifiers.h isNavigationGesture）：
    // 主修饰键 ∧ ¬alt ∧ ¬shift ∧ ¬对侧修饰键。Alt+⌘ 等组合不进入链接态。
    applyModifierHeld(isNavigationGesture(modifiers));
}

void HoverController::pointerLeft() {
    // 只清指针态与可见态；modifierHeld 由键盘事件拥有（按住 ⌘ 移出再移回应直接恢复链接态）。
    m_pointerInside = false;
    resetHoverSchedule();
    clearHover();
    clearLink();
}

// 仅复位 modifierHeld：键盘事件之外唯一允许改它的入口（release 收不到时）。
// 对标 OpenIDEA navigationModifier.ts onBlur → setHeld(false)。
void HoverController::modifiersReset() { applyModifierHeld(false); }

// 窗口失活（Cmd+Tab / 切应用）的完整交互复位：后台不得再发起 hover/link 请求，也不得让
// 弹窗在后台出现。顺序很重要——先把 pointerInside 置 false 再复位 modifierHeld，这样
// applyModifierHeld(false) 不会按「指针仍在编辑区」重启 500ms 计时器；最后停两计时器、
// 清 pending 与可见态。
void HoverController::windowDeactivated() {
    m_pointerInside = false;
    modifiersReset();
    resetHoverSchedule();
    clearHover();
    clearLink();
}

// 窗口级修饰键跟踪（对标 OpenIDEA window-wide keydown/keyup）：装在 QQuickWindow 上，焦点在
// 任何控件（FindBar/侧栏/菜单）时都能收到。Qt 对修饰键自身的 Press/Release，modifiers()
// 不反映该键（Press 不含、Release 含），按被按下的键显式修正。
bool HoverController::eventFilter(QObject *watched, QEvent *event) {
    const QEvent::Type type = event->type();
    if (type == QEvent::KeyPress || type == QEvent::KeyRelease) {
        auto *keyEvent = static_cast<QKeyEvent *>(event);
        if (!keyEvent->isAutoRepeat()) {
            auto mods = keyEvent->modifiers();
            const bool release = type == QEvent::KeyRelease;
            switch (static_cast<Qt::Key>(keyEvent->key())) {
                case Qt::Key_Meta:
                    mods = release ? (mods & ~Qt::MetaModifier) : (mods | Qt::MetaModifier);
                    break;
                case Qt::Key_Control:
                    mods = release ? (mods & ~Qt::ControlModifier) : (mods | Qt::ControlModifier);
                    break;
                case Qt::Key_Alt:
                    mods = release ? (mods & ~Qt::AltModifier) : (mods | Qt::AltModifier);
                    break;
                case Qt::Key_Shift:
                    mods = release ? (mods & ~Qt::ShiftModifier) : (mods | Qt::ShiftModifier);
                    break;
                default:
                    break;
            }
            modifiersChanged(static_cast<int>(mods));
        }
    } else if (type == QEvent::WindowDeactivate) {
        windowDeactivated();
    }
    return QObject::eventFilter(watched, event);
}

void HoverController::fireHoverTimer() {
    if (!m_pointerInside || m_navHeld || m_pendingHoverOffset < 0) {
        return;
    }
    requestHoverAt(m_pendingHoverOffset);
}

void HoverController::fireNavHoverTimer() {
    if (!m_pointerInside || !m_navHeld || m_pendingNavOffset < 0) {
        return;
    }
    requestLinkAt(m_pendingNavOffset);
}

// ⌘/Ctrl 悬浮链接态（对标 OpenIDEA navigation.ts:372-383 probeNavigation）：以 lsp_goto
// 探测 offset 处是否有导航目标，有则对词边界范围加下划线，并并行请求 hover 取
// 首个围栏代码块作为精简签名（navigation.ts:488-491）。无目标时不显示，与 IDEA 一致。
void HoverController::requestLinkAt(int offset) {
    const int docLength = std::max(0, m_context.documentLength());
    if (m_lsp == nullptr || m_context.docId < 0 || docLength == 0) {
        clearLink();
        return;
    }
    const int clamped = std::clamp(offset, 0, docLength);
    const TextPosition position = m_context.positionAt(clamped);
    const QString line = m_context.lineTextAt(clamped);
    const int col = std::clamp(position.col, 0, static_cast<int>(line.size()));
    int fromCol = col;
    while (fromCol > 0 && isWordChar(line.at(fromCol - 1))) {
        --fromCol;
    }
    int toCol = col;
    while (toCol < static_cast<int>(line.size()) && isWordChar(line.at(toCol))) {
        ++toCol;
    }
    const int lineStart = clamped - position.col;
    const int from = lineStart + fromCol;
    const int to = lineStart + toCol;
    if (from >= to) {
        clearLink();
        return;
    }
    if (m_linkVisible && m_linkFrom == from && m_linkTo == to) {
        return;
    }
    ++m_linkGeneration;
    const quint64 generation = m_linkGeneration;
    m_lsp->gotoLocation(
        m_context.docId, position.line, position.col, QStringLiteral("definition"),
        [this, generation, from, to, position](const RpcResult &result) {
            if (generation != m_linkGeneration) {
                return;
            }
            // OpenIDEA probeNavigation：goto 返回非空即可导航。
            const QJsonValue targets = result.result;
            const bool navigable =
                targets.isArray() ? !targets.toArray().isEmpty() : targets.isObject();
            if (!result.ok || !navigable) {
                setLink(false, 0, 0, {});
                return;
            }
            setLink(true, from, to, {});
            // 精简签名不阻塞下划线（navigation.ts:488）。
            m_lsp->hover(m_context.docId, position.line, position.col,
                         [this, generation](const RpcResult &hoverResult) {
                             if (generation != m_linkGeneration || !hoverResult.ok) {
                                 return;
                             }
                             const QString text = markupContents(
                                 hoverResult.result.toObject().value(QStringLiteral("contents")));
                             const QString summary = declarationSummary(text);
                             if (!summary.isEmpty()) {
                                 setLink(true, m_linkFrom, m_linkTo, summary);
                             }
                         });
        });
}

void HoverController::clearLink() {
    ++m_linkGeneration;
    if (!m_linkVisible) {
        return;
    }
    m_linkVisible = false;
    m_linkInfo.clear();
    emit linkChanged();
}

void HoverController::setLink(bool visible, int from, int to, const QString &info) {
    if (m_linkVisible == visible && m_linkFrom == from && m_linkTo == to && m_linkInfo == info) {
        return;
    }
    m_linkVisible = visible;
    m_linkFrom = from;
    m_linkTo = to;
    m_linkInfo = info;
    emit linkChanged();
}

}  // namespace quickidea
