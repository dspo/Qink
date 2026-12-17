// 多视图共享 EditorState（QM-BASE-4）：最小通用 API。
// 多个 EditorView 通过本对象加入同一文档组：共享文档内容与增量事务历史，
// 每个视图保留各自的选区、光标、视口/滚动与查找状态；任何视图的文档事务
// （本地编辑/撤销/applyChanges）同步到其余视图并在对端映射选区。
#pragma once

#include <QObject>
#include <QVector>

#include <quickmirror/core/changeset.h>

namespace quickmirror::view {

class EditorView;

class SharedEditorState : public QObject
{
    Q_OBJECT

public:
    explicit SharedEditorState(QObject* parent = nullptr);
    ~SharedEditorState() override;

    // 加入共享组：若组内已有视图，新视图先同步为组内当前文档文本（选区复位）。
    // 已加入返回 false。视图销毁时自动移除。
    bool attach(EditorView* view);
    void detach(EditorView* view);
    [[nodiscard]] QVector<EditorView*> views() const { return m_views; }

private:
    void broadcast(EditorView* source, const ChangeSet& changes, bool addToHistory);

    QVector<EditorView*> m_views;
};

} // namespace quickmirror::view
