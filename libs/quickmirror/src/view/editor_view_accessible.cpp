#include "editor_view_accessible.h"

#include "quickmirror/view/editor_view.h"

#include <QAccessible>
#include <QAccessibleEvent>
#include <QQuickWindow>
#include <QTextBoundaryFinder>

#include <algorithm>
#include <cmath>
#include <utility>

namespace quickmirror::view {

namespace {

struct TextRange
{
    int start = 0;
    int end = 0;
};

int clampOffset(int offset, int length) { return std::clamp(offset, 0, length); }

// QAccessibleTextInterface 的偏移约定：-1 表示文本长度，-2 表示光标位置；
// 其余值夹取到 [0, length]（Qt 文档 textAtOffset/textBeforeOffset/textAfterOffset）。
int normalizeOffset(int offset, int cursor, int length)
{
    if (offset == -2) {
        return clampOffset(cursor, length);
    }
    if (offset == -1) {
        return length;
    }
    return clampOffset(offset, length);
}

TextRange charRangeAt(int offset, int length)
{
    if (length == 0 || offset >= length) {
        return {length, length};
    }
    return {offset, offset + 1};
}

TextRange wordRangeAt(const QString& text, int offset)
{
    const int length = static_cast<int>(text.size());
    if (length == 0) {
        return {};
    }
    QTextBoundaryFinder finder(QTextBoundaryFinder::Word, text);
    finder.setPosition(offset);
    int start = offset;
    if (!finder.isAtBoundary()) {
        start = static_cast<int>(finder.toPreviousBoundary());
    }
    if (start < 0) {
        start = 0;
    }
    const int next = static_cast<int>(finder.toNextBoundary());
    return {start, next < 0 ? length : next};
}

TextRange sentenceRangeAt(const QString& text, int offset)
{
    const int length = static_cast<int>(text.size());
    if (length == 0) {
        return {};
    }
    QTextBoundaryFinder finder(QTextBoundaryFinder::Sentence, text);
    finder.setPosition(offset);
    int start = offset;
    if (!finder.isAtBoundary()) {
        start = static_cast<int>(finder.toPreviousBoundary());
    }
    if (start < 0) {
        start = 0;
    }
    const int next = static_cast<int>(finder.toNextBoundary());
    return {start, next < 0 ? length : next};
}

// 纯文本里段落即行（换行分隔）；行边界找不到换行时以文本首尾为界。
TextRange lineRangeAt(const QString& text, int offset)
{
    const int length = static_cast<int>(text.size());
    if (length == 0) {
        return {};
    }
    int start = 0;
    if (offset > 0) {
        start = static_cast<int>(text.lastIndexOf(QLatin1Char('\n'), offset - 1)) + 1;
    }
    const int newlineAfter = static_cast<int>(text.indexOf(QLatin1Char('\n'), offset));
    const int end = newlineAfter < 0 ? length : newlineAfter;
    return {std::min(start, end), end};
}

TextRange boundaryRangeAt(const QString& text, int offset, QAccessible::TextBoundaryType type)
{
    const int length = static_cast<int>(text.size());
    switch (type) {
    case QAccessible::CharBoundary:
        return charRangeAt(offset, length);
    case QAccessible::WordBoundary:
        return wordRangeAt(text, offset);
    case QAccessible::SentenceBoundary:
        return sentenceRangeAt(text, offset);
    case QAccessible::LineBoundary:
    case QAccessible::ParagraphBoundary:
        return lineRangeAt(text, offset);
    case QAccessible::NoBoundary:
    default:
        return {0, length};
    }
}

QString rangeText(const QString& text, TextRange range, int* startOffset, int* endOffset)
{
    if (startOffset) {
        *startOffset = range.start;
    }
    if (endOffset) {
        *endOffset = range.end;
    }
    return text.mid(range.start, range.end - range.start);
}

QAccessibleInterface* editorViewAccessibleFactory(const QString& classname, QObject* object)
{
    // 类名是元对象全名（quickmirror::view::EditorView）；测试探针等子类类名
    // 不同，因此类名只作快速路径，qobject_cast 是权威判定（同时覆盖子类）。
    const bool knownClassName = classname == QLatin1String("quickmirror::view::EditorView")
                                || classname == QLatin1String("EditorView");
    if (!knownClassName
        && !(object && object->inherits(EditorView::staticMetaObject.className()))) {
        return nullptr;
    }
    if (auto* view = qobject_cast<EditorView*>(object)) {
        return new EditorViewAccessible(view);
    }
    return nullptr;
}

} // namespace

void installEditorViewAccessibleFactory()
{
    static const bool installed = [] {
        QAccessible::installFactory(&editorViewAccessibleFactory);
        return true;
    }();
    Q_UNUSED(installed);
}

EditorViewAccessible::EditorViewAccessible(EditorView* view)
    : QAccessibleObject(view)
    , m_view(view)
{
}

QString EditorViewAccessible::accessibleText() const { return m_view->text(); }

QAccessible::Role EditorViewAccessible::role() const { return QAccessible::EditableText; }

int EditorViewAccessible::childCount() const { return 0; }

QAccessibleInterface* EditorViewAccessible::child(int) const { return nullptr; }

int EditorViewAccessible::indexOfChild(const QAccessibleInterface*) const { return -1; }

QAccessibleInterface* EditorViewAccessible::parent() const
{
    if (QQuickItem* parentItem = m_view->parentItem()) {
        return QAccessible::queryAccessibleInterface(parentItem);
    }
    return nullptr;
}

QAccessible::State EditorViewAccessible::state() const
{
    QAccessible::State st;
    st.focusable = true;
    st.focused = m_view->hasActiveFocus();
    st.editable = !m_view->readOnly();
    st.readOnly = m_view->readOnly();
    st.selectableText = true;
    st.multiLine = true;
    return st;
}

QString EditorViewAccessible::text(QAccessible::Text type) const
{
    switch (type) {
    case QAccessible::Value:
        return accessibleText();
    case QAccessible::Name:
        return m_view->objectName();
    default:
        return QString();
    }
}

void* EditorViewAccessible::interface_cast(QAccessible::InterfaceType type)
{
    if (type == QAccessible::TextInterface) {
        return static_cast<QAccessibleTextInterface*>(this);
    }
    if (type == QAccessible::EditableTextInterface) {
        return static_cast<QAccessibleEditableTextInterface*>(this);
    }
    return QAccessibleObject::interface_cast(type);
}

void EditorViewAccessible::selection(int selectionIndex, int* startOffset, int* endOffset) const
{
    const int length = characterCount();
    const int from = std::min(m_view->selectionStart(), length);
    const int to = std::min(m_view->selectionEnd(), length);
    if (selectionIndex != 0 || to <= from) {
        if (startOffset) {
            *startOffset = 0;
        }
        if (endOffset) {
            *endOffset = 0;
        }
        return;
    }
    if (startOffset) {
        *startOffset = from;
    }
    if (endOffset) {
        *endOffset = to;
    }
}

int EditorViewAccessible::selectionCount() const
{
    const int length = characterCount();
    const int from = std::min(m_view->selectionStart(), length);
    const int to = std::min(m_view->selectionEnd(), length);
    return to > from ? 1 : 0;
}

void EditorViewAccessible::addSelection(int startOffset, int endOffset)
{
    setSelection(0, startOffset, endOffset);
}

void EditorViewAccessible::removeSelection(int selectionIndex)
{
    if (selectionIndex != 0) {
        return;
    }
    setCursorPosition(cursorPosition());
}

void EditorViewAccessible::setSelection(int selectionIndex, int startOffset, int endOffset)
{
    if (selectionIndex != 0) {
        return;
    }
    m_view->setSelectionRange(startOffset, endOffset);
}

int EditorViewAccessible::cursorPosition() const
{
    return clampOffset(m_view->cursorPosition(), characterCount());
}

void EditorViewAccessible::setCursorPosition(int position)
{
    // 组合期读屏偏移以 text()（剔除 preedit）为口径；写操作先结束组合。
    if (m_view->composing()) {
        m_view->clearPreedit();
    }
    m_view->setCursorPosition(clampOffset(position, characterCount()));
}

QString EditorViewAccessible::text(int startOffset, int endOffset) const
{
    const QString content = accessibleText();
    const int length = static_cast<int>(content.size());
    const int from = clampOffset(startOffset, length);
    const int to = clampOffset(endOffset, length);
    return content.mid(from, to - from);
}

QString EditorViewAccessible::textBeforeOffset(int offset,
                                               QAccessible::TextBoundaryType boundaryType,
                                               int* startOffset, int* endOffset) const
{
    const QString content = accessibleText();
    const int length = static_cast<int>(content.size());
    const int pos = normalizeOffset(offset, cursorPosition(), length);
    // 文档开头之前没有文本项：返回空串（Qt 文档：没有该项时返回空串）。
    if (pos <= 0) {
        return rangeText(content, {0, 0}, startOffset, endOffset);
    }
    return rangeText(content, boundaryRangeAt(content, pos - 1, boundaryType), startOffset,
                     endOffset);
}

QString EditorViewAccessible::textAfterOffset(int offset,
                                              QAccessible::TextBoundaryType boundaryType,
                                              int* startOffset, int* endOffset) const
{
    const QString content = accessibleText();
    const int length = static_cast<int>(content.size());
    const int pos = normalizeOffset(offset, cursorPosition(), length);
    // 文档末尾之后没有文本项：返回空串。
    if (pos >= length) {
        return rangeText(content, {length, length}, startOffset, endOffset);
    }
    return rangeText(content, boundaryRangeAt(content, pos + 1, boundaryType), startOffset,
                     endOffset);
}

QString EditorViewAccessible::textAtOffset(int offset, QAccessible::TextBoundaryType boundaryType,
                                           int* startOffset, int* endOffset) const
{
    const QString content = accessibleText();
    const int length = static_cast<int>(content.size());
    const int pos = normalizeOffset(offset, cursorPosition(), length);
    return rangeText(content, boundaryRangeAt(content, pos, boundaryType), startOffset, endOffset);
}

int EditorViewAccessible::characterCount() const
{
    return static_cast<int>(accessibleText().size());
}

QRect EditorViewAccessible::characterRect(int offset) const
{
    const QPointF local = m_view->pointFromPosition(clampOffset(offset, characterCount()));
    QPointF topLeft = local;
    if (QQuickWindow* window = m_view->window()) {
        topLeft = window->mapToGlobal(m_view->mapToScene(local));
    }
    const int height = std::max(1, static_cast<int>(std::ceil(m_view->rowPitch())));
    return QRect(topLeft.toPoint(), QSize(1, height));
}

int EditorViewAccessible::offsetAtPoint(const QPoint& point) const
{
    QPointF local(point);
    if (QQuickWindow* window = m_view->window()) {
        local = m_view->mapFromScene(window->mapFromGlobal(QPointF(point)));
    }
    return m_view->positionFromPoint(local);
}

void EditorViewAccessible::scrollToSubstring(int startIndex, int endIndex)
{
    Q_UNUSED(endIndex);
    const qreal pitch = m_view->rowPitch();
    if (pitch <= 0.0 || m_view->height() <= 0.0) {
        return;
    }
    const qreal y = m_view->pointFromPosition(startIndex).y();
    if (y >= 0.0 && y + pitch <= m_view->height()) {
        return;
    }
    m_view->setContentY(std::max<qreal>(0.0, m_view->contentY() + y - m_view->height() / 2.0));
}

QString EditorViewAccessible::attributes(int, int* startOffset, int* endOffset) const
{
    if (startOffset) {
        *startOffset = 0;
    }
    if (endOffset) {
        *endOffset = characterCount();
    }
    return QString();
}

void EditorViewAccessible::deleteText(int startOffset, int endOffset)
{
    m_view->replaceTextRange(startOffset, endOffset, QString());
}

void EditorViewAccessible::insertText(int offset, const QString& text)
{
    m_view->replaceTextRange(offset, offset, text);
}

void EditorViewAccessible::replaceText(int startOffset, int endOffset, const QString& text)
{
    m_view->replaceTextRange(startOffset, endOffset, text);
}

} // namespace quickmirror::view