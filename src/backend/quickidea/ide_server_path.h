// sidecar 二进制定位：环境变量优先，其次 bundle 资源目录；开发构建再回退
// third_party/openidea-server（打包构建禁止源码树/cwd 回退）。仅 macOS arm64 随包；
// 其他平台可通过环境变量显式指向可用二进制，否则给出明确不可用提示。
#pragma once

#include <QString>

namespace quickidea {

struct SidecarResolution {
    QString path;   // 解析成功时为绝对路径
    QString error;  // 失败时给出可操作的指引；成功为空
};

[[nodiscard]] SidecarResolution resolveSidecarPath();
[[nodiscard]] QString sidecarPlatformTag();
[[nodiscard]] QString sidecarGuidance();
[[nodiscard]] QString defaultQuickIdeaServerHome();

}  // namespace quickidea
