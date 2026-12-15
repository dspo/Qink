#include "SidecarDeclarations.h"

#include <QDebug>
#include <QMetaType>
#include <QSet>
#include <QVariantMap>

#include <cmath>

namespace steer::plugin {

namespace {

// 类型严格判定（JSON→QVariant 的形态：字符串 QString、布尔 bool、数字 double、
// 数组 QVariantList）——类型错按「字段非法」跳过，不悄悄转换：configure 期
// TypeBox 已拦过一轮，这里看到的坏值只可能来自直接注入，更不该替它圆
bool isString(const QVariant &v)
{
    return v.isValid() && v.metaType().id() == QMetaType::QString;
}

bool isNonEmptyString(const QVariant &v)
{
    return isString(v) && !v.toString().isEmpty();
}

bool isBool(const QVariant &v)
{
    return v.isValid() && v.metaType().id() == QMetaType::Bool;
}

// 字符串数组：QStringList（C++ 注入）或全字符串的 QVariantList（JSON 数组）
bool isStringList(const QVariant &v)
{
    if (!v.isValid())
        return false;
    if (v.metaType().id() == QMetaType::QStringList)
        return true;
    if (v.metaType().id() != QMetaType::QVariantList)
        return false;
    for (const QVariant &e : v.toList()) {
        if (!isString(e))
            return false;
    }
    return true;
}

// 整数值：JSON 数字一律 double，整数值才合法（schema 的 Type.Integer）；C++
// 注入的整型变体照收
bool isIntegral(const QVariant &v)
{
    switch (v.metaType().id()) {
    case QMetaType::Int:
    case QMetaType::UInt:
    case QMetaType::LongLong:
    case QMetaType::ULongLong:
        return true;
    case QMetaType::Double: {
        const double d = v.toDouble();
        return std::isfinite(d) && std::floor(d) == d;
    }
    default:
        return false;
    }
}

// 可选的字符串数组字段：缺席合法，在场须是字符串数组
bool optionalStringList(const QVariant &v)
{
    return !v.isValid() || isStringList(v);
}

} // namespace

steer::host::SidecarFraming parseSidecarFraming(const QString &name, bool *ok)
{
    if (name == QLatin1String("newline")) {
        if (ok)
            *ok = true;
        return steer::host::SidecarFraming::Newline;
    }
    if (name == QLatin1String("length-prefix")) {
        if (ok)
            *ok = true;
        return steer::host::SidecarFraming::LengthPrefix;
    }
    if (ok)
        *ok = false;
    return steer::host::SidecarFraming::Newline;
}

QList<SidecarDeclaration> parseSidecarDeclarations(const QVariantList &apps)
{
    QList<SidecarDeclaration> out;
    QSet<QString> seen;
    for (const QVariant &entry : apps) {
        const QVariantMap app = entry.toMap();
        const QVariantMap runtime = app.value(QStringLiteral("runtime")).toMap();
        if (runtime.value(QStringLiteral("type")).toString() != QLatin1String("sidecar"))
            continue; // 非 sidecar 应用（native/webengine/in-process-engine/无 runtime）不归插件
        const QString appId = app.value(QStringLiteral("id")).toString();
        // 一处跳过：原因与应用 id 一起告警，运维侧 grep 得到
        const auto skip = [&](const QString &reason) {
            qWarning().noquote() << "SidecarDeclarations: sidecar 声明非法，插件跳过该应用："
                                 << reason << "（appId =" << appId << "）";
        };

        SidecarDeclaration decl;
        if (!isNonEmptyString(app.value(QStringLiteral("id")))) {
            skip(QStringLiteral("id 缺失或非字符串"));
            continue;
        }
        if (seen.contains(appId)) {
            // 先到先得，不让后到者悄悄盖掉先注册者的声明（AppRegistry kind 撞名同款）
            skip(QStringLiteral("appId 重复声明（先到先得）"));
            continue;
        }
        decl.appId = appId;
        if (!isNonEmptyString(runtime.value(QStringLiteral("binary")))) {
            skip(QStringLiteral("binary 缺失或非字符串"));
            continue;
        }
        decl.binary = runtime.value(QStringLiteral("binary")).toString();
        if (!isNonEmptyString(runtime.value(QStringLiteral("distDir")))) {
            skip(QStringLiteral("distDir 缺失或非字符串"));
            continue;
        }
        decl.distDir = runtime.value(QStringLiteral("distDir")).toString();
        if (!isNonEmptyString(runtime.value(QStringLiteral("envOverride")))) {
            skip(QStringLiteral("envOverride 缺失或非字符串"));
            continue;
        }
        decl.envOverride = runtime.value(QStringLiteral("envOverride")).toString();

        // controlRoute 可选，缺省 "/process"；写了就不能是空串——hello 握手帧走
        // 这条路由，而空地址是公共频道：拿空串当控制路由会让握手帧落进数据面，
        // 进程永远就绪不了
        const QVariant controlRoute = runtime.value(QStringLiteral("controlRoute"));
        if (controlRoute.isValid()) {
            if (!isNonEmptyString(controlRoute)) {
                skip(QStringLiteral("controlRoute 须为非空字符串"));
                continue;
            }
            decl.controlRoute = controlRoute.toString();
        } else {
            decl.controlRoute = QStringLiteral("/process");
        }

        const QVariant protocolVersion = runtime.value(QStringLiteral("protocolVersion"));
        if (!isIntegral(protocolVersion)) {
            skip(QStringLiteral("protocolVersion 缺失或非整数"));
            continue;
        }
        decl.protocolVersion = protocolVersion.toInt();

        const QVariant loginShellEnv = runtime.value(QStringLiteral("loginShellEnv"));
        if (loginShellEnv.isValid()) {
            if (!isBool(loginShellEnv)) {
                skip(QStringLiteral("loginShellEnv 须为 bool"));
                continue;
            }
            decl.loginShellEnv = loginShellEnv.toBool();
        }

        // singleton 必填：单实例（宿主监管）与多实例（前端 spawn）两种句柄模型的
        // 所有权与退出语义截然不同，没有安全缺省（与 AppRegistry 同一口径）
        const QVariant singleton = runtime.value(QStringLiteral("singleton"));
        if (!isBool(singleton)) {
            skip(QStringLiteral("singleton 缺失或非 bool"));
            continue;
        }
        decl.singleton = singleton.toBool();

        // framing 可选，缺省换行（Pi 既有线协议）；写了就必须在词汇表内
        const QVariant framing = runtime.value(QStringLiteral("framing"));
        if (framing.isValid()) {
            bool framingOk = false;
            if (!isString(framing)) {
                skip(QStringLiteral("framing 须为字符串"));
                continue;
            }
            decl.framing = parseSidecarFraming(framing.toString(), &framingOk);
            if (!framingOk) {
                skip(QStringLiteral("framing 不在词汇表内（newline | length-prefix）：")
                     + framing.toString());
                continue;
            }
        }

        const QVariant devOnly = runtime.value(QStringLiteral("devOnly"));
        if (devOnly.isValid()) {
            if (!isBool(devOnly)) {
                skip(QStringLiteral("devOnly 须为 bool"));
                continue;
            }
            decl.devOnly = devOnly.toBool();
        }

        // bundle 可选对象：files/dirs 可选字符串数组（相对 distDir；运行时插件
        // 不消费，打包脚本按它拷贝——形状错了拷贝就会拿错路径，这里一并兜）
        const QVariant bundle = runtime.value(QStringLiteral("bundle"));
        if (bundle.isValid()) {
            const QVariantMap bundleMap = bundle.toMap();
            if (bundle.metaType().id() != QMetaType::QVariantMap
                || !optionalStringList(bundleMap.value(QStringLiteral("files")))
                || !optionalStringList(bundleMap.value(QStringLiteral("dirs")))) {
                skip(QStringLiteral("bundle 须为对象且 files/dirs 为字符串数组"));
                continue;
            }
            decl.bundleFiles = bundleMap.value(QStringLiteral("files")).toStringList();
            decl.bundleDirs = bundleMap.value(QStringLiteral("dirs")).toStringList();
        }

        seen.insert(appId);
        out.append(decl);
    }
    return out;
}

} // namespace steer::plugin
