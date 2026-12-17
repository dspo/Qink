#!/bin/sh
# C++ 规约门禁（docs/cpp-qml-engineering-spec.md §1.5）：
# 对变更的 C++ 文件跑 clang-format 校验 + clang-tidy（需 build/compile_commands.json）。
# 用法：
#   script/lint-cpp.sh [--fix] [文件...]
# 无文件参数时取 main...HEAD 的改动（含工作区/暂存区相对 HEAD 的改动）。
# 工具路径：默认从 PATH 找 clang-format / clang-tidy；可用环境变量
#   CLANG_FORMAT / CLANG_TIDY 覆写（例如 Homebrew 的 llvm@22 未链接到 PATH）。
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

FIX=0
if [ "${1-}" = "--fix" ]; then
    FIX=1
    shift
fi

TMPFILE=$(mktemp)
trap 'rm -f "$TMPFILE"' EXIT
FILES=""
if [ "$#" -gt 0 ]; then
    FILES=$(printf '%s\n' "$@")
else
    BASE=main
    if ! git rev-parse --verify --quiet "$BASE" >/dev/null 2>&1; then
        BASE=HEAD
    fi
    {
        git diff --name-only --diff-filter=ACMR "$BASE"...HEAD -- 2>/dev/null || true
        git diff --name-only --diff-filter=ACMR HEAD -- 2>/dev/null || true
        git ls-files --others --exclude-standard -- 2>/dev/null || true
    } | sort -u | while IFS= read -r f; do
        [ -f "$f" ] || continue
        case "$f" in
            *.cpp|*.cc|*.cxx|*.h|*.hpp|*.mm) ;;
            *) continue ;;
        esac
        case "$f" in
            third_party/*|libs/quickmirror/*|build/*|build-*/*|node_modules/*|*/node_modules/*) continue ;;
        esac
        printf '%s\n' "$f"
    done > "$TMPFILE"
    FILES=$(cat "$TMPFILE")
fi

if [ -z "$FILES" ]; then
    echo "lint-cpp: 无 C++ 变更文件"
    exit 0
fi

CLANG_FORMAT=${CLANG_FORMAT:-clang-format}
CLANG_TIDY=${CLANG_TIDY:-clang-tidy}
if ! command -v "$CLANG_FORMAT" >/dev/null 2>&1; then
    if command -v xcrun >/dev/null 2>&1 && xcrun --find clang-format >/dev/null 2>&1; then
        CLANG_FORMAT="xcrun clang-format"
    else
        echo "lint-cpp: 找不到 clang-format（brew install clang-format 或设 CLANG_FORMAT）" >&2
        exit 2
    fi
fi
if ! command -v "$CLANG_TIDY" >/dev/null 2>&1; then
    echo "lint-cpp: 找不到 clang-tidy（brew install llvm 并设 CLANG_TIDY，或加入 PATH）" >&2
    exit 2
fi

RC=0
echo "lint-cpp: clang-format"
if [ "$FIX" -eq 1 ]; then
    # shellcheck disable=SC2086
    $CLANG_FORMAT -i -style=file:"$ROOT/.clang-format" $FILES
else
    for f in $FILES; do
        $CLANG_FORMAT --dry-run --Werror -style=file:"$ROOT/.clang-format" "$f" || RC=1
    done
fi
[ "$RC" -eq 0 ] || exit "$RC"

if [ ! -f "$ROOT/build/compile_commands.json" ]; then
    echo "lint-cpp: 缺 build/compile_commands.json，先 cmake --preset macos && cmake --build build" >&2
    exit 2
fi

echo "lint-cpp: clang-tidy"
if [ "$(uname -s)" = "Darwin" ] && SDK=$(xcrun --show-sdk-path 2>/dev/null); then
    for f in $FILES; do
        $CLANG_TIDY -p "$ROOT/build" --config-file="$ROOT/.clang-tidy" \
            --warnings-as-errors='*' \
            --extra-arg=-isysroot --extra-arg="$SDK" \
            --quiet "$f" || RC=1
    done
else
    for f in $FILES; do
        $CLANG_TIDY -p "$ROOT/build" --config-file="$ROOT/.clang-tidy" \
            --warnings-as-errors='*' \
            --quiet "$f" || RC=1
    done
fi
exit "$RC"
