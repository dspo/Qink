#pragma once

#include <QString>

namespace steer::host {

// 宿主状态根的唯一出处：STEER_STATE_ROOT 环境变量，缺省 ~/.steer（与 Zu 同源）。
// 工作区持久数据（Workspaces）与 qink-plugin-shell（给全部 sidecar 注入
// STEER_STATE_DIR，pi-harness 据此回退 cwd）共用，不许各自再抄一份。
// 值随进程环境而变（自检用 qputenv 隔离到临时目录），所以每次用都现读，不缓存
QString stateRoot();

}  // namespace steer::host
