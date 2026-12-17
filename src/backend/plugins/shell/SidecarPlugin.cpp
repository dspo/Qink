#include "SidecarPlugin.h"
#include "boundary/qt_ownership.h"

#include "host/AppRegistry.h"

#include <QDebug>
#include <QJSEngine>
#include <QMetaType>
#include <QQmlEngine>

namespace steer::plugin {

namespace {

// spawn options 的字符串数组（QML 侧 JS 数组过桥是 QVariantList，C++ 侧可直接
// 给 QStringList；元素非字符串即类型错）
std::optional<QStringList> asQStringList(const QVariant &v)
{
    if (!v.isValid())
        return std::nullopt;
    if (v.metaType().id() == QMetaType::QStringList)
        return v.toStringList();
    if (v.metaType().id() != QMetaType::QVariantList)
        return std::nullopt;
    QStringList out;
    for (const QVariant &e : v.toList()) {
        if (!e.isValid() || e.metaType().id() != QMetaType::QString)
            return std::nullopt;
        out.append(e.toString());
    }
    return out;
}

} // namespace

// 带默认构造的 QML_SINGLETON，引擎不经过 create() 直接实例化（与引擎自身
// 行为一致）；C++ 侧取单例须向 QML 引擎要，不要 new 第二份（QML 单例通例）
QObject *SidecarPlugin::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine)
{
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<SidecarPlugin>();
}

SidecarPlugin::SidecarPlugin(QObject *parent)
    : QObject(parent)
{
}

const QList<SidecarDeclaration> &SidecarPlugin::declarations() const
{
    if (!m_declarationsLoaded) {
        // 引擎 AppRegistry 单例懒取（SettingsStore 同款纪律）：构造时 qmlEngine(this)
        // 尚不可用，首次需要时才要同一份注册表
        QQmlEngine *engine = qmlEngine(this);
        auto *registry = engine ? engine->singletonInstance<steer::host::AppRegistry *>(
                                      QStringLiteral("Steer"), QStringLiteral("AppRegistry"))
                                : nullptr;
        if (registry) {
            m_declarations = parseSidecarDeclarations(registry->apps());
            m_declarationsLoaded = true;
        }
    }
    return m_declarations;
}

void SidecarPlugin::setDeclarations(const QList<SidecarDeclaration> &declarations)
{
    m_declarations = declarations;
    m_declarationsLoaded = true;
}

steer::host::EventBus *SidecarPlugin::eventBus() const
{
    // 引擎 EventBus 单例懒取（declarations() 同款纪律）：构造时 qmlEngine(this)
    // 尚不可用，首次需要时才向引擎要同一份；QPointer 缓存（注入后不再懒取）
    if (!m_eventBus && !m_eventBusInjected) {
        QQmlEngine *engine = qmlEngine(this);
        if (engine) {
            m_eventBus = engine->singletonInstance<steer::host::EventBus *>(
                QStringLiteral("Steer"), QStringLiteral("EventBus"));
        }
    }
    return m_eventBus.data();
}

void SidecarPlugin::setEventBus(steer::host::EventBus *eventBus)
{
    m_eventBus = eventBus;
    m_eventBusInjected = true;
}

std::optional<SidecarDeclaration> SidecarPlugin::declarationFor(const QString &appId)
{
    for (const SidecarDeclaration &decl : std::as_const(declarations())) {
        if (decl.appId == appId)
            return decl;
    }
    return std::nullopt;
}

SidecarProcess *SidecarPlugin::fail(const QString &error)
{
    m_lastError = error;
    emit lastErrorChanged();
    qWarning().noquote() << "SidecarPlugin:" << error;
    return nullptr;
}

void SidecarPlugin::clearError()
{
    if (m_lastError.isEmpty())
        return;
    m_lastError.clear();
    emit lastErrorChanged();
}

void SidecarPlugin::sweepInstances()
{
    for (auto it = m_instances.begin(); it != m_instances.end();) {
        if (it.value().isNull())
            it = m_instances.erase(it);
        else
            ++it;
    }
}

