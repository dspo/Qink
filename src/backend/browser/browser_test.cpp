// browser_test：浏览器纯逻辑 C++ 单例回归（BrowserUa / Omnibox，QML JS 迁入 C++
// 后原 tests/qml 用例等义迁移）。纯控制台 QCoreApplication，不依赖 QML 引擎。
// 验证：ctest -R browser 或 ./build/browser_test（逐条 PASS/FAIL，退出码非 0 即失败）
#include <QCoreApplication>
#include <QStringList>
#include <QVariant>
#include <cstdio>

#include "browser/BrowserUa.h"
#include "browser/Omnibox.h"

using steer::browser::BrowserUa;
using steer::browser::Omnibox;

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

}  // namespace

int main(int argc, char *argv[]) {
    QCoreApplication app(argc, argv);
    testBrowserUa();
    Omnibox omni;
    testOmniboxConstants(omni);
    testOmniboxResolve(omni);
    std::printf("%s\n", s_failures == 0 ? "ALL PASS" : "FAILURES");
    return s_failures == 0 ? 0 : 1;
}
