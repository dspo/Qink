# 本地发布源与自动更新

本文是 Steer 自动更新的实施契约与操作手册：本地/局域发布工具链、GitHub Releases 兼容
endpoint、QML 状态面、独立 apply helper `SteerUpdater` 以及 macOS/Linux 的安装与验收步骤。
本文描述 **schema 1** 协议（当前 release workflow 缺省发布协议）；**schema 2** 的
已安装树差分更新（tree manifest、zip/多帧 tar.zst、`STEER_RELEASE_SCHEMA=2` 切换步骤）见
[delta-update.md](delta-update.md)。
**范围：macOS + Linux（Wayland GNOME，用户级 tar.zst 安装树）**；Flatpak 仍是沙箱手动渠道，
不做自替换（见 §8）。

## 1. Endpoint 契约（GitHub Releases 兼容）

应用只依赖两条静态路径，默认仓库根为 `https://github.com/dspo/Qink`，可用环境变量
`STEER_RELEASE_ENDPOINT` 覆盖（未设置/空 = 默认 GitHub，仅 loopback 允许 `http://`）：

```text
GET/HEAD <endpoint>/releases/latest/download/steer-update.json
GET/HEAD <endpoint>/releases/download/<tag>/<asset>
```

- `steer-update.json` 是每个 release 固定同名的清单资产。GitHub 原生支持
  `<endpoint>/releases/latest/download/<asset>` 重定向到最新正式 release 的资产，不依赖
  GitHub API/HTML 解析；draft/prerelease 不进入 latest。
- 版本化下载路径与 GitHub Release 资产路径一致：本地服务返回 302 从 latest 跳版本化清单，
  再按清单的 `tag`/`file` 下载安装包。
- 清单结构：

```json
{
  "schemaVersion": 1,
  "tag": "v0.1.9",
  "version": "v0.1.9",
  "notes": "可选更新说明",
  "packages": [
    {
      "platform": "macos",
      "arch": "arm64",
      "kind": "dmg",
      "file": "Steer-v0.1.9-macos-arm64.dmg",
      "size": 228872336,
      "sha256": "...",
      "signature": "base64-ed25519-signature"
    }
  ]
}
```

- `tag` 是严格三段 release tag（`vX.Y.Z`），不接受 `-dirty`/工作区后缀。
- `kind`：macOS 用 `dmg`，Linux 自动更新树用 `tar-zst`。清单里只写资产 `file`，不写
  `localhost`/域名；客户端按 endpoint + `tag` + `file` 拼 URL。
- 清单、平台/架构/kind、资产名、size、sha256 与 Ed25519 签名全部 **fail-closed**：任何一项
  不符都不进入下载/安装。

GitHub Release 由 `.github/workflows/release.yml` 自动产出（§1.1）：先建 draft release，
上传版本化资产与固定的 `steer-update.json`，最后发布——draft 期间 `latest` 路由不指向它，
客户端看不到半成品；发布后 `latest` 自然切到该 release。本地服务与 GitHub 共用同一套
路径和清单，应用侧不需要区分来源。

### 1.1 发布流程（git tag 触发）

```sh
git tag v0.1.12            # 严格三段 vX.Y.Z；带后缀的 tag 也会触发 workflow，但 Resolve tag 步按协议同一正则 fail-fast，不出制品
git push origin v0.1.12    # 触发 release workflow
```

workflow（`release.yml`）两段：

1. **bundle (macOS arm64)**：`script/bundle-mac --git-tag <tag>` 在临时 worktree 干净检出
   tag 构建 `Steer.dmg`（版本 = tag 本身），注入仓库 variable
   `STEER_UPDATE_PUBLIC_KEY_B64` 作为可信更新公钥。runner 只有 14 GB SSD：步骤设
   `STEER_BUNDLE_RECLAIM=1`，管线在打包前回收构建树（除日志）/ node_modules / vcpkg
   buildtrees 并打印剩余空间（v0.1.14 曾在 `hdiutil` 建镜像中途 exit 1 且输出为空；
   错误行被 `-quiet` 吞掉，写满盘是按同签名的本地复现判定的——现已去掉 `-quiet`，再
   发生会直接贴出原因）；失败时 `build-bundle/logs/` 作为工件上传。
