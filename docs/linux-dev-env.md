# Linux 开发环境（Fedora，用户态可复现）

回答的问题：在这台 Fedora 机器上从零把 Linux 开发/打包环境搭起来，需要哪些工具、从哪来、有什么坑。全部工具全程落用户目录、**不需要 sudo**。

## 工具链清单

| 工具 | 版本（本机时点） | 来源与安装 | 服务于 |
|---|---|---|---|
| bun | 1.4.5 | `curl -fsSL https://bun.sh/install \| bash`（`~/.bun/bin`） | 前端/sidecar 构建（CMake 硬依赖） |
| cmake | 4.5.1 | Kitware 官方二进制包解到 `~/.local/opt`，链 `~/.local/bin` | C++ 构建 |
| ninja | 1.13.2 | 官方 release zip 同上 | C++ 构建 |
| uv + aqtinstall | uv 0.13.13 / aqt 3.3.0 | uv 装 [astral.sh](https://astral.sh)；`uv venv ~/.venvs/aqt --python 3.13` + `uv pip install aqtinstall` | 安装官方 Qt 二进制 |
| Qt | 6.12.0（gcc_64） | `aqt install-qt linux desktop 6.12.0 linux_gcc_64 -m qtwebengine qtshadertools qtwebchannel qtpositioning qttasktree --outputdir ~/Qt`（或 `sh script/setup-qt.sh`） | 宿主 dev 构建 + flatpak 打包的 Qt 源 |
| vcpkg | baseline `3a05e73` | `sh script/setup-vcpkg.sh`（clone 到主仓根平级 `../Qink.vcpkg` 并 bootstrap） | 清单依赖 openssl / cmark-gfm / zlib / zstd（`vcpkg.json`） |
| Perl 核心模块 | 5.44.0 | Fedora 拆包：`sudo dnf install perl`，或无 sudo 时用户态解包（见下文「Fedora 的 Perl 拆包」） | **仅** vcpkg 首编 OpenSSL（clean 掉 `build/vcpkg_installed` 或 baseline 前进后）时需要 |
| zig | 0.17.1 | 官方 tarball `~/.local/opt` | **仅** vendoring ghostty-vt Linux slice 时用（见 `third_party/ghostty-vt/README.md`），日常开发不碰 |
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

## Fedora 的 Perl 拆包（vcpkg 首编 OpenSSL 的前置）

vcpkg 清单里的 OpenSSL 从源码构建，其 `Configure` / `util/dofile.pl` 依赖一批
Perl 核心模块（`IPC::Cmd`、`Text::Template`、`Digest::SHA`、`File::Copy`、
`FindBin`…）。Ubuntu 的 `perl` 包整包自带；Fedora 拆成 160 多个独立子包、默认
只装最小 `perl-interpreter`，首次 `cmake --preset linux` 会死在
`vcpkg install` 里：`Perl cannot find IPC::Cmd`，补一个又报
`Can't locate File/Copy.pm`——逐个追不是办法，一次补齐完整核心集。两种修法：

**A. 系统包（有 sudo，推荐，一劳永逸）**

```sh
sudo dnf install -y perl
```

**B. 用户态解包（无 sudo，全程落用户目录）**

```sh
mkdir -p /tmp/perl-rpms && cd /tmp/perl-rpms
dnf download --resolve --destdir . perl     # 拉元包 + 所有未安装的 perl-* 子包
dest=$HOME/.local/opt/perl5-core-fc45       # 版本目录名随 Fedora 版本走
mkdir -p "$dest" && cd "$dest"
for r in /tmp/perl-rpms/perl-*.rpm; do rpm2cpio "$r" | cpio -idm --quiet; done
rm -rf usr/lib/.build-id usr/share/doc usr/share/man usr/share/licenses
```

`dnf download --resolve` 会顺带拉进 `*-srpm-macros`、`annobin-plugin-gcc`、`dwz`
等非 Perl 包（`perl` 元包的 Recommends 链），只解 `perl-*.rpm` 即可。XS 模块
（`Digest::SHA`、`version`）的 `.so` 必须与系统解释器同版本同发行——用同一
发行版的 rpm，不要混。configure 时把它放进 `PERL5LIB`（四个目录都要，顺序
无关）：

```sh
dest=$HOME/.local/opt/perl5-core-fc45
export PERL5LIB="$dest/usr/lib64/perl5/vendor_perl:$dest/usr/share/perl5/vendor_perl:$dest/usr/share/perl5:$dest/usr/lib64/perl5"
```

vcpkg 把环境原样传给端口构建子进程，无需其他配置。二进制缓存（`~/.cache/vcpkg/archives`）
命中后不再重编，这之后 configure/build 都不再需要 `PERL5LIB`。

同一解包目录的 `usr/bin/` 里还有 `shasum`（`perl-Digest-SHA` 的一部分，Fedora
同样不默认安装）。仓库脚本已改为 `sha256sum` 优先、回落 `shasum`（见
`script/quickidea/build-sidecar.sh`），日常不需要它。

## 宿主 dev 构建（非打包）

与 CI 的 Linux 腿同一条路径（`CMakePresets.json` 的 `linux` preset：Ninja、
vcpkg 清单模式工具链、`CMAKE_PREFIX_PATH=$QT_ROOT_DIR`）。configure 自动解析
主仓根平级的 `Qink.vcpkg`，并顺手构建 pi-app / codespace-app 前端（需先
`bun install`）；`QT_ROOT_DIR` 缺失时 configure 期直接指路报错。

```sh
bun install --frozen-lockfile
sh script/setup-vcpkg.sh                       # 幂等；首次 clone + bootstrap
export QT_ROOT_DIR="$HOME/Qt/6.12.0/gcc_64"    # 首次 vcpkg 首编 OpenSSL 时另需 PERL5LIB（见上）
cmake --preset linux
cmake --build build -j 8                       # 15 GB 内存的机器限并发；Steer 链接吃内存
ctest --test-dir build --output-on-failure     # 可选回归
```

Linux 上 app 是裸二进制 `build/Steer`（`MACOSX_BUNDLE` 只在 mac 生效），不经
`make dev`（它的 APP_BIN 是 mac bundle 路径）。无头自检用 CI 同款三件套：
`QT_QPA_PLATFORM=offscreen QT_QUICK_BACKEND=software
QTWEBENGINE_CHROMIUM_FLAGS="--no-sandbox --disable-gpu --disable-dev-shm-usage"`
+ `STEER_SELFTEST=1 ./build/Steer`。

### gcc 与 Apple Clang 的严格警告差异

项目 `-Werror` 门禁以 Apple Clang 为主开发平台校准，gcc 对几类写法更严
（`-Wshadow` 对 scoped 枚举值遮蔽同 namespace 的类型别名也报、
`-Wmissing-field-initializers` 对指定初始化器省略的字段也报、`-Wsign-conversion`
对 `uint64_t`（`unsigned long`）向 `ull` 常量的提升也报）；Qt 的 `emit` 关键字
宏会吃掉第三方 C 头里的同名字段（gcc 报错、clang 仅告警）。新代码合入前若
Linux 腿未跑到 Build，这些差异不会被发现——写法上预防，别依赖 CI 兜底。

## 打包

Linux 交付走 `script/bundle-flatpak`（契约与 `script/bundle-mac` 同形，见 shim 头注
与 `script/bundle/flatpak/app.steer.desktop.yml` 注释）。首跑前置：

```sh
flatpak install --user flathub org.flatpak.Builder \
  org.kde.Platform/x86_64/6.11 org.kde.Sdk/x86_64/6.11
```
