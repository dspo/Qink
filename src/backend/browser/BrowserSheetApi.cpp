#include "browser/BrowserSheetApi.h"

#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QJsonParseError>
#include <QUrl>
#include <QVariantList>
#include <utility>

namespace {

QVariantMap methodDecl(const QString &name, const QString &summary, const QString &description,
                       const QVariantMap &paramsSchema, const QVariantMap &resultSchema,
                       const QString &sideEffect, const QString &risk) {
    return QVariantMap{
        {QStringLiteral("name"), name},
        {QStringLiteral("summary"), summary},
        {QStringLiteral("description"), description},
        {QStringLiteral("paramsSchema"), paramsSchema},
        {QStringLiteral("resultSchema"), resultSchema},
        {QStringLiteral("sideEffect"), sideEffect},
        {QStringLiteral("risk"), risk},
    };
}

QVariantMap schemaObject(const QVariantMap &properties = {}) {
    QVariantMap schema{{QStringLiteral("type"), QStringLiteral("object")}};
    if (!properties.isEmpty()) schema.insert(QStringLiteral("properties"), properties);
    return schema;
}

QVariantMap typeMap(const QString &type) { return QVariantMap{{QStringLiteral("type"), type}}; }

QString jsonArrayLiteral(const QJsonArray &array) {
    return QString::fromUtf8(QJsonDocument(array).toJson(QJsonDocument::Compact));
}

}  // namespace

BrowserSheetApi::BrowserSheetApi(QObject *parent) : QObject(parent) {}

void BrowserSheetApi::setExposure(SheetExposure *exposure) {
    if (m_exposure == exposure) return;
    if (m_exposure) QObject::disconnect(m_exposure.data(), nullptr, this, nullptr);
    m_exposure = exposure;
    if (m_exposure) {
        connect(m_exposure, &SheetExposure::invokeRequested, this, &BrowserSheetApi::handleInvoke);
        declareApi();
        reportStatus();
        m_exposure->setAvailable(true);
    }
    emit exposureChanged();
}

void BrowserSheetApi::setPageTitle(const QString &pageTitle) {
    if (m_pageTitle == pageTitle) return;
    m_pageTitle = pageTitle;
    reportStatus();
    emit pageTitleChanged();
}

void BrowserSheetApi::setPageUrl(const QString &pageUrl) {
    if (m_pageUrl == pageUrl) return;
    m_pageUrl = pageUrl;
    reportStatus();
    emit pageUrlChanged();
}

void BrowserSheetApi::setLoading(bool loading) {
    if (m_loading == loading) return;
    m_loading = loading;
    reportStatus();
    emit loadingChanged();
}

void BrowserSheetApi::shutdown() {
    m_pending.clear();
    if (m_exposure) m_exposure->shutdown();
}