2. **publish**：解析发布说明——优先取 annotated tag 的注释（`git tag -a -F
   <annotation>`，即发布时写入的策划版更新说明）；tag 无注释（轻量 tag / 空注释）时
   回落 GitHub 自动生成（自上一个严格 `vX.Y.Z` 起）→ `script/local-release publish`
   以 secret `STEER_UPDATE_SIGNING_KEY` 签名写 `steer-update.json`（`notes` = 发布说明，
   与 Release 页面同文）→ `gh release create --draft --verify-tag`（同 tag 已有
   draft 则复用；已发布则拒绝重写）→ 上传 dmg + 清单（`--clobber`）→ `--draft=false
   --latest` → `script/local-release verify` 回读 `releases/latest/download/steer-update.json`：
   公钥验签 + `--expect-tag` 精确核对 latest 已切到本 tag + 资产字节数核对（带重试吸收
   latest 路由传播延迟）。

仓库一次性配置（已就位）：

```sh
gh secret set STEER_UPDATE_SIGNING_KEY --repo dspo/Qink < ~/.steer-update-signing-key.pem
gh variable set STEER_UPDATE_PUBLIC_KEY_B64 --repo dspo/Qink --body "$(cat ~/.steer-update-signing-key.pub.b64)"
```

干跑不发布：`gh workflow run release.yml -f tag=v0.1.12 -f publish=false`，只构建并把 dmg
作为 workflow artifact 上传（14 天保留），不创建 release、不动 `latest`。

Linux 制品尚未进 CI（用户级 tar.zst 的 Linux 部署管线另立 MR）；清单暂只有 macos/arm64
条目，Linux 客户端会得到「当前平台无可用更新包」，不进入下载。

## 2. 构建包并输出到指定目录

两个 bundle 脚本都把 `<out-dir>` 作为位置参数（默认 `dist`）；请使用 `--git-tag` 构建正式
版本，避免工作区版本带 `-<hash>[-dirty]` 被发布工具拒绝。

打包前先生成自己的 Ed25519 发布密钥，并导出公钥到环境变量（`bundle-mac` /
`bundle-flatpak` 缺失或仍是仓库夹具公钥会直接失败；仓库内 dev 夹具密钥只供单测）：

```sh
script/local-release keygen --out ~/.steer-update-signing-key
export STEER_UPDATE_PUBLIC_KEY_B64=$(cat ~/.steer-update-signing-key.pub.b64)
```

### macOS

```sh
script/bundle-mac --git-tag v0.1.9 /path/to/out
# 产物：/path/to/out/Steer.dmg（内含 Steer.app 与 Contents/Helpers/SteerUpdater）
```

### Linux（用户级自动更新树 + Flatpak）

```sh
script/bundle-flatpak --git-tag v0.1.9 /path/to/out
# 产物：
#   /path/to/out/Steer.flatpak
#   /path/to/out/Steer-v0.1.9-linux-x86_64.tar.zst  ← 自动更新渠道的初始安装/更新包
```

Linux 需要 `zstd`（`tar --zstd`）。`bundle-flatpak` 仍保留原有 `-i`/`-o` 行为；自动更新
渠道使用同目录的 `Steer-v...-linux-x86_64.tar.zst`，不是 `.flatpak`。

初始安装到当前用户的 `~/.local/opt/Steer/<tag>/`（外加 `current` 符号链接和用户 desktop
entry，无需 root）：

```sh
script/install-linux-local /path/to/out/Steer-v0.1.9-linux-x86_64.tar.zst --tag v0.1.9
```

## 3. 发布到本地目录

发布工具是 `script/local-release`（实际实现在 `script/release-local/`，Bun/TS）。默认发布
根目录 `~/SteerReleases`，`--root` 可指定任意本机目录：

