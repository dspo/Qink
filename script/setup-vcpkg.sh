#!/bin/sh
# 引导 vcpkg 到本仓库 vcpkg.json 钉的 builtin-baseline（清单模式依赖源，
# docs/dependency-management.md 第 2 层）。
#
# 单一事实源：baseline commit 只写在 vcpkg.json，本脚本用 python3 现场读取，
# 不重复维护一份。clone 到 $HOME/.steer-tools/vcpkg（已存在则 fetch + checkout
# 对齐 baseline，幂等），随后 bootstrap。
#
# 用法：sh script/setup-vcpkg.sh
# 末尾打印 export VCPKG_ROOT=... 与 cmake --preset 指引。
set -eu

script_dir=$(cd "$(dirname "$0")" && pwd)
repo_root=$(cd "$script_dir/.." && pwd)
manifest="$repo_root/vcpkg.json"

if [ ! -f "$manifest" ]; then
    echo "setup-vcpkg: 找不到 $manifest（必须在仓库根运行本脚本）。" >&2
    exit 1
fi

baseline=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["builtin-baseline"])' "$manifest")
if [ -z "$baseline" ]; then
    echo "setup-vcpkg: vcpkg.json 里读不到 builtin-baseline。" >&2
    exit 1
fi

vcpkg_dir="$HOME/.steer-tools/vcpkg"

if [ -d "$vcpkg_dir/.git" ]; then
    # 已有安装：fetch 对齐 baseline（baseline 前进后重跑本脚本即可跟进）
    git -C "$vcpkg_dir" fetch --quiet origin
else
    mkdir -p "$(dirname "$vcpkg_dir")"
    git clone --quiet https://github.com/microsoft/vcpkg "$vcpkg_dir"
fi

git -C "$vcpkg_dir" checkout --quiet "$baseline"

# bootstrap 幂等：产物已存在时只是快速校验一遍
(cd "$vcpkg_dir" && ./bootstrap-vcpkg.sh)

# 宿主 preset 提示（CMakePresets.json 按 hostSystemName 分发，口径一致）
case "$(uname -s)" in
    Darwin)  preset="macos" ;;
    Linux)   preset="linux" ;;
    MINGW* | MSYS* | CYGWIN*) preset="windows" ;;
    *)       preset="<host>" ;;
esac

cat <<EOF

setup-vcpkg 完成（baseline ${baseline}）。configure 前设置（或写进 shell rc）：

    export VCPKG_ROOT="$vcpkg_dir"
    export QT_ROOT_DIR=...   # 先跑 sh script/setup-qt.sh，用它打印的值
    cmake --preset $preset

首次 configure 会在清单模式触发 vcpkg install（4 包 + OpenSSL 首编，15–30
分钟属预期），之后走 VCPKG_DEFAULT_BINARY_CACHE / CI 二进制缓存提速。

EOF
