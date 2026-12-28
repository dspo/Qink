// browser_test：浏览器纯逻辑 C++ 单例回归（BrowserUa / Omnibox，QML JS 迁入 C++
// 后原 tests/qml 用例等义迁移）。纯控制台 QCoreApplication，不依赖 QML 引擎。
// 验证：ctest -R browser 或 ./build/browser_test（逐条 PASS/FAIL，退出码非 0 即失败）
#include <QCoreApplication>
#include <QJsonDocument>
#include <QJsonObject>
#include <QJsonValue>
#include <QStringList>
#include <QVariant>
#include <cstdio>

#include "boundary/qt_ownership.h"
#include "browser/BrowserContext.h"
#include "browser/BrowserPageBridge.h"
#include "browser/BrowserScripts.h"
#include "browser/BrowserSheetApi.h"
#include "browser/BrowserUa.h"
#include "browser/Omnibox.h"
#include "host/SheetExposure.h"

using steer::browser::BrowserContext;
using steer::browser::BrowserPageBridge;
using steer::browser::BrowserScripts;
using steer::browser::BrowserUa;
using steer::browser::buildElementContext;
using steer::browser::buildTextContext;
using steer::browser::Omnibox;
using steer::browser::serializeContext;

namespace {

int s_failures = 0;

void check(bool ok, const char *name) {
    std::printf("%s %s\n", ok ? "PASS" : "FAIL", name);
    if (!ok) ++s_failures;
}

void testBrowserUa() {
    BrowserUa ua;

    const QString macBase = QStringLiteral(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
        "(KHTML, like Gecko) QtWebEngine/6.140.0 Chrome/140.0.0.0 Safari/537.36");
    check(ua.chromeForm(macBase) ==
              QStringLiteral("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
                             "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 "
                             "Safari/537.36"),
          "BrowserUa macos derives chrome form");

    const QString winBase = QStringLiteral(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) QtWebEngine/6.12.0 Chrome/138.0.0.0 Safari/537.36");
    check(ua.chromeForm(winBase) ==
              QStringLiteral("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                             "(KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36"),
          "BrowserUa windows derives chrome form");

    const QString linuxBase = QStringLiteral(
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) "
        "QtWebEngine/6.12.0 Chrome/138.0.0.0 Safari/537.36");
    check(ua.chromeForm(linuxBase) ==
              QStringLiteral("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like "
                             "Gecko) Chrome/138.0.0.0 Safari/537.36"),
          "BrowserUa linux derives chrome form");

    const QString head =
        QStringLiteral("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko)");
    const QString tail = QStringLiteral(" Chrome/140.0.0.0 Safari/537.36");
    check(ua.chromeForm(head + QStringLiteral(" QtWebEngine/6.9.1") + tail) == head + tail &&
              ua.chromeForm(head + QStringLiteral(" QtWebEngine/7.0.0") + tail) == head + tail,
          "BrowserUa token version agnostic");

    const QString chrome = QStringLiteral(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36");
    check(ua.chromeForm(chrome) == chrome, "BrowserUa no token idempotent");
    const QString once = ua.chromeForm(macBase);
    check(ua.chromeForm(once) == once, "BrowserUa derived idempotent");
    check(ua.chromeForm(QString()).isEmpty(), "BrowserUa empty stays empty");
    check(ua.chromeForm(QStringLiteral("x QtWebEngine/")) == QStringLiteral("x QtWebEngine/"),
          "BrowserUa empty version token untouched");
    check(ua.chromeForm(QStringLiteral("xQtWebEngine/1.0 y")) == QStringLiteral("x y"),
          "BrowserUa removes token without leading space");

    check(ua.chromeShimName() == QStringLiteral("steerChromeShim"), "BrowserUa chrome shim name");
    check(ua.chromeShimSource() ==
              QStringLiteral("if (!window.chrome) { window.chrome = { runtime: {} }; }"
                             " else if (!window.chrome.runtime) { window.chrome.runtime = {}; }"),
          "BrowserUa chrome shim source only fills missing chrome runtime");
}

void testOmniboxConstants(Omnibox &omni) {
    check(omni.property("homeUrl").toString() == QStringLiteral("https://google.com"),
          "Omnibox homeUrl default");
    check(omni.property("searchBase").toString() ==
              QStringLiteral("https://www.google.com/search?q="),
          "Omnibox searchBase default");
    check(omni.aiModeSuffix() == QStringLiteral("&udm=50"), "Omnibox aiModeSuffix constant");
    check(
        omni.searchUrl(QStringLiteral("x")) == QStringLiteral("https://www.google.com/search?q=x"),
        "Omnibox searchUrl constant");
    check(omni.aiModeUrl(QStringLiteral("x")) ==
              QStringLiteral("https://www.google.com/search?q=x&udm=50"),
          "Omnibox aiModeUrl constant");
}

void testOmniboxResolve(Omnibox &omni) {
    const QStringList schemes = {
        QStringLiteral("https://example.com"), QStringLiteral("http://example.com/x?y=1#z"),
        QStringLiteral("about:blank"), QStringLiteral("file:///tmp/index.html")};
    bool schemeOk = true;
    for (const QString &url : schemes) {
        if (omni.resolve(url, false) != url || omni.resolve(url, true) != url) schemeOk = false;
    }
    check(schemeOk, "Omnibox scheme urls navigate verbatim");

    check(omni.resolve(QStringLiteral("example.com"), false) ==
                  QStringLiteral("https://example.com") &&
              omni.resolve(QStringLiteral("example.com/path?q=1"), false) ==
                  QStringLiteral("https://example.com/path?q=1") &&
              omni.resolve(QStringLiteral("vue.js"), false) == QStringLiteral("https://vue.js") &&
              omni.resolve(QStringLiteral("sub.example.co.uk:8443/x"), false) ==
                  QStringLiteral("https://sub.example.co.uk:8443/x"),
          "Omnibox bare domain gets https");

    check(omni.resolve(QStringLiteral("localhost"), false) == QStringLiteral("http://localhost") &&
              omni.resolve(QStringLiteral("localhost:3000"), false) ==
                  QStringLiteral("http://localhost:3000") &&
              omni.resolve(QStringLiteral("127.0.0.1"), false) ==
                  QStringLiteral("http://127.0.0.1") &&
              omni.resolve(QStringLiteral("127.0.0.1:8080"), false) ==
                  QStringLiteral("http://127.0.0.1:8080") &&
              omni.resolve(QStringLiteral("192.168.1.100:9000/app"), false) ==
                  QStringLiteral("http://192.168.1.100:9000/app") &&
              omni.resolve(QStringLiteral("[::1]:8080"), false) ==
                  QStringLiteral("http://[::1]:8080"),
          "Omnibox localhost and IP get http");

    check(omni.resolve(QStringLiteral("hello world"), false) ==
                  QStringLiteral("https://www.google.com/search?q=hello%20world") &&
              omni.resolve(QStringLiteral("天气"), false) ==
                  QStringLiteral("https://www.google.com/search?q=%E5%A4%A9%E6%B0%94") &&
              omni.resolve(QStringLiteral("qt"), false) ==
                  QStringLiteral("https://www.google.com/search?q=qt"),
          "Omnibox keywords go search");

    check(!omni.isUrlLike(QStringLiteral("vue.js 教程")) &&
              omni.resolve(QStringLiteral("vue.js 教程"), false) ==
                  QStringLiteral("https://www.google.com/search?q=vue.js%20%E6%95%99%E7%A8%8B"),
          "Omnibox dotted keyword with space searches");

    check(omni.resolve(QString(), false).isEmpty() && omni.resolve(QString(), true).isEmpty() &&
              omni.resolve(QStringLiteral("   "), false).isEmpty(),
          "Omnibox empty input resolves empty");

    check(omni.resolve(QStringLiteral("what is qml"), true) ==
                  QStringLiteral("https://www.google.com/search?q=what%20is%20qml&udm=50") &&
              omni.resolve(QStringLiteral("example.com"), true) ==
                  QStringLiteral("https://example.com") &&
              omni.resolve(QStringLiteral("localhost:3000"), true) ==
                  QStringLiteral("http://localhost:3000") &&
              omni.resolve(QStringLiteral("hello world"), false) ==
                  QStringLiteral("https://www.google.com/search?q=hello%20world"),
          "Omnibox ai mode query uses udm50");

    const QString q = QStringLiteral("a&b=c d+e#f%g");
    check(
        omni.searchUrl(q) ==
                QStringLiteral("https://www.google.com/search?q=a%26b%3Dc%20d%2Be%23f%25g") &&
            omni.aiModeUrl(q) ==
                QStringLiteral("https://www.google.com/search?q=a%26b%3Dc%20d%2Be%23f%25g&udm=50"),
        "Omnibox search query encoding");

    check(omni.resolve(QStringLiteral("  example.com  "), false) ==
                  QStringLiteral("https://example.com") &&
              omni.resolve(QStringLiteral(" hello  world "), false) ==
                  QStringLiteral("https://www.google.com/search?q=hello%20%20world"),
          "Omnibox trim outer whitespace");

    const QStringList yes = {QStringLiteral("https://a.com"),  QStringLiteral("about:blank"),
                             QStringLiteral("localhost"),      QStringLiteral("localhost:3000"),
                             QStringLiteral("127.0.0.1:8080"), QStringLiteral("example.com"),
                             QStringLiteral("vue.js"),         QStringLiteral("a.b/c")};
    const QStringList no = {QStringLiteral("hello"), QStringLiteral("hello world"),
                            QStringLiteral("vue.js 教程"), QStringLiteral("什么 是 qml"),
                            QString()};
    bool matrixOk = true;
    for (const QString &s : yes)
        if (!omni.isUrlLike(s)) matrixOk = false;
    for (const QString &s : no)
        if (omni.isUrlLike(s)) matrixOk = false;
    check(matrixOk, "Omnibox isUrlLike matrix");

    const QString q1 = QStringLiteral("what does file:// mean");
    const QString q2 = QStringLiteral("java 里怎么用 ftp:// 客户端");
    check(
        !omni.isUrlLike(q1) &&
            omni.resolve(q1, false) ==
                QStringLiteral(
                    "https://www.google.com/search?q=what%20does%20file%3A%2F%2F%20mean") &&
            !omni.isUrlLike(q2) &&
            omni.resolve(q2, true) ==
                QStringLiteral("https://www.google.com/search?q=java%20%E9%87%8C%E6%80%8E%E4%B9%88"
                               "%E7%94%A8%20ftp%3A%2F%2F%20%E5%AE%A2%E6%88%B7%E7%AB%AF&udm=50"),
        "Omnibox mid-string scheme searches");

    check(omni.resolve(QStringLiteral("https://a.com 说明"), false) ==
                  QStringLiteral("https://a.com 说明") &&
              omni.resolve(QStringLiteral("file:///tmp/a b.html"), false) ==
                  QStringLiteral("file:///tmp/a b.html"),
          "Omnibox leading scheme with space stays url");

    check(omni.resolve(QStringLiteral("About:blank"), false) == QStringLiteral("About:blank") &&
              omni.isUrlLike(QStringLiteral("ABOUT:CONFIG")),
          "Omnibox about scheme case insensitive");

    check(omni.isUrlLike(QStringLiteral("[a:b:c:d:e:f:1:2]")) &&
              omni.isUrlLike(QStringLiteral("[1::2:3:4:5:6:7]")) &&
              omni.isUrlLike(QStringLiteral("[::1]")) &&
              omni.isUrlLike(QStringLiteral("[::1]:99999")) &&
              !omni.isUrlLike(QStringLiteral("[1:2:3:4:5:6:7:8:9]")) &&
              !omni.isUrlLike(QStringLiteral("[:::]")) &&
              !omni.isUrlLike(QStringLiteral("[12345::]")) &&
              omni.resolve(QStringLiteral("[1:2:3:4:5:6:7:8:9]"), false) ==
                  QStringLiteral("https://www.google.com/search?q=%5B1%3A2%3A3%3A4%3A5%3A6%3A7%3A8"
                                 "%3A9%5D"),
          "Omnibox ipv6 strictness");
}

void testBrowserContextBuild() {
    const QString title = QStringLiteral("Kubernetes 入门");
    const QString url = QStringLiteral("file:///tmp/demo.html");
    const QJsonObject text = buildTextContext(title, url, QStringLiteral("hello world"));
    const QJsonObject textPage = text.value(QStringLiteral("page")).toObject();
    const QJsonObject textSel = text.value(QStringLiteral("selection")).toObject();
    check(text.value(QStringLiteral("schema")).toString() ==
                  QStringLiteral("steer.browser-context.v1") &&
              textPage.value(QStringLiteral("title")).toString() == title &&
              textPage.value(QStringLiteral("url")).toString() == url &&
              textSel.value(QStringLiteral("type")).toString() == QStringLiteral("text") &&
              textSel.value(QStringLiteral("text")).toString() == QStringLiteral("hello world") &&
              textSel.value(QStringLiteral("chars")).toInt() == 11 &&
              !textSel.value(QStringLiteral("truncated")).toBool(),
          "BrowserContext text snapshot fields");

    const QString longTitle(500, QChar('t'));
    const QString longUrl(1000, QChar('u'));
    const QString longText(5000, QChar('a'));
    const QJsonObject longCtx = buildTextContext(longTitle, longUrl, longText);
    const QJsonObject longPage = longCtx.value(QStringLiteral("page")).toObject();
    const QJsonObject longSel = longCtx.value(QStringLiteral("selection")).toObject();
    const QString clipped = longSel.value(QStringLiteral("text")).toString();
    check(longPage.value(QStringLiteral("title")).toString().size() ==
                  steer::browser::kMaxContextPageTitleChars + 1 &&
              longPage.value(QStringLiteral("url")).toString().size() ==
                  steer::browser::kMaxContextPageUrlChars + 1,
          "BrowserContext clips page title/url with ellipsis");
    check(longSel.value(QStringLiteral("truncated")).toBool() &&
              longSel.value(QStringLiteral("chars")).toInt() == 5000 &&
              clipped.size() == steer::browser::kMaxContextSelectedTextChars + 1 &&
              clipped.endsWith(QStringLiteral("…")),
          "BrowserContext caps selected text + keeps original char count");

    const QString surrogateInput =
        QString(steer::browser::kMaxContextSelectedTextChars - 1, QChar('a')) +
        QStringLiteral("😀");
    const QString surrogateClipped = buildTextContext(title, url, surrogateInput)
                                         .value(QStringLiteral("selection"))
                                         .toObject()
                                         .value(QStringLiteral("text"))
                                         .toString();
    check(surrogateClipped.endsWith(QStringLiteral("…")) &&
              surrogateClipped.size() <= steer::browser::kMaxContextSelectedTextChars,
          "BrowserContext truncation does not split surrogate pair");

    QJsonObject attributes{{"id", "main"}, {"class", "prose"}, {"href", "https://example.com"}};
    for (int i = 0; i < 20; ++i) {
        attributes.insert(QStringLiteral("data-%1").arg(i), QString(500, QChar('v')));
    }
    attributes.insert(QStringLiteral("style"), QStringLiteral("color:red"));
    attributes.insert(QStringLiteral("onclick"), QStringLiteral("evil()"));
    const QJsonObject element{
        {QStringLiteral("tag"), QStringLiteral("a")},
        {QStringLiteral("selector"), QString(500, QChar('s'))},
        {QStringLiteral("text"), QString(2000, QChar('x'))},
        {QStringLiteral("textChars"), 9000.0},
        {QStringLiteral("html"), QString(4000, QChar('<'))},
        {QStringLiteral("htmlChars"), 12000.0},
        {QStringLiteral("attributes"), attributes},
        {QStringLiteral("rect"), QJsonObject{{"x", 1}, {"y", 2}, {"width", 3}, {"height", 4}}},
    };
    const QJsonObject elementCtx = buildElementContext(title, url, element);
    const QJsonObject elementSel = elementCtx.value(QStringLiteral("selection")).toObject();
    const QJsonObject compactAttrs = elementSel.value(QStringLiteral("attributes")).toObject();
    check(elementSel.value(QStringLiteral("type")).toString() == QStringLiteral("element") &&
              elementSel.value(QStringLiteral("tag")).toString() == QStringLiteral("a") &&
              elementSel.value(QStringLiteral("textTruncated")).toBool() &&
              elementSel.value(QStringLiteral("textChars")).toInt() == 9000 &&
              elementSel.value(QStringLiteral("text")).toString().size() ==
                  steer::browser::kMaxContextElementTextChars + 1 &&
              elementSel.value(QStringLiteral("htmlTruncated")).toBool() &&
              elementSel.value(QStringLiteral("htmlChars")).toInt() == 12000 &&
              elementSel.value(QStringLiteral("rect"))
                      .toObject()
                      .value(QStringLiteral("width"))
                      .toInt() == 3,
          "BrowserContext element snapshot fields + truncation metadata");
    check(compactAttrs.size() == steer::browser::kMaxContextAttributeCount &&
              compactAttrs.contains(QStringLiteral("id")) &&
              compactAttrs.contains(QStringLiteral("class")) &&
              !compactAttrs.contains(QStringLiteral("style")) &&
              !compactAttrs.contains(QStringLiteral("onclick")) &&
              elementSel.value(QStringLiteral("attributesTruncated")).toBool(),
          "BrowserContext attributes: priority keys, capped, style/on* stripped");
    const QString serialized = serializeContext(elementCtx);
    const QJsonDocument roundTrip = QJsonDocument::fromJson(serialized.toUtf8());
    check(roundTrip.isObject() && roundTrip.object() == elementCtx && serialized.size() <= 8192,
          "BrowserContext serialized JSON round-trips and stays bounded");
}

void testBrowserContextState() {
    BrowserContext context;
    int changes = 0;
    QObject::connect(&context, &BrowserContext::contextChanged, [&changes]() { ++changes; });
    check(!context.hasContext() && context.contextJson().isEmpty() &&
              context.selectionKind().isEmpty(),
          "BrowserContext starts empty");

    context.publishText(QStringLiteral("web:c1"), QStringLiteral("Title"),
                        QStringLiteral("file:///a.html"), QStringLiteral("  selected text  "));
    bool ok = context.hasContext() && context.selectionKind() == QStringLiteral("text") &&
              context.contextJson().contains(QStringLiteral("selected text")) &&
              !context.contextJson().contains(QStringLiteral("  selected text  "));
    check(ok && changes == 1, "BrowserContext publishText trims + notifies once");
    const int firstChanges = changes;
    context.publishText(QStringLiteral("web:c1"), QStringLiteral("Title"),
                        QStringLiteral("file:///a.html"), QStringLiteral("selected text"));
    check(changes == firstChanges, "BrowserContext republishing same text does not notify");

    context.publishText(QStringLiteral("web:c1"), QStringLiteral("Title"),
                        QStringLiteral("file:///a.html"), QStringLiteral("   "));
    check(!context.hasContext() && changes == firstChanges + 1,
          "BrowserContext empty text clears current text context");

    const QJsonObject element{{QStringLiteral("tag"), QStringLiteral("p")},
                              {QStringLiteral("text"), QStringLiteral("hi")}};
    context.publishElement(QStringLiteral("web:c1"), QStringLiteral("Title"),
                           QStringLiteral("file:///a.html"), element);
    check(context.selectionKind() == QStringLiteral("element") &&
              context.contextJson().contains(QStringLiteral("\"element\"")),
          "BrowserContext publishElement sets element context");
    context.publishText(QStringLiteral("web:c1"), QStringLiteral("Title"),
                        QStringLiteral("file:///a.html"), QString());
    check(context.selectionKind() == QStringLiteral("element"),
          "BrowserContext empty text does not clear an element context");

    context.clearForSheet(QStringLiteral("web:other"));
    check(context.hasContext(), "BrowserContext clearForSheet ignores other sheet");
    context.clearForSheet(QStringLiteral("web:c1"));
    check(!context.hasContext(), "BrowserContext clearForSheet clears matching sheet");
    context.publishText(QStringLiteral("web:c2"), QStringLiteral("T"), QStringLiteral("u"),
                        QStringLiteral("x"));
    context.clearForSheet(QStringLiteral("web:c1"));
    check(context.hasContext(), "BrowserContext clearForSheet keeps other sheet context");
    context.clear();
    check(!context.hasContext(), "BrowserContext clear resets state");
}

void testBrowserScriptsAndBridge() {
    BrowserScripts scripts;
    const QString channel = scripts.webChannelClientSource();
    check(channel.size() > 1000 && channel.contains(QStringLiteral("QWebChannel")),
          "BrowserScripts loads qwebchannel.js resource");
    const QString bridge = scripts.contextBridgeSource();
    check(bridge.contains(QStringLiteral("selectionchange")) &&
              bridge.contains(QStringLiteral("__steerElementPicker")) &&
              bridge.contains(QStringLiteral("browserPage")) &&
              bridge.contains(QStringLiteral("cancelPicker")),
          "BrowserScripts context bridge contains selection + picker protocol");
    check(!scripts.webChannelScriptName().isEmpty() &&
              scripts.webChannelScriptName() != scripts.contextBridgeScriptName(),
          "BrowserScripts script names distinct");

    BrowserPageBridge pageBridge;
    int urlChanges = 0;
    int pickerFinished = 0;
    QObject::connect(&pageBridge, &BrowserPageBridge::pageUrlChanged,
                     [&urlChanges]() { ++urlChanges; });
    QObject::connect(&pageBridge, &BrowserPageBridge::pickerFinished,
                     [&pickerFinished]() { ++pickerFinished; });
    pageBridge.setSheetId(QStringLiteral("web:c1"));
    pageBridge.setPageTitle(QStringLiteral("Title"));
    pageBridge.setPageUrl(QStringLiteral("file:///a.html"));
    pageBridge.setPageUrl(QStringLiteral("file:///a.html"));
    check(urlChanges == 1 && pageBridge.sheetId() == QStringLiteral("web:c1") &&
              pageBridge.pageTitle() == QStringLiteral("Title"),
          "BrowserPageBridge setters guard equality");
    pageBridge.cancelPicker();
    pageBridge.report(QStringLiteral("not json"));
    pageBridge.report(QStringLiteral("{}"));
    check(pickerFinished == 1, "BrowserPageBridge cancelPicker notifies pickerFinished");
}

void testBrowserSheetApiExposureLifetime() {
    auto *exposure = steer::boundary::qt::createQt<SheetExposure>(QStringLiteral("web:test"));
    BrowserSheetApi api;
    int statusChanges = 0;
    QObject::connect(exposure, &SheetExposure::statusChanged,
                     [&statusChanges]() { ++statusChanges; });
    api.setExposure(exposure);
    check(api.exposure() == exposure, "BrowserSheetApi attaches exposure");
    const int afterAttach = statusChanges;
    api.setPageTitle(QStringLiteral("Title"));
    check(statusChanges == afterAttach + 1,
          "BrowserSheetApi updates exposure status while attached");

    exposure->deleteLater();
    QCoreApplication::sendPostedEvents(nullptr, QEvent::DeferredDelete);
    check(api.exposure() == nullptr, "BrowserSheetApi QPointer clears after exposure deletion");
    const int afterDelete = statusChanges;
    api.setPageTitle(QStringLiteral("After"));
    api.setPageUrl(QStringLiteral("http://example.com"));
    api.setLoading(true);
    api.shutdown();
    check(statusChanges == afterDelete, "BrowserSheetApi ignores updates after exposure deletion");
}

}  // namespace

int main(int argc, char *argv[]) {
    QCoreApplication app(argc, argv);
    testBrowserUa();
    Omnibox omni;
    testOmniboxConstants(omni);
    testOmniboxResolve(omni);
    testBrowserContextBuild();
    testBrowserContextState();
    testBrowserScriptsAndBridge();
    testBrowserSheetApiExposureLifetime();
    std::printf("%s\n", s_failures == 0 ? "ALL PASS" : "FAILURES");
    return s_failures == 0 ? 0 : 1;
}
