// 自检 SHEET_API 组合：SheetExposure/SheetBroker 端到端 + 首个实现浏览器暴露 API。
// 真实 WebEngine 加载本地 HTML；通过 SheetBroker 通用面 list/get/describe/call/
// screenshot 验证 container 作用域、宿主字段、browser.v1 方法、状态更新与截图。
#include <QUrl>
#include <QVariantList>
#include <QVariantMap>

#include "host/SheetBroker.h"
#include "host/SheetClient.h"
#include "host/SheetExposure.h"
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

bool callAndWait(SheetClient *client, QQuickItem *selfTest, const QString &targetSheetId,
                 const QString &method, const QVariantMap &params, QVariantMap *resultOut) {
    if (!client || !selfTest) return false;
    QVariantMap result;
    QString pendingId;
    ScopedConnection connection(
        QObject::connect(client, &SheetClient::callFinished, selfTest,
                         [&pendingId, &result](const QString &requestId, const QVariantMap &value) {
                             if (pendingId.isEmpty() || requestId != pendingId) return;
                             result = value;
                         }));
    pendingId = client->callSheet(targetSheetId, method, params);
    if (pendingId.isEmpty()) return false;
    const bool done = waitUntil([&] { return !result.isEmpty(); }, 5000);
    if (resultOut) *resultOut = result;
    return done;
}

bool evalJs(QQuickItem *selfTest, QObject *webView, const QString &script, QString *out) {
    call(selfTest, "runJs", QVariant::fromValue<QObject *>(webView), QVariant(script), 2);
    const bool done = waitUntil([&] { return selfTest->property("jsDone").toBool(); }, 3000);
    if (done && out) *out = selfTest->property("jsResult").toString();
    return done;
}

QJsonObject findSheetJson(const QVariantMap &result, const QString &sheetId) {
    for (const QVariant &value : result.value(QStringLiteral("sheets")).toList()) {
        const QJsonObject row = QJsonObject::fromVariantMap(value.toMap());
        if (row.value(QStringLiteral("sheetId")).toString() == sheetId) return row;
    }
    return {};
}

}  // namespace

