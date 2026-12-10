#!/bin/sh
# 引导 vcpkg 到本仓库 vcpkg.json 钉的 builtin-baseline（清单模式依赖源，
# docs/dependency-management.md 第 2 层）。
#
# 单一事实源：baseline commit 只写在 vcpkg.json，本脚本用 python3 现场读取，
# 不重复维护一份。clone 到主仓根平级 <主仓名>.vcpkg（安放约定见
# docs/dependency-management.md「vcpkg checkout 的安放与解析」；已存在则
# fetch + checkout 对齐 baseline，幂等），随后 bootstrap。
#
# 用法：sh script/setup-vcpkg.sh
# 末尾打印安装位与 cmake --preset 指引（无需 export：configure 侧自动解析）。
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

# 安放位：主仓根平级 <主仓名>.vcpkg。当前 checkout 自身是 worktree 时，
# 从 git-common-dir 反推主仓根（worktree 的 common dir 指回主仓，不嵌套）。
main_root=$(dirname "$(git -C "$repo_root" rev-parse --path-format=absolute --git-common-dir)")
vcpkg_dir="$(dirname "$main_root")/$(basename "$main_root").vcpkg"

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

setup-vcpkg 完成（baseline ${baseline}）。checkout 位于 ${vcpkg_dir}（主仓根平级）。
configure 无需 export：cmake --preset 与 script/bundle-mac 都会自动解析该位置。
    sh script/setup-qt.sh    # 仍需先装 Qt 官方二进制并按其打印值 export QT_ROOT_DIR
    cmake --preset $preset
自定义 vcpkg 安装才需要：export VCPKG_ROOT=<你的 checkout>。

首次 configure 会在清单模式触发 vcpkg install（4 包 + OpenSSL 首编，15–30
分钟属预期），之后走 VCPKG_DEFAULT_BINARY_CACHE / CI 二进制缓存提速。

EOF
