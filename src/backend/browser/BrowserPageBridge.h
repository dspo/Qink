#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QPointer>
#include <QString>

class QQmlEngine;
class QJSEngine;

namespace steer::browser {

class BrowserContext;

// 浏览器页的 WebChannel 桥（每 WebSheet 一个，WebChannel.id "browserPage"）：
// 页面注入脚本经 QWebChannel 调用 report(payloadJson) 上报文本选区/元素点选，
// 宿主把当前页 URL/标题一起交给 BrowserContext 生成有界快照。
class BrowserPageBridge : public QObject {
    Q_OBJECT
    QML_ELEMENT

    Q_PROPERTY(QString sheetId READ sheetId WRITE setSheetId NOTIFY sheetIdChanged)
    Q_PROPERTY(QString pageTitle READ pageTitle WRITE setPageTitle NOTIFY pageTitleChanged)
    Q_PROPERTY(QString pageUrl READ pageUrl WRITE setPageUrl NOTIFY pageUrlChanged)

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit BrowserPageBridge(QObject *parent = nullptr);

    QString sheetId() const { return m_sheetId; }
    void setSheetId(const QString &sheetId);
    QString pageTitle() const { return m_pageTitle; }
    void setPageTitle(const QString &pageTitle);
    QString pageUrl() const { return m_pageUrl; }
    void setPageUrl(const QString &pageUrl);

    // 页面脚本唯一入口：payload {kind:"text", text} 或 {kind:"element", element:{...}}。
    Q_INVOKABLE void report(const QString &payloadJson);
    // 页面内 Esc 取消元素拾取 → 让 QML 复位工具栏按钮态。
    Q_INVOKABLE void cancelPicker();

signals:
    void sheetIdChanged();
    void pageTitleChanged();
    void pageUrlChanged();
    void pickerFinished();

private:
    BrowserContext *context();

    QPointer<BrowserContext> m_context;
    QString m_sheetId;
    QString m_pageTitle;
    QString m_pageUrl;
};

}  // namespace steer::browser
