# Sidecar（QuickIdea 外部依赖：openidea-server）

## 是什么

QuickIdea 子应用的 IDE 后端是**外部依赖**
`openidea-server`（OpenIDEA 原生二进制：JSON-RPC 2.0 / Content-Length / stdio，
`initialize` / `commands` / `invoke` / `event` / `channel`）。本目录只保留固定
版本说明、`CHECKSUMS` 与构建/打包脚本；**二进制与许可文本不入 Git、不随仓提交**
（本目录 `.gitignore` 忽略制品、`.target`、`.source`）。

固定版本：

- OpenIDEA `0.1.62-nightly.20261219`，commit `521e991cbaa7539e617fc8765d4eb698074d2d43`。
- 固定版本预构建制品：`PREBUILT` 登记 upstream release 的压缩包 URL 与压缩包 sha256；
  `CHECKSUMS` 登记解压后二进制的 sha256（macOS arm64）。默认流程（本地开发/CI/发版）
  直接复用/下载该预构建制品，不提供 cargo 源码构建路径（本地/CI/发版统一）。
- 平台：验收范围 macOS arm64（`macos-arm64/openidea-server`；`CHECKSUMS` 是分发制品
  与本地缓存校验 pin）。
- 许可：Apache-2.0；`build-sidecar.sh` 按 `OPENIDEA_COMMIT` 从上游 raw 拉取
  `LICENSE`/`LICENSE-APACHE` 与 `NOTICE`/`THIRD_PARTY_LICENSES.md`（存在者）到
  `<os>-<arch>/licenses/`，与二进制构成完整分发目录。

当前版本远程切片 1017 个命令（其中 33 个 `lsp_*`、74 个 `vcs_*`），
clangd 补全/hover、Git status/branch 均可用。客户端按白名单调用并在握手时校验
协议版本 5 与必需命令表。

## 固定版本预构建与本地缓存

根 `CMakeLists.txt` 提供 opt-in 的 `quickidea-sidecar` 显式目标（默认不挂入默认
构建、Steer 不依赖它，脚本失败不阻断 Steer 链接）：

- 需要随构建产出时显式运行 `make quickidea-sidecar` /
  `cmake --build build --target quickidea-sidecar`，或配置
  `-DSTEER_BUILD_QUICKIDEA_SIDECAR=ON` 让 Steer 依赖它；
- CI/发版的 macOS 腿执行 `build-sidecar.sh` 获取固定版本预构建制品（缓存可用则不下载，
  缺失/版本过期/checksum 错误才下载并校验）；Linux/Windows 默认不构建 sidecar，
  QuickIdea Sheet 给出不可用提示。

`script/quickidea/build-sidecar.sh` 行为（只有预构建路径，不提供 cargo/源码构建）：

- **获取**：读 `PREBUILT` 的 `<platform>_url/_sha256` 下载官方 release 压缩包 →
  校验压缩包 sha256 → 解压后校验二进制 sha256 与 `CHECKSUMS` 一致 → 按
  `OPENIDEA_COMMIT` 从上游 raw 拉取 `LICENSE`/`LICENSE-APACHE`/`NOTICE`/
  `THIRD_PARTY_LICENSES.md`（存在者）写入 `licenses/` + `.licenses-pin`；
- **本地已有缓存**：若 `third_party/openidea-server/<os>-<arch>/openidea-server` 已存在
  且 `CHECKSUMS` 的二进制 sha256 与 `.licenses-pin` 的许可 pin 都通过 → 直接复用，不下载；
  本地缺失、版本 pin 过期或 checksum 错误 → 重新下载预构建制品并覆盖；
- **强制重取**：`--force` 跳过本地缓存重新下载；
- **原子落盘**：下载/解压/校验在 `.tmp.<pid>` 完成，全部通过后原子替换二进制与
  `licenses/`；失败清理临时文件，不污染/破坏已有缓存；
- **完整分发目录**：通过后 `<os>-<arch>/` 即 `openidea-server` + `licenses/` +
  `.licenses-pin`；`.licenses-pin` 登记「repo + commit + 实际落盘的许可文件清单」，
  是缓存复用完整性判据的事实源，只丢 `NOTICE`/`THIRD_PARTY_LICENSES.md` 也会触发重新获取；
- 平台/架构名与运行时（`macos-arm64` / `linux-x64` / `windows-x64`）一致；
- 参数可任意组合；`--print-dist-dir`：只打印本机 `<os>-<arch>/` 绝对路径后退出，不
  构建、不联网、不落盘（`script/bundle-mac` 据此取位，平台命名不在别处重复）。

手动/升级时：

