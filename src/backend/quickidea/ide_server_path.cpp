#include "ide_server_path.h"

#include <QCoreApplication>
#include <QDir>
#include <QFileInfo>
#include <QSysInfo>
#include <utility>

#include "host/StateRoot.h"

namespace quickidea {

namespace {

[[nodiscard]] QString platformTag() {
#if defined(Q_OS_MACOS)
    QString os = QStringLiteral("macos");
#elif defined(Q_OS_LINUX)
    QString os = QStringLiteral("linux");
#elif defined(Q_OS_WIN)
    QString os = QStringLiteral("windows");
#else
    QString os = QStringLiteral("unknown");
#endif
    QString arch = QSysInfo::currentCpuArchitecture();
    if (arch == QLatin1String("arm64") || arch == QLatin1String("aarch64")) {
        arch = QStringLiteral("arm64");
    } else if (arch == QLatin1String("x86_64") || arch == QLatin1String("amd64")) {
        arch = QStringLiteral("x64");
    }
    return os + QLatin1Char('-') + arch;
}

[[nodiscard]] bool isSupportedPackagedPlatform() {
#if defined(Q_OS_MACOS) && defined(Q_PROCESSOR_ARM_64)
    return true;
#else
    return false;
#endif
}

// 打包构建（script/bundle-mac 管线注入 STEER_PACKAGED_BUILD=ON）：只认 bundle 内放置位。
#if defined(STEER_PACKAGED_BUILD) && STEER_PACKAGED_BUILD
constexpr bool kPackagedBuild = true;
#else
constexpr bool kPackagedBuild = false;
#endif

void appendCandidate(QStringList *out, const QString &path) {
    if (path.isEmpty()) {
        return;
    }
    const QString clean = QDir::cleanPath(path);
    if (!out->contains(clean)) {
        out->append(clean);
    }
}

}  // namespace

QString sidecarPlatformTag() { return platformTag(); }

QString sidecarGuidance() {
    // 同一句指引服务开发构建与打包产物：按构建形态给对应的「从哪来」——开发构建指向
    // 构建脚本/开发树，打包构建说明随包来源（安装包缺件应重新打包，而不是去跑 cargo）。
    if (kPackagedBuild) {
        return QStringLiteral(
            "未找到 openidea-server sidecar（QuickIdea 外部后端依赖，需由构建链/本机提供）。\n"
            "打包产物由 script/bundle-mac 随包携带（Steer.app/Contents/Resources/quickidea/"
            "openidea-server）；缺失说明该安装包未带上 sidecar，请重新打包，或设置环境变量 "
            "STEER_QUICKIDEA_SIDECAR 指向可执行文件。");
    }
    return QStringLiteral(
               "未找到 openidea-server sidecar（QuickIdea 外部后端依赖，需由构建链/本机提供）。\n"
               "开发构建请先运行 script/quickidea/build-sidecar.sh（本地已有制品校验后跳过；"
               "显式构建走 cargo），或设置环境变量 STEER_QUICKIDEA_SIDECAR 指向可执行文件；"
               "开发树路径：third_party/openidea-server/%1/openidea-server。")
        .arg(platformTag());
}

QString defaultQuickIdeaServerHome() {
    QString root = steer::host::stateRoot();
    if (root.isEmpty()) {
        root = QDir::homePath() + QStringLiteral("/.steer");
    }
    return QDir(root).filePath(QStringLiteral("quickidea/openidea-server-home"));
}

SidecarResolution resolveSidecarPath() {
    const QStringList envKeys = {
        QStringLiteral("STEER_QUICKIDEA_SIDECAR"),
        QStringLiteral("QUICKIDEA_SIDECAR"),
        QStringLiteral("QUICKIDEA_OPENIDEA_SERVER"),
    };
    for (const QString &key : envKeys) {
        const QString env = qEnvironmentVariable(key.toUtf8().constData());
        if (env.isEmpty()) {
            continue;
        }
        const QFileInfo info(env);
        if (info.exists() && info.isFile()) {
            return {info.absoluteFilePath(), {}};
        }
        return {{}, QStringLiteral("%1 指向的 sidecar 不存在：%2").arg(key, env)};
    }

    const QString relative =
        QStringLiteral("third_party/openidea-server/%1/openidea-server").arg(platformTag());
    QStringList candidates;
    if (QCoreApplication::instance() != nullptr) {
        const QDir appDir(QCoreApplication::applicationDirPath());
        // 打包布局唯一允许的外部放置位：Contents/Resources/quickidea/openidea-server。
        appendCandidate(&candidates, appDir.filePath(QStringLiteral("../Resources/quickidea/") +
                                                     QStringLiteral("openidea-server")));
    }
    // 仅开发构建允许源码树/当前工作目录回退；打包产物不得执行任意 cwd 下的
    // third_party/openidea-server 副本，只认环境变量与 bundle 内放置位。
    if (!kPackagedBuild) {
#if defined(STEER_SOURCE_DIR)
        appendCandidate(&candidates, QStringLiteral(STEER_SOURCE_DIR "/") + relative);
#endif
        appendCandidate(&candidates, QDir::current().filePath(relative));
    }

    if (isSupportedPackagedPlatform()) {
        for (const QString &candidate : std::as_const(candidates)) {
            const QFileInfo info(candidate);
            if (info.exists() && info.isFile()) {
                return {info.absoluteFilePath(), {}};
            }
        }
        return {{}, sidecarGuidance()};
    }
    return {{},
            QStringLiteral("当前平台（%1）不是受支持的 macOS arm64；QuickIdea sidecar "
                           "为外部依赖，可通过 STEER_QUICKIDEA_SIDECAR 指定二进制。")
                .arg(platformTag())};
}

}  // namespace quickidea
