# Sidecar（QuickIdea 外部依赖：openidea-server）

## 是什么

QuickIdea 子应用的 IDE 后端是**外部依赖**
`openidea-server`（OpenIDEA 原生二进制：JSON-RPC 2.0 / Content-Length / stdio，
`initialize` / `commands` / `invoke` / `event` / `channel`）。本目录只保留固定
版本说明、`CHECKSUMS` 与构建/打包脚本；**二进制与许可文本不入 Git、不随仓提交**
（本目录 `.gitignore` 忽略制品、`.target`、`.source`）。

固定版本：

- OpenIDEA `0.1.36`，commit `2760c91bde913257e0853d7f906bca9aa05bcc59`（2026-11-05）。
- Rust `1.100.1`（本机验证；CI 显式钉定同版本；不得假设任意 1.96+ 可产出同一二进制）。
- 平台：验收范围 macOS arm64（`macos-arm64/openidea-server`，分发包 sha256 见
  `CHECKSUMS`；`CHECKSUMS` 是分发包/缓存校验 pin，不是源码构建逐字节复现契约）。
- 许可：Apache-2.0；`build-sidecar.sh` 与 `package-sidecar.sh` 都从 pinned 上游源码把
  `LICENSE`/`LICENSE-APACHE` 与 `NOTICE`/`THIRD_PARTY_LICENSES.md`（存在者）复制到
  `<os>-<arch>/licenses/`，与二进制构成完整分发目录。

实测其远程切片 382 个命令，其中 33 个 `lsp_*` 与 76 个 `vcs_*`，
clangd 补全/hover、Git status/branch 均可用。客户端按白名单调用并在握手时校验
协议版本 2 与必需命令表。

## 构建链（cargo）与本地缓存

根 `CMakeLists.txt` 提供 opt-in 的 `quickidea-sidecar` 显式目标（默认不挂入默认
构建、Steer 不依赖它，脚本失败不阻断 Steer 链接）：

- 需要随构建产出时显式运行 `make quickidea-sidecar` /
  `cmake --build build --target quickidea-sidecar`，或配置
  `-DSTEER_BUILD_QUICKIDEA_SIDECAR=ON` 让 Steer 依赖它；
- CI 在 macOS 腿单独安装 Rust `1.100.1` 并显式执行 `build-sidecar.sh`（不借默认
  CMake 构建）；Linux/Windows 默认不构建 sidecar，QuickIdea Sheet 给出不可用提示。

`script/quickidea/build-sidecar.sh` 行为：

- **本地已有缓存**：若 `third_party/openidea-server/<os>-<arch>/openidea-server` 已存在
  且请求非强制：制品旁有匹配当前 repo+commit 的 `.source-pin` 标记 → 视为本机构建直接
  跳过 cargo；无标记的分发制品校验 `CHECKSUMS` 中 sha256 后跳过；有标记但 pin 已变化
  则重新构建；
- **强制/CI 构建**：`CI` 环境变量非空（或 `--force` / `STEER_QUICKIDEA_FORCE_BUILD=1`）
  强制 `cargo build --release --locked -p ide-host --bin openidea-server`；
- **源码来源**：只认 `OPENIDEA_SOURCE_DIR` 显式检出，或按 `OPENIDEA_COMMIT`
  （默认 `2760c91b…`）和 `OPENIDEA_REPO_URL` 浅克隆/更新到 ignored `.source/`；
  不包含任何本机旧仓默认路径。`.source/.pin` 记录 repo+commit，pin 变化会自动重新
  fetch/checkout；
- **源码 pin 校验**：构建前校验源码 `git rev-parse HEAD == OPENIDEA_COMMIT` 且
  `Cargo.lock` 存在、无本地改动，以及上游 `LICENSE`/`LICENSE-APACHE` 在场（许可是
  分发单元的一部分，缺了不白跑 cargo）；新构建产物**不比对 `CHECKSUMS` sha256**
  （不同机器、target 路径、registry 路径与工具链必然改变二进制哈希）；
- **原子落盘**：构建产物先写 `$dest.tmp.<pid>` 并检查非空/可执行，成功后原子 `mv`
  替换并写入同目录 `.source-pin`（repo+commit）；失败清理临时文件，不污染/破坏已有缓存；
