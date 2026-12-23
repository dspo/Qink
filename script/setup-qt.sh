#!/bin/sh
# 安装 Qt 官方开源二进制 6.12.0 到 $HOME/Qt（aqtinstall，含 WebEngine 等模块）。
#
# 四层取料第 1 层（docs/dependency-management.md）：三平台统一 Qt 官方二进制，
# 淘汰 macOS brew qt 漂浮来源；CI 走 jurplel/install-qt-action（同版本同模块），
# 本机走本脚本。两者版本号互指同源：
#   - 本脚本 QT_VERSION（下方唯一出处）
#   - .github/workflows/ci.yml install-qt-action 的 version 与 cache-key-prefix
# 升级 Qt 小版本时两处必须同 PR 同步改。
#
# 用法：sh script/setup-qt.sh
# 末尾打印 export QT_ROOT_DIR=... —— preset（CMakePresets.json）的
# CMAKE_PREFIX_PATH 从该环境变量取 Qt 安装根。
set -eu

# 与 .github/workflows/ci.yml install-qt-action version 同源（见文件头注释）
QT_VERSION="6.12.0"
QT_INSTALL_ROOT="$HOME/Qt"

# host 按 uname 分派给 aqt（arch 不指定 = aqt 按该 host/desktop 组合的默认档，
# 与 CI install-qt-action 不传 arch 的口径一致）
case "$(uname -s)" in
    Darwin)
        AQT_HOST="mac" ;;
    Linux)
        AQT_HOST="linux" ;;
    MINGW* | MSYS* | CYGWIN*)
        AQT_HOST="windows" ;;
    *)
        echo "setup-qt: 不认识的宿主平台 $(uname -s)，aqt host 只支持 mac/linux/windows。" >&2
        exit 1 ;;
esac

# ---- aqtinstall：优先 pipx（隔离环境），没有再退 python3 -m pip --user ----
ensure_aqt() {
    if command -v aqt >/dev/null 2>&1; then
        return 0
    fi
    if command -v pipx >/dev/null 2>&1; then
        pipx install aqtinstall && return 0
        # pipx install 过（bin 在 ~/.local/bin）但 PATH 没带上：补上再试
        for d in "$HOME/.local/bin"; do
            [ -x "$d/aqt" ] && PATH="$d:$PATH" && export PATH && return 0
        done
        echo "setup-qt: pipx 安装 aqtinstall 后仍找不到 aqt，请确认 ~/.local/bin 在 PATH。" >&2
        exit 1
    fi
    python3 -m pip install --user aqtinstall
    # pip --user 的 bin 不一定在 PATH（macOS 的 ~/Library/Python/<ver>/bin 等）：
    # 按 site USER_BASE 动态补
    user_bin="$(python3 -c 'import site; print(site.USER_BASE)')/bin"
    [ -x "$user_bin/aqt" ] && PATH="$user_bin:$PATH" && export PATH
    command -v aqt >/dev/null 2>&1 || {
        echo "setup-qt: aqt 安装后仍不在 PATH（试过 $user_bin），请手工处理。" >&2
        exit 1
    }
}
ensure_aqt

# ---- 安装（幂等：版本目录已存在 bin/qmake 或 lib/cmake 就跳过下载）----
version_dir="$QT_INSTALL_ROOT/$QT_VERSION"
already_installed=""
if [ -d "$version_dir" ]; then
    for d in "$version_dir"/*/; do
        if [ -d "${d}lib/cmake" ]; then
            already_installed="${d%/}"
            break
        fi
    done
fi

if [ -n "$already_installed" ]; then
    echo "setup-qt: $QT_VERSION 已安装于 $already_installed，跳过下载。"
else
    # WebEngine 不在 desktop 基础包里（Qt 6.12 起拆成独立模块；6.12.1 官方二进制
    # 已不再提供 qtwebengine），必须显式装齐 WebEngine 及其传递依赖。
    aqt install-qt "$AQT_HOST" desktop "$QT_VERSION" -m \
        qtwebengine qtshadertools qtwebchannel qtpositioning qttasktree \
        -O "$QT_INSTALL_ROOT"
fi

# ---- 动态发现 arch 子目录（aqt 的目录名随 host/版本变：macos / gcc_64 /
# win64_msvc2022_64 ...，不硬编码）----
qt_root=""
for d in "$version_dir"/*/; do
    if [ -d "${d}lib/cmake" ]; then
        qt_root="${d%/}"
        break
    fi
done
if [ -z "$qt_root" ]; then
    echo "setup-qt: 安装完成但没找到含 lib/cmake 的 arch 目录（$version_dir 下）。" >&2
    exit 1
fi

cat <<EOF

setup-qt 完成。configure 前设置（或写进 shell rc）：

    export QT_ROOT_DIR="$qt_root"
    cmake --preset $(case "$AQT_HOST" in mac) echo macos ;; linux) echo linux ;; *) echo windows ;; esac)

EOF
