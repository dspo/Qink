#!/usr/bin/env bash
# 构建 OpenIDEA 集成的两个产物（上游源码零修改）：
#   1. 前端：glue 拷入 checkout 的 steer-glue/（未跟踪），vite overlay 注入
#      QWebChannel transport shim，产出 dist/（CMake 打进 qrc）；
#   2. 后端：cargo 原样构建上游 openidea-server --stdio sidecar。
# pnpm 版本跟上游 CI（pnpm 11，.github/workflows/release-build.yml）；用 npm exec
# 取，不动全局环境。OPENIDEA_SRC 可覆盖 checkout 位置。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="${OPENIDEA_SRC:-$ROOT/build/openidea-src}"
PNPM=(npm exec --yes --package=pnpm@11 -- pnpm)

if [ ! -d "$SRC/.git" ]; then
    "$ROOT/script/fetch-openidea.sh"
fi

# glue 注入：源码真相在本仓库 openidea/glue/，拷入 checkout 供 vite 相对解析
mkdir -p "$SRC/steer-glue"
cp "$ROOT/openidea/glue/"*.ts "$SRC/steer-glue/"
EXCLUDE="$SRC/.git/info/exclude"
grep -qxF 'steer-glue/' "$EXCLUDE" 2>/dev/null || echo 'steer-glue/' >> "$EXCLUDE"

cd "$SRC"
if [ ! -d node_modules ]; then
    "${PNPM[@]}" install --frozen-lockfile
fi
"${PNPM[@]}" exec vite build --config steer-glue/vite.config.ts

# 本机清理进程按目录名匹配 target/node_modules 误删（含上游源码目录）：
# cargo 输出改不匹配的名字；上游 src/target 目录由 fetch 脚本加 uchg 保护
CARGO_TARGET_DIR="$SRC/.cargo-out" cargo build --release -p ide-host --bin openidea-server

echo "OpenIDEA 产物就绪：$SRC/dist + $SRC/target/release/openidea-server"