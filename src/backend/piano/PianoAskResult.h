#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QString>
#include <QVariantList>
#include <QVariantMap>

// ask_user_question 已落定结果的只读投影（AskResultCard 的数据面）：
// 输入 = 工具调用的 arguments（questions）+ 结果 details（answers / cancelled /
// ack / error），解析为 QML 可直接绑定的标题、摘要、逐题答案项与安静态文案。
// 全程防御性读取：畸形数据落回 error 态，绝不把裸 JSON 画进转录。

namespace steer::piano {

class PianoAskResult : public QObject {
    Q_OBJECT
    QML_ELEMENT

    Q_PROPERTY(QString kind READ kind NOTIFY changed)
    Q_PROPERTY(bool quiet READ quiet NOTIFY changed)
    Q_PROPERTY(QString iconName READ iconName NOTIFY changed)
    Q_PROPERTY(QString title READ title NOTIFY changed)
    Q_PROPERTY(QString statusText READ statusText NOTIFY changed)
    Q_PROPERTY(QString statusTone READ statusTone NOTIFY changed)
    Q_PROPERTY(QString summary READ summary NOTIFY changed)
    Q_PROPERTY(QString quietText READ quietText NOTIFY changed)
    Q_PROPERTY(QVariantList items READ items NOTIFY changed)

public:
    explicit PianoAskResult(QObject *parent = nullptr);

    // 工具调用 arguments + 结果 details（QVariantMap 来自 PianoToolCallRef）。
    Q_INVOKABLE void setData(const QVariantMap &arguments, const QVariantMap &details);

    [[nodiscard]] QString kind() const { return m_kind; }
    [[nodiscard]] bool quiet() const { return m_kind != QLatin1String("answers"); }
    [[nodiscard]] QString iconName() const { return m_iconName; }
    [[nodiscard]] QString title() const { return m_title; }
    [[nodiscard]] QString statusText() const { return m_statusText; }
    [[nodiscard]] QString statusTone() const { return m_statusTone; }
    [[nodiscard]] QString summary() const { return m_summary; }
    [[nodiscard]] QString quietText() const { return m_quietText; }
    [[nodiscard]] QVariantList items() const { return m_items; }

signals:
    void changed();

private:
    QString m_kind = QStringLiteral("error");
    QString m_iconName = QStringLiteral("circle-alert");
    QString m_title;
    QString m_statusText;
    QString m_statusTone = QStringLiteral("muted");
    QString m_summary;
    QString m_quietText;
    QVariantList m_items;
};

}  // namespace steer::piano
