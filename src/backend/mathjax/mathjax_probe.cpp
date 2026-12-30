// MathJax-on-QuickJS 可行性探针（原型台架，非生产）：
// 在进程内独立的 quickjs-ng 运行时里装载 MathJax 3.2.2（tex-svg），把一段 TeX 渲染为 SVG，
// 验证「QuickJS + happy-dom + MathJax → 矢量 SVG」这条路在本仓库的引擎构建上走得通。
//
// 实测结论（见 ready() 内注释）：MathJax 的 HTMLHandler 用 instanceof 判定 document，
// happy-dom 的 document 是 HTMLDocument 实例但不是 window.Document 的实例，需要用
// MathJax 公开 API（registerConstructor / useHandler）注册一个放宽该判定的 handler。
#include <QDateTime>
#include <QFile>
#include <QGuiApplication>
#include <QJsonDocument>
#include <QJsonObject>
#include <QScopeGuard>
#include <QString>
#include <cstdio>

#include "quickjs.h"

namespace {

QByteArray readResource(const QString &path) {
    // 与 MermaidService::readQrcText 同口径：qrc:/// 形态先转成 ":/"，
    // 直接把 qrc:// 路径交给 QFile 在部分时机会打不开
    const QString native =
        path.startsWith(QLatin1String("qrc://")) ? QStringLiteral(":") + path.mid(6) : path;
    QFile f(native);
    if (!f.open(QIODevice::ReadOnly)) return {};
    return f.readAll();
}

// 求值一段脚本并返回其字符串化结果；JS 异常转成 "EXC <message>" 前缀文本
QString evalToString(JSContext *ctx, const QString &code) {
    const QByteArray utf8 = code.toUtf8();
    JSValue v = JS_Eval(ctx, utf8.constData(), static_cast<size_t>(utf8.size()), "<probe>",
                        JS_EVAL_TYPE_GLOBAL);
    if (JS_IsException(v)) {
        JSValue e = JS_GetException(ctx);
        const char *m = JS_ToCString(ctx, e);
        QString out = QStringLiteral("EXC ") + QString::fromUtf8(m ? m : "(non-string exception)");
        JS_FreeCString(ctx, m);
        JSValue st = JS_GetPropertyStr(ctx, e, "stack");
        if (!JS_IsUndefined(st) && !JS_IsException(st)) {
            const char *sp = JS_ToCString(ctx, st);
            if (sp)
                out +=
                    QStringLiteral(" | ") + QString::fromUtf8(sp).section(QLatin1Char('\n'), 0, 2);
            JS_FreeCString(ctx, sp);
        }
        JS_FreeValue(ctx, st);
        JS_FreeValue(ctx, e);
        return out;
    }
    const char *cstr = JS_ToCString(ctx, v);
    JS_FreeValue(ctx, v);
    QString out = QString::fromUtf8(cstr);
    JS_FreeCString(ctx, cstr);
    return out;
}

// 跑 pending job 直到 predicate 为真或队列空；job 抛异常时打印并继续排空其余 job
int drainJobs(JSRuntime *rt, JSContext *ctx, const QString &predicate, int maxJobs) {
    for (int i = 0; i < maxJobs; ++i) {
        if (evalToString(ctx, predicate) == QStringLiteral("true")) return i;
        JSContext *jobCtx = nullptr;
        const int r = JS_ExecutePendingJob(rt, &jobCtx);
        if (r < 0) {
            JSValue e = JS_GetException(ctx);
            const char *m = JS_ToCString(ctx, e);
            std::printf("[job error] %s\n", m ? m : "(none)");
            JS_FreeCString(ctx, m);
            JS_FreeValue(ctx, e);
            continue;
        }
        if (r == 0) return -1;
    }
    return -2;
}

}  // namespace

