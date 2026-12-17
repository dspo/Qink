#pragma once

#include <QtQml/qqmlregistration.h>

#include <QHash>
#include <QObject>
#include <QString>
#include <QVariantMap>

class QQmlEngine;
class QJSEngine;

// P1 词法着色器 C++ 单例（原 Steer/thinking/Highlight.js 迁入，QML API 保持）。
//
// TsHighlighter tree-sitter 白名单外语言的回退词法器：索引式扫描 → 彩色
// span HTML（Text.RichText 消费）。结果 HTML 按 (hash, lang, theme) 缓存，
// 流式尾块反复 set 文本时只重着色内容真变的块；主题切换以 themeKey 入键。
class Highlight : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit Highlight(QObject *parent = nullptr);

    Q_INVOKABLE QString highlight(const QString &code, const QString &lang,
                                  const QVariantMap &palette, const QString &themeKey);

private:
    QHash<QString, QString> m_cache;
};
