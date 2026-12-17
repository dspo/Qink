// M1.5 视图层读屏（V4）：EditorViewAccessible——QAccessibleTextInterface /
// QAccessibleEditableTextInterface 实现与 EditorView 的工厂注册。
//
// 文本口径与 EditorView::text() 一致（剔除 IME preedit）；位置/选区读写经
// 视图的选区事务，编辑入口经视图的文本替换入口（readOnly 时 no-op）。
// 设计稿 §8。
#pragma once

#include <QAccessibleEditableTextInterface>
#include <QAccessibleObject>
#include <QAccessibleTextInterface>
#include <QPoint>
#include <QRect>
#include <QString>

namespace quickmirror::view {

class EditorView;

// 幂等安装 QAccessible 工厂（函数内 static）。EditorView 构造时调用一次。
void installEditorViewAccessibleFactory();

class EditorViewAccessible : public QAccessibleObject,
                             public QAccessibleTextInterface,
                             public QAccessibleEditableTextInterface
{
public:
    explicit EditorViewAccessible(EditorView* view);

    // ---- QAccessibleInterface ----
    [[nodiscard]] QAccessible::Role role() const override;
    [[nodiscard]] int childCount() const override;
    [[nodiscard]] QAccessibleInterface* child(int index) const override;
    [[nodiscard]] int indexOfChild(const QAccessibleInterface* child) const override;
    [[nodiscard]] QAccessibleInterface* parent() const override;
    [[nodiscard]] QAccessible::State state() const override;
    [[nodiscard]] QString text(QAccessible::Text type) const override;
    void* interface_cast(QAccessible::InterfaceType type) override;

    // ---- QAccessibleTextInterface ----
    void selection(int selectionIndex, int* startOffset, int* endOffset) const override;
    [[nodiscard]] int selectionCount() const override;
    void addSelection(int startOffset, int endOffset) override;
    void removeSelection(int selectionIndex) override;
    void setSelection(int selectionIndex, int startOffset, int endOffset) override;
    [[nodiscard]] int cursorPosition() const override;
    void setCursorPosition(int position) override;
    [[nodiscard]] QString text(int startOffset, int endOffset) const override;
    [[nodiscard]] QString textBeforeOffset(int offset, QAccessible::TextBoundaryType boundaryType,
                                           int* startOffset, int* endOffset) const override;
    [[nodiscard]] QString textAfterOffset(int offset, QAccessible::TextBoundaryType boundaryType,
                                          int* startOffset, int* endOffset) const override;
    [[nodiscard]] QString textAtOffset(int offset, QAccessible::TextBoundaryType boundaryType,
                                       int* startOffset, int* endOffset) const override;
    [[nodiscard]] int characterCount() const override;
    [[nodiscard]] QRect characterRect(int offset) const override;
    [[nodiscard]] int offsetAtPoint(const QPoint& point) const override;
    void scrollToSubstring(int startIndex, int endIndex) override;
    [[nodiscard]] QString attributes(int offset, int* startOffset, int* endOffset) const override;

    // ---- QAccessibleEditableTextInterface ----
    void deleteText(int startOffset, int endOffset) override;
    void insertText(int offset, const QString& text) override;
    void replaceText(int startOffset, int endOffset, const QString& text) override;

private:
    // 读屏文本：不含 preedit（与 EditorView::text() 同源）。
    [[nodiscard]] QString accessibleText() const;

    EditorView* m_view = nullptr;
};

} // namespace quickmirror::view