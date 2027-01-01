#include "MermaidService.h"

#include <QtQml/qqmlengine.h>
#include <quickjs.h>

#include <QCryptographicHash>
#include <QDir>
#include <QElapsedTimer>
#include <QFile>
#include <QFileInfo>
#include <QFont>
#include <QFontMetricsF>
#include <QGuiApplication>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QMetaObject>
#include <QStandardPaths>
#include <QTimer>
#include <QUrl>

#include "../boundary/ffi.h"
#include "../boundary/qt_ownership.h"

namespace steer::mermaid {

namespace {

// JS 异常转可读文本（首行 + 栈首帧，装载期诊断用）
QString exceptionText(JSContext *ctx) {
    JSValue exc = JS_GetException(ctx);
    const char *msg = JS_ToCString(ctx, exc);
    QString text = msg ? QString::fromUtf8(msg) : QStringLiteral("(non-string exception)");
    if (msg) JS_FreeCString(ctx, msg);
    if (JS_IsObject(exc)) {
        JSValue stack = JS_GetPropertyStr(ctx, exc, "stack");
        if (!JS_IsUndefined(stack) && !JS_IsException(stack)) {
            const char *s = JS_ToCString(ctx, stack);
            if (s) {
                const QString stackText = QString::fromUtf8(s);
                text += QStringLiteral(" | ") + stackText.section(QLatin1Char('\n'), 0, 2);
                JS_FreeCString(ctx, s);
            }
        }
        JS_FreeValue(ctx, stack);
    }
    JS_FreeValue(ctx, exc);
    return text.section(QLatin1Char('\n'), 0, 0).left(400);
}

QString readQrcText(const QString &path) {
    // 「:/前缀/路径」形态最稳（qrc:/// 在个别线程/时机探测失败过）：
    // qrc:// → :（qrc:// 为 6 字符前缀）
    const QString native =
        path.startsWith(QLatin1String("qrc://")) ? QStringLiteral(":") + path.mid(6) : path;
    QFile f(native);
    if (!f.open(QIODevice::ReadOnly)) return {};
    return QString::fromUtf8(f.readAll());
}

// sha256(协议版本 \0 source \0 dark) 十六进制前 24 位——缓存键足够抗碰撞
// 且文件名短。版本字节：宿主扁平化/色板/边距协议变更时递增（P3 泳道 G
// 引入 viewBox padding + 深色板扩展 → "mv2"），旧缓存自然失效。
QString cacheKey(const QString &source, bool dark) {
    QCryptographicHash hash(QCryptographicHash::Sha256);
    hash.addData(QByteArrayLiteral("mv3"));
    hash.addData(source.toUtf8());
    hash.addData(QByteArray(1, dark ? '\x01' : '\x00'));
    return QString::fromLatin1(hash.result().toHex().left(24));
}

QString cacheDir() {
    return QStandardPaths::writableLocation(QStandardPaths::CacheLocation) +
           QStringLiteral("/mermaid");
}

QString kindOfToken(const QString &token) {
    QString t = token.toLower();
    if (t == QLatin1String("flowchart") || t == QLatin1String("graph"))
        return QStringLiteral("flowchart");
    if (t == QLatin1String("sequencediagram")) return QStringLiteral("sequence");
    if (t == QLatin1String("classdiagram")) return QStringLiteral("class");
    if (t == QLatin1String("statediagram") || t == QLatin1String("statediagram-v2"))
        return QStringLiteral("state");
    if (t == QLatin1String("gantt")) return QStringLiteral("gantt");
    if (t == QLatin1String("erdiagram")) return QStringLiteral("er");
    if (t == QLatin1String("journey")) return QStringLiteral("journey");
    if (t == QLatin1String("pie")) return QStringLiteral("pie");
    if (t == QLatin1String("mindmap")) return QStringLiteral("mindmap");
    if (t == QLatin1String("timeline")) return QStringLiteral("timeline");
    if (t == QLatin1String("quadrantchart")) return QStringLiteral("quadrant");
    if (t == QLatin1String("gitgraph")) return QStringLiteral("git");
    if (t.startsWith(QLatin1String("c4"))) return QStringLiteral("c4");
    return t;
}

}  // namespace

QString diagramKind(const QString &source) {
    const QStringList lines = source.split(QLatin1Char('\n'));
    bool inFrontMatter = false;
    for (const QString &raw : lines) {
        const QString line = raw.trimmed();
        if (line.isEmpty() || line.startsWith(QLatin1String("%%"))) continue;
        if (line == QLatin1String("---")) {
            inFrontMatter = !inFrontMatter;
            continue;
        }
        if (inFrontMatter) continue;
        // yaml front matter 里的 title/配置不算图类型；首个普通词即类型
        const QString token = line.section(QLatin1Char(' '), 0, 0);
        return kindOfToken(token);
    }
    return {};
}

// ---- MermaidWorker：独占线程上的 QuickJS 宿主 ----

namespace {

class MermaidWorker : public QObject {
    Q_OBJECT

public:
    explicit MermaidWorker(QObject *parent = nullptr)
        : QObject(parent), m_runtime(JS_NewRuntime()) {
        if (!m_runtime) return;
        m_ctx = JS_NewContext(m_runtime);
        if (!m_ctx) return;
        JSContext *ctx = m_ctx;

        auto hostRead = [](JSContext *c, JSValueConst, int argc, JSValueConst *argv) -> JSValue {
            const char *path = argc > 0 ? JS_ToCString(c, argv[0]) : nullptr;
            const QString text = path ? readQrcText(QString::fromUtf8(path)) : QString();
            if (path) JS_FreeCString(c, path);
            return JS_NewStringLen(c, text.toUtf8().constData(),
                                   static_cast<size_t>(text.toUtf8().size()));
        };
        auto hostLog = [](JSContext *c, JSValueConst, int argc, JSValueConst *argv) -> JSValue {
            QStringList parts;
            for (int i = 0; i < argc; ++i) {
                const char *s = JS_ToCString(c, argv[i]);
                if (s) {
                    parts << QString::fromUtf8(s);
                    JS_FreeCString(c, s);
                }
            }
            qInfo("MermaidService: %s", qPrintable(parts.join(QLatin1Char(' '))));
            return JS_UNDEFINED;
        };
        auto hostNow = [](JSContext *, JSValueConst, int, JSValueConst *) -> JSValue {
            static QElapsedTimer timer = [] {
                QElapsedTimer t;
                t.start();
                return t;
            }();
            return JS_NewFloat64(nullptr, static_cast<double>(timer.nsecsElapsed()) / 1e6);
        };
        auto hostMeasure = [](JSContext *c, JSValueConst, int argc, JSValueConst *argv) -> JSValue {
            const char *text = argc > 0 ? JS_ToCString(c, argv[0]) : nullptr;
            double px = 16.0;
            if (argc > 1) JS_ToFloat64(c, &px, argv[1]);
            int bold = 0;
            if (argc > 2) JS_ToInt32(c, &bold, argv[2]);
            const char *family = argc > 3 ? JS_ToCString(c, argv[3]) : nullptr;

            QFont font;
            if (family && *family && qstrcmp(family, "sans-serif") != 0)
                font.setFamilies({QString::fromUtf8(family), QStringLiteral("Helvetica")});
            else
                font.setFamily(QStringLiteral("Helvetica"));
            font.setPixelSize(qMax(1, qRound(px)));
            font.setBold(bold != 0);
            QFontMetricsF fm(font);
            const QString t = text ? QString::fromUtf8(text) : QString();
            if (text) JS_FreeCString(c, text);
            if (family) JS_FreeCString(c, family);

            JSValue obj = JS_NewObject(c);
            JS_SetPropertyStr(c, obj, "width",
                              JS_NewFloat64(c, static_cast<double>(fm.horizontalAdvance(t))));
            JS_SetPropertyStr(c, obj, "height", JS_NewFloat64(c, static_cast<double>(fm.height())));
            return obj;
        };

        JSValue global = JS_GetGlobalObject(ctx);
        JS_SetPropertyStr(ctx, global, "__hostRead",
                          JS_NewCFunction(ctx, hostRead, "__hostRead", 1));
        JS_SetPropertyStr(ctx, global, "__hostLog", JS_NewCFunction(ctx, hostLog, "__hostLog", 1));
        JS_SetPropertyStr(ctx, global, "__hostNow", JS_NewCFunction(ctx, hostNow, "__hostNow", 0));
        JS_SetPropertyStr(ctx, global, "__hostMeasureText",
                          JS_NewCFunction(ctx, hostMeasure, "__hostMeasureText", 4));
        JS_SetPropertyStr(ctx, global, "__hostQtVersion", JS_NewString(ctx, qVersion()));
        JS_FreeValue(ctx, global);
    }