void BrowserSheetApi::declareApi() {
    if (!m_exposure) return;
    QVariantList methods;
    methods.append(methodDecl(
        QStringLiteral("get_page_info"), QStringLiteral("读取当前页面 URL、标题与加载状态"),
        QStringLiteral("返回当前浏览页的 url/title/loading；不执行页面脚本。"), schemaObject(),
        schemaObject({
            {QStringLiteral("url"), typeMap(QStringLiteral("string"))},
            {QStringLiteral("title"), typeMap(QStringLiteral("string"))},
            {QStringLiteral("loading"), typeMap(QStringLiteral("boolean"))},
        }),
        QStringLiteral("none"), QStringLiteral("read")));
    methods.append(methodDecl(
        QStringLiteral("list_elements"), QStringLiteral("列出当前页面的可交互元素摘要（有界）"),
        QStringLiteral("扫描交互控件/地标/标题，返回 tag/role/name/text/selector/rect 等有界摘要。"
                       "表单值默认只返回 hasValue 布尔，不回传内容；仅 includeValues=true 时回传"
                       "非敏感字段值，password/otp/one-time-code/支付/联系方式字段始终打码。"),
        schemaObject({
            {QStringLiteral("scope"), typeMap(QStringLiteral("string"))},
            {QStringLiteral("limit"),
             QVariantMap{{QStringLiteral("type"), QStringLiteral("integer")},
                         {QStringLiteral("minimum"), 1},
                         {QStringLiteral("maximum"), 200}}},
            {QStringLiteral("includeValues"),
             QVariantMap{{QStringLiteral("type"), QStringLiteral("boolean")},
                         {QStringLiteral("default"), false},
                         {QStringLiteral("description"),
                          QStringLiteral("是否回传非敏感表单字段值（敏感字段仍打码）")}}},
        }),
        schemaObject({
            {QStringLiteral("elements"), typeMap(QStringLiteral("array"))},
            {QStringLiteral("truncated"), typeMap(QStringLiteral("boolean"))},
        }),
        QStringLiteral("none"), QStringLiteral("read")));
    methods.append(methodDecl(
        QStringLiteral("get_element"), QStringLiteral("按 CSS selector 获取元素详情"),
        QStringLiteral("可返回结构化元素详情；format=markdown 时同时返回 Markdown 内容块。"),
        schemaObject({
            {QStringLiteral("selector"), typeMap(QStringLiteral("string"))},
            {QStringLiteral("format"),
             QVariantMap{{QStringLiteral("type"), QStringLiteral("string")},
                         {QStringLiteral("enum"),
                          QVariantList{QStringLiteral("json"), QStringLiteral("markdown")}}}},
        }),
        schemaObject({
            {QStringLiteral("found"), typeMap(QStringLiteral("boolean"))},
            {QStringLiteral("element"), typeMap(QStringLiteral("object"))},
        }),
        QStringLiteral("none"), QStringLiteral("read")));
    methods.append(
        methodDecl(QStringLiteral("navigate"), QStringLiteral("导航当前浏览器页到指定地址"),
                   QStringLiteral("仅接受 http/https 或 about:blank；属 external+write，"
                                  "调用前需用户确认/授权；其余 scheme 返回 invalid_params。"),
                   schemaObject({{QStringLiteral("url"), typeMap(QStringLiteral("string"))}}),
                   schemaObject({
                       {QStringLiteral("accepted"), typeMap(QStringLiteral("boolean"))},
                       {QStringLiteral("url"), typeMap(QStringLiteral("string"))},
                   }),
                   QStringLiteral("external"), QStringLiteral("write")));

    const QVariantMap declaration{
        {QStringLiteral("protocol"), 1},
        {QStringLiteral("api"),
         QVariantMap{
             {QStringLiteral("name"), QStringLiteral("browser")},
             {QStringLiteral("version"), QStringLiteral("browser.v1")},
             {QStringLiteral("revision"), 1},
             {QStringLiteral("summary"), QStringLiteral("集成浏览器页面能力")},
             {QStringLiteral("guide"),
              QStringLiteral("Browser sheet API：get_page_info 读取页信息；list_elements 返回有界"
                             "交互元素摘要（默认不返回表单值）；get_element 按 CSS selector 取详情"
                             "（format=markdown 可得 Markdown 内容块）；navigate 仅接受 "
                             "http/https/about:blank，属 external+write，调用前需用户确认/授权。")},
             {QStringLiteral("methods"), methods},
         }},
    };
    m_exposure->declareApi(declaration);
}

void BrowserSheetApi::reportStatus() {
    if (!m_exposure) return;
    QString summary = m_pageTitle;
    if (!m_pageUrl.isEmpty())
        summary = summary.isEmpty() ? m_pageUrl : summary + QStringLiteral(" · ") + m_pageUrl;
    const QVariantMap data{
        {QStringLiteral("url"), m_pageUrl},
        {QStringLiteral("title"), m_pageTitle},
        {QStringLiteral("loading"), m_loading},
    };
    m_exposure->reportStatus(
        QVariantMap{{QStringLiteral("summary"), summary}, {QStringLiteral("data"), data}});
}

void BrowserSheetApi::respondOk(const QString &requestId, const QVariantMap &result,
                                const QVariantList &content) {
    if (!m_exposure) return;
    QVariantMap response{
        {QStringLiteral("ok"), true},
        {QStringLiteral("apiRevision"), m_exposure->apiRevision()},
        {QStringLiteral("result"), result},
    };
    if (!content.isEmpty()) response.insert(QStringLiteral("content"), content);
    m_exposure->respond(requestId, response);
}

void BrowserSheetApi::respondError(const QString &requestId, const QString &code,
                                   const QString &message) {
    if (!m_exposure) return;
    m_exposure->respond(
        requestId, QVariantMap{
                       {QStringLiteral("ok"), false},
                       {QStringLiteral("apiRevision"), m_exposure->apiRevision()},
                       {QStringLiteral("error"), QVariantMap{{QStringLiteral("code"), code},
                                                             {QStringLiteral("message"), message}}},
                   });
}

