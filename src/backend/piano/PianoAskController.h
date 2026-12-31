#pragma once

#include <QtQml/qqmlregistration.h>

#include <QList>
#include <QObject>
#include <QString>
#include <QVariantList>
#include <QVariantMap>

// 待答提问卡的交互控制器（AskCard 的数据与状态机）：
// pending 状态来自 sidecar 的 `piano.ask` 文档快照（attach 应答 / ask 事件）；
// 本题/预览页、逐题草稿、键盘导航、"焦点即意图" 与提交 payload 构造全在这里，
// QML 只做布局与最小键道转发。提交/忽略经信号交回 PianoConversation 发 op。

namespace steer::piano {

class PianoAskController : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_UNCREATABLE("PianoAskController 由 PianoConversation 持有")

    Q_PROPERTY(bool pending READ pending NOTIFY pendingChanged)
    Q_PROPERTY(QString callId READ callId NOTIFY pendingChanged)
    Q_PROPERTY(int total READ total NOTIFY viewChanged)
    Q_PROPERTY(int page READ page NOTIFY viewChanged)
    Q_PROPERTY(bool previewMode READ previewMode NOTIFY viewChanged)
    Q_PROPERTY(QString header READ header NOTIFY viewChanged)
    Q_PROPERTY(QString questionText READ questionText NOTIFY viewChanged)
    Q_PROPERTY(bool multiSelect READ multiSelect NOTIFY viewChanged)
    Q_PROPERTY(QVariantList options READ options NOTIFY viewChanged)
    Q_PROPERTY(int activeRow READ activeRow NOTIFY activeChanged)
    Q_PROPERTY(int selectionRevision READ selectionRevision NOTIFY selectionChanged)
    Q_PROPERTY(bool otherOn READ otherOn NOTIFY selectionChanged)
    Q_PROPERTY(QString otherText READ otherText NOTIFY otherTextChanged)
    Q_PROPERTY(bool canPrev READ canPrev NOTIFY viewChanged)
    Q_PROPERTY(bool lastQuestion READ lastQuestion NOTIFY viewChanged)
    Q_PROPERTY(int answeredCount READ answeredCount NOTIFY viewChanged)
    Q_PROPERTY(QVariantList previewItems READ previewItems NOTIFY viewChanged)
    Q_PROPERTY(bool submitting READ submitting NOTIFY submittingChanged)

public:
    explicit PianoAskController(QObject *parent = nullptr);

    // 服务端 pending 快照（空 map / 缺 questions = 无待答项）。同 callId 重复推送不改草稿。
    void setPending(const QVariantMap &pending);
    // 提交失败由宿主复位（否则等待服务端 ask 事件清空）。
    void setSubmitting(bool value);

    [[nodiscard]] bool pending() const { return m_pending; }
    [[nodiscard]] QString callId() const { return m_callId; }
    [[nodiscard]] int total() const { return static_cast<int>(m_questions.size()); }
    [[nodiscard]] int page() const { return m_page; }
    [[nodiscard]] bool previewMode() const { return m_previewMode; }
    [[nodiscard]] QString header() const;
    [[nodiscard]] QString questionText() const;
    [[nodiscard]] bool multiSelect() const;
    [[nodiscard]] QVariantList options() const;
    [[nodiscard]] int activeRow() const { return m_activeRow; }
    [[nodiscard]] int selectionRevision() const { return m_selectionRevision; }
    [[nodiscard]] bool otherOn() const;
    [[nodiscard]] QString otherText() const;
    [[nodiscard]] bool canPrev() const;
    [[nodiscard]] bool lastQuestion() const;
    [[nodiscard]] int answeredCount() const;
    [[nodiscard]] QVariantList previewItems() const;
    [[nodiscard]] bool submitting() const { return m_submitting; }

    // 选项行选中态：QML delegate 绑 selectionRevision 后调用（模型行按 index 查找）。
    [[nodiscard]] Q_INVOKABLE bool selectedAt(int index) const;

    Q_INVOKABLE void pickOption(int index);
    Q_INVOKABLE void moveActive(int delta);
    Q_INVOKABLE void focusOther();
    Q_INVOKABLE void setOtherText(const QString &text);
    Q_INVOKABLE void next();
    Q_INVOKABLE void prev();
    Q_INVOKABLE void back();
    Q_INVOKABLE void ignore();
    Q_INVOKABLE void submit();
    Q_INVOKABLE void editQuestion(int index);
    // QML 键道统一入口：inOther = 焦点在 Other 输入框、atStart = 光标在开头。
    Q_INVOKABLE bool handleKey(int key, int modifiers, bool inOther, bool atStart);

signals:
    void pendingChanged();
    void viewChanged();
    void selectionChanged();
    void activeChanged();
    void otherTextChanged();
    void submittingChanged();
    void submitRequested(const QString &callId, const QVariantList &answers);
    void cancelRequested(const QString &callId);
    void focusCardRequested();
    void otherFocusRequested();

private:
    struct Option {
        QString label;
        QString description;
        QString recommendedReason;
    };
    struct Question {
        QString question;
        QString header;
        bool multiSelect = false;
        QList<Option> options;
    };
    struct Draft {
        int picked = -1;
        QList<int> checked;
        QString otherText;
        bool otherOn = false;
    };

    [[nodiscard]] const Question *currentQuestion() const;
    [[nodiscard]] const Draft *currentDraft() const;
    [[nodiscard]] Draft *currentDraft();
    [[nodiscard]] bool draftEmpty(const Draft &draft) const;
    [[nodiscard]] bool draftHasValue(const Draft &draft, const Question &question) const;
    [[nodiscard]] QVariantMap answerFor(int questionIndex) const;
    bool focusAsIntent();
    void advance();
    void goPrev();
    void leavePage();
    void enterPreview();
    void resetAll();

    QList<Question> m_questions;
    QList<Draft> m_drafts;
    QString m_callId;
    bool m_pending = false;
    int m_page = 0;
    bool m_previewMode = false;
    int m_activeRow = -1;
    bool m_navigated = false;
    int m_selectionRevision = 0;
    bool m_submitting = false;
};

}  // namespace steer::piano