```sh
./script/quickidea/build-sidecar.sh            # 缓存校验通过直接复用，否则下载固定版本预构建制品
./script/quickidea/build-sidecar.sh --force    # 强制重新下载校验
./script/quickidea/package-sidecar.sh --verify # 校验当前分发制品与 CHECKSUMS
./script/quickidea/package-sidecar.sh [--os macos|linux|windows] [--arch arm64|x64] \
    [--dry-run] [--update-checksums] [binary]
```

`package-sidecar.sh` 默认拒绝与 `CHECKSUMS` 不一致的输入；升级 sidecar 需显式
`--update-checksums` 更新 pin，避免无意漂移（升级同时更新 `PREBUILT` 的版本 URL/压缩包
sha256 与 `CHECKSUMS` 二进制 sha256）。升级后必须重跑真 sidecar 验收。

## 随包分发（`script/bundle-mac`）

macOS 打包管线把 sidecar 当作随包组件，缺了拒绝出包（与 `Contents/Helpers` 的
pi-harness sidecar 同一纪律）：

1. Build 阶段调用构建源里的 `script/quickidea/build-sidecar.sh`：本地缓存通过
   `CHECKSUMS` + 许可 pin 校验就直接复用；缺失/版本过期/checksum 错误则下载 `PREBUILT`
   固定版本预构建制品并校验；随后分发目录必然完整（二进制 + `licenses/`）。下载/校验/
   缺许可文本都由脚本报错中止打包。构建源早于 QuickIdea 的旧 tag 没有该脚本：按
   「组件不在场」跳过，不构建也不进包；
2. Deploy 阶段把 `openidea-server` + `licenses/` 整体放进
   `Steer.app/Contents/Resources/quickidea/`（运行时唯一认可的打包放置位；
   `.licenses-pin` 不进包；放置前清空目标目录，不与残留合并），与
   Helpers 的 sidecar 一样登记进 bundle 自包含审计与 ad-hoc 签名（泄漏 Homebrew dylib
   的 sidecar 过不了审计）；
3. `script/bundle-mac` 入口尾部兜底（仅工作区模式；tag 模式由管线内的放置校验保证）：
   产物里的 sidecar 不可执行或 `licenses/` 缺主许可文本（`LICENSE`/`LICENSE-APACHE`）
   即打包失败。

`--git-tag` 模式下 sidecar 在临时 worktree 内按 `PREBUILT` 下载固定版本预构建制品并
校验（秒级），随 worktree 回收；工作区模式缓存落在 `third_party/openidea-server/`，
后续打包直接复用。

## 运行时解析顺序与生命周期

路径解析由 `src/backend/quickidea/ide_server_path.cpp` 负责：

1. 环境变量 `STEER_QUICKIDEA_SIDECAR` / `QUICKIDEA_SIDECAR` / `QUICKIDEA_OPENIDEA_SERVER`
   （指向不存在路径时明确报错，不静默回落）；
2. 打包放置位：`Steer.app/Contents/Resources/quickidea/openidea-server`（不随仓内嵌；
   由 `script/bundle-mac` 随包放入，见下节）；
3. 仅**开发构建**（非打包构建）允许回退源码树
   `<repo>/third_party/openidea-server/<os>-<arch>/openidea-server` 与当前工作目录
   相对同路径；打包构建禁止 cwd 回退，避免从任意目录启动时执行眼前目录的伪造二进制。

找不到或不可执行时 QuickIdea Sheet 给出明确不可用提示，不崩溃、不静默降级。
启动时校验 `initialize` 返回协议版本 5 与必需命令表；缺命令/协议不符进入
failed 状态并列出缺失项。Linux/Windows 盲写编译并可经环境变量指定 sidecar；
macOS Intel 不提供支持。

生命周期：`IdeServerHost` 为进程级单例，所有 QuickIdea Sheet 共享一个 sidecar
进程；每 Sheet 一个独立 `window` id，请求 / 事件 / channel 按 window 路由。
最后一个 QuickIdea Sheet 释放或应用退出时先关闭 stdin 等待 EOF 优雅退出，超时再
terminate、再超时 kill，不遗留 sidecar。sidecar home 默认为
`${STEER_STATE_ROOT:-~/.steer}/quickidea/openidea-server-home`（可用
`OPENIDEA_SERVER_HOME` 覆盖）。取消请求经所属 window 发 `cancel_request {id}`
命令（sidecar 忽略 JSON-RPC 通知）。

## 许可

- 本目录不携带二进制/许可（仓库只跟踪 README、`CHECKSUMS`、`PREBUILT`、`.gitignore` 与脚本）；
  制品随 `script/bundle-mac` 进包，`licenses/` 一并携带以满足 Apache-2.0 §4；
  `docs/dependency-management.md` 台账登记 OpenIDEA `openidea-server`
  （Apache-2.0 外部依赖）。