void BrowserSheetApi::handleInvoke(const QString &requestId, const QString &method,
                                   const QVariantMap &params) {
    if (method == QLatin1String("get_page_info")) {
        respondOk(requestId, QVariantMap{
                                 {QStringLiteral("url"), m_pageUrl},
                                 {QStringLiteral("title"), m_pageTitle},
                                 {QStringLiteral("loading"), m_loading},
                             });
        return;
    }
    if (method == QLatin1String("navigate")) {
        const QString url = params.value(QStringLiteral("url")).toString().trimmed();
        if (url.isEmpty()) {
            respondError(requestId, QStringLiteral("invalid_params"),
                         QStringLiteral("url must not be empty"));
            return;
        }
        const QUrl parsed(url);
        const QString scheme = parsed.scheme().toLower();
        const bool allowed =
            scheme == QLatin1String("http") || scheme == QLatin1String("https") ||
            (scheme == QLatin1String("about") &&
             parsed.path().compare(QLatin1String("blank"), Qt::CaseInsensitive) == 0);
        if (!allowed) {
            respondError(requestId, QStringLiteral("invalid_params"),
                         QStringLiteral("only http/https/about:blank URLs are allowed"));
            return;
        }
        emit navigateRequested(url);
        respondOk(requestId,
                  QVariantMap{{QStringLiteral("accepted"), true}, {QStringLiteral("url"), url}});
        return;
    }
    if (method == QLatin1String("list_elements")) {
        int limit = 80;
        if (params.contains(QStringLiteral("limit")))
            limit = qBound(1, params.value(QStringLiteral("limit")).toInt(), 200);
        const QString scope = params.value(QStringLiteral("scope")).toString();
        const bool includeValues = params.value(QStringLiteral("includeValues")).toBool();
        m_pending.insert(requestId, PendingScript{QStringLiteral("list_elements"), params});
        emit scriptRequested(requestId, listElementsScript(limit, scope, includeValues));
        return;
    }
    if (method == QLatin1String("get_element")) {
        const QString selector = params.value(QStringLiteral("selector")).toString().trimmed();
        if (selector.isEmpty()) {
            respondError(requestId, QStringLiteral("invalid_params"),
                         QStringLiteral("selector must not be empty"));
            return;
        }
        QString format = params.value(QStringLiteral("format")).toString().trimmed();
        if (format.isEmpty()) format = QStringLiteral("json");
        if (format != QLatin1String("json") && format != QLatin1String("markdown")) {
            respondError(requestId, QStringLiteral("invalid_params"),
                         QStringLiteral("format must be json or markdown"));
            return;
        }
        m_pending.insert(requestId, PendingScript{QStringLiteral("get_element"), params});
        emit scriptRequested(requestId, getElementScript(selector));
        return;
    }
    respondError(requestId, QStringLiteral("method_not_found"),
                 QStringLiteral("method is not implemented by browser sheet"));
}

void BrowserSheetApi::completeScript(const QString &requestId, const QString &resultJson) {
    const auto it = m_pending.find(requestId);
    if (it == m_pending.end()) return;
    const PendingScript pending = std::move(it.value());
    m_pending.erase(it);

    QJsonParseError parseError{};
    const QJsonDocument doc = QJsonDocument::fromJson(resultJson.toUtf8(), &parseError);
    if (parseError.error != QJsonParseError::NoError || !doc.isObject()) {
        respondError(requestId, QStringLiteral("execution_error"),
                     QStringLiteral("invalid script result"));
        return;
    }
    const QJsonObject object = doc.object();
    if (pending.method == QLatin1String("list_elements")) {
        const QJsonArray rawElements = object.value(QStringLiteral("elements")).toArray();
        QVariantList elements;
        for (const QJsonValue value : rawElements) {
            if (elements.size() >= 200) break;
            elements.append(value.toObject().toVariantMap());
        }
        QVariantMap result{
            {QStringLiteral("elements"), elements},
            {QStringLiteral("truncated"), object.value(QStringLiteral("truncated")).toBool()},
        };
        if (object.contains(QStringLiteral("error")))
            result.insert(QStringLiteral("error"),
                          object.value(QStringLiteral("error")).toString());
        respondOk(requestId, result);
        return;
    }
    if (pending.method == QLatin1String("get_element")) {
        const bool found = object.value(QStringLiteral("found")).toBool();
        QVariantMap result{{QStringLiteral("found"), found}};
        if (found) {
            const QVariantMap element =
                object.value(QStringLiteral("element")).toObject().toVariantMap();
            result.insert(QStringLiteral("element"), element);
            if (pending.params.value(QStringLiteral("format")).toString() ==
                QLatin1String("markdown")) {
                const QVariantList content{QVariantMap{
                    {QStringLiteral("type"), QStringLiteral("markdown")},
                    {QStringLiteral("text"), elementMarkdown(element)},
                }};
                respondOk(requestId, result, content);
                return;
            }
        } else if (object.contains(QStringLiteral("error"))) {
            result.insert(QStringLiteral("error"),
                          object.value(QStringLiteral("error")).toString());
        }
        respondOk(requestId, result);
        return;
    }
    respondError(requestId, QStringLiteral("execution_error"),
                 QStringLiteral("unknown pending script method"));
}

