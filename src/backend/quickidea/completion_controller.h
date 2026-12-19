// 补全控制器（QI-011）：触发/取消 LSP completion、前缀过滤、键盘选中、
// 异步 resolve 文档；弹层定位与绘制在 QML（CompletionPopup.qml）。
#pragma once

#include <QtQmlIntegration/qqmlintegration.h>

#include <QJsonObject>
#include <QObject>
#include <QString>
#include <QTimer>

#include "completion_model.h"

namespace quickidea {

class LspClient;

class CompletionController : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_UNCREATABLE("CompletionController 由 WorkbenchController 持有")
    Q_PROPERTY(quickidea::CompletionModel *model READ model CONSTANT)
    Q_PROPERTY(bool visible READ visible NOTIFY visibleChanged)
    Q_PROPERTY(int currentIndex READ currentIndex WRITE setCurrentIndex NOTIFY currentIndexChanged)
    Q_PROPERTY(QString documentation READ documentation NOTIFY currentIndexChanged)
    Q_PROPERTY(QString detail READ detail NOTIFY currentIndexChanged)
    Q_PROPERTY(QString statusText READ statusText NOTIFY statusTextChanged)
    Q_PROPERTY(QString prefix READ prefix NOTIFY prefixChanged)

public:
    explicit CompletionController(LspClient *lsp, QObject *parent = nullptr);

    [[nodiscard]] CompletionModel *model() const { return m_model; }
    [[nodiscard]] bool visible() const { return m_visible; }
    [[nodiscard]] int currentIndex() const { return m_currentIndex; }
    [[nodiscard]] QString documentation() const;
    [[nodiscard]] QString detail() const;
    [[nodiscard]] QString statusText() const { return m_statusText; }
    [[nodiscard]] QString prefix() const { return m_prefix; }
    [[nodiscard]] const CompletionModel::Item *currentItem() const;

    // 外部（鼠标点击/切标签/外部同步）导致的光标或文本变化：与上次编辑后的
    // 上下文不一致就关闭弹层。本地输入路径由 handleEdit 先行更新上下文。
    void setContext(int docId, const QString &text, int cursor);
    void clearContext();
    void handleEdit(const QString &text, int cursor, const QString &insertedText);
    void requestManual();

    Q_INVOKABLE void setCurrentIndex(int index);
    Q_INVOKABLE void close();

    // 测试探针。
    [[nodiscard]] int requestCount() const { return m_requestCount; }
    [[nodiscard]] bool incomplete() const { return m_incomplete; }

signals:
    void visibleChanged();
    void currentIndexChanged();
    void prefixChanged();
    void statusTextChanged();
    void errorOccurred(const QString &message);

private:
    void request(const QString &trigger, bool manual);
    void applyResult(const QJsonObject &result, bool manual);
    void cancelPending();
    void updateFilter();
    void resolveCurrent();
    void scheduleReRequest();
    void setStatus(const QString &status);

    LspClient *m_lsp = nullptr;
    CompletionModel *m_model = nullptr;
    QTimer m_rerunTimer;
    int m_docId = -1;
    QString m_text;
    int m_cursor = 0;
    QString m_prefix;
    QString m_statusText;
    int m_currentIndex = -1;
    bool m_visible = false;
    bool m_incomplete = false;
    quint64 m_generation = 0;
    quint64 m_resolveToken = 0;
    qint64 m_pendingRequest = 0;
    int m_requestCount = 0;
};

}  // namespace quickidea