    ~MermaidWorker() override {
        if (m_ctx) JS_FreeContext(m_ctx);
        if (m_runtime) JS_FreeRuntime(m_runtime);
    }

    bool ready() const { return m_ctx != nullptr; }

    // 懒装载：首个请求才 eval 宿主脚本（happy-dom + mermaid ≈ 0.6s）
    bool ensureHost(double *initMs, QString *error) {
        if (m_hostReady) return true;
        if (!m_ctx) {
            *error = QStringLiteral("QuickJS 运行时创建失败");
            return false;
        }
        QElapsedTimer timer;
        timer.start();
        const QString script = readQrcText(QStringLiteral("qrc:///mermaid/host/host.js"));
        if (script.isEmpty()) {
            *error = QStringLiteral("host.js 缺失");
            return false;
        }
        const QByteArray utf8 = script.toUtf8();
        JSValue ret = JS_Eval(m_ctx, utf8.constData(), static_cast<size_t>(utf8.size()),
                              ":/mermaid/host/host.js", JS_EVAL_TYPE_GLOBAL);
        if (JS_IsException(ret)) {
            *error = QStringLiteral("宿主装载失败: %1").arg(exceptionText(m_ctx));
            return false;
        }
        JS_FreeValue(m_ctx, ret);
        drainJobs();
        m_hostReady = true;
        *initMs = static_cast<double>(timer.nsecsElapsed()) / 1e6;
        return true;
    }

public slots:
    void render(int id, const QString &source, bool dark) {
        double initMs = 0;
        QString error;
        // QuickJS 的栈溢出检查拿「创建 runtime 那条线程」的栈顶减去上限做下限，
        // 本对象却在 GUI 线程构造（JS_NewRuntime 在此）、在工作线程执行 JS：
        // Linux 的线程栈落在比主栈低得多的 mmap 区，sp 直接低于下限，装载
        // happy-dom/mermaid 的首次深递归就报 Maximum call stack size exceeded
        // （macOS 的地址布局碰巧不触发）。每次进入工作线程执行前重设栈顶基准。
        if (m_runtime) JS_UpdateStackTop(m_runtime);
        if (!ensureHost(&initMs, &error)) {
            emit rendered(id, QUrl(), 0, 0, false, 0, 0, error, initMs, true);
            return;
        }
        if (initMs > 0) emit initialized(initMs);

        QElapsedTimer timer;
        timer.start();
        JSValue global = JS_GetGlobalObject(m_ctx);
        JSValue fn = JS_GetPropertyStr(m_ctx, global, "__hostRender");
        // quickjs-ng 的 JS_NewStringLen 按 Latin-1 逐字节建串（v0.18 行为，
        // 实证：CJK 经它变 mojibake 且 classDiagram 词法报错）——源文本必须
        // 走 JS_NewStringUTF16
        const std::u16string sourceUtf16 = source.toStdU16String();
        JSValue args[3] = {
            JS_NewInt32(m_ctx, id),
            JS_NewStringUTF16(m_ctx, steer::boundary::ffi::utf16Units(sourceUtf16.data()),
                              sourceUtf16.size()),
            JS_NewBool(m_ctx, dark)};
        JSValue ret = JS_Call(m_ctx, fn, JS_UNDEFINED, 3, args);
        bool failed = JS_IsException(ret);
        if (failed) error = exceptionText(m_ctx);
        JS_FreeValue(m_ctx, ret);
        JS_FreeValue(m_ctx, args[0]);
        JS_FreeValue(m_ctx, args[1]);
        JS_FreeValue(m_ctx, args[2]);
        JS_FreeValue(m_ctx, fn);
        JS_FreeValue(m_ctx, global);
        drainJobs();
        if (failed) {
            emit rendered(id, QUrl(), 0, 0, false, 0, 0, QStringLiteral("渲染失败: %1").arg(error),
                          0, false);
            return;
        }

        const QString poll = invokePoll();
        const QJsonDocument doc = QJsonDocument::fromJson(poll.toUtf8());
        const auto results = doc.array();
        for (const auto &value : results) {
            const QJsonObject o = value.toObject();
            const int rid = o[QLatin1String("id")].toInt();
            const QString err = o[QLatin1String("error")].toString();
            const double ms = o[QLatin1String("ms")].toDouble();
            const double flattenMs = o[QLatin1String("flattenMs")].toDouble();
            if (!err.isEmpty()) {
                emit rendered(rid, QUrl(), 0, 0, false, ms, flattenMs, err, 0, false);
                continue;
            }
            const QString key = cacheKey(source, dark);
            if (rid != id) continue;
            const QString dir = cacheDir();
            QDir().mkpath(dir);
            const QString svgPath = dir + QStringLiteral("/%1.svg").arg(key);
            const QString metaPath = dir + QStringLiteral("/%1.json").arg(key);
            const QString svg = o[QLatin1String("svg")].toString();
            QFile f(svgPath);
            if (!f.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
                emit rendered(rid, QUrl(), 0, 0, false, ms, flattenMs,
                              QStringLiteral("缓存写入失败: %1").arg(svgPath), 0, false);
                continue;
            }
            f.write(svg.toUtf8());
            f.close();
            QJsonObject meta;
            meta[QLatin1String("width")] = o[QLatin1String("width")].toInt();
            meta[QLatin1String("height")] = o[QLatin1String("height")].toInt();
            meta[QLatin1String("dark")] = dark;
            QFile mf(metaPath);
            if (mf.open(QIODevice::WriteOnly | QIODevice::Truncate))
                mf.write(QJsonDocument(meta).toJson(QJsonDocument::Compact));
            emit rendered(rid, QUrl::fromLocalFile(svgPath), o[QLatin1String("width")].toInt(),
                          o[QLatin1String("height")].toInt(), false, ms, flattenMs, QString(), 0,
                          false);
        }
    }

signals:
    void initialized(double initMs);
    void rendered(int requestId, const QUrl &svgPath, int width, int height, bool cached,
                  double renderMs, double flattenMs, const QString &error, double initMs,
                  bool initFailed);

private:
    QString invokePoll() {
        JSValue global = JS_GetGlobalObject(m_ctx);
        JSValue fn = JS_GetPropertyStr(m_ctx, global, "__hostPoll");
        JSValue ret = JS_Call(m_ctx, fn, JS_UNDEFINED, 0, nullptr);
        QString out;
        if (!JS_IsException(ret)) {
            size_t size = 0;
            const char *s = JS_ToCStringLen(m_ctx, &size, ret);
            if (s) out = QString::fromUtf8(s, static_cast<int>(size));
            if (s) JS_FreeCString(m_ctx, s);
        } else {
            qWarning("MermaidService: poll exception %s", qPrintable(exceptionText(m_ctx)));
        }
        JS_FreeValue(m_ctx, ret);
        JS_FreeValue(m_ctx, fn);
        JS_FreeValue(m_ctx, global);
        return out;
    }