QString BrowserSheetApi::elementMarkdown(const QVariantMap &element) const {
    const QString tag = element.value(QStringLiteral("tag")).toString();
    const QString selector = element.value(QStringLiteral("selector")).toString();
    const QString role = element.value(QStringLiteral("role")).toString();
    const QString name = element.value(QStringLiteral("name")).toString();
    const QString text = element.value(QStringLiteral("text")).toString();
    const QString html = element.value(QStringLiteral("html")).toString();
    const QVariantMap rect = element.value(QStringLiteral("rect")).toMap();

    QString out =
        QStringLiteral("# <%1> element\n\n").arg(tag.isEmpty() ? QStringLiteral("?") : tag);
    out += QStringLiteral("- selector: `%1`\n").arg(selector);
    if (!role.isEmpty()) out += QStringLiteral("- role: `%1`\n").arg(role);
    if (!name.isEmpty()) out += QStringLiteral("- name: %1\n").arg(name);
    if (!rect.isEmpty()) {
        out += QStringLiteral("- rect: x=%1 y=%2 w=%3 h=%4\n")
                   .arg(rect.value(QStringLiteral("x")).toInt())
                   .arg(rect.value(QStringLiteral("y")).toInt())
                   .arg(rect.value(QStringLiteral("width")).toInt())
                   .arg(rect.value(QStringLiteral("height")).toInt());
    }
    if (!text.isEmpty()) out += QStringLiteral("\nText:\n\n```text\n%1\n```\n").arg(text);
    if (!html.isEmpty()) out += QStringLiteral("\nHTML excerpt:\n\n```html\n%1\n```\n").arg(html);
    return out.left(8000);
}

