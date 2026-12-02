#!/bin/sh
# thinking 边界守卫（防腐化适应度检查，architecture.md §16.4/§16.5）。
# 用法：script/check-thinking-boundary.sh   （纯源码 grep，无需构建）
#
# 吸收（git subtree）把 thinking.js 变成 Steer 的一个库目标，仓库拓扑不再提供
# 边界；耦合由依赖方向约束，本脚本是 CI 上的硬断言：
#   ① 单向依赖：src/thinking 引擎源码不得 include 任何 Qt 头或 Steer 头
#      （引擎保持 headless，可独立嵌入/测试）。
#   ② 公开接口：Steer src/ 只许经 harness/… 公开头引用 thinking，不得 reach
#      进 thinking 内部路径（src/harness/、thinking/、../thinking/…）。
# 违例逐条打印并退出非零；CI（.github/workflows/ci.yml）与 make lint 都跑它。
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
THINK="$ROOT/src/thinking"
LC_ALL=C
export LC_ALL

if [ ! -d "$THINK/src" ]; then
    echo "找不到 $THINK/src——src/thinking 尚未吸收？" >&2
    exit 2
fi

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT HUP INT TERM
fail=0
note() { echo "边界违规：$*" >&2; fail=1; }

# ---- ① thinking 源码不得 include Qt / Steer 头 ----
# Qt 头形态：QtCore/QString 这类模块前缀、qglobal.h，或 Q 前缀类头（QObject…）。
qt_hits=$(grep -RInE \
    '^[[:space:]]*#[[:space:]]*include[[:space:]]*[<"](Qt[0-9]*/|Q[A-Z][A-Za-z0-9_]*|qglobal\.h|qobjectdefs\.h)' \
    "$THINK/src" "$THINK/cli" "$THINK/tools" "$THINK/tests" 2>/dev/null || true)
if [ -n "$qt_hits" ]; then
    echo "$qt_hits" >&2
    note "thinking 源码 include 了 Qt 头（引擎必须保持 headless、零 Qt 依赖）"
fi

# Steer 头文件基名（排除 src/thinking 自身；与 thinking 自有头重名的剔除，
# 避免把 thinking 内部同名头误判成 Steer 头）
find "$ROOT/src" -path "$ROOT/src/thinking" -prune -o -type f \
    \( -name '*.h' -o -name '*.hpp' \) -print | sed 's|.*/||' | sort -u > "$TMP/steer_headers"
find "$THINK" -path "$THINK/node_modules" -prune -o -type f \
    \( -name '*.h' -o -name '*.hpp' \) -print | sed 's|.*/||' | sort -u > "$TMP/think_headers"
comm -23 "$TMP/steer_headers" "$TMP/think_headers" > "$TMP/steer_only"
if [ -s "$TMP/steer_only" ]; then
    header_pattern=$(sed 's/\./\\./g' "$TMP/steer_only" | paste -sd'|' -)
    steer_hits=$(grep -RInE \
        "^[[:space:]]*#[[:space:]]*include[[:space:]]*[<\"](${header_pattern}|backend/|Steer/|steer/)" \
        "$THINK/src" "$THINK/cli" "$THINK/tools" "$THINK/tests" 2>/dev/null || true)
    if [ -n "$steer_hits" ]; then
        echo "$steer_hits" >&2
        note "thinking 源码 include 了 Steer 头（依赖方向必须是 Steer → thinking）"
    fi
fi

# ---- ② Steer 只经 harness/ 公开头引用 thinking ----
# 允许：#include "harness/harness.h"（harness 的 PUBLIC include 约定）。
# 违规：thinking/…、../thinking/…、src/harness/…（thinking 内部源码布局）。
steer_think_hits=$(grep -RInE --exclude-dir=thinking \
    '^[[:space:]]*#[[:space:]]*include[[:space:]]*[<"][^>"]*(thinking/|src/harness/)' \
    "$ROOT/src" 2>/dev/null || true)
if [ -n "$steer_think_hits" ]; then
    echo "$steer_think_hits" >&2
    note "Steer 越过其公开头 reach 进 thinking 内部（只许 harness/… 公开头）"
fi

if [ "$fail" -ne 0 ]; then
    echo "thinking 边界守卫失败" >&2
    exit 1
fi
echo "thinking 边界守卫通过：thinking 无 Qt/Steer 依赖；Steer 仅经 harness/ 公开头引用"