```sh
# macOS 包；--key 必填，也可用 STEER_UPDATE_SIGNING_KEY 环境变量
script/local-release publish /path/to/out/Steer.dmg \
  --key ~/.steer-update-signing-key.pem \
  --tag v0.1.9 --platform macos --arch arm64 --kind dmg \
  --root /path/to/releases --notes "修复自动更新"

# Linux 自动更新树（与 macOS 可发布到同一 tag 根，清单会合并平台条目）
script/local-release publish /path/to/out/Steer-v0.1.9-linux-x86_64.tar.zst \
  --key ~/.steer-update-signing-key.pem \
  --tag v0.1.9 --platform linux --arch x86_64 --kind tar-zst \
  --root /path/to/releases
```
验签（本地文件或 URL；与客户端 `UpdateProtocol::verifyPackageSignature` 共用
`signingPayload` 同一载荷事实源）：

```sh
script/local-release verify <root>/releases/v0.1.9/steer-update.json \
  --public-key ~/.steer-update-signing-key.pub.b64 --expect-tag v0.1.9
script/local-release verify https://github.com/dspo/Qink/releases/latest/download/steer-update.json \
  --expect-tag v0.1.9 --platform macos --arch arm64 --json   # CI 发布后核对 latest 路由
```

工具行为：把资产复制成 `<root>/releases/<tag>/Steer-<tag>-<platform>-<arch>.<ext>`（临时
文件 + 原子 rename），流式计算 size/sha256，按
`steer-update-v1\n<tag>\n<platform>\n<arch>\n<kind>\n<file>\n<size>\n<sha256>`
签名（`signature` 字段），合并同 tag 的其他平台条目，最后原子写清单与 `<root>/latest` 指针
（旧版本发布不会倒退 latest）。同 tag 同平台资产内容变化会被拒绝覆盖。

发布布局：

```text
<root>/
  latest
  releases/
    v0.1.9/
      steer-update.json
      Steer-v0.1.9-macos-arm64.dmg
      Steer-v0.1.9-linux-x86_64.tar.zst
```

**签名密钥**：`script/local-release keygen --out <prefix>` 生成 `<prefix>.pem`（私钥，
0600，绝不入库）与 `<prefix>.pub.b64`（raw 32-byte 公钥 Base64）；打包时必须导出
`STEER_UPDATE_PUBLIC_KEY_B64=$(cat <prefix>.pub.b64)`，publish 用 `--key` 或
`STEER_UPDATE_SIGNING_KEY` 指定私钥。CMake 的 `STEER_PACKAGED_BUILD=ON` 与两个 bundle
管线都会拒绝缺失/仍是仓库 `script/release-local/fixtures/dev-public-key.b64` 夹具公钥的
构建；fixture 私钥仅用于单元测试。

## 4. 启动 localhost 服务

```sh
script/local-release serve --root /path/to/releases
# 输出 endpoint: http://127.0.0.1:3314/dspo/Qink
# 默认只监听 127.0.0.1:3314；端口占用直接退出非零，不自动换端口。
```

服务只支持只读 `GET`/`HEAD`，不列目录、不写文件，拒绝路径穿越/越界符号链接：

```sh
curl -I http://127.0.0.1:3314/dspo/Qink/releases/latest/download/steer-update.json
curl -L http://127.0.0.1:3314/dspo/Qink/releases/latest/download/steer-update.json
curl -I http://127.0.0.1:3314/dspo/Qink/releases/download/v0.1.9/Steer-v0.1.9-macos-arm64.dmg
```

`latest/download/steer-update.json` 返回 302 到版本化清单，与 GitHub 行为同形。

## 5. 启动应用指向 endpoint

`STEER_RELEASE_ENDPOINT` 在应用启动时读取，设置值为仓库根 URL（不包含 `/releases`）。
已运行实例不会重新读取环境变量，切换 endpoint 前先退出应用。

```sh
# macOS：走本地服务（当前 macOS 的 open 原生支持 --env）
open --env STEER_RELEASE_ENDPOINT=http://127.0.0.1:3314/dspo/Qink -a /Applications/Steer.app

# 不设置变量：默认走 GitHub https://github.com/dspo/Qink
open -a /Applications/Steer.app
```

Linux 用户级安装/Flatpak：

```sh
# 用户级 tar 安装树（desktop Exec 指向 ~/.local/opt/Steer/current/bin/Steer）
STEER_RELEASE_ENDPOINT=http://127.0.0.1:3314/dspo/Qink ~/.local/opt/Steer/current/bin/Steer

# 当前 Flatpak 渠道可传 --env（但 Flatpak 仅保留手动更新，见 §8）
flatpak run --env=STEER_RELEASE_ENDPOINT=http://127.0.0.1:3314/dspo/Qink app.steer.desktop
```

