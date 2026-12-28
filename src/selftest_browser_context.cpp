// 自检 BROWSER_CONTEXT 组合：浏览器上下文 Demo 端到端
// （STEER_SELFTEST_BROWSER_CONTEXT=1，offscreen）。真实 WebEngine 加载本地
// HTML：BrowserProfile 注入 qwebchannel.js + 上下文脚本 → QWebChannel 桥
// （browserPage.report）→ BrowserContext 单例有界 JSON → BrowserContextSheet
// 回显。覆盖文本选区（含 3000 字符截断）、元素拾取（点选采集）、Demo sheet
// 文本绑定与工具栏入口。
#include "browser/BrowserContext.h"
#include "selftest_util.h"

namespace SteerSelfTest {

namespace {

QObject *engineSingleton(QQuickItem *anchor, const char *name) {
    QQmlEngine *engine = qmlEngine(anchor);
    if (!engine) return nullptr;
    const int tid = qmlTypeId("Steer", 1, 0, name);
    if (tid < 0) return nullptr;
    return engine->singletonInstance<QObject *>(tid);
}

}  // namespace

int runBrowserContext(QQuickWindow *window, QQuickItem *selfTest) {
    QObject *context = engineSingleton(selfTest, "BrowserContext");
    check(context != nullptr, "BROWSER_CONTEXT：BrowserContext 单例就位");
    if (!context) {
        qDebug().noquote() << "SELFTEST FAILED";
        return 1;
    }

    QTemporaryDir tmp;
    check(tmp.isValid(), "BROWSER_CONTEXT：临时夹具目录就位");
    if (!tmp.isValid()) {
        qDebug().noquote() << "SELFTEST FAILED";
        return 1;
    }
    const QString htmlPath = tmp.path() + QStringLiteral("/context-demo.html");
    const QString longText = QString(3000, QChar('x'));
    QFile html(htmlPath);
    const bool htmlWritten =
        html.open(QIODevice::WriteOnly | QIODevice::Truncate) &&
        html.write(QStringLiteral("<!doctype html><html><head><title>Browser Context Demo"
                                  "</title></head><body><main>"
                                  "<p id=\"demo-target\">Hello <b>demo</b> context</p>"
                                  "<p id=\"long-text\">%1</p>"
                                  "</main></body></html>")
                       .arg(longText)
                       .toUtf8()) > 0;
    html.close();
    check(htmlWritten, "BROWSER_CONTEXT：本地 HTML 夹具写入");

    const QString sheetId = QStringLiteral("web:selftest-browser-context");
    call(selfTest, "setupBrowserContextDemo", sheetId, {}, 1);

    QQuickItem *webSheet = nullptr;
    const bool webSheetReady = waitUntil(
        [&] {
            webSheet = findSheetBody(window, QStringLiteral("webSheet"), sheetId);
            return webSheet != nullptr;
        },
        5000);
    check(webSheetReady, "BROWSER_CONTEXT：浏览器 sheet body 就位");
    const bool demoReady = waitUntil(
        [&] { return findNamedObject(window, QStringLiteral("browserContextSheet")) != nullptr; },
        5000);
    check(demoReady, "BROWSER_CONTEXT：Demo sheet body 就位（browsercontext 分派）");
    if (webSheet) {
        check(findNamedObject(webSheet, QStringLiteral("browserElementPickerButton")) != nullptr &&
                  findNamedObject(webSheet, QStringLiteral("browserContextDemoButton")) != nullptr,
              "BROWSER_CONTEXT：浏览器工具栏元素拾取/Demo 入口按钮就位");
    }

    QObject *webView = nullptr;
    if (webSheet) {
        const bool viewReady = waitUntil(
            [&] {
                webView = findNamedObject(webSheet, QStringLiteral("browserWebView"));
                return webView != nullptr;
            },
            5000);
        check(viewReady, "BROWSER_CONTEXT：浏览器 WebEngineView 就位");
    }
    if (!webView) {
        qDebug().noquote() << "SELFTEST FAILED";
        return 1;
    }

    const QUrl targetUrl = QUrl::fromLocalFile(htmlPath);
    webView->setProperty("url", targetUrl);
    const bool loaded = waitUntil(
        [&] {
            return !webView->property("loading").toBool() &&
                   webView->property("url").toUrl() == targetUrl &&
                   webView->property("title").toString() == QStringLiteral("Browser Context Demo");
        },
        15000);
    check(loaded, "BROWSER_CONTEXT：本地 HTML 在 WebEngine 加载完成");
    if (!loaded) {
        qDebug().noquote() << "SELFTEST FAILED";
        return 1;
    }

    const auto evalJs = [&](const QString &script, QString *result) -> bool {
        call(selfTest, "runJs", QVariant::fromValue<QObject *>(webView), QVariant(script), 2);
        const bool done = waitUntil([&] { return selfTest->property("jsDone").toBool(); }, 3000);
        if (done && result) *result = selfTest->property("jsResult").toString();
        return done;
    };
    const auto waitJsTrue = [&](const QString &script, int timeoutMs) -> bool {
        return waitUntil(
            [&] {
                QString out;
                return evalJs(script, &out) && out == QLatin1String("true");
            },
            timeoutMs);
    };

    check(waitJsTrue(QStringLiteral("!!(window.__steerBrowserContext && "
                                    "window.__steerBrowserContext.bridge && "
                                    "window.__steerElementPicker)"),
                     10000),
          "BROWSER_CONTEXT：注入脚本与 WebChannel 桥就绪");
    if (!waitJsTrue(QStringLiteral("!!(window.__steerBrowserContext && "
                                   "window.__steerBrowserContext.bridge)"),
                    10000)) {
        qDebug().noquote() << "SELFTEST FAILED";
        return 1;
    }

    // ---- 1) 文本选区（超长文本 → 截断且有界）----
    QString out;
    const bool selected =
        evalJs(QStringLiteral("(function(){const el=document.getElementById('long-text');"
                              "const r=document.createRange();r.selectNodeContents(el);"
                              "const s=window.getSelection();s.removeAllRanges();"
                              "s.addRange(r);return true;})()"),
               &out) &&
        out == QLatin1String("true");
    check(selected, "BROWSER_CONTEXT：页面脚本建立长文本选区");
    const bool textArrived = waitUntil(
        [&] { return context->property("selectionKind").toString() == QStringLiteral("text"); },
        5000);
    check(textArrived, "BROWSER_CONTEXT：文本选区经注入脚本/桥到达 BrowserContext");
    const QString textJson = context->property("contextJson").toString();
    const QJsonObject textCtx = QJsonDocument::fromJson(textJson.toUtf8()).object();
    const QJsonObject textPage = textCtx.value(QStringLiteral("page")).toObject();
    const QJsonObject textSel = textCtx.value(QStringLiteral("selection")).toObject();
    const QString clippedText = textSel.value(QStringLiteral("text")).toString();
    check(textCtx.value(QStringLiteral("schema")).toString() ==
                  QStringLiteral("steer.browser-context.v1") &&
              textPage.value(QStringLiteral("title")).toString() ==
                  QStringLiteral("Browser Context Demo") &&
              textPage.value(QStringLiteral("url")).toString() == targetUrl.toString() &&
              textSel.value(QStringLiteral("type")).toString() == QStringLiteral("text") &&
              textSel.value(QStringLiteral("chars")).toInt() == 3000 &&
              textSel.value(QStringLiteral("truncated")).toBool() &&
              clippedText.startsWith(QStringLiteral("xxx")) &&
              clippedText.endsWith(QStringLiteral("…")) &&
              clippedText.size() <=
                  static_cast<int>(steer::browser::kMaxContextSelectedTextChars + 1) &&
              textJson.size() <= 8192,
          "BROWSER_CONTEXT：文本选区上下文含页元数据 + 有界截断");

    QObject *demoText = findNamedObject(window, QStringLiteral("browserContextJsonText"));
    check(demoText != nullptr && demoText->property("text").toString() == textJson,
          "BROWSER_CONTEXT：Demo sheet 回显文本选区 JSON");

    // ---- 2) 元素拾取（注入 picker → 合成 click → 采集元素上下文）----
    const bool pickerStarted =
        evalJs(QStringLiteral("window.__steerElementPicker.start(); true;"), &out) &&
        out == QLatin1String("true");
    check(pickerStarted, "BROWSER_CONTEXT：元素拾取器启动");
    const bool clicked =
        evalJs(QStringLiteral("(function(){const el=document.getElementById('demo-target');"
                              "el.dispatchEvent(new MouseEvent('click',{bubbles:true,"
                              "cancelable:true}));return true;})()"),
               &out) &&
        out == QLatin1String("true");
    check(clicked, "BROWSER_CONTEXT：页面脚本触发元素点击");
    const bool elementArrived = waitUntil(
        [&] { return context->property("selectionKind").toString() == QStringLiteral("element"); },
        5000);
    check(elementArrived, "BROWSER_CONTEXT：元素上下文经 picker/桥到达 BrowserContext");
    const QString elementJson = context->property("contextJson").toString();
    const QJsonObject elementCtx = QJsonDocument::fromJson(elementJson.toUtf8()).object();
    const QJsonObject elementSel = elementCtx.value(QStringLiteral("selection")).toObject();
    const QJsonObject elementAttrs = elementSel.value(QStringLiteral("attributes")).toObject();
    check(
        elementSel.value(QStringLiteral("type")).toString() == QStringLiteral("element") &&
            elementSel.value(QStringLiteral("tag")).toString() == QStringLiteral("p") &&
            elementSel.value(QStringLiteral("selector")).toString() ==
                QStringLiteral("#demo-target") &&
            elementSel.value(QStringLiteral("text")).toString() ==
                QStringLiteral("Hello demo context") &&
            elementSel.value(QStringLiteral("html"))
                .toString()
                .contains(QStringLiteral("<b>demo</b>")) &&
            elementAttrs.value(QStringLiteral("id")).toString() == QStringLiteral("demo-target") &&
            elementSel.value(QStringLiteral("rect")).toObject().contains(QStringLiteral("width")) &&
            elementJson.size() <= 8192,
        "BROWSER_CONTEXT：元素上下文含 tag/selector/text/html/attributes/rect");
    check(demoText != nullptr && demoText->property("text").toString() == elementJson,
          "BROWSER_CONTEXT：Demo sheet 回显元素上下文 JSON");
    check(webSheet && !webSheet->property("picking").toBool(),
          "BROWSER_CONTEXT：元素点选完成复位拾取态");

    qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
    return s_failures == 0 ? 0 : 1;
}

}  // namespace SteerSelfTest
