#include "PianoAskController.h"

#include <QVariant>
#include <Qt>
#include <algorithm>

namespace steer::piano {

PianoAskController::PianoAskController(QObject *parent) : QObject(parent) {}

void PianoAskController::setPending(const QVariantMap &pending) {
    const QString callId = pending.value(QStringLiteral("callId")).toString();
    const QVariantList rawQuestions = pending.value(QStringLiteral("questions")).toList();
    if (callId.isEmpty() || rawQuestions.isEmpty()) {
        if (m_pending || !m_callId.isEmpty() || !m_questions.isEmpty()) resetAll();
        if (m_submitting) setSubmitting(false);
        return;
    }
    if (m_pending && callId == m_callId) return;  // 同一提问重复快照：保留草稿

    QList<Question> questions;
    for (const QVariant &questionValue : rawQuestions) {
        const QVariantMap questionMap = questionValue.toMap();
        Question question;
        question.question = questionMap.value(QStringLiteral("question")).toString();
        question.header = questionMap.value(QStringLiteral("header")).toString();
        question.multiSelect = questionMap.value(QStringLiteral("multiSelect")).toBool();
        const QVariantList rawOptions = questionMap.value(QStringLiteral("options")).toList();
        for (const QVariant &optionValue : rawOptions) {
            const QVariantMap optionMap = optionValue.toMap();
            Option option;
            option.label = optionMap.value(QStringLiteral("label")).toString();
            option.description = optionMap.value(QStringLiteral("description")).toString();
            option.recommendedReason =
                optionMap.value(QStringLiteral("recommendedReason")).toString();
            question.options.append(std::move(option));
        }
        if (question.question.isEmpty() && question.header.isEmpty()) continue;
        questions.append(std::move(question));
    }
    if (questions.isEmpty()) {
        resetAll();
        return;
    }

    m_questions = std::move(questions);
    m_drafts.clear();
    m_drafts.reserve(m_questions.size());
    for (int i = 0; i < m_questions.size(); ++i) m_drafts.append(Draft{});
    m_callId = callId;
    m_pending = true;
    m_page = 0;
    m_previewMode = false;
    m_activeRow = -1;
    m_navigated = false;
    m_submitting = false;
    ++m_selectionRevision;
    emit pendingChanged();
    emit viewChanged();
    emit selectionChanged();
    emit activeChanged();
    emit otherTextChanged();
    emit submittingChanged();
}

void PianoAskController::setSubmitting(bool value) {
    if (m_submitting == value) return;
    m_submitting = value;
    emit submittingChanged();
}

void PianoAskController::resetAll() {
    setSubmitting(false);
    m_questions.clear();
    m_drafts.clear();
    m_callId.clear();
    m_pending = false;
    m_page = 0;
    m_previewMode = false;
    m_activeRow = -1;
    m_navigated = false;
    ++m_selectionRevision;
    emit pendingChanged();
    emit viewChanged();
    emit selectionChanged();
    emit activeChanged();
    emit otherTextChanged();
}

const PianoAskController::Question *PianoAskController::currentQuestion() const {
    if (!m_pending || m_page < 0 || m_page >= m_questions.size()) return nullptr;
    return &m_questions.at(m_page);
}

const PianoAskController::Draft *PianoAskController::currentDraft() const {
    if (!m_pending || m_page < 0 || m_page >= m_drafts.size()) return nullptr;
    return &m_drafts.at(m_page);
}

PianoAskController::Draft *PianoAskController::currentDraft() {
    if (!m_pending || m_page < 0 || m_page >= m_drafts.size()) return nullptr;
    return &m_drafts[m_page];
}

QString PianoAskController::header() const {
    const Question *q = currentQuestion();
    return q != nullptr ? q->header : QString();
}

QString PianoAskController::questionText() const {
    const Question *q = currentQuestion();
    return q != nullptr ? q->question : QString();
}

bool PianoAskController::multiSelect() const {
    const Question *q = currentQuestion();
    return q != nullptr && q->multiSelect;
}

QVariantList PianoAskController::options() const {
    QVariantList out;
    const Question *q = currentQuestion();
    if (q == nullptr || m_previewMode) return out;
    out.reserve(q->options.size());
    for (const Option &option : q->options) {
        QVariantMap row;
        row.insert(QStringLiteral("label"), option.label);
        row.insert(QStringLiteral("description"), option.description);
        row.insert(QStringLiteral("recommendedReason"), option.recommendedReason);
        row.insert(QStringLiteral("hasRecommended"), !option.recommendedReason.isEmpty());
        out.append(row);
    }
    return out;
}

bool PianoAskController::otherOn() const {
    const Draft *draft = currentDraft();
    return draft != nullptr && draft->otherOn;
}

QString PianoAskController::otherText() const {
    const Draft *draft = currentDraft();
    return draft != nullptr ? draft->otherText : QString();
}

bool PianoAskController::canPrev() const {
    if (!m_pending) return false;
    return m_previewMode || m_page > 0;
}

bool PianoAskController::lastQuestion() const {
    return m_pending && !m_previewMode && m_page + 1 >= m_questions.size();
}

bool PianoAskController::selectedAt(int index) const {
    const Question *q = currentQuestion();
    const Draft *draft = currentDraft();
    if (q == nullptr || draft == nullptr || index < 0 || index >= q->options.size()) return false;
    if (q->multiSelect) return draft->checked.contains(index);
    return draft->picked == index;
}

bool PianoAskController::draftEmpty(const Draft &draft) const {
    return draft.picked < 0 && draft.checked.isEmpty() && !draft.otherOn;
}

bool PianoAskController::draftHasValue(const Draft &draft, const Question &question) const {
    if (question.multiSelect) {
        if (!draft.checked.isEmpty()) return true;
        return draft.otherOn && !draft.otherText.trimmed().isEmpty();
    }
    if (draft.picked >= 0) return true;
    return draft.otherOn && !draft.otherText.trimmed().isEmpty();
}

int PianoAskController::answeredCount() const {
    int count = 0;
    for (int i = 0; i < m_questions.size() && i < m_drafts.size(); ++i) {
        if (draftHasValue(m_drafts.at(i), m_questions.at(i))) ++count;
    }
    return count;
}

QVariantMap PianoAskController::answerFor(int questionIndex) const {
    const Question &question = m_questions.at(questionIndex);
    const Draft &draft = m_drafts.at(questionIndex);
    const QString notes = draft.otherOn ? draft.otherText.trimmed() : QString();
    QVariantList labels;
    if (question.multiSelect) {
        QList<int> sorted = draft.checked;
        std::sort(sorted.begin(), sorted.end());
        for (int index : sorted) {
            if (index >= 0 && index < question.options.size())
                labels.append(question.options.at(index).label);
        }
    } else if (draft.picked >= 0 && draft.picked < question.options.size()) {
        labels.append(question.options.at(draft.picked).label);
    }
    if (labels.isEmpty()) {
        if (!notes.isEmpty()) {
            return QVariantMap{{QStringLiteral("kind"), QStringLiteral("custom")},
                               {QStringLiteral("text"), notes}};
        }
        return QVariantMap{{QStringLiteral("kind"), QStringLiteral("option")},
                           {QStringLiteral("labels"), QVariantList{}}};
    }
    QVariantMap answer{{QStringLiteral("kind"), QStringLiteral("option")},
                       {QStringLiteral("labels"), labels}};
    if (!notes.isEmpty()) answer.insert(QStringLiteral("text"), notes);
    return answer;
}

QVariantList PianoAskController::previewItems() const {
    QVariantList out;
    if (!m_pending || !m_previewMode) return out;
    out.reserve(m_questions.size());
    for (int i = 0; i < m_questions.size() && i < m_drafts.size(); ++i) {
        const Question &question = m_questions.at(i);
        const Draft &draft = m_drafts.at(i);
        const bool answered = draftHasValue(draft, question);
        const QVariantMap answer = answerFor(i);
        const QString kind = answer.value(QStringLiteral("kind")).toString();
        QVariantMap item;
        item.insert(QStringLiteral("index"), i);
        item.insert(QStringLiteral("indexText"),
                    QStringLiteral("%1").arg(i + 1, 2, 10, QLatin1Char('0')));
        item.insert(QStringLiteral("header"), question.header);
        item.insert(QStringLiteral("question"), question.question);
        item.insert(QStringLiteral("answered"), answered);
        item.insert(QStringLiteral("kind"), answered ? kind : QStringLiteral("empty"));
        item.insert(QStringLiteral("labels"), answer.value(QStringLiteral("labels")).toList());
        item.insert(QStringLiteral("text"), answer.value(QStringLiteral("text")).toString());
        out.append(item);
    }
    return out;
}

void PianoAskController::leavePage() {
    m_activeRow = -1;
    m_navigated = false;
    // 翻页/进预览都会换当前题：选中态与 otherOn 的 NOTIFY 统一走 selectionChanged，
    // 即便相邻题 options 同形（Repeater 不重建）也能让绑定重算。
    ++m_selectionRevision;
    emit activeChanged();
    emit selectionChanged();
}

bool PianoAskController::focusAsIntent() {
    if (!m_navigated) return false;
    const Question *q = currentQuestion();
    Draft *draft = currentDraft();
    if (q == nullptr || draft == nullptr) return false;
    if (!draftEmpty(*draft)) return false;
    if (m_activeRow < 0 || m_activeRow >= q->options.size()) return false;
    if (q->multiSelect) {
        if (!draft->checked.contains(m_activeRow)) draft->checked.append(m_activeRow);
    } else {
        draft->picked = m_activeRow;
    }
    return true;
}

void PianoAskController::advance() {
    if (!m_pending || m_previewMode) return;
    focusAsIntent();
    if (m_page + 1 < m_questions.size()) {
        ++m_page;
        leavePage();
        emit otherTextChanged();
        emit viewChanged();
        emit focusCardRequested();
        return;
    }
    enterPreview();
}

void PianoAskController::enterPreview() {
    if (!m_pending) return;
    m_previewMode = true;
    leavePage();
    emit viewChanged();
    emit focusCardRequested();
}

void PianoAskController::goPrev() {
    if (!m_pending) return;
    if (m_previewMode) {
        m_previewMode = false;
        m_page = static_cast<int>(m_questions.size()) - 1;
    } else if (m_page > 0) {
        --m_page;
    } else {
        return;
    }
    leavePage();
    emit otherTextChanged();
    emit viewChanged();
    emit focusCardRequested();
}

void PianoAskController::pickOption(int index) {
    if (!m_pending || m_previewMode) return;
    const Question *q = currentQuestion();
    Draft *draft = currentDraft();
    if (q == nullptr || draft == nullptr || index < 0 || index >= q->options.size()) return;
    if (m_activeRow != index) {
        m_activeRow = index;
        emit activeChanged();
    }
    m_navigated = true;
    if (q->multiSelect) {
        const qsizetype pos = draft->checked.indexOf(index);
        if (pos >= 0)
            draft->checked.removeAt(pos);
        else
            draft->checked.append(index);
        ++m_selectionRevision;
        emit selectionChanged();
        emit focusCardRequested();
        return;
    }
    draft->picked = index;
    draft->otherOn = false;
    ++m_selectionRevision;
    emit selectionChanged();
    advance();
}

void PianoAskController::moveActive(int delta) {
    if (!m_pending || m_previewMode) return;
    const Question *q = currentQuestion();
    if (q == nullptr) return;
    const int rows = static_cast<int>(q->options.size()) + 1;
    if (rows <= 0) return;
    int next = 0;
    if (m_activeRow < 0) {
        next = delta > 0 ? 0 : rows - 1;
    } else {
        next = (m_activeRow + delta + rows) % rows;
    }
    m_activeRow = next;
    m_navigated = true;
    emit activeChanged();
    emit focusCardRequested();
}

void PianoAskController::focusOther() {
    if (!m_pending || m_previewMode) return;
    const Question *q = currentQuestion();
    if (q == nullptr) return;
    const int otherRow = static_cast<int>(q->options.size());
    if (m_activeRow != otherRow) {
        m_activeRow = otherRow;
        emit activeChanged();
    }
    m_navigated = true;
    emit otherFocusRequested();
}

void PianoAskController::setOtherText(const QString &text) {
    if (!m_pending || m_previewMode) return;
    const Question *q = currentQuestion();
    Draft *draft = currentDraft();
    if (q == nullptr || draft == nullptr) return;
    if (draft->otherText == text) return;
    draft->otherText = text;
    const bool on = !text.trimmed().isEmpty();
    bool selectionChangedFlag = false;
    if (draft->otherOn != on) {
        draft->otherOn = on;
        selectionChangedFlag = true;
    }
    if (on) {
        m_navigated = true;
        const int otherRow = static_cast<int>(q->options.size());
        if (m_activeRow != otherRow) {
            m_activeRow = otherRow;
            emit activeChanged();
        }
        if (!q->multiSelect && draft->picked >= 0) {
            draft->picked = -1;
            selectionChangedFlag = true;
        }
    }
    emit otherTextChanged();
    if (selectionChangedFlag) {
        ++m_selectionRevision;
        emit selectionChanged();
    }
}

void PianoAskController::next() {
    if (!m_pending || m_previewMode) return;
    advance();
}

void PianoAskController::prev() { goPrev(); }

void PianoAskController::back() {
    if (!m_pending) return;
    if (m_previewMode || m_page > 0) {
        goPrev();
        return;
    }
    ignore();
}

void PianoAskController::ignore() {
    if (!m_pending || m_submitting) return;
    setSubmitting(true);
    emit cancelRequested(m_callId);
}

void PianoAskController::submit() {
    if (!m_pending || !m_previewMode || m_submitting) return;
    QVariantList answers;
    answers.reserve(m_questions.size());
    for (int i = 0; i < m_questions.size() && i < m_drafts.size(); ++i)
        answers.append(answerFor(i));
    setSubmitting(true);
    emit submitRequested(m_callId, answers);
}

void PianoAskController::editQuestion(int index) {
    if (!m_pending || !m_previewMode) return;
    if (index < 0 || index >= m_questions.size()) return;
    m_previewMode = false;
    m_page = index;
    leavePage();
    emit otherTextChanged();
    emit viewChanged();
    emit focusCardRequested();
}

bool PianoAskController::handleKey(int key, int modifiers, bool inOther, bool atStart) {
    if (!m_pending) return false;
    const bool ctrl = (modifiers & static_cast<int>(Qt::ControlModifier)) != 0;
    const bool meta = (modifiers & static_cast<int>(Qt::MetaModifier)) != 0;
    const bool shift = (modifiers & static_cast<int>(Qt::ShiftModifier)) != 0;
    const auto is = [key](Qt::Key expected) { return key == static_cast<int>(expected); };

    if (m_previewMode) {
        if (is(Qt::Key_Left) || is(Qt::Key_Escape)) {
            goPrev();
            return true;
        }
        if ((is(Qt::Key_Return) || is(Qt::Key_Enter)) && !inOther) {
            submit();
            return true;
        }
        return false;
    }

    if (inOther) {
        if (is(Qt::Key_Return) || is(Qt::Key_Enter)) {
            if (shift && !ctrl && !meta) return false;  // Shift+Enter 换行
            if (ctrl || meta) {
                enterPreview();
                return true;
            }
            advance();
            return true;
        }
        if (is(Qt::Key_Escape)) {
            back();
            return true;
        }
        if (is(Qt::Key_Up) && atStart) {
            moveActive(-1);
            return true;
        }
        return false;
    }

    if (is(Qt::Key_Down)) {
        moveActive(1);
        return true;
    }
    if (is(Qt::Key_Up)) {
        moveActive(-1);
        return true;
    }
    if (is(Qt::Key_Tab)) {
        // Ctrl/⌘+Tab 留给焦点遍历（键盘可达导航/忽略/提交按钮）；裸 Tab 循环选行。
        if (ctrl || meta) return false;
        moveActive(shift ? -1 : 1);
        return true;
    }
    if (is(Qt::Key_Left)) {
        goPrev();
        return true;
    }
    if (is(Qt::Key_Right)) {
        next();
        return true;
    }
    if (is(Qt::Key_Space)) {
        const Question *q = currentQuestion();
        if (q != nullptr) {
            const int otherRow = static_cast<int>(q->options.size());
            if (m_activeRow == otherRow)
                focusOther();
            else if (m_activeRow >= 0)
                pickOption(m_activeRow);
        }
        return true;
    }
    if (is(Qt::Key_Return) || is(Qt::Key_Enter)) {
        const Question *q = currentQuestion();
        if (q != nullptr) {
            const int otherRow = static_cast<int>(q->options.size());
            if (m_activeRow == otherRow) {
                focusOther();
            } else if (m_activeRow >= 0 && !q->multiSelect) {
                pickOption(m_activeRow);
            } else {
                advance();
            }
        }
        return true;
    }
    if (is(Qt::Key_Escape)) {
        back();
        return true;
    }
    return false;
}

}  // namespace steer::piano
