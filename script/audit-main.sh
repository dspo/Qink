#!/bin/sh
# main 递进审计：对一段提交区间重跑全部规约门禁（用于其他 agent 合并后
# 复核，不修改源码）。默认区间：origin/main 到 HEAD（无 origin/main 时
# HEAD~1..HEAD），亦可显式传 <base-ref>。
# 用法：script/audit-main.sh [base-ref]
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
if [ "$#" -ge 1 ]; then
    BASE=$1
elif git rev-parse --verify --quiet origin/main >/dev/null 2>&1; then
    BASE=origin/main
else
    BASE=HEAD~1
fi
if ! git rev-parse --verify --quiet "$BASE^{commit}" >/dev/null 2>&1; then
    BASE=HEAD
fi
echo "audit-main: $BASE..HEAD"
sh script/check-thinking-boundary.sh
python3 script/check-cpp-boundaries.py
sh script/check-host-boundary.sh
LINT_CPP_BASE="$BASE" python3 script/check-qml-js-hygiene.py --base "$BASE"
LINT_CPP_BASE="$BASE" sh script/lint-cpp.sh