int runSheetExposure(QQuickWindow *window, QQuickItem *selfTest) {
    auto *broker = qobject_cast<SheetBroker *>(engineSingleton(selfTest, "SheetBroker"));
    check(broker != nullptr, "SHEET_API：SheetBroker 单例就位");
    if (!broker) {
        qDebug().noquote() << "SELFTEST FAILED";
        return 1;
    }

    QTemporaryDir tmp;
    check(tmp.isValid(), "SHEET_API：临时夹具目录就位");
    const QString htmlPath = tmp.path() + QStringLiteral("/sheet-api.html");
    const QString secondPath = tmp.path() + QStringLiteral("/sheet-api-2.html");
    QFile html(htmlPath);
    const bool htmlWritten =
        html.open(QIODevice::WriteOnly | QIODevice::Truncate) &&
        html.write(QStringLiteral("<!doctype html><html><head><title>Sheet API Demo</title>"
                                  "</head><body><main>"
                                  "<h1 id=\"title\">Demo Page</h1>"
                                  "<button id=\"action-button\">Run Action</button>"
                                  "<a id=\"docs-link\" href=\"#docs\">Docs</a>"
                                  "<input id=\"name-input\" name=\"name\" placeholder=\"Name\" "
                                  "value=\"alice\">"
                                  "<input id=\"otp-input\" name=\"otp\" type=\"text\" "
                                  "autocomplete=\"one-time-code\" value=\"123456\">"
                                  "<input id=\"email-input\" name=\"email\" type=\"email\" "
                                  "value=\"a@b.c\">"
                                  "<p id=\"demo-text\">Hello demo</p>"
                                  "</main></body></html>")
                       .toUtf8()) > 0;
    html.close();
    QFile second(secondPath);
    const bool secondWritten =
        second.open(QIODevice::WriteOnly | QIODevice::Truncate) &&
        second.write(QStringLiteral("<!doctype html><html><head><title>Second Page</title>"
                                    "</head><body><p id=\"second\">second</p></body></html>")
                         .toUtf8()) > 0;
    second.close();
    check(htmlWritten && secondWritten, "SHEET_API：本地 HTML 夹具写入");

    const QString sheetId = QStringLiteral("web:selftest-sheet-api");
    call(selfTest, "setupBrowserContextDemo", sheetId, {}, 1);
    auto *client = broker->clientFor(sheetId);
    check(client != nullptr && client->callerSheetId() == sheetId,
          "SHEET_API：caller-scoped SheetClient 就位");
    if (!client) {
        qDebug().noquote() << "SELFTEST FAILED";
        return 1;
    }

    QQuickItem *webSheet = nullptr;
    const bool webReady = waitUntil(
        [&] {
            webSheet = findSheetBody(window, QStringLiteral("webSheet"), sheetId);
            return webSheet != nullptr;
        },
        5000);
    check(webReady, "SHEET_API：浏览器 sheet body 就位");
    QObject *webView = nullptr;
    if (webSheet) {
        const bool viewReady = waitUntil(
            [&] {
                webView = findNamedObject(webSheet, QStringLiteral("browserWebView"));
                return webView != nullptr;
            },
            5000);
        check(viewReady, "SHEET_API：浏览器 WebEngineView 就位");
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
                   webView->property("title").toString() == QStringLiteral("Sheet API Demo");
        },
        15000);
    check(loaded, "SHEET_API：本地 HTML 加载完成");
    if (!loaded) {
        qDebug().noquote() << "SELFTEST FAILED";
        return 1;
    }
    if (webSheet) {
        const QJsonArray channelIds =
            QJsonDocument::fromJson(call(webSheet, "registeredChannelIds").toString().toUtf8())
                .array();
        check(
            channelIds.size() == 1 && channelIds.at(0).toString() == QStringLiteral("browserPage"),
            "SHEET_API：page-facing WebChannel 只注册 pageBridge（无宿主能力对象）");
    }

    // ---- 1) listSheets：container 作用域 + 宿主权威字段 + 浏览器 API 摘要 ----
    const QVariantMap listed = client->listSheets();
    check(listed.value(QStringLiteral("ok")).toBool() &&
              !listed.value(QStringLiteral("containerId")).toString().isEmpty(),
          "SHEET_API：listSheets 返回 containerId");
    const QVariantList rows = listed.value(QStringLiteral("sheets")).toList();
    check(rows.size() >= 2, "SHEET_API：当前 container 列出浏览器页及其他 sheet");
    const QJsonObject browserRow = findSheetJson(listed, sheetId);
    const QJsonObject browserLayout = browserRow.value(QStringLiteral("layout")).toObject();
    const QJsonObject browserRect = browserRow.value(QStringLiteral("rect")).toObject();
    check(
        !browserRow.isEmpty() &&
            browserRow.value(QStringLiteral("kind")).toString() == QStringLiteral("web") &&
            browserRow.value(QStringLiteral("hosting")).toString() == QStringLiteral("web") &&
            browserRow.value(QStringLiteral("appId")).toString() == QStringLiteral("browser") &&
            browserRow.value(QStringLiteral("title")).toString() ==
                QStringLiteral("Sheet API Demo") &&
            browserLayout.value(QStringLiteral("nid")).toString().startsWith(QLatin1String("n")) &&
            browserLayout.value(QStringLiteral("tabIndex")).toInt() == 0 &&
            browserRow.value(QStringLiteral("visible")).toBool() && !browserRect.isEmpty() &&
            browserRect.value(QStringLiteral("w")).toDouble() > 0 &&
            browserRow.value(QStringLiteral("available")).toBool() &&
            browserRow.value(QStringLiteral("status"))
                .toObject()
                .value(QStringLiteral("summary"))
                .toString()
                .contains(QStringLiteral("Sheet API Demo")) &&
            browserRow.value(QStringLiteral("api"))
                    .toObject()
                    .value(QStringLiteral("name"))
                    .toString() == QStringLiteral("browser") &&
            browserRow.value(QStringLiteral("api"))
                    .toObject()
                    .value(QStringLiteral("methodCount"))
                    .toInt() == 4,
        "SHEET_API：listSheets 合并宿主布局/位置/状态/API 摘要");
    bool nonApiSheetSeen = false;
    QString demoSheetId;
    for (const QVariant &value : rows) {
        const QJsonObject row = QJsonObject::fromVariantMap(value.toMap());
        if (row.value(QStringLiteral("kind")).toString() == QLatin1String("browsercontext")) {
            nonApiSheetSeen = true;
            demoSheetId = row.value(QStringLiteral("sheetId")).toString();
            check(!row.value(QStringLiteral("available")).toBool() &&
                      (row.value(QStringLiteral("api")).isNull() ||
                       row.value(QStringLiteral("api")).isUndefined()),
                  "SHEET_API：未接入 SheetExposure 的 sheet 仍可列出且 api 为空");
        }
    }
    check(nonApiSheetSeen, "SHEET_API：列表含 Demo 协作 sheet（browsercontext）");

    // ---- 2) getSheet / describeSheet / describeMethod ----
    const int browserIndex = browserRow.value(QStringLiteral("index")).toInt();
    const QVariantMap got = client->getSheet(browserIndex);
    const QJsonObject gotSheet =
        QJsonObject::fromVariantMap(got.value(QStringLiteral("sheet")).toMap());
    const QJsonObject gotStatus = gotSheet.value(QStringLiteral("status")).toObject();
    const QJsonObject gotStatusData = gotStatus.value(QStringLiteral("data")).toObject();
    const QJsonArray gotMethods =
        gotSheet.value(QStringLiteral("api")).toObject().value(QStringLiteral("methods")).toArray();
    bool readMethodOk = false;
    bool writeMethodOk = false;
    for (const QJsonValue value : gotMethods) {
        const QJsonObject method = value.toObject();
        if (method.value(QStringLiteral("name")).toString() == QStringLiteral("get_page_info") &&
            method.value(QStringLiteral("risk")).toString() == QStringLiteral("read") &&
            method.value(QStringLiteral("sideEffect")).toString() == QStringLiteral("none") &&
            !method.contains(QStringLiteral("paramsSchema"))) {
            readMethodOk = true;
        }
        if (method.value(QStringLiteral("name")).toString() == QStringLiteral("navigate") &&
            method.value(QStringLiteral("risk")).toString() == QStringLiteral("write") &&
            method.value(QStringLiteral("sideEffect")).toString() == QStringLiteral("external")) {
            writeMethodOk = true;
        }
    }
    check(got.value(QStringLiteral("ok")).toBool() &&
              gotSheet.value(QStringLiteral("sheetId")).toString() == sheetId &&
              gotStatus.value(QStringLiteral("revision")).toInt() > 0 &&
              gotStatusData.value(QStringLiteral("url")).toString() == targetUrl.toString() &&
              gotStatusData.value(QStringLiteral("title")).toString() ==
                  QStringLiteral("Sheet API Demo") &&
              gotMethods.size() == 4 && readMethodOk && writeMethodOk,
          "SHEET_API：getSheet 返回完整 status + 精简 API 目录");

    const QVariantMap described = client->describeSheet(sheetId);
    const QJsonObject describedApi =
        QJsonObject::fromVariantMap(described.value(QStringLiteral("api")).toMap());
    const QJsonArray describedMethods = describedApi.value(QStringLiteral("methods")).toArray();
    bool schemaOk = false;
    for (const QJsonValue value : describedMethods) {
        const QJsonObject method = value.toObject();
        if (method.value(QStringLiteral("name")).toString() == QStringLiteral("get_element")) {
            const QJsonObject props = method.value(QStringLiteral("paramsSchema"))
                                          .toObject()
                                          .value(QStringLiteral("properties"))
                                          .toObject();
            schemaOk = props.contains(QStringLiteral("selector")) &&
                       props.contains(QStringLiteral("format")) &&
                       !method.value(QStringLiteral("resultSchema")).toObject().isEmpty();
        }
    }
    check(described.value(QStringLiteral("ok")).toBool() &&
              describedApi.value(QStringLiteral("version")).toString() ==
                  QStringLiteral("browser.v1") &&
              describedApi.value(QStringLiteral("guide"))
                  .toString()
                  .contains(QStringLiteral("get_page_info")) &&
              schemaOk,
          "SHEET_API：describeSheet 返回完整 schema/guide");

    const QVariantMap methodInfo = client->describeMethod(sheetId, QStringLiteral("get_element"));
    const QJsonObject methodDecl =
        QJsonObject::fromVariantMap(methodInfo.value(QStringLiteral("method")).toMap());
    check(
        methodInfo.value(QStringLiteral("ok")).toBool() &&
            methodDecl.value(QStringLiteral("name")).toString() == QStringLiteral("get_element") &&
            methodInfo.value(QStringLiteral("guide"))
                .toString()
                .contains(QStringLiteral("get_page_info")),
        "SHEET_API：describeMethod 返回单方法 schema + guide");
    const QVariantMap missingMethod =
        client->describeMethod(sheetId, QStringLiteral("no_such_method"));
    check(!missingMethod.value(QStringLiteral("ok")).toBool() &&
              missingMethod.value(QStringLiteral("error"))
                      .toMap()
                      .value(QStringLiteral("code"))
                      .toString() == QStringLiteral("method_not_found"),
          "SHEET_API：describeMethod 未知方法返回 method_not_found");

    // ---- 3) 通用调用：browser.v1 方法 ----
    QVariantMap pageResult;
    check(
        callAndWait(client, selfTest, sheetId, QStringLiteral("get_page_info"), {}, &pageResult) &&
            pageResult.value(QStringLiteral("ok")).toBool() &&
            pageResult.value(QStringLiteral("result"))
                    .toMap()
                    .value(QStringLiteral("url"))
                    .toString() == targetUrl.toString() &&
            pageResult.value(QStringLiteral("result"))
                    .toMap()
                    .value(QStringLiteral("title"))
                    .toString() == QStringLiteral("Sheet API Demo"),
        "SHEET_API：call get_page_info 返回页面信息");

    QVariantMap listResult;
    check(callAndWait(client, selfTest, sheetId, QStringLiteral("list_elements"),
                      QVariantMap{{QStringLiteral("limit"), 20}}, &listResult) &&
              listResult.value(QStringLiteral("ok")).toBool(),
          "SHEET_API：call list_elements 成功");
    const QVariantList elements = listResult.value(QStringLiteral("result"))
                                      .toMap()
                                      .value(QStringLiteral("elements"))
                                      .toList();
    bool foundButton = false;
    bool foundInput = false;
    bool otpHidden = false;
    for (const QVariant &value : elements) {
        const QVariantMap element = value.toMap();
        if (element.value(QStringLiteral("selector")).toString() ==
                QStringLiteral("#action-button") &&
            element.value(QStringLiteral("tag")).toString() == QStringLiteral("button") &&
            element.value(QStringLiteral("text")).toString() == QStringLiteral("Run Action"))
            foundButton = true;
        if (element.value(QStringLiteral("selector")).toString() == QStringLiteral("#name-input") &&
            element.value(QStringLiteral("hasValue")).toBool() &&
            !element.contains(QStringLiteral("value")))
            foundInput = true;
        if (element.value(QStringLiteral("selector")).toString() == QStringLiteral("#otp-input") &&
            element.value(QStringLiteral("hasValue")).toBool() &&
            !element.contains(QStringLiteral("value")))
            otpHidden = true;
    }
    check(foundButton && foundInput && otpHidden,
          "SHEET_API：list_elements 默认只返回 hasValue，不回传表单值");

    QVariantMap valuesResult;
    check(callAndWait(
              client, selfTest, sheetId, QStringLiteral("list_elements"),
              QVariantMap{{QStringLiteral("limit"), 20}, {QStringLiteral("includeValues"), true}},
              &valuesResult) &&
              valuesResult.value(QStringLiteral("ok")).toBool(),
          "SHEET_API：call list_elements(includeValues=true) 成功");
    const QVariantList valueElements = valuesResult.value(QStringLiteral("result"))
                                           .toMap()
                                           .value(QStringLiteral("elements"))
                                           .toList();
    bool nameValueOk = false;
    bool otpMasked = false;
    bool emailMasked = false;
    for (const QVariant &value : valueElements) {
        const QVariantMap element = value.toMap();
        const QString selector = element.value(QStringLiteral("selector")).toString();
        if (selector == QStringLiteral("#name-input") &&
            element.value(QStringLiteral("value")).toString() == QStringLiteral("alice"))
            nameValueOk = true;
        if (selector == QStringLiteral("#otp-input") &&
            element.value(QStringLiteral("value")).toString() == QStringLiteral("[masked]"))
            otpMasked = true;
        if (selector == QStringLiteral("#email-input") &&
            element.value(QStringLiteral("value")).toString() == QStringLiteral("[masked]"))
            emailMasked = true;
    }
    check(nameValueOk && otpMasked && emailMasked,
          "SHEET_API：includeValues=true 仍对 otp/email 等敏感字段打码");

    QVariantMap elementResult;
    check(callAndWait(client, selfTest, sheetId, QStringLiteral("get_element"),
                      QVariantMap{{QStringLiteral("selector"), QStringLiteral("#action-button")},
                                  {QStringLiteral("format"), QStringLiteral("markdown")}},
                      &elementResult) &&
              elementResult.value(QStringLiteral("ok")).toBool() &&
              elementResult.value(QStringLiteral("result"))
                  .toMap()
                  .value(QStringLiteral("found"))
                  .toBool() &&
              elementResult.value(QStringLiteral("result"))
                      .toMap()
                      .value(QStringLiteral("element"))
                      .toMap()
                      .value(QStringLiteral("tag"))
                      .toString() == QStringLiteral("button") &&
              elementResult.value(QStringLiteral("content")).toList().size() == 1 &&
              elementResult.value(QStringLiteral("content"))
                      .toList()
                      .first()
                      .toMap()
                      .value(QStringLiteral("type"))
                      .toString() == QStringLiteral("markdown") &&
              elementResult.value(QStringLiteral("content"))
                  .toList()
                  .first()
                  .toMap()
                  .value(QStringLiteral("text"))
                  .toString()
                  .contains(QStringLiteral("Run Action")),
          "SHEET_API：get_element(format=markdown) 返回结构化结果 + Markdown 内容块");

    QVariantMap invalidResult;
    callAndWait(client, selfTest, sheetId, QStringLiteral("get_element"), {}, &invalidResult);
    check(!invalidResult.value(QStringLiteral("ok")).toBool() &&
              invalidResult.value(QStringLiteral("error"))
                      .toMap()
                      .value(QStringLiteral("code"))
                      .toString() == QStringLiteral("invalid_params"),
          "SHEET_API：缺少 selector 返回 invalid_params");

    QVariantMap unknownResult;
    callAndWait(client, selfTest, sheetId, QStringLiteral("no_such_method"), {}, &unknownResult);
    check(!unknownResult.value(QStringLiteral("ok")).toBool() &&
              unknownResult.value(QStringLiteral("error"))
                      .toMap()
                      .value(QStringLiteral("code"))
                      .toString() == QStringLiteral("method_not_found"),
          "SHEET_API：未知方法返回 method_not_found");

    QVariantMap maliciousResult;
    const QString maliciousSelector = QStringLiteral("#x'); globalThis.__steerPwned=1; //");
    check(callAndWait(client, selfTest, sheetId, QStringLiteral("get_element"),
                      QVariantMap{{QStringLiteral("selector"), maliciousSelector}},
                      &maliciousResult) &&
              maliciousResult.value(QStringLiteral("ok")).toBool() &&
              !maliciousResult.value(QStringLiteral("result"))
                   .toMap()
                   .value(QStringLiteral("found"))
                   .toBool(),
          "SHEET_API：get_element 恶意 selector 仅作为参数，不注入脚本");
    QString pwned;
    check(evalJs(selfTest, webView, QStringLiteral("typeof globalThis.__steerPwned"), &pwned) &&
              pwned == QStringLiteral("undefined"),
          "SHEET_API：scriptRequested 转义契约负例（未执行注入代码）");

    // ---- 4) navigate + 状态更新（http/https/about:blank；file 被拒）----
    const QUrl secondUrl = QUrl::fromLocalFile(secondPath);
    QVariantMap navResult;
    check(callAndWait(client, selfTest, sheetId, QStringLiteral("navigate"),
                      QVariantMap{{QStringLiteral("url"), QStringLiteral("about:blank")}},
                      &navResult) &&
              navResult.value(QStringLiteral("ok")).toBool() &&
              navResult.value(QStringLiteral("result"))
                  .toMap()
                  .value(QStringLiteral("accepted"))
                  .toBool(),
          "SHEET_API：navigate(about:blank) 调用被接受");
    const QUrl blankUrl(QStringLiteral("about:blank"));
    const bool navigated = waitUntil(
        [&] {
            return webView->property("url").toUrl() == blankUrl &&
                   !webView->property("loading").toBool();
        },
        15000);
    check(navigated, "SHEET_API：navigate 生效并加载 about:blank");
    QVariantMap statusAfterNav;
    QJsonObject statusData;
    const bool statusUpdated = waitUntil(
        [&] {
            statusAfterNav = client->getSheet(sheetId);
            statusData = QJsonObject::fromVariantMap(statusAfterNav.value(QStringLiteral("sheet"))
                                                         .toMap()
                                                         .value(QStringLiteral("status"))
                                                         .toMap()
                                                         .value(QStringLiteral("data"))
                                                         .toMap());
            return statusData.value(QStringLiteral("url")).toString() ==
                       QStringLiteral("about:blank") &&
                   !statusData.value(QStringLiteral("loading")).toBool();
        },
        3000);
    if (!statusUpdated) {
        qDebug().noquote()
            << "statusAfterNav="
            << QJsonDocument::fromVariant(statusAfterNav).toJson(QJsonDocument::Compact);
    }
    check(statusUpdated, "SHEET_API：navigate 后 sheet status 更新");

    QVariantMap fileNavResult;
    check(callAndWait(client, selfTest, sheetId, QStringLiteral("navigate"),
                      QVariantMap{{QStringLiteral("url"), secondUrl.toString()}}, &fileNavResult) &&
              !fileNavResult.value(QStringLiteral("ok")).toBool() &&
              fileNavResult.value(QStringLiteral("error"))
                      .toMap()
                      .value(QStringLiteral("code"))
                      .toString() == QStringLiteral("invalid_params"),
          "SHEET_API：navigate 拒绝 file:// scheme");

    // ---- 5) 错误路径 ----
    const QVariantMap badCaller = broker->clientFor(QStringLiteral("no-such-sheet"))->listSheets();
    check(!badCaller.value(QStringLiteral("ok")).toBool() &&
              badCaller.value(QStringLiteral("error"))
                      .toMap()
                      .value(QStringLiteral("code"))
                      .toString() == QStringLiteral("sheet_not_found"),
          "SHEET_API：未知调用方返回 sheet_not_found");
    const QVariantMap badTarget = client->getSheet(QStringLiteral("web:no-such"));
    check(!badTarget.value(QStringLiteral("ok")).toBool() &&
              badTarget.value(QStringLiteral("error"))
                      .toMap()
                      .value(QStringLiteral("code"))
                      .toString() == QStringLiteral("sheet_not_found"),
          "SHEET_API：未知目标 sheet 返回 sheet_not_found");

    // ---- 6) 宿主通用截图 ----
    const QVariantMap shot = client->screenshotSheet(sheetId);
    const QVariantList shotContent = shot.value(QStringLiteral("content")).toList();
    const QVariantMap shotBlock =
        shotContent.isEmpty() ? QVariantMap{} : shotContent.first().toMap();
    const QString blobId = shotBlock.value(QStringLiteral("blobId")).toString();
    const QVariantMap blob = client->blobInfo(blobId);
    check(shot.value(QStringLiteral("ok")).toBool() &&
              shotBlock.value(QStringLiteral("type")).toString() == QStringLiteral("image") &&
              !blobId.isEmpty() && blob.value(QStringLiteral("ok")).toBool() &&
              blob.value(QStringLiteral("width")).toInt() > 0 &&
              blob.value(QStringLiteral("height")).toInt() > 0,
          "SHEET_API：screenshotSheet 宿主抓帧 + blobInfo");
    check(!demoSheetId.isEmpty(), "SHEET_API：Demo sheet id 可定位（blob 作用域夹具）");
    if (!demoSheetId.isEmpty()) {
        auto *otherClient = broker->clientFor(demoSheetId);
        const QVariantMap otherBlob = otherClient->blobInfo(blobId);
        check(!otherBlob.value(QStringLiteral("ok")).toBool() &&
                  otherBlob.value(QStringLiteral("error"))
                          .toMap()
                          .value(QStringLiteral("code"))
                          .toString() == QStringLiteral("blob_not_found"),
              "SHEET_API：blobInfo 按 caller 作用域校验（他人的 blobId 不可读）");
    }

    // ---- 7) 集成终端 terminal.v1（只读面）自我暴露 ----
    // 终端夹具走独立容器（cwd 为空）；用打印标记后休眠的脚本 shell 提供确定性输出，
    // 不经任何写接口（send_input/press_key/send_break 本 MR 按复审结论不暴露）。
    const QString terminalCid = call(selfTest, "setupTerminalContainer").toString();
    check(!terminalCid.isEmpty(), "SHEET_API：终端夹具容器就位");
    const QString termScriptPath = tmp.path() + QStringLiteral("/term-readonly-fixture.sh");
    bool termScriptOk = false;
    {
        QFile script(termScriptPath);
        termScriptOk = script.open(QIODevice::WriteOnly | QIODevice::Truncate) &&
                       script.write("#!/bin/sh\nprintf 'SHEET_API_TERM_OK\\n'\nsleep 5\n") > 0;
        script.setPermissions(QFileDevice::ReadOwner | QFileDevice::WriteOwner |
                              QFileDevice::ExeOwner | QFileDevice::ExeGroup |
                              QFileDevice::ExeOther);
    }
    check(termScriptOk, "SHEET_API：终端只读夹具脚本写入");
    const QString terminalSheetId =
        call(selfTest, "setupTerminal", termScriptPath, {}, 1).toString();
    check(!terminalSheetId.isEmpty(), "SHEET_API：终端 sheet 创建成功");
    auto *terminalClient = broker->clientFor(terminalSheetId);
    check(terminalClient != nullptr && terminalClient->callerSheetId() == terminalSheetId,
          "SHEET_API：终端 caller-scoped SheetClient 就位");
    if (!terminalSheetId.isEmpty() && terminalClient) {
        QQuickItem *terminalSheet = nullptr;
        const bool terminalReady = waitUntil(
            [&] {
                terminalSheet =
                    findSheetBody(window, QStringLiteral("terminalSheet"), terminalSheetId);
                return terminalSheet != nullptr;
            },
            5000);
        check(terminalReady, "SHEET_API：终端 sheet body 就位");
        bool terminalConnected = false;
        bool terminalApiOk = false;
        const bool listedTerminal = waitUntil(
            [&] {
                const QVariantMap termSheet = terminalClient->getSheet(terminalSheetId);
                if (!termSheet.value(QStringLiteral("ok")).toBool()) return false;
                const QJsonObject sheet =
                    QJsonObject::fromVariantMap(termSheet.value(QStringLiteral("sheet")).toMap());
                const QJsonObject api = sheet.value(QStringLiteral("api")).toObject();
                terminalApiOk =
                    api.value(QStringLiteral("name")).toString() == QStringLiteral("terminal") &&
                    api.value(QStringLiteral("version")).toString() ==
                        QStringLiteral("terminal.v1") &&
                    api.value(QStringLiteral("methods")).toArray().size() == 5;
                const QJsonObject data = sheet.value(QStringLiteral("status"))
                                             .toObject()
                                             .value(QStringLiteral("data"))
                                             .toObject();
                terminalConnected =
                    data.value(QStringLiteral("state")).toString() == QStringLiteral("connected");
                return terminalApiOk && terminalConnected;
            },
            15000);
        check(listedTerminal, "SHEET_API：终端 terminal.v1（只读面）声明并进入 connected");

        const QVariantMap termDescribed = terminalClient->describeSheet(terminalSheetId);
        const QJsonArray methods =
            QJsonObject::fromVariantMap(termDescribed.value(QStringLiteral("api")).toMap())
                .value(QStringLiteral("methods"))
                .toArray();
        bool allReadOnly = methods.size() == 5;
        for (const QJsonValue value : methods) {
            const QJsonObject method = value.toObject();
            if (method.value(QStringLiteral("risk")).toString() != QStringLiteral("read") ||
                method.value(QStringLiteral("sideEffect")).toString() != QStringLiteral("none"))
                allReadOnly = false;
        }
        check(termDescribed.value(QStringLiteral("ok")).toBool() && allReadOnly,
              "SHEET_API：terminal 只读面 5 个方法均为 read/none");

        const QVariantMap sendInputMethod =
            terminalClient->describeMethod(terminalSheetId, QStringLiteral("send_input"));
        check(!sendInputMethod.value(QStringLiteral("ok")).toBool() &&
                  sendInputMethod.value(QStringLiteral("error"))
                          .toMap()
                          .value(QStringLiteral("code"))
                          .toString() == QStringLiteral("method_not_found"),
              "SHEET_API：terminal 写面 send_input 未暴露（method_not_found）");
        QVariantMap deniedInput;
        check(callAndWait(terminalClient, selfTest, terminalSheetId, QStringLiteral("send_input"),
                          QVariantMap{{QStringLiteral("text"), QStringLiteral("echo nope")},
                                      {QStringLiteral("submit"), true}},
                          &deniedInput) &&
                  !deniedInput.value(QStringLiteral("ok")).toBool() &&
                  deniedInput.value(QStringLiteral("error"))
                          .toMap()
                          .value(QStringLiteral("code"))
                          .toString() == QStringLiteral("method_not_found"),
              "SHEET_API：terminal send_input 调用被拒绝（method_not_found）");

        QVariantMap termState;
        check(callAndWait(terminalClient, selfTest, terminalSheetId, QStringLiteral("get_state"),
                          {}, &termState) &&
                  termState.value(QStringLiteral("ok")).toBool() &&
                  termState.value(QStringLiteral("result"))
                          .toMap()
                          .value(QStringLiteral("state"))
                          .toString() == QStringLiteral("connected") &&
                  termState.value(QStringLiteral("result"))
                          .toMap()
                          .value(QStringLiteral("shell"))
                          .toString() == termScriptPath,
              "SHEET_API：terminal get_state 返回 connected/shell");

        bool outputSeen = false;
        QString recentText;
        for (int attempt = 0; attempt < 60 && !outputSeen; ++attempt) {
            QVariantMap out;
            if (callAndWait(terminalClient, selfTest, terminalSheetId,
                            QStringLiteral("get_recent_output"),
                            QVariantMap{{QStringLiteral("lines"), 40}}, &out) &&
                out.value(QStringLiteral("ok")).toBool()) {
                recentText = out.value(QStringLiteral("result"))
                                 .toMap()
                                 .value(QStringLiteral("text"))
                                 .toString();
                outputSeen = recentText.contains(QStringLiteral("SHEET_API_TERM_OK"));
            }
            if (!outputSeen) pump(100);
        }
        check(outputSeen, "SHEET_API：terminal get_recent_output 读到只读夹具输出");

        QVariantMap screen;
        check(callAndWait(terminalClient, selfTest, terminalSheetId, QStringLiteral("read_screen"),
                          QVariantMap{{QStringLiteral("lines"), 30}}, &screen) &&
                  screen.value(QStringLiteral("ok")).toBool() &&
                  screen.value(QStringLiteral("result"))
                          .toMap()
                          .value(QStringLiteral("cols"))
                          .toInt() > 0 &&
                  screen.value(QStringLiteral("result"))
                      .toMap()
                      .value(QStringLiteral("text"))
                      .toString()
                      .contains(QStringLiteral("SHEET_API_TERM_OK")),
              "SHEET_API：terminal read_screen 返回有界屏幕文本");

        QVariantMap selection;
        check(callAndWait(terminalClient, selfTest, terminalSheetId,
                          QStringLiteral("get_selection"), {}, &selection) &&
                  selection.value(QStringLiteral("ok")).toBool() &&
                  !selection.value(QStringLiteral("result"))
                       .toMap()
                       .value(QStringLiteral("hasSelection"))
                       .toBool(),
              "SHEET_API：terminal get_selection 返回选区状态");

        QVariantMap marks;
        check(callAndWait(terminalClient, selfTest, terminalSheetId,
                          QStringLiteral("list_command_marks"),
                          QVariantMap{{QStringLiteral("limit"), 10}}, &marks) &&
                  marks.value(QStringLiteral("ok")).toBool() &&
                  marks.value(QStringLiteral("result")).toMap().contains(QStringLiteral("marks")),
              "SHEET_API：terminal list_command_marks 返回标记数组");
    }

    qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
    return s_failures == 0 ? 0 : 1;
}

}  // namespace SteerSelfTest
