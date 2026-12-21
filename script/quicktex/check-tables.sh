#!/bin/sh
# QuickTeX 数据表漂移守卫：再生成 tables/*_table.cpp 到临时目录，与入库结果
# 逐字节比对，有漂移即退出非零（表被手改或上游版本变动时会触发）。
# 用法：sh script/quicktex/check-tables.sh（可在任意 cwd 运行）
set -e
ROOT=$(cd "$(dirname "$0")/../.." && pwd)

TMPDIR_QT=$(mktemp -d /tmp/quicktex-tables.XXXXXX)
trap 'rm -rf "$TMPDIR_QT"' EXIT

bun "$ROOT/script/quicktex/gen-tables.ts" "$TMPDIR_QT" >/dev/null

status=0
# 以生成器的产物清单为准逐个比对：新增表自动纳入，无需改这里
for generated in "$TMPDIR_QT"/*_table.cpp; do
    name=$(basename "$generated")
    if diff -u "$ROOT/src/backend/quicktex/tables/$name" "$generated"; then
        echo "check-tables: $name 一致"
    else
        echo "check-tables: $name 有漂移（重建：bun script/quicktex/gen-tables.ts）" >&2
        status=1
    fi
done
exit $status
