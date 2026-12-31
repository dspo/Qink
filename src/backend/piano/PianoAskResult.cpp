#include "PianoAskResult.h"

#include <QStringList>

namespace steer::piano {
namespace {

struct ParsedQuestion {
    QString question;
    QString header;
};

struct ParsedAnswer {
    QString kind = QStringLiteral("empty");  // option | custom | discuss | empty
    QStringList labels;
    QString text;
};

QString trimmed(const QVariant &value) {
    return value.typeId() == QMetaType::QString ? value.toString().trimmed() : QString();
}

QString firstNonEmpty(const QString &a, const QString &b) { return a.isEmpty() ? b : a; }

QList<ParsedQuestion> parseQuestions(const QVariantMap &arguments) {
    QList<ParsedQuestion> out;
    const QVariantList raw = arguments.value(QStringLiteral("questions")).toList();
    for (const QVariant &value : raw) {
        const QVariantMap map = value.toMap();
        ParsedQuestion q;
        q.question = map.value(QStringLiteral("question")).toString();
        q.header = map.value(QStringLiteral("header")).toString();
        if (q.question.isEmpty() && q.header.isEmpty()) continue;
        out.append(q);
    }
    return out;
}

ParsedAnswer parseAnswer(const QVariant &value) {
    ParsedAnswer answer;
    if (!value.isValid() || value.isNull()) return answer;
    const QVariantMap map = value.toMap();
    const QString kind = map.value(QStringLiteral("kind")).toString();
    if (kind == QLatin1String("option")) {
        const QVariantList labels = map.value(QStringLiteral("labels")).toList();
        for (const QVariant &label : labels) {
            const QString text = trimmed(label);
            if (!text.isEmpty()) answer.labels.append(text);
        }
        answer.text = trimmed(map.value(QStringLiteral("text")));
        if (!answer.labels.isEmpty()) {
            answer.kind = QStringLiteral("option");
        } else if (!answer.text.isEmpty()) {
            answer.kind = QStringLiteral("custom");
        }
        return answer;
    }
    if (kind == QLatin1String("custom")) {
        answer.text = trimmed(map.value(QStringLiteral("text")));
        if (!answer.text.isEmpty()) answer.kind = QStringLiteral("custom");
        return answer;
    }
    if (kind == QLatin1String("discuss")) {
        answer.kind = QStringLiteral("discuss");
        answer.text = trimmed(map.value(QStringLiteral("notes")));
        const QVariantList labels = map.value(QStringLiteral("labels")).toList();
        for (const QVariant &label : labels) {
            const QString text = trimmed(label);
            if (!text.isEmpty()) answer.labels.append(text);
        }
        return answer;
    }
    return answer;
}

bool hasValue(const ParsedAnswer &answer) {
    if (answer.kind == QLatin1String("option"))
        return !answer.labels.isEmpty() || !answer.text.isEmpty();
    if (answer.kind == QLatin1String("custom")) return !answer.text.isEmpty();
    if (answer.kind == QLatin1String("discuss")) return true;
    return false;
}

QString answerSummary(const ParsedAnswer &answer) {
    if (!hasValue(answer)) return QStringLiteral("未回答");
    if (answer.kind == QLatin1String("option")) {
        QString picked = answer.labels.join(QStringLiteral(" + "));
        if (!answer.text.isEmpty()) picked += QStringLiteral("（补充：%1）").arg(answer.text);
        return picked;
    }
    if (answer.kind == QLatin1String("custom")) return answer.text;
    QString discuss = QStringLiteral("想先讨论");
    if (!answer.text.isEmpty()) discuss += QStringLiteral("：") + answer.text;
    if (!answer.labels.isEmpty())
        discuss += QStringLiteral("（倾向：%1）").arg(answer.labels.join(QStringLiteral(" + ")));
    return discuss;
}

}  // namespace

PianoAskResult::PianoAskResult(QObject *parent) : QObject(parent) {}

void PianoAskResult::setData(const QVariantMap &arguments, const QVariantMap &details) {
    const QString kind = details.value(QStringLiteral("kind")).toString();
    m_kind = kind.isEmpty() ? QStringLiteral("error") : kind;
    m_items.clear();
    m_statusText.clear();
    m_statusTone = QStringLiteral("muted");
    m_summary.clear();
    m_quietText.clear();

    if (m_kind == QLatin1String("cancelled")) {
        m_iconName = QStringLiteral("circle-slash");
        m_title = QStringLiteral("提问 · 已跳过");
        m_quietText = QStringLiteral("你跳过了这次提问，模型继续执行。");
        emit changed();
        return;
    }
    if (m_kind == QLatin1String("ack")) {
        m_iconName = QStringLiteral("chevron-right");
        m_title = QStringLiteral("提问 · 已让位");
        m_quietText = QStringLiteral("你直接发送了新消息，这次提问已让位。");
        emit changed();
        return;
    }
    if (m_kind != QLatin1String("answers")) {
        m_kind = QStringLiteral("error");
        m_iconName = QStringLiteral("circle-alert");
        m_title = QStringLiteral("提问 · 未完成");
        m_quietText = QStringLiteral("这次提问没有完成，模型继续执行。");
        emit changed();
        return;
    }

    m_iconName = QStringLiteral("message-circle-question");
    const QList<ParsedQuestion> questions = parseQuestions(arguments);
    const int total = static_cast<int>(questions.size());
    const QVariant answersValue = details.value(QStringLiteral("answers"));
    const bool answersIsList = answersValue.typeId() == QMetaType::QVariantList;
    if (total == 0 || !answersIsList || answersValue.toList().size() != total) {
        m_kind = QStringLiteral("error");
        m_iconName = QStringLiteral("circle-alert");
        m_title = QStringLiteral("提问 · 未完成");
        m_quietText = QStringLiteral("这次提问没有完成，模型继续执行。");
        emit changed();
        return;
    }
    const QVariantList rawAnswers = answersValue.toList();
    int answered = 0;
    for (int i = 0; i < total; ++i) {
        const ParsedQuestion &q = questions.at(i);
        const ParsedAnswer answer =
            parseAnswer(i < rawAnswers.size() ? rawAnswers.at(i) : QVariant());
        const bool has = hasValue(answer);
        if (has) ++answered;
        QVariantMap item;
        item.insert(QStringLiteral("indexText"),
                    QStringLiteral("%1").arg(i + 1, 2, 10, QLatin1Char('0')));
        item.insert(QStringLiteral("header"), q.header);
        item.insert(QStringLiteral("question"), q.question);
        item.insert(QStringLiteral("answered"), has);
        item.insert(QStringLiteral("kind"), answer.kind);
        QVariantList labels;
        for (const QString &label : answer.labels) labels.append(label);
        item.insert(QStringLiteral("labels"), labels);
        item.insert(QStringLiteral("text"), answer.text);
        item.insert(QStringLiteral("summary"), answerSummary(answer));
        m_items.append(item);
    }

    m_title = QStringLiteral("提问 · %1 个问题").arg(total);
    if (answered == total) {
        m_statusText = QStringLiteral("已提交");
        m_statusTone = QStringLiteral("ok");
    } else if (answered == 0) {
        m_statusText = QStringLiteral("未回答");
        m_statusTone = QStringLiteral("muted");
    } else {
        m_statusText = QStringLiteral("已回答 %1/%2").arg(answered).arg(total);
        m_statusTone = QStringLiteral("warn");
    }

    const ParsedQuestion &first = questions.first();
    const ParsedAnswer firstAnswer =
        parseAnswer(rawAnswers.isEmpty() ? QVariant() : rawAnswers.first());
    const QString label = firstNonEmpty(first.header, first.question);
    m_summary = QStringLiteral("%1：%2").arg(label, answerSummary(firstAnswer));
    if (total > 1) m_summary += QStringLiteral(" 等 %1 题").arg(total);
    emit changed();
}

}  // namespace steer::piano
