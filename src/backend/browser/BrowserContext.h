#pragma once

#include <QtQml/qqmlregistration.h>

#include <QJsonObject>
#include <QObject>
#include <QString>

class QQmlEngine;
class QJSEngine;

namespace steer::browser {

// 浏览器上下文快照：浏览器页内的文本选区/元素点选 → 宿主 singleton → 回显 sheet。
// 现阶段只做「浏览器侧 → demo sheet 回显」，不接 agent；但快照本身是 agent 可读的
// JSON，所有字段都带硬上限，避免把整页/超长 HTML 一下子塞进上下文窗口：
//   page.title ≤ 160、page.url ≤ 512；
//   text 选区 ≤ 1200 字符；元素 text ≤ 600、html ≤ 1200、属性 ≤ 12 个/每值 ≤ 160；
// 截断字段带 chars（原始长度）+ truncated 标记，读侧能判断是否被裁。
inline constexpr int kMaxContextPageTitleChars = 160;
inline constexpr int kMaxContextPageUrlChars = 512;
inline constexpr int kMaxContextSelectedTextChars = 1200;
inline constexpr int kMaxContextElementTextChars = 600;
inline constexpr int kMaxContextElementHtmlChars = 1200;
inline constexpr int kMaxContextElementTagChars = 40;
inline constexpr int kMaxContextElementSelectorChars = 300;
inline constexpr int kMaxContextAttributeCount = 12;
inline constexpr int kMaxContextAttributeValueChars = 160;

// 纯构建函数（无 QObject 依赖，browser_test headless 直驱）：返回带 schema 的
// 上下文对象；page/selection 分层，selection.type 为 "text" 或 "element"。
QJsonObject buildTextContext(const QString &pageTitle, const QString &pageUrl, const QString &text);
QJsonObject buildElementContext(const QString &pageTitle, const QString &pageUrl,
                                const QJsonObject &element);
QString serializeContext(const QJsonObject &context);

// 宿主级上下文状态（QML 单例）：只保留最近一次有效选区/元素快照；demo sheet
// 直接绑定 contextJson 回显。sourceSheetId 用于多浏览器 sheet 时只清自己那条：
// 页面导航/关闭调用 clearForSheet(sheetId)，不误伤别的浏览器页。
class BrowserContext : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

    Q_PROPERTY(QString contextJson READ contextJson NOTIFY contextChanged)
    Q_PROPERTY(bool hasContext READ hasContext NOTIFY contextChanged)
    Q_PROPERTY(QString selectionKind READ selectionKind NOTIFY contextChanged)

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit BrowserContext(QObject *parent = nullptr);

    QString contextJson() const { return m_contextJson; }
    bool hasContext() const { return !m_contextJson.isEmpty(); }
    QString selectionKind() const { return m_selectionKind; }

    Q_INVOKABLE void clear();
    Q_INVOKABLE void clearForSheet(const QString &sheetId);

    // 页面桥转发入口：文本选区为空时，只在当前上下文仍是本 sheet 的 text 选区
    // 才清除（避免页面点击/失焦后的空选区事件误清元素点选上下文）。
    void publishText(const QString &sheetId, const QString &pageTitle, const QString &pageUrl,
                     const QString &text);
    void publishElement(const QString &sheetId, const QString &pageTitle, const QString &pageUrl,
                        const QJsonObject &element);

signals:
    void contextChanged();

private:
    void apply(const QString &sheetId, const QString &kind, const QString &contextJson);
    void reset();

    QString m_contextJson;
    QString m_selectionKind;
    QString m_sourceSheetId;
};

}  // namespace steer::browser
