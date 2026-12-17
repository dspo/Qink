#!/bin/sh
# 本地提交门禁（由 script/install-hooks.sh 安装到 .git/hooks/pre-commit 与
# pre-merge-commit）。只对本次暂存改动运行相关门禁，按规约
# docs/cpp-qml-engineering-spec.md §4 阻断：
#   - 边界守卫（fast）
#   - C++ 变更：clang-format + clang-tidy（script/lint-cpp.sh，需要 build/）
#   - QML/JS/CMake 变更：QML/JS 卫生守卫 + qmllint（script/lint.sh，需要 build/）
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

STAGED=$(git diff --cached --name-only --diff-filter=ACMR)
if [ -z "$STAGED" ]; then
    exit 0
fi

TMP=$(mktemp)
trap 'rm -f "$TMP"' EXIT
printf '%s\n' "$STAGED" > "$TMP"
git diff --cached --check

has_cpp=0
has_qml=0
while IFS= read -r f; do
    case "$f" in
        *.cpp|*.cc|*.cxx|*.h|*.hpp|*.mm) has_cpp=1 ;;
        *.qml|*.js|CMakeLists.txt|*/CMakeLists.txt) has_qml=1 ;;
    esac
done < "$TMP"

if [ "$has_cpp" -eq 1 ] || [ "$has_qml" -eq 1 ]; then
    sh script/check-thinking-boundary.sh
    python3 script/check-cpp-boundaries.py
    sh script/check-host-boundary.sh
fi

if [ "$has_cpp" -eq 1 ]; then
    set --
    while IFS= read -r f; do
        case "$f" in
            *.cpp|*.cc|*.cxx|*.h|*.hpp|*.mm) set -- "$@" "$f" ;;
        esac
    done < "$TMP"
    sh script/lint-cpp.sh "$@"
fi

if [ "$has_qml" -eq 1 ]; then
    python3 script/check-qml-js-hygiene.py --staged
    if [ ! -f build/Steer/qmldir ] && [ ! -f build/Steer-qml/qmldir ]; then
        echo "pre-commit: 缺 build/Steer/qmldir；QML 门禁需先 cmake --build build" >&2
        exit 1
    fi
    sh script/lint.sh
fi