SidecarProcess *SidecarPlugin::instance(const QString &appId)
{
    const std::optional<SidecarDeclaration> decl = declarationFor(appId);
    if (!decl)
        return fail(QStringLiteral("unknown sidecar id: %1").arg(appId));
    if (!decl->singleton)
        return fail(QStringLiteral("sidecar %1 is not singleton; use spawn()").arg(appId));
    if (!permit(QStringLiteral("instance"), appId))
        return fail(QStringLiteral("instance denied: %1").arg(appId));

    clearError();
    sweepInstances();
    if (const QPointer<SidecarProcess> existing = m_instances.value(appId))
        return existing.data(); // 进程内唯一：同一对象，同一组信号连接

    // 懒建；父为本插件（宿主监管，随插件生命周期）。句柄留表，进程退出后再
    // instance 仍拿同一句柄——下一次 send 由 SidecarRuntime 懒启动拉起
    auto *proc = steer::boundary::qt::createQt<SidecarProcess>(*decl, SidecarSpawnOptions{}, this, this);
    m_instances.insert(appId, proc);
    return proc;
}

SidecarProcess *SidecarPlugin::spawn(const QString &appId, const QVariantMap &options)
{
    const std::optional<SidecarDeclaration> decl = declarationFor(appId);
    if (!decl)
        return fail(QStringLiteral("unknown sidecar id: %1").arg(appId));
    if (decl->singleton)
        return fail(QStringLiteral("sidecar %1 is singleton; use instance()").arg(appId));
    if (!permit(QStringLiteral("spawn"), appId))
        return fail(QStringLiteral("spawn denied: %1").arg(appId));

    SidecarSpawnOptions parsed;
    for (auto it = options.cbegin(); it != options.cend(); ++it) {
        const QString key = it.key();
        if (key == QLatin1String("argv")) {
            const std::optional<QStringList> argv = asQStringList(it.value());
            if (!argv)
                return fail(QStringLiteral("spawn %1: options.argv must be a string list").arg(appId));
            parsed.argv = *argv;
        } else if (key == QLatin1String("cwd")) {
            if (!it.value().isValid() || it.value().metaType().id() != QMetaType::QString)
                return fail(QStringLiteral("spawn %1: options.cwd must be a string").arg(appId));
            parsed.workingDir = it.value().toString();
        } else {
            // 本期不认的键：告警忽略（不替调用方猜语义）
            qWarning().noquote() << "SidecarPlugin: spawn 忽略未知选项：" << key
                                 << "（本期只认 argv / cwd）";
        }
    }

    // 无父：前端自管生命周期（析构即 stop）。有引擎时交 JS 所有权，QML 侧
    // 不再引用即可回收；headless 下 CppOwnership 归调用方
    auto *proc = steer::boundary::qt::createQt<SidecarProcess>(*decl, parsed, this, nullptr);
    if (qmlEngine(this))
        QQmlEngine::setObjectOwnership(proc, QQmlEngine::JavaScriptOwnership);
    clearError();
    return proc;
}

QStringList SidecarPlugin::sidecarIds() const
{
    QStringList ids;
    for (const SidecarDeclaration &decl : std::as_const(declarations()))
        ids.append(decl.appId);
    return ids;
}

bool SidecarPlugin::permit(const QString &op, const QString &appId)
{
    Q_UNUSED(op)
    Q_UNUSED(appId)
    // 设计口子（issues-1210 issue_2 §2.6，User 2026-12-14）：将来在这里按应用
    // 声明的 capabilities 判定「操作」与「范围」两层（写法参考 Tauri 的
    // scope）；现行等同允许所有操作与范围，恒放行。全部可执行操作都经此一处：
    // instance / spawn（本类）与 channel.new / channel.get / send / close / stop
    // / event（句柄经 SidecarProcess::permitted 转调）——加校验时只改这里
    return true;
}

} // namespace steer::plugin
