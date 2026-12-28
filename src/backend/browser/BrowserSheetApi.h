#pragma once

#include <QtQml/qqmlregistration.h>

#include <QHash>
#include <QObject>
#include <QPointer>
#include <QString>
#include <QVariantList>
#include <QVariantMap>

#include "host/SheetExposure.h"

// 浏览器 sheet 的 SheetExposure 实现（集成浏览器作为第一个暴露自身能力的 sheet kind）。
// WebSheet.qml 创建本对象并绑定 view 的 title/url/loading；状态与 API 目录经
// SheetExposure 上报；方法调用由宿主 SheetBroker 路由进来。
// 异步脚本方法通过 scriptRequested 信号交给 WebSheet.qml 的 webView.runJavaScript，
// 回调再经 completeScript 回到本对象（不把页面内容/策略写进宿主核心）。
class BrowserSheetApi : public QObject {
    Q_OBJECT
    QML_ELEMENT

    Q_PROPERTY(SheetExposure *exposure READ exposure WRITE setExposure NOTIFY exposureChanged)
    Q_PROPERTY(QString pageTitle READ pageTitle WRITE setPageTitle NOTIFY pageTitleChanged)
    Q_PROPERTY(QString pageUrl READ pageUrl WRITE setPageUrl NOTIFY pageUrlChanged)
    Q_PROPERTY(bool loading READ loading WRITE setLoading NOTIFY loadingChanged)

public:
    explicit BrowserSheetApi(QObject *parent = nullptr);

    SheetExposure *exposure() const { return m_exposure.data(); }
    void setExposure(SheetExposure *exposure);
    QString pageTitle() const { return m_pageTitle; }
    void setPageTitle(const QString &pageTitle);
    QString pageUrl() const { return m_pageUrl; }
    void setPageUrl(const QString &pageUrl);
    bool loading() const { return m_loading; }
    void setLoading(bool loading);

    Q_INVOKABLE void completeScript(const QString &requestId, const QString &resultJson);
    Q_INVOKABLE void shutdown();

signals:
    void exposureChanged();
    void pageTitleChanged();
    void pageUrlChanged();
    void loadingChanged();
    void navigateRequested(const QString &url);
    // 安全契约：script 只能由 BrowserSheetApi 内部的常量模板 + JSON 转义参数拼出，
    // 不得把调用方原始字符串直接拼接/插入 JS 代码；WebSheet.qml 只做原样执行。
    void scriptRequested(const QString &requestId, const QString &script);

private:
    struct PendingScript {
        QString method;
        QVariantMap params;
    };

    void handleInvoke(const QString &requestId, const QString &method, const QVariantMap &params);
    void declareApi();
    void reportStatus();
    void respondOk(const QString &requestId, const QVariantMap &result,
                   const QVariantList &content = {});
    void respondError(const QString &requestId, const QString &code, const QString &message);
    QString listElementsScript(int limit, const QString &scope, bool includeValues) const;
    QString getElementScript(const QString &selector) const;
    QString elementMarkdown(const QVariantMap &element) const;

    QPointer<SheetExposure> m_exposure;
    QString m_pageTitle;
    QString m_pageUrl;
    bool m_loading = false;
    QHash<QString, PendingScript> m_pending;
};
