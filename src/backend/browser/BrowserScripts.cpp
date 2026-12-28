#include "browser/BrowserScripts.h"

#include <QDebug>
#include <QFile>

#include "boundary/qt_ownership.h"

namespace steer::browser {
namespace {

constexpr QLatin1StringView kWebChannelScriptName("steerWebChannelClient");
constexpr QLatin1StringView kContextBridgeScriptName("steerBrowserContextBridge");

// 架构约束：page-facing WebChannel 的 registeredObjects 只能含 pageBridge
// （report/cancelPicker 两个无害 invokable）；任何新增宿主侧能力（BrowserSheetApi
// 等）不得挂到 page-facing WebChannel 上，只能走 SheetExposure/SheetBroker 路由。
// 页面侧上下文桥（自研实现；设计参照「显式元素拾取 + 字段/总长硬上限」）：
//   - 文本选区：document selectionchange 去抖 120ms；去空白后与上次不同才报；
//     bridge 未连上时暂存 pendingText，连接后补发。
//   - 元素拾取：window.__steerElementPicker.start() 创建 fixed overlay 跟随
//     hover 元素；click capture 阻止默认导航/选择，采集 tag/selector/text/html/
//     attributes/rect 后经 bridge.report 发 JSON；Esc 取消并通知宿主复位按钮。
//   - 脚本只跑主文档（runsOnSubFrames=false）；iframe 内选区/元素不在 demo 覆盖内。
// 架构红线：注入脚本只做低权限选区/元素拾取上报；page-facing WebChannel 的
// registeredObjects 只能含 pageBridge，任何宿主侧能力不得挂入（走 SheetBroker）。
constexpr char kContextBridgeSource[] = R"STEER((function () {
    if (window.__steerBrowserContext)
        return;
    const state = {
        bridge: null,
        timer: 0,
        pendingText: null,
        lastText: "",
        picking: false,
        picker: null,
        retries: 0,
        connecting: false,
    };
    window.__steerBrowserContext = state;

    function sendText(text) {
        if (!state.bridge)
            return false;
        state.bridge.report(JSON.stringify({ kind: "text", text: text }));
        return true;
    }

    function flushPendingText() {
        if (state.pendingText === null || state.picking)
            return;
        if (sendText(state.pendingText))
            state.pendingText = null;
    }

    function selectionText() {
        const selection = window.getSelection ? window.getSelection() : null;
        return selection ? String(selection).trim() : "";
    }

    function scheduleSelection() {
        clearTimeout(state.timer);
        state.timer = setTimeout(function () {
            if (state.picking)
                return;
            const text = selectionText();
            if (text === state.lastText)
                return;
            state.lastText = text;
            if (state.bridge) {
                sendText(text);
                state.pendingText = null;
            } else {
                state.pendingText = text;
            }
        }, 120);
    }

    function connectBridge() {
        if (state.bridge || state.connecting)
            return;
        if (typeof qt === "undefined" || !qt.webChannelTransport ||
            typeof QWebChannel === "undefined") {
            if (state.retries++ < 20)
                setTimeout(connectBridge, 100);
            return;
        }
        state.connecting = true;
        new QWebChannel(qt.webChannelTransport, function (channel) {
            state.connecting = false;
            state.bridge = channel.objects.browserPage || null;
            flushPendingText();
        });
    }

    function escapeIdent(value) {
        if (window.CSS && window.CSS.escape)
            return window.CSS.escape(value);
        return String(value).replace(/[^a-zA-Z0-9_-]/g, "\\$&");
    }