打包构建（`script/bundle-mac` / `script/bundle-flatpak`）注入 `STEER_PACKAGED_BUILD=ON`，才会
默认启用启动自动检查；直接 CMake dev 构建不弹自动检查（可用 `STEER_UPDATE_FORCE=1` 显式
调试，但不会对真实 /Applications 做替换）。`STEER_UPDATE_AUTOCHECK=0` 可关闭本次自动检查；
selftest 环境强制关闭自动检查。

## 6. 应用内状态机与持久化

`UpdateController` 是 QML 唯一更新状态源，`Steer/UpdatePanel.qml` 按显式 phase 渲染：

```text
disabled / idle / checking / up-to-date / available / downloading / ready / installing / error
```

- 启动后延迟一次自动检查；About 窗口“检查更新”可手动检查（手动检查会重新显示已跳过版本）。
- `available`：展示归一化后的 `notes`（`formatUpdateNotes`：剔 Markdown 轻标记、
  列表符号收敛为 •、去掉版本号/「Changes since」抬头，限行省略）与
  “下载更新/跳过此版本/稍后”；跳过版本持久化到
  `<stateRoot>/updates/state.json`，同版本后续自动检查不再提示。
- `downloading`：流式写 `QSaveFile` 到 `<stateRoot>/updates/<tag>/<file>`，限制大小不超过
  清单声明、同步 SHA-256 与进度，可取消并清理暂存文件。
- 下载完成校验 size + SHA-256 + Ed25519 签名通过后进入 `ready`，提供“重启以更新”。
- `restartAndInstall` 把 helper 复制到 `<stateRoot>/updates/SteerUpdater`、写
  `<stateRoot>/updates/apply-job.txt`、detached 启动 helper，并锁定 `installing` 后正常退出
  应用（走现有 `aboutToQuit` 清理终端/侧车/布局）。
- helper 应用结果写 `<stateRoot>/updates/apply-result.txt`（`status/message/version`），下一
  次启动由控制器读取并清除：成功显示“更新完成”，失败进入 `error` 显示原因并保留旧版。
- `reason` 失败/网络错误在手动检查中显示；自动检查失败不打扰用户。

## 7. 独立 helper `SteerUpdater`

目标 `steer-updater` 仅 POSIX + 系统工具，无 Qt/OpenSSL 依赖，确保应用退出后可独立执行：

- 任务文件 `apply-job.txt` 为 `key=value` 行，字符串字段 UTF-8 十六进制（安全承载空格/
  连字符路径）；包含 `tag/version/platform/arch/kind/file/package/sha256/size/signature/
  install_root/old_pid`。任务文件必须当前用户所有且 mode `0600`；helper 运行前用编译期
  内嵌公钥重新校验 `canonicalSigningPayload(tag, package)` 的 Ed25519 签名（防伪造 job），
  并强制包路径只能是 `<stateDir>/updates/<tag>/<file>`、安装根白名单（macOS 仅
  `/Applications/*.app`，Linux 仅 `$HOME/.local/opt/Steer`）。
- 启动先等待旧应用 PID 退出（最多 60s，不强杀），再复核包 size 与 sha256。
- **macOS（dmg）**：`hdiutil attach -readonly -nobrowse -mountpoint <temp>` → 校验
  `Steer.app/Contents/Info.plist` `CFBundleShortVersionString` 与 tag 一致 → `codesign
  --verify --deep --strict` → `ditto` 到 `/Applications` 同卷 staging → 旧 app 改名 backup、
  staging 原子改名 → 失败回滚 backup、清理残留 staging、卸载 DMG、重开旧 app；成功清理
  backup 后 `open` 新 app。
- **Linux（tar.zst）**：解包到 `<installRoot>/.staging-<tag>-<pid>`（`tar --zstd -xf`）→ 校验
  `bin/Steer` 可执行且 `VERSION` 等于 tag → 与同 tag 旧目录备份（`.backup-<tag>-<pid>`）
  交换 → 创建临时 `current` 符号链接并原子替换 `current`；失败回滚旧链接/旧目录并重开旧版。
  成功写结果并直接启动 `current/bin/Steer`；旧版本目录与本次同 tag 备份目录保留，旧 pid
  遗留的 `.backup-*`/`.staging-*` 在下次应用时清理。
- 成功/失败均写 `apply-result.txt` 与 `apply.log`；helper 本身不联网、不执行安装包内脚本。

## 8. 平台说明与已知限制

- macOS 当前 ad-hoc 签名：helper 校验包内部代码签名完整性，但无 Developer ID/公证，未来
  正式分发前需补齐签名身份校验与 Gatekeeper/公证；`/Applications` 当前用户不可写时 helper
  将失败回滚并重开旧版，不悄悄提权。
- Linux 自动更新渠道固定为用户级 `~/.local/opt/Steer/<tag>` + `current` 符号链接；不写系统
  目录、不需要 root。QT 树由 `bundle-flatpak` 沙箱 `/app` 产物打 tar，打包时把 `qt.conf`
  改为相对 `Prefix=..`；Wayland GNOME 实机仍需按 §9 验收 QtWebEngine/插件路径与重启。
  helper 在 macOS/Linux 按 `/usr/bin` → `/bin` → `/usr/local/bin` 探测 `shasum`/`sha256sum`/
  `tar`，Linux 还需系统提供 zstd 解压程序（`tar --zstd`）。更新成功后仅保留当前版本与
  备份目录，旧 tag 的 `~/.steer/updates/<tag>/` 会在下次下载或成功应用后被清理。
- **Flatpak** 继续保留 `Steer.flatpak` 作为沙箱手动渠道，不参与本自动更新；控制器在
  Linux 检测到 Flatpak 沙箱（`FLATPAK_ID` 或 `/.flatpak-info`）时强制 `supported=false`
  （phase=disabled，About 显示“当前构建未启用自动更新”）；Flatpak 原生自动更新需宿主
  OSTree remote + GPG + `org.freedesktop.portal.Flatpak` UpdateMonitor，不是本次 GitHub
  Release 单资产模型，不在此 MR。
- 本地 HTTP 只用于 loopback 开发/自用，无身份认证；正式远程应使用 HTTPS（默认 GitHub）并
  保持 Ed25519 验签。`STEER_RELEASE_ENDPOINT` 只接受 HTTPS 或回环 HTTP，拒绝凭据/query/
  fragment；HTTPS 降级重定向被 `NoLessSafeRedirectPolicy` 拒绝。
- 不在范围：Linux 制品的 CI 产出（用户级 tar.zst 部署管线另立 MR）、Linux Flatpak 自替换、
  Windows 更新。GitHub Release 的 macOS 产出见 §1.1。

## 9. 验收

自动化：

```sh
cmake --build build --target update_protocol_test update_controller_test steer-updater
./build/update_protocol_test
./build/update_controller_test
bun test script/release-local
bun run typecheck
make lint
```

真机端到端（需实际旧包 + 新包）：

1. 构建并安装旧版（macOS 放到 `/Applications/Steer.app`；Linux 用 `install-linux-local` 安装
   旧版 tar）。
2. 生成发布密钥并导出公钥（§2），构建新版本输出到指定目录，`script/local-release publish
   ... --key <prefix>.pem --root <dir>` 发布新资产，启动 `script/local-release serve --root <dir>`。
3. 用 `open --env STEER_RELEASE_ENDPOINT=http://127.0.0.1:3314/dspo/Qink -a /Applications/Steer.app`
   （或 Linux 直接带 env 启动 `~/.local/opt/Steer/current/bin/Steer`）启动旧版。
4. 看到“发现新版本”提示 → 点击“下载更新”观察进度 → 点击“重启以更新”→ 应用退出、helper
   替换/切换目录、自动重新打开新版；确认 About 版本号与 `~/.steer/updates/apply-result.txt`。
5. 负面：篡改清单/资产（sha256/签名/大小不符）应拒绝并清理暂存文件；故意让安装目录不可写
   或归档缺文件应失败回滚并重开旧版。
