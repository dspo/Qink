#!/bin/sh
# host 边界守卫（防腐化适应度检查，docs/subapp-framework.md §3.2 红线 3 / §11.5）。
# 用法：script/check-host-boundary.sh   （纯源码 grep，无需构建）
#
# 框架宪法：依赖方向 app → host，永不反向。src/backend/host/、src/backend/plugins/
# 与 src/backend/metrics/（若存在）是宿主底座，不得 include 任何应用头——
# 应用侧后端头——ThinkingLink.h / terminal/* / codespace/* / mermaid/* /
# editor/* / execworld/* 等。
# 本脚本照 check-thinking-boundary.sh 范式，是 CI 与 make lint 上的硬断言：
#   ① 应用头基名集合 = src/backend 下 host/、plugins/ 与 metrics/ 之外的全部
#      .h/.hpp，剔除共享机制白名单；host/plugins/metrics 源码 include 命中即
#      违规。plugins/（qink-plugin-shell）是宿主插件——只组合 SidecarRuntime
#      等宿主公共品，不 include 应用头，故既不进应用头集合（否则插件自己的
#      头互相 include 会被误报），也不许 reach 应用头
#   ② 应用子目录路径前缀（terminal/ codespace/ mermaid/ editor/ execworld/）的
#      include 亦违规（目录形 reach，双保险）。
# 违例逐条打印并退出非零。
#
# 共享机制白名单（评审 th_PYQ31R）：LoginShellEnv.h（src/backend/LoginShellEnv.h）
# 是登录环境叠加机制，SidecarRuntime.cpp 与集成终端（terminal/TerminalSession.cpp）
# 共用——归属宿主公共品而非某一应用，明确白名单放行（不是应用头）。
# qt_ownership.h（src/backend/boundary/qt_ownership.h）是 Qt 所有权隔离边界
# （BND-QT-OWNERSHIP），host/plugins 与应用侧共用同一边界 helper，同样放行。
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
HOST="$ROOT/src/backend/host"
PLUGINS="$ROOT/src/backend/plugins"
METRICS="$ROOT/src/backend/metrics"
LC_ALL=C
export LC_ALL

if [ ! -d "$HOST" ]; then
    echo "找不到 $HOST——src/backend/host 尚未抽取？" >&2
    exit 2
fi

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT HUP INT TERM
fail=0
note() { echo "边界违规：$*" >&2; fail=1; }

# 共享机制白名单（宿主公共品，非应用头）：逐行一个基名。
printf '%s\n' "LoginShellEnv.h" "qt_ownership.h" > "$TMP/whitelist"

# ---- ① 应用头基名集合（host/、plugins/ 与 metrics/ 之外，剔除白名单）----
find "$ROOT/src/backend" \
    -path "$HOST" -prune -o \
    -path "$PLUGINS" -prune -o \
    -path "$METRICS" -prune -o \
    -type f \( -name '*.h' -o -name '*.hpp' \) -print \
    | sed 's|.*/||' | sort -u > "$TMP/app_headers_all"
grep -vxF -f "$TMP/whitelist" "$TMP/app_headers_all" > "$TMP/app_headers" || true

# 扫描目标：host/ 恒在；plugins/、metrics/ 若存在一并扫（落地后自动纳入）。
SCAN_DIRS="$HOST"
for extra in "$PLUGINS" "$METRICS"; do
    if [ -d "$extra" ]; then
        SCAN_DIRS="$SCAN_DIRS $extra"
    fi
done

if [ -s "$TMP/app_headers" ]; then
    header_pattern=$(sed 's/\./\\./g' "$TMP/app_headers" | paste -sd'|' -)
    # include 目标基名命中应用头（含 "backend/X.h" / "../X.h" 等路径形；
    # 完整 include 前缀锚定目标起点，避免基名是他头后缀的误报）。
    basename_hits=$(grep -RInE --include='*.cpp' --include='*.h' --include='*.hpp' \
        "^[[:space:]]*#[[:space:]]*include[[:space:]]*[<\"]([^>\"]*/)?(${header_pattern})[>\"]" \
        $SCAN_DIRS 2>/dev/null || true)
    if [ -n "$basename_hits" ]; then
        echo "$basename_hits" >&2
        note "host/plugins/metrics include 了应用头（依赖方向必须是 app → host，永不反向）"
    fi
fi

# ---- ② 应用子目录路径前缀 reach（目录形，双保险）----
dir_hits=$(grep -RInE --include='*.cpp' --include='*.h' --include='*.hpp' \
    '^[[:space:]]*#[[:space:]]*include[[:space:]]*[<"][^>"]*(terminal/|codespace/|mermaid/|editor/|execworld/)' \
    $SCAN_DIRS 2>/dev/null || true)
if [ -n "$dir_hits" ]; then
    echo "$dir_hits" >&2
    note "host/plugins/metrics 经应用子目录路径 reach 进应用后端（只许宿主公共品）"
fi

if [ "$fail" -ne 0 ]; then
    echo "host 边界守卫失败" >&2
    exit 1
fi
echo "host 边界守卫通过：host/plugins/metrics 无应用头依赖（LoginShellEnv.h / qt_ownership.h 共享机制白名单放行）"