    function elementSelector(target) {
        if (!target || !target.tagName)
            return "";
        if (target.id) {
            const byId = "#" + escapeIdent(target.id);
            try {
                if (document.querySelectorAll(byId).length === 1)
                    return byId;
            } catch (error) {
                // 非法 id 退回结构路径
            }
        }
        const parts = [];
        let node = target;
        let depth = 0;
        while (node && node.nodeType === 1 && depth < 16) {
            let part = node.tagName.toLowerCase();
            if (node.id) {
                part += "#" + escapeIdent(node.id);
            } else if (node.parentElement) {
                const same = Array.prototype.filter.call(node.parentElement.children,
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

    function elementPayload(target) {
        const rect = target.getBoundingClientRect();
        const text = String(target.innerText || target.textContent || "").trim();
        const html = String(target.outerHTML || "");
        const attributes = {};
        let attrCount = 0;
        if (target.attributes) {
            for (const attr of target.attributes) {
                if (attrCount >= 16)
                    break;
                if (attr.name === "style" || attr.name.indexOf("on") === 0)
                    continue;
                attributes[attr.name] = String(attr.value).slice(0, 400);
                attrCount++;
            }
        }
        return {
            tag: target.tagName.toLowerCase(),
            selector: elementSelector(target),
            text: text.slice(0, 6000),
            textChars: text.length,
            html: html.slice(0, 6000),
            htmlChars: html.length,
            attributes: attributes,
            rect: {
                x: Math.round(rect.left + window.scrollX),
                y: Math.round(rect.top + window.scrollY),
                width: Math.round(rect.width),
                height: Math.round(rect.height),
            },
        };
    }

    function stopPicker(canceled) {
        const active = state.picker;
        if (!active)
            return;
        state.picker = null;
        state.picking = false;
        document.removeEventListener("mousemove", active.move, true);
        document.removeEventListener("mousedown", active.block, true);
        document.removeEventListener("click", active.click, true);
        document.removeEventListener("keydown", active.key, true);
        window.removeEventListener("scroll", active.scroll, true);
        if (active.box && active.box.parentNode)
            active.box.parentNode.removeChild(active.box);
        if (state.bridge)
            flushPendingText();
        if (canceled && state.bridge)
            state.bridge.cancelPicker();
    }

    function startPicker() {
        if (state.picker || !document.body)
            return;
        state.picking = true;
        const box = document.createElement("div");
        box.style.cssText = "position:fixed;z-index:2147483647;pointer-events:none;" +
            "box-sizing:border-box;border:2px solid #4d7cfe;background:rgba(77,124,254,0.12);" +
            "border-radius:2px;display:none";
        document.documentElement.appendChild(box);
        let target = null;
        function draw() {
            if (!target)
                return;
            const rect = target.getBoundingClientRect();
            box.style.display = "block";
            box.style.left = rect.left + "px";
            box.style.top = rect.top + "px";
            box.style.width = rect.width + "px";
            box.style.height = rect.height + "px";
        }
        function pickable(node) {
            return node && node.nodeType === 1 && node !== document.documentElement &&
                node !== document.body;
        }
        const active = {
            box: box,
            move: function (event) {
                if (pickable(event.target)) {
                    target = event.target;
                    draw();
                } else {
                    target = null;
                    box.style.display = "none";
                }
            },
            scroll: function () { draw(); },
            block: function (event) {
                event.preventDefault();
                event.stopPropagation();
            },
            key: function (event) {
                if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    stopPicker(true);
                }
            },
            click: function (event) {
                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation();
                const picked = pickable(event.target) ? event.target : target;
                if (!picked)
                    return;
                const payload = { kind: "element", element: elementPayload(picked) };
                stopPicker(false);
                if (state.bridge)
                    state.bridge.report(JSON.stringify(payload));
            },
        };
        state.picker = active;
        document.addEventListener("mousemove", active.move, true);
        document.addEventListener("mousedown", active.block, true);
        document.addEventListener("click", active.click, true);
        document.addEventListener("keydown", active.key, true);
        window.addEventListener("scroll", active.scroll, true);
    }

    document.addEventListener("selectionchange", scheduleSelection, true);
    connectBridge();
    scheduleSelection();
    window.addEventListener("load", connectBridge);

    window.__steerElementPicker = {
        start: startPicker,
        stop: function () { stopPicker(true); },
    };
})();)STEER";

}  // namespace

QObject *BrowserScripts::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<BrowserScripts>();
}

BrowserScripts::BrowserScripts(QObject *parent) : QObject(parent) {}

QString BrowserScripts::webChannelClientSource() const {
    QFile file(QStringLiteral(":/qtwebchannel/qwebchannel.js"));
    if (!file.open(QIODevice::ReadOnly)) {
        qWarning() << "BrowserScripts: qwebchannel.js resource unavailable";
        return {};
    }
    return QString::fromUtf8(file.readAll());
}

QString BrowserScripts::contextBridgeSource() const {
    static const QString kSource = QString::fromUtf8(kContextBridgeSource);
    return kSource;
}

QString BrowserScripts::webChannelScriptName() const {
    return QString::fromLatin1(kWebChannelScriptName.data(), kWebChannelScriptName.size());
}

QString BrowserScripts::contextBridgeScriptName() const {
    return QString::fromLatin1(kContextBridgeScriptName.data(), kContextBridgeScriptName.size());
}

}  // namespace steer::browser
