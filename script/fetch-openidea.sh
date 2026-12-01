#!/usr/bin/env bash
# 按 openidea/OPENIDEA_TAG 指定的 git tag 拉取上游 OpenIDEA 源码到构建目录。
# 不 fork、不 vendor：checkout 是纯构建产物（build/ 已 gitignore），胶水在本仓库。
# OPENIDEA_SRC 可覆盖 checkout 位置（默认 build/openidea-src）。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="${OPENIDEA_SRC:-$ROOT/build/openidea-src}"
TAG="$(tr -d '[:space:]' < "$ROOT/openidea/OPENIDEA_TAG")"
REPO="https://github.com/l0ng-ai/openidea.git"

if [ -d "$SRC/.git" ]; then
    git -C "$SRC" fetch --depth 1 origin "refs/tags/$TAG:refs/tags/$TAG"
    git -C "$SRC" -c advice.detachedHead=false checkout --detach "$TAG"
else
    git clone --depth 1 --branch "$TAG" "$REPO" "$SRC"
fi

# 本机清理进程会误删名为 target 的目录（含上游源码 crates/ide-ssh/src/target）：
# 加用户不可变旗标保护（ reversible：chflags nouchg <dir> ）
chflags uchg "$SRC/crates/ide-ssh/src/target" 2>/dev/null || true
echo "OpenIDEA 源码就绪：$SRC @ $(git -C "$SRC" describe --tags)"