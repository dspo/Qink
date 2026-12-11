# Linux 开发环境（Fedora，用户态可复现）

回答的问题：在这台 Fedora 机器上从零把 Linux 开发/打包环境搭起来，需要哪些工具、从哪来、有什么坑。除 libcurl-devel 主路径走 `sudo dnf install`（无 sudo 环境的备选见工具链清单）外，其余工具全程落用户目录、**不需要 sudo**。

## 工具链清单

| 工具 | 版本（本机时点） | 来源与安装 | 服务于 |
|---|---|---|---|
| bun | 1.4.5 | `curl -fsSL https://bun.sh/install \| bash`（`~/.bun/bin`） | 前端/sidecar 构建（CMake 硬依赖） |
| cmake | 4.5.1 | Kitware 官方二进制包解到 `~/.local/opt`，链 `~/.local/bin` | C++ 构建 |
| ninja | 1.13.2 | 官方 release zip 同上 | C++ 构建 |
| uv + aqtinstall | uv 0.13.13 / aqt 3.3.0 | uv 装 [astral.sh](https://astral.sh)；`uv venv ~/.venvs/aqt --python 3.13` + `uv pip install aqtinstall` | 安装官方 Qt 二进制 |
| Qt | 6.12.0（gcc_64） | `aqt install-qt linux desktop 6.12.0 linux_gcc_64 -m qtwebengine qt5compat qtshadertools qtwebchannel qtpositioning qttasktree --outputdir ~/Qt` | 宿主 dev 构建 + flatpak 打包的 Qt 源 |
| zig | 0.17.1 | 官方 tarball `~/.local/opt` | **仅** vendoring ghostty-vt Linux slice 时用（见 `third_party/ghostty-vt/README.md`），日常开发不碰 |
| libcurl（宿主 dev） | 系统包 / 8.24.0 | 主路径：`sudo dnf install -y libcurl-devel`；无 sudo 环境的备选：curl.se 源码自编 `./configure --prefix=$HOME/.local/opt/curl`（openssl/on、其余外部依赖全 off） | 宿主 dev 构建：`src/thinking` 的 `find_package(CURL REQUIRED)` 需要 libcurl 头与库。flatpak 打包不受此项影响（沙箱用 KDE Sdk 自带的 libcurl-devel） |
| flatpak | 1.18.4 | 系统自带 | 打包/分发 |
| org.flatpak.Builder | — | `flatpak install --user flathub org.flatpak.Builder` | 沙箱化打包器（系统无 flatpak-builder 包时的正解） |
| org.kde Platform/Sdk | 6.11 | `flatpak install --user flathub org.kde.Platform/x86_64/6.11 org.kde.Sdk/x86_64/6.11` | 打包 runtime/构建 SDK |

`PATH` 需含 `~/.local/bin` 与 `~/.bun/bin`。

## Qt 6.12 的两个坑（实证）

1. **WebEngine 只有 6.12.0**：Qt 6.12 起 WebEngine/Pdf 拆出主仓库走独立 extensions 渠道，
   6.12.1 的 linux_gcc_64 官方二进制**不含 qtwebengine**（qtpdf 同），且 extensions 渠道尚无
   6.12 目录。要 WebEngine 的 Linux 官方二进制，当前唯一选择是 **6.12.0**（它在 desktop 仓库
   保留了旧式模块打包）。上游后续若在 extensions 渠道发 6.12.x，aqt 升级即可。
2. **WebEngineCore 的传递依赖**：`find_package(WebEngineQuick)` 会级联要求
   `Qt6Positioning` 与 `Qt6TaskTree`（经 QmlAssetDownloader），模块清单必须带
   `-m qtpositioning qttasktree`，否则 configure 报依赖链缺失。

另：aqt 的 Python 环境用 **3.13**（uv 管理）。系统 Python 3.15 下 aqtinstall 的
py7zr 依赖（inflate64/pybcj 等）没有预编译 wheel，会走源码构建失败。

## glibc 版本断层（为什么打包必须在沙箱内构建）

宿主 Fedora 45 glibc **2.44**；org.kde.Platform 6.11（freedesktop 25.08 基座）glibc **2.42**。
宿主编译的二进制会引用更新版本的 glibc 符号，在 runtime 里起不来——所以
`script/bundle-flatpak` 的应用编译一律在 flatpak-builder 沙箱内做（Sdk gcc 15.2 /
cmake 4.4.4，与 runtime 同 libc）。Qt 6.12.0 官方二进制 RHEL 9.6 构建（glibc 基线
2.34）、bun 单文件与 sidecar 产物基线都远低于 2.42，随包无碍。

## 宿主 dev 构建（非打包）的 cmake 形态

```sh
# 有 libcurl-devel（dnf）时：
cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_PREFIX_PATH="$HOME/Qt/6.12.0/gcc_64"
cmake --build build

# 无 sudo、走用户前缀 curl 时，CMAKE_PREFIX_PATH 追加一项：
#   -DCMAKE_PREFIX_PATH="$HOME/Qt/6.12.0/gcc_64;$HOME/.local/opt/curl"
```

缺 curl 头/库时 `src/thinking` configure 失败（`find_package(CURL REQUIRED)`）。

## 打包

Linux 交付走 `script/bundle-flatpak`（契约与 `script/bundle-mac` 同形，见 shim 头注
与 `script/bundle/flatpak/app.steer.desktop.yml` 注释）。首跑前置：

```sh
flatpak install --user flathub org.flatpak.Builder \
  org.kde.Platform/x86_64/6.11 org.kde.Sdk/x86_64/6.11
```