QString BrowserSheetApi::listElementsScript(int limit, const QString &scope,
                                            bool includeValues) const {
    QJsonArray args;
    args.append(limit);
    args.append(scope);
    args.append(includeValues);
    static const QString kTemplate = QStringLiteral(R"JS((function () {
    var args = __ARGS__;
    var limit = args[0];
    var scopeSelector = args[1];
    var includeValues = args[2] === true;
    try {
        var root = scopeSelector ? document.querySelector(scopeSelector) : document.body;
        if (!root)
            return JSON.stringify({ elements: [], truncated: false });
        var nodes = root.querySelectorAll(
            "a[href],button,input,textarea,select,[role],[contenteditable='true'],h1,h2,h3,h4,h5,h6,label,summary");
        var elements = [];
        function esc(value) {
            if (window.CSS && window.CSS.escape)
                return window.CSS.escape(String(value));
            return String(value).replace(/[^a-zA-Z0-9_-]/g, "\\$&");
        }
        function selectorOf(el) {
            if (el.id) {
                var byId = "#" + esc(el.id);
                try {
                    if (document.querySelectorAll(byId).length === 1)
                        return byId;
                } catch (error) {}
            }
            var parts = [];
            var node = el;
            var depth = 0;
            while (node && node.nodeType === 1 && depth < 12) {
                var part = node.tagName.toLowerCase();
                if (node.id) {
                    part += "#" + esc(node.id);
                } else if (node.parentElement) {
                    var same = Array.prototype.filter.call(node.parentElement.children,
                        function (child) { return child.tagName === node.tagName; });
                    if (same.length > 1)
                        part += ":nth-of-type(" + (same.indexOf(node) + 1) + ")";
                }
                parts.unshift(part);
                if (node === document.body)
                    break;
                node = node.parentElement;
                depth++;
            }
            return parts.join(" > ");
        }
        function roleOf(el) {
            var role = el.getAttribute("role");
            if (role)
                return role;
            var tag = el.tagName.toLowerCase();
            if (tag === "a")
                return "link";
            if (tag === "button")
                return "button";
            if (tag === "input") {
                var type = (el.getAttribute("type") || "text").toLowerCase();
                if (type === "checkbox" || type === "radio" || type === "submit")
                    return type === "submit" ? "button" : type;
                return "textbox";
            }
            if (tag === "textarea")
                return "textbox";
            if (tag === "select")
                return "combobox";
            if (/^h[1-6]$/.test(tag))
                return "heading";
            return "";
        }
        function nameOf(el) {
            var value = el.getAttribute("aria-label") || el.getAttribute("alt") ||
                el.getAttribute("title") || el.getAttribute("placeholder") || "";
            if (!value)
                value = (el.innerText || el.textContent || "").trim();
            return String(value).replace(/\s+/g, " ").slice(0, 120);
        }
        function textOf(el) {
            return String(el.innerText || el.textContent || "")
                .replace(/\s+/g, " ").trim().slice(0, 200);
        }
        function isSensitiveField(el) {
            var type = (el.getAttribute("type") || "text").toLowerCase();
            if (type === "password" || type === "otp")
                return true;
            var hint = ((el.getAttribute("autocomplete") || "") + " " +
                (el.getAttribute("name") || "")).toLowerCase();
            return hint.indexOf("password") !== -1 || hint.indexOf("otp") !== -1 ||
                hint.indexOf("one-time-code") !== -1 || hint.indexOf("cc-") !== -1 ||
                hint.indexOf("card") !== -1 || hint.indexOf("email") !== -1 ||
                hint.indexOf("phone") !== -1 || hint.indexOf("tel") !== -1;
        }
        for (var i = 0; i < nodes.length && elements.length < limit; i++) {
            var el = nodes[i];
            var rect = el.getBoundingClientRect();
            var style = window.getComputedStyle(el);
            if (rect.width <= 0 || rect.height <= 0 || style.visibility === "hidden" ||
                style.display === "none")
                continue;
            var item = {
                tag: el.tagName.toLowerCase(),
                role: roleOf(el),
                name: nameOf(el),
                text: textOf(el),
                selector: selectorOf(el),
                rect: {
                    x: Math.round(rect.left + window.scrollX),
                    y: Math.round(rect.top + window.scrollY),
                    width: Math.round(rect.width),
                    height: Math.round(rect.height)
                },
                visible: true
            };
            if (el.disabled === true || el.getAttribute("aria-disabled") === "true")
                item.disabled = true;
            if (el.tagName === "INPUT" || el.tagName === "TEXTAREA" ||
                el.tagName === "SELECT") {
                var rawValue = String(el.value || "");
                item.hasValue = rawValue.length > 0;
                if (includeValues) {
                    if (isSensitiveField(el)) {
                        if (rawValue.length > 0)
                            item.value = "[masked]";
                    } else {
                        item.value = rawValue.slice(0, 120);
                    }
                }
            }
            if (el.tagName === "A" && el.href)
                item.href = String(el.href).slice(0, 300);
            elements.push(item);
        }
        return JSON.stringify({ elements: elements, truncated: nodes.length > elements.length });
    } catch (error) {
        return JSON.stringify({ elements: [], truncated: false, error: String(error) });
    }
})())JS");
    return QString(kTemplate).replace(QStringLiteral("__ARGS__"), jsonArrayLiteral(args));
}

QString BrowserSheetApi::getElementScript(const QString &selector) const {
    QJsonArray args;
    args.append(selector);
    static const QString kTemplate = QStringLiteral(R"JS((function () {
    var args = __ARGS__;
    var selector = args[0];
    try {
        var el = document.querySelector(selector);
        if (!el)
            return JSON.stringify({ found: false });
        var rect = el.getBoundingClientRect();
        var text = String(el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
        var html = String(el.outerHTML || "");
        var attributes = {};
        var count = 0;
        if (el.attributes) {
            for (var i = 0; i < el.attributes.length && count < 16; i++) {
                var attr = el.attributes[i];
                if (attr.name === "style" || attr.name.indexOf("on") === 0)
                    continue;
                attributes[attr.name] = String(attr.value).slice(0, 200);
                count++;
            }
        }
        var role = el.getAttribute("role") || "";
        var name = el.getAttribute("aria-label") || el.getAttribute("title") || text;
        return JSON.stringify({
            found: true,
            element: {
                tag: el.tagName.toLowerCase(),
                selector: selector,
                role: role,
                name: String(name).slice(0, 120),
                text: text.slice(0, 600),
                textChars: text.length,
                html: html.slice(0, 1200),
                htmlChars: html.length,
                attributes: attributes,
                rect: {
                    x: Math.round(rect.left + window.scrollX),
                    y: Math.round(rect.top + window.scrollY),
                    width: Math.round(rect.width),
                    height: Math.round(rect.height)
                }
            }
        });
    } catch (error) {
        return JSON.stringify({ found: false, error: String(error) });
    }
})())JS");
    return QString(kTemplate).replace(QStringLiteral("__ARGS__"), jsonArrayLiteral(args));
}