int main(int argc, char **argv) {
    qputenv("QT_QPA_PLATFORM", "offscreen");
    QGuiApplication app(argc, argv);

    JSRuntime *rt = JS_NewRuntime();
    if (!rt) return 1;
    const auto freeRuntime = qScopeGuard([rt] { JS_FreeRuntime(rt); });
    JSContext *ctx = JS_NewContext(rt);
    if (!ctx) return 1;
    const auto freeContext = qScopeGuard([ctx] { JS_FreeContext(ctx); });

    // shim 依赖的宿主函数（与 MermaidService 同名同契约）：读资源、日志、时钟、文字度量
    JSValue global = JS_GetGlobalObject(ctx);
    JS_SetPropertyStr(
        ctx, global, "__hostRead",
        JS_NewCFunction(
            ctx,
            +[](JSContext *c, JSValueConst, int argc, JSValueConst *argv) -> JSValue {
                const char *path = argc > 0 ? JS_ToCString(c, argv[0]) : nullptr;
                // host.js 用 "qrc:///mermaid/..." 形式取文件：原样交给 QFile
                const QString text =
                    path ? QString::fromUtf8(readResource(QString::fromUtf8(path))) : QString();
                if (path) JS_FreeCString(c, path);
                const QByteArray utf8 = text.toUtf8();
                return JS_NewStringLen(c, utf8.constData(), static_cast<size_t>(utf8.size()));
            },
            "__hostRead", 1));
    JS_SetPropertyStr(ctx, global, "__hostLog",
                      JS_NewCFunction(
                          ctx,
                          +[](JSContext *c, JSValueConst, int argc, JSValueConst *argv) -> JSValue {
                              for (int i = 0; i < argc; ++i) {
                                  const char *t = JS_ToCString(c, argv[i]);
                                  if (t) {
                                      std::printf("[js] %s\n", t);
                                      JS_FreeCString(c, t);
                                  }
                              }
                              return JS_UNDEFINED;
                          },
                          "__hostLog", 1));
    JS_SetPropertyStr(ctx, global, "__hostNow",
                      JS_NewCFunction(
                          ctx,
                          +[](JSContext *c, JSValueConst, int, JSValueConst *) -> JSValue {
                              return JS_NewFloat64(
                                  c, static_cast<double>(QDateTime::currentMSecsSinceEpoch()));
                          },
                          "__hostNow", 0));
    JS_SetPropertyStr(ctx, global, "__hostMeasureText",
                      JS_NewCFunction(
                          ctx,
                          +[](JSContext *c, JSValueConst, int argc, JSValueConst *argv) -> JSValue {
                              // 探针：固定度量（MathJax 的 SVG 输出不依赖宿主文字度量，字形来自内置 TeX 字体）
                              const char *t = argc > 0 ? JS_ToCString(c, argv[0]) : nullptr;
                              const double w =
                                  t ? static_cast<double>(QString::fromUtf8(t).size()) * 8.0 : 0.0;
                              if (t) JS_FreeCString(c, t);
                              JSValue o = JS_NewObject(c);
                              JS_SetPropertyStr(c, o, "width", JS_NewFloat64(c, w));
                              JS_SetPropertyStr(c, o, "height", JS_NewFloat64(c, 16.0));
                              return o;
                          },
                          "__hostMeasureText", 4));
    JS_SetPropertyStr(ctx, global, "__hostQtVersion", JS_NewString(ctx, qVersion()));
    JS_FreeValue(ctx, global);

    // 宿主脚本：与 MermaidService 同一个 host.js（它会自己装 happy-dom sandbox 并注册
    // __labRequire 等依赖），这样 DOM 环境与生产 mermaid 服务完全一致
    const QByteArray hostJs = readResource(QStringLiteral(":/mermaid/host/host.js"));
    std::printf("host.js bytes=%lld\n", static_cast<long long>(hostJs.size()));
    {
        JSValue hr = JS_Eval(ctx, hostJs.constData(), static_cast<size_t>(hostJs.size()),
                             ":/mermaid/host/host.js", JS_EVAL_TYPE_GLOBAL);
        if (JS_IsException(hr)) {
            JSValue e = JS_GetException(ctx);
            const char *m = JS_ToCString(ctx, e);
            std::printf("host.js eval FAILED: %s\n", m ? m : "(none)");
            JS_FreeCString(ctx, m);
            JS_FreeValue(ctx, e);
            return 1;
        }
        JS_FreeValue(ctx, hr);
    }

    // MathJax 的配置必须在 bundle 求值之前就位。注意形状：bundle 把 globalThis.MathJax
    // 这个对象整体当作 MathJax.config（combineWithMathJax 里
    // `version || (MathJax = {version, _:{}, config: MathJax})`），所以 tex/svg/startup
    // 直接写在顶层，不能再嵌一层 MathJax.config。
    const QString setup = QStringLiteral(
        "globalThis.MathJax = {"
        "  tex: { inlineMath: [['$', '$']] },"
        "  svg: { fontCache: 'local' },"
        "  startup: {"
        "    ready: function () {"
        "      /* happy-dom 的 document 是 HTMLDocument 的实例，但 happy-dom 里"
        "         HTMLDocument 不是 window.Document 的子类（与真实浏览器不同）；"
        "         MathJax 的 HTMLHandler.handlesDocument 只认 instanceof"
        "         window.Document | HTMLElement | DocumentFragment，于是启动时抛"
        "         Can-not-find-handler-for-document。用公开 API 注册一个只放宽"
        "         这一点、其余逻辑完全复用 HTMLHandler 的 handler。 */"
        "      var HTMLHandler = MathJax.startup.constructors.HTMLHandler;"
        "      function HappyDomHandler(adaptor) { HTMLHandler.call(this, adaptor); }"
        "      HappyDomHandler.prototype = Object.create(HTMLHandler.prototype);"
        "      HappyDomHandler.prototype.constructor = HappyDomHandler;"
        "      HappyDomHandler.prototype.handlesDocument = function (doc) {"
        "        return doc instanceof this.adaptor.window.HTMLDocument"
        "          || HTMLHandler.prototype.handlesDocument.call(this, doc);"
        "      };"
        "      MathJax.startup.registerConstructor('happyDomHandler', HappyDomHandler);"
        "      MathJax.startup.useHandler('happyDomHandler', true);"
        "      MathJax.startup.defaultReady();"
        "      MathJax.startup.promise.then(function () { globalThis.__mjReady = true; })"
        "        .catch(function (e) { globalThis.__mjError = String(e && e.message ? e.message : "
        "e); });"
        "    }"
        "  }"
        "};"
        "'configured';");
    std::printf("setup: %s\n", evalToString(ctx, setup).toUtf8().constData());

    // MathJax 的 bundle 是 webpack UMD：求值后把 MathJax 挂到全局
    const QByteArray bundle = readResource(QStringLiteral(":/mathjax/tex-svg.js"));
    std::printf("bundle bytes=%lld\n", static_cast<long long>(bundle.size()));
    JSValue ret = JS_Eval(ctx, bundle.constData(), static_cast<size_t>(bundle.size()), "<mathjax>",
                          JS_EVAL_TYPE_GLOBAL);
    if (JS_IsException(ret)) {
        JSValue exc = JS_GetException(ctx);
        const char *em = JS_ToCString(ctx, exc);
        std::printf("exception: %s\n", em ? em : "(none)");
        JS_FreeCString(ctx, em);
        JSValue msgProp = JS_GetPropertyStr(ctx, exc, "message");
        const char *mp = JS_ToCString(ctx, msgProp);
        std::printf("exception.message: %s\n", mp ? mp : "(none)");
        JS_FreeCString(ctx, mp);
        JSValue stack = JS_GetPropertyStr(ctx, exc, "stack");
        const char *sp = JS_ToCString(ctx, stack);
        std::printf("exception.stack: %.600s\n", sp ? sp : "(none)");
        JS_FreeCString(ctx, sp);
        JS_FreeValue(ctx, msgProp);
        JS_FreeValue(ctx, stack);
        JS_FreeValue(ctx, exc);
        return 1;
    }
    JS_FreeValue(ctx, ret);

    // 启动是微任务链：排空 pending job 直到 startup.promise 落定
    const int drained = drainJobs(
        rt, ctx,
        QStringLiteral(
            "String(globalThis.__mjReady === true || globalThis.__mjError !== undefined)"),
        5000);
    std::printf("startup: ready=%s error=%s jobs=%d\n",
                evalToString(ctx, QStringLiteral("String(globalThis.__mjReady === true)"))
                    .toUtf8()
                    .constData(),
                evalToString(ctx, QStringLiteral("String(globalThis.__mjError || '(none)')"))
                    .toUtf8()
                    .constData(),
                drained);
    std::printf(
        "methods: tex2svg=%s typesetClear=%s document=%s\n",
        evalToString(ctx, QStringLiteral("typeof MathJax.tex2svg")).toUtf8().constData(),
        evalToString(ctx, QStringLiteral("typeof MathJax.typesetClear")).toUtf8().constData(),
        evalToString(ctx, QStringLiteral("typeof MathJax.startup.document")).toUtf8().constData());

    // 渲染：tex2svg 返回 <mjx-container>，其内是 <svg>。MathJax 的 SVG 默认用 ex
    // 单位（width/height/vertical-align），viewBox 以 1em = 1000 单位计。排版需要像素：
    // 由 viewBox 与 ex 值反推 units/ex（TeX 字体 x-height = 0.442em → 442 units/ex），
    // 再按字号换算（exPx = fontSizePx × unitsPerEx / 1000）。
    const QString render = QStringLiteral(
        "(function(){ try {"
        "  var node = MathJax.tex2svg('\\\\frac{a}{b+1}', {display: false});"
        "  var svg = node.querySelector('svg');"
        "  if (!svg) return 'ERR no svg in ' + String(node && node.outerHTML).slice(0, 300);"
        "  var exOf = function (s) { var m = String(s).match(/^(-?[\\d.]+)ex$/); return m ? "
        "parseFloat(m[1]) : NaN; };"
        "  var wEx = exOf(svg.getAttribute('width')), hEx = exOf(svg.getAttribute('height'));"
        "  var vaEx = exOf((svg.getAttribute('style') || '').replace(/.*vertical-align:\\s*/, "
        "'').replace(/;.*$/, ''));"
        "  var v = svg.getAttribute('viewBox').split(/[\\s,]+/).map(parseFloat);"
        "  var unitsPerEx = v[2] / wEx;"
        "  return 'OK\\n' + svg.outerHTML + '\\n__META__' + JSON.stringify({"
        "    widthEx: wEx, heightEx: hEx, verticalAlignEx: vaEx,"
        "    viewBox: svg.getAttribute('viewBox'), unitsPerEx: unitsPerEx"
        "  });"
        "} catch (e) { return 'ERR type=' + typeof e + ' name=' + (e && e.name) + ' message=' + (e "
        "&& e.message)"
        "  + ' str=' + String(e) + ' | ' + (e && e.stack ? "
        "String(e.stack).split('\\n').slice(0,3).join(' <- ') : '(no stack)'); } })()");
    const QString rendered = evalToString(ctx, render);
    const qsizetype metaIdx = rendered.indexOf(QStringLiteral("__META__"));
    if (metaIdx < 0 || rendered.startsWith(QStringLiteral("ERR"))) {
        std::printf("render: %s\n", rendered.toUtf8().constData());
    } else {
        std::printf("render OK\n--- svg ---\n%s\n--- meta ---\n%s\n",
                    rendered.left(metaIdx).trimmed().toUtf8().constData(),
                    rendered.mid(metaIdx + 8).trimmed().toUtf8().constData());
        // 排版用尺寸：以 16px 字号为例给出像素宽高与基线偏移
        const QJsonDocument meta =
            QJsonDocument::fromJson(rendered.mid(metaIdx + 8).trimmed().toUtf8());
        const QJsonObject o = meta.object();
        const double unitsPerEx = o[QLatin1String("unitsPerEx")].toDouble();
        constexpr double kFontSizePx = 16.0;
        constexpr double kUnitsPerEm = 1000.0;
        const double exPx = kFontSizePx * unitsPerEx / kUnitsPerEm;
        const double wPx = o[QLatin1String("widthEx")].toDouble() * exPx;
        const double hPx = o[QLatin1String("heightEx")].toDouble() * exPx;
        const double vaPx = o[QLatin1String("verticalAlignEx")].toDouble() * exPx;
        std::printf(
            "--- size @%.0fpx ---\nwidth=%.3fpx height=%.3fpx baseline-shift=%.3fpx (1ex=%.3fpx, "
            "%.1f units/ex)\n",
            kFontSizePx, wPx, hPx, vaPx, exPx, unitsPerEx);
    }

    return 0;
}
