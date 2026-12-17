#include "quickmirror/view/shared_editor_state.h"

#include <utility>

#include "quickmirror/view/editor_view.h"

namespace quickmirror::view {

SharedEditorState::SharedEditorState(QObject* parent)
    : QObject(parent)
{
}

SharedEditorState::~SharedEditorState()
{
    const QVector<EditorView*> views = m_views;
    for (EditorView* view : views) {
        detach(view);
    }
}

bool SharedEditorState::attach(EditorView* view)
{
    if (view == nullptr || m_views.contains(view)) {
        return false;
    }
    if (!m_views.isEmpty()) {
        EditorView* primary = m_views.first();
        if (primary != nullptr && view->text() != primary->text()) {
            view->setText(primary->text());
        }
    }
    m_views.append(view);
    view->m_sharedState = this;
    connect(view, &EditorView::sharedDocumentChanged, this,
            [this, view](const ChangeSet& changes, bool addToHistory) {
                broadcast(view, changes, addToHistory);
            });
    connect(view, &QObject::destroyed, this, [this, view]() { detach(view); });
    return true;
}

void SharedEditorState::detach(EditorView* view)
{
    if (view == nullptr || !m_views.contains(view)) {
        return;
    }
    m_views.removeAll(view);
    if (view->m_sharedState == this) {
        view->m_sharedState = nullptr;
    }
    disconnect(view, nullptr, this, nullptr);
}

void SharedEditorState::broadcast(EditorView* source, const ChangeSet& changes, bool addToHistory)
{
    for (EditorView* view : std::as_const(m_views)) {
        if (view == source || view == nullptr) {
            continue;
        }
        if (!view->applySharedChanges(changes, addToHistory)) {
            // 长度失配（例如视图间不同步后的恢复）：整文档重同步，不重入广播。
            view->m_applyingShared = true;
            view->setText(source != nullptr ? source->text() : QString());
            view->m_applyingShared = false;
        }
    }
}

} // namespace quickmirror::view
