#pragma once

#include <QList>
#include <QString>
#include <QStringList>
#include <QVariantList>

#include "host/SidecarFraming.h"

namespace steer::plugin {

// manifest runtime 块（type: "sidecar"）的读侧声明（qink-plugin-shell，
// issues-1210 issue_2 §2.6）：字段与 framework/protocol/src/manifest.ts 的
// RuntimeDecl sidecar 分支、docs/subapp-framework.md §4.2 逐字对应。它是宿主
// 插件与打包脚本的共同事实源——开发态按 STEER_SOURCE_DIR/distDir/binary 找
// 产物，分帧/单实例/登录环境按声明装配 SidecarSpec，不再各自写死。纯数据，
// 无 QObject；运行时插件不读 bundleFiles/bundleDirs（随包拷贝归打包脚本），
// 留着是为了读侧与声明一一对应、headless 测试能整份比对
struct SidecarDeclaration {
    QString appId;              // 查找键（一个子应用一个 sidecar）：manifest id
    QString binary;             // 产物名：现网随包 sidecar 只有 pi-harness 的 "zu"
    QString distDir;            // 开发树产物目录（相对仓库根）："pi-harness/dist"
    QString envOverride;        // 程序路径覆盖键（绝对路径原样用）："STEER_PI_HARNESS"
    QString controlRoute;       // 应用控制路由（hello 留在这里），缺省 "/process"
    int protocolVersion = 0;    // hello 期望版本（不匹配按握手失败拉黑）
    bool loginShellEnv = true;  // 是否叠登录 shell 环境
    bool singleton = false;     // 单实例（宿主监管，instance）/ 多实例（前端 spawn）
    bool devOnly = false;       // 仅开发态：打包脚本跳过
    steer::host::SidecarFraming framing =
        steer::host::SidecarFraming::Newline;  // 分帧方式，缺省换行
    QStringList bundleFiles;                   // 随包旁件（相对 distDir），如 photon_rs_bg.wasm
    QStringList bundleDirs;                    // 随包目录（相对 distDir），如 skills
};

// 分帧词汇表：manifest runtime.framing 的两个合法名 ↔ 枚举。「未声明」不在这
// 里判（缺省换行是调用方按字段缺席决定的，见 parseSidecarDeclarations）；名字
// 不在表内 *ok=false 并回退换行（既有文本行协议；与 SidecarFramer::create 的
// 坏值兜底同一口径——宁可继续按既有协议跑，也不让一个坏值把管道卡死）
steer::host::SidecarFraming parseSidecarFraming(const QString &name, bool *ok);

// 从 AppRegistry::apps()（全部有效应用的完整 manifest，声明序）抽出 sidecar
// 声明：只收 runtime.type=="sidecar" 的应用；必填缺失/类型错/framing 非法 →
// 该应用跳过 + qWarning，其余不受影响（与 AppRegistry 的 fail-safe 同一纪律：
// 深度校验在 configure 期 TypeBox 已做，运行时只兜底——本函数另被 headless
// 注入直驱，所以自己也要兜）。同一 appId 重复声明先到先得（后者告警跳过，
// 与 AppRegistry kind 撞名同款）。纯函数，无引擎依赖
QList<SidecarDeclaration> parseSidecarDeclarations(const QVariantList &apps);

}  // namespace steer::plugin