    void drainJobs() {
        JSContext *jobCtx = nullptr;
        int guard = 0;
        while (JS_ExecutePendingJob(m_runtime, &jobCtx) > 0) {
            if (++guard > 1000000) break;
        }
    }

    JSRuntime *m_runtime = nullptr;
    JSContext *m_ctx = nullptr;
    bool m_hostReady = false;
};

}  // namespace

// ---- MermaidService ----

MermaidService::MermaidService(QObject *parent) : QObject(parent) {}

MermaidService::~MermaidService() {
    if (m_workerThread.isRunning()) {
        m_workerThread.quit();
        m_workerThread.wait(5000);
    }
}

MermaidService *MermaidService::create(QQmlEngine *engine, QJSEngine *jsEngine) {
    Q_UNUSED(engine);
    Q_UNUSED(jsEngine);
    return steer::boundary::qt::createQt<MermaidService>();
}

double MermaidService::initMs() const { return m_initMs; }

QString MermaidService::kind(const QString &source) const { return diagramKind(source); }

void MermaidService::ensureWorker() {
    if (m_worker) return;
    auto *worker = steer::boundary::qt::createQt<MermaidWorker>();
    worker->moveToThread(&m_workerThread);
    connect(&m_workerThread, &QThread::finished, worker, &QObject::deleteLater);
    connect(worker, &MermaidWorker::initialized, this, [this](double ms) {
        if (m_initMs < 0) {
            m_initMs = ms;
            emit initMsChanged();
        }
    });
    // worker 在自己的线程发信号，跨线程 queued 到 GUI 线程再转发
    connect(worker, &MermaidWorker::rendered, this,
            [this](int requestId, const QUrl &svgPath, int width, int height, bool cached,
                   double renderMs, double flattenMs, const QString &error, double initMs,
                   bool initFailed) {
                Q_UNUSED(initMs);
                Q_UNUSED(initFailed);
                emit rendered(requestId, svgPath, width, height, cached, renderMs, flattenMs,
                              error);
            });
    m_worker = worker;
    // happy-dom/mermaid 源解析在 JS 引擎内深递归（大 bundle 一次 parse），
    // 默认线程栈不够——显式 16MB（lab 在主线程 8MB 栈上已验收）
    m_workerThread.setStackSize(16 * 1024 * 1024);
    m_workerThread.start();
}

int MermaidService::render(const QString &source, bool dark) {
    ensureWorker();
    const int id = m_nextId++;

    // 磁盘缓存命中即刻回（下一拍发出，保持异步语义一致）
    const QString key = cacheKey(source, dark);
    const QString svgPath = cacheDir() + QStringLiteral("/%1.svg").arg(key);
    const QString metaPath = cacheDir() + QStringLiteral("/%1.json").arg(key);
    QFile meta(metaPath);
    if (meta.open(QIODevice::ReadOnly)) {
        const QJsonObject o = QJsonDocument::fromJson(meta.readAll()).object();
        meta.close();
        if (QFileInfo::exists(svgPath)) {
            const int w = o[QLatin1String("width")].toInt();
            const int h = o[QLatin1String("height")].toInt();
            if (w > 0 && h > 0) {
                QTimer::singleShot(0, this, [this, id, svgPath, w, h] {
                    emit rendered(id, QUrl::fromLocalFile(svgPath), w, h, true, 0, 0, QString());
                });
                return id;
            }
        }
    }

    QMetaObject::invokeMethod(m_worker, "render", Qt::QueuedConnection, Q_ARG(int, id),
                              Q_ARG(QString, source), Q_ARG(bool, dark));
    return id;
}

}  // namespace steer::mermaid

#include "MermaidService.moc"