- **完整分发目录**：构建/校验通过后 `<os>-<arch>/` 即 `openidea-server` + `licenses/` +
  `.source-pin` + `.licenses-pin`。`.licenses-pin` 登记「repo + commit + 实际落盘的许可
  文件清单」，是完整性判据的事实源：标记的 pin 与当前一致且登记的每个文件都在场才算
  完整（不需要源码），只丢 `NOTICE`/`THIRD_PARTY_LICENSES.md` 也算不完整。无标记的旧分发
  目录（旧脚本或 `package-sidecar.sh` 产出）没有清单可查，按最严口径——三份已知许可文本
  齐全才算完整。缓存命中（两条路径）而许可不完整时，按同一源码 pin 取得并就地补齐
  （显式检出的 `HEAD` 必须等于 pin，错 pin 的许可文本不得混入分发目录）；源码不在、
  错 pin、缺许可文本都明确失败——不带许可文本的二进制不放行。为无 `.source-pin` 的
  分发缓存补齐许可时打印警告并给出许可的实际来源 commit（制品的构建 commit 未知，
  `CHECKSUMS` 无 commit 映射，显式覆盖 `OPENIDEA_COMMIT` 时二者可能错配）。许可齐全的
  缓存命中不碰源码、不联网；
- `CARGO_TARGET_DIR` 默认 `.target`；平台/架构名与运行时（`macos-arm64` /
  `linux-x64` / `windows-x64`）一致；
- 参数可任意组合；`--print-dist-dir`：只打印本机 `<os>-<arch>/` 绝对路径后退出，不
  构建、不落盘（`script/bundle-mac` 据此取位，平台命名不在别处重复）。

手动/升级时：

```sh
./script/quickidea/build-sidecar.sh            # 有缓存按 CHECKSUMS 跳过；CI/--force 强制构建
./script/quickidea/package-sidecar.sh --verify # 校验当前分发制品与 CHECKSUMS
./script/quickidea/package-sidecar.sh [--os macos|linux|windows] [--arch arm64|x64] \
    [--dry-run] [--update-checksums] [binary]
```

`package-sidecar.sh` 默认拒绝与 `CHECKSUMS` 不一致的输入；升级 sidecar 需显式
`--update-checksums` 更新 pin，避免无意漂移。它从 `OPENIDEA_SOURCE_DIR`（未设置时
用已克隆的 `.source`）读取上游许可，把二进制与 `licenses/` 一起产出到
`third_party/openidea-server/<os>-<arch>/` 完整目录；缺少许可来源会明确失败而不是
静默跳过。升级后必须重跑真 sidecar 验收。

## 随包分发（`script/bundle-mac`）

macOS 打包管线把 sidecar 当作随包组件，缺了拒绝出包（与 `Contents/Helpers` 的
pi-harness sidecar 同一纪律）：

1. Build 阶段调用构建源里的 `script/quickidea/build-sidecar.sh`：缓存命中（源码 pin /
   `CHECKSUMS`）直接跳过，否则 cargo 构建；随后分发目录必然完整（二进制 + `licenses/`）。
   缺 cargo、pin 不符、缺许可文本都由脚本报错中止打包。构建源早于 QuickIdea 的旧 tag
   没有该脚本：按「组件不在场」跳过，不构建也不进包；
2. Deploy 阶段把 `openidea-server` + `licenses/` 整体放进
   `Steer.app/Contents/Resources/quickidea/`（运行时唯一认可的打包放置位；
   `.source-pin` / `.licenses-pin` 不进包；放置前清空目标目录，不与残留合并），与
   Helpers 的 sidecar 一样登记进 bundle 自包含审计与 ad-hoc 签名（泄漏 Homebrew dylib
   的 sidecar 过不了审计）；
3. `script/bundle-mac` 入口尾部兜底（仅工作区模式；tag 模式由管线内的放置校验保证）：
   产物里的 sidecar 不可执行或 `licenses/` 缺主许可文本（`LICENSE`/`LICENSE-APACHE`）
   即打包失败。

`--git-tag` 模式下 sidecar 在临时 worktree 内构建，随 worktree 回收（每次 tag 打包
都会重新 cargo 构建）；工作区模式下缓存落在 `third_party/openidea-server/`，后续打包
直接复用。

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
启动时校验 `initialize` 返回协议版本 2 与必需命令表；缺命令/协议不符进入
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

- 本目录不携带二进制/许可（仓库只跟踪 README、`CHECKSUMS`、`.gitignore` 与脚本）；
  制品随 `script/bundle-mac` 进包，`licenses/` 一并携带以满足 Apache-2.0 §4；
  `docs/dependency-management.md` 台账登记 OpenIDEA `openidea-server`
  （Apache-2.0 外部依赖）。
