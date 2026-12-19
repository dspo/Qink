#!/bin/sh
# 确保 QuickIdea 外部 sidecar（openidea-server）可用：显式构建/缓存校验入口。
# 本地开发：third_party/openidea-server/<os>-<arch>/openidea-server 已存在时校验
#           CHECKSUMS 后跳过 cargo（避免重复耗时/磁盘成本）；--force 或 CI 环境
#           变量非空时走完整 cargo 构建（需本机 rustup/cargo）。
# 新构建产物校验源码 pin（git HEAD == OPENIDEA_COMMIT 且 Cargo.lock 干净存在），
# 不与 CHECKSUMS 逐字节比对（不同机器/工具链路径会改变哈希）；CHECKSUMS 仅用于
# 已有制品跳过构建与分发包校验。构建输出先写 .tmp 再原子替换，失败清理临时文件。
# 用法：./script/quickidea/build-sidecar.sh [--force] [--skip-if-present]
# 环境：OPENIDEA_SOURCE_DIR（显式源码检出；未设置时按固定 commit 浅克隆/更新到
#       third_party/openidea-server/.source，并以 .source/.pin 跟踪 repo+commit）、
#       CARGO_TARGET_DIR（默认 third_party/openidea-server/.target）、
#       OPENIDEA_REPO_URL、OPENIDEA_COMMIT。
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
force=${STEER_QUICKIDEA_FORCE_BUILD:-0}
if [ -n "${CI:-}" ] && [ "${CI}" != "false" ] && [ "${CI}" != "0" ]; then
    force=1
fi
case "${1:-}" in
    --force) force=1 ;;
    --skip-if-present) ;;
    -h|--help) sed -n '2,15p' "$0"; exit 0 ;;
    "") ;;
    *) echo "error: 未知参数 $1" >&2; exit 2 ;;
esac

os=$(uname -s | tr '[:upper:]' '[:lower:]')
case "$os" in
    darwin) os=macos ;;
    linux) os=linux ;;
    *) echo "error: 不支持的操作系统：${os}（QuickIdea sidecar 验收仅 macOS arm64）" >&2; exit 1 ;;
esac
arch=$(uname -m)
case "$arch" in
    arm64|aarch64) arch=arm64 ;;
    x86_64|amd64) arch=x64 ;;
    *) echo "error: 不支持的架构：$arch" >&2; exit 1 ;;
esac

platform="$os-$arch"
out_dir="$root/third_party/openidea-server/$platform"
dest="$out_dir/openidea-server"
source_marker="$out_dir/.source-pin"
checksums="$root/third_party/openidea-server/CHECKSUMS"
rel="$platform/openidea-server"
openidea_repo=${OPENIDEA_REPO_URL:-https://github.com/l0ng-ai/openidea.git}
openidea_commit=${OPENIDEA_COMMIT:-2760c91bde913257e0853d7f906bca9aa05bcc59}
expected_source_pin=$(printf '%s\n%s' "$openidea_repo" "$openidea_commit")

verify_checksum() {
    [ -f "$dest" ] || return 0
    if [ ! -f "$checksums" ]; then
        echo "error: 缺少 CHECKSUMS：$checksums" >&2
        return 1
    fi
    expected=$(awk -v rel="$rel" '$2 == rel { print $1 }' "$checksums")
    actual=$(shasum -a 256 "$dest" | awk '{ print $1 }')
    if [ -z "$expected" ]; then
        echo "error: CHECKSUMS 中没有 $rel 条目" >&2
        return 1
    fi
    if [ "$expected" != "$actual" ]; then
        echo "error: 已有 sidecar 缓存校验失败：$dest" >&2
        echo "  期望 $expected" >&2
        echo "  实际 $actual" >&2
        echo "  如为本地重建的新制品，请运行 --force 重建或核对后用 script/quickidea/package-sidecar.sh --update-checksums <binary> 更新分发 pin" >&2
        return 1
    fi
    return 0
}

if [ -x "$dest" ] && [ "$force" != "1" ]; then
    if [ -f "$source_marker" ]; then
        if [ "$(cat "$source_marker")" = "$expected_source_pin" ]; then
            echo "sidecar: 已存在本机构建制品（源码 pin 一致），跳过 cargo 构建：$dest"
            exit 0
        fi
        echo "sidecar: 本机构建制品源码 pin 已变化，重新构建：$dest"
    else
        verify_checksum
        echo "sidecar: 已存在分发缓存制品，CHECKSUMS 校验通过，跳过 cargo 构建：$dest"
        exit 0
    fi
fi

if [ -n "${OPENIDEA_SOURCE_DIR:-}" ]; then
    openidea="$OPENIDEA_SOURCE_DIR"
else
    cache="$root/third_party/openidea-server/.source"
    pin_expected=$(printf '%s\n%s' "$openidea_repo" "$openidea_commit")
    current_pin=""
    if [ -f "$cache/.pin" ]; then
        current_pin=$(cat "$cache/.pin")
    fi
    if [ ! -d "$cache/.git" ]; then
        rm -rf "$cache"
        mkdir -p "$cache"
        git -C "$cache" init -q
        git -C "$cache" remote add origin "$openidea_repo"
    elif ! git -C "$cache" remote set-url origin "$openidea_repo" 2>/dev/null; then
        git -C "$cache" remote add origin "$openidea_repo"
    fi
    if [ "$current_pin" != "$pin_expected" ] || [ ! -d "$cache/crates/ide-host" ]; then
        echo "sidecar: 准备 OpenIDEA 源码 pin（${openidea_commit}）到 $cache"
        git -C "$cache" fetch -q --depth 1 origin "$openidea_commit"
        git -C "$cache" checkout -q -f --detach FETCH_HEAD
        {
            printf '%s\n%s\n' "$openidea_repo" "$openidea_commit"
        } > "$cache/.pin.tmp"
        mv -f "$cache/.pin.tmp" "$cache/.pin"
    fi
    openidea="$cache"
fi
if [ ! -d "$openidea/crates/ide-host" ]; then
    echo "error: OpenIDEA 源码不存在：${openidea}（设置 OPENIDEA_SOURCE_DIR）" >&2
    exit 1
fi
if [ ! -f "$openidea/Cargo.lock" ]; then
    echo "error: OpenIDEA 源码缺少 Cargo.lock：$openidea" >&2
    exit 1
fi
source_head=$(git -C "$openidea" rev-parse HEAD 2>/dev/null || true)
if [ "$source_head" != "$openidea_commit" ]; then
    echo "error: OpenIDEA 源码 commit 与 pin 不一致：期望 ${openidea_commit}，实际 ${source_head:-<非 git 仓库>}" >&2
    exit 1
fi
if [ -n "$(git -C "$openidea" status --porcelain -- Cargo.lock 2>/dev/null || true)" ]; then
    echo "error: OpenIDEA 源码 Cargo.lock 有本地改动，拒绝按 pin 构建：$openidea/Cargo.lock" >&2
    exit 1
fi
echo "sidecar: 源码 pin 校验通过（commit $openidea_commit + Cargo.lock）"

target_dir=${CARGO_TARGET_DIR:-"$root/third_party/openidea-server/.target"}
if ! command -v cargo >/dev/null 2>&1; then
    echo "error: 找不到 cargo；请安装并钉定 Rust（CI 使用 1.100.1）" >&2
    exit 1
fi
echo "sidecar: cargo build --release --locked -p ide-host --bin openidea-server（${openidea}）"
(cd "$openidea" && CARGO_TARGET_DIR="$target_dir" \
    cargo build --release --locked -p ide-host --bin openidea-server)

built="$target_dir/release/openidea-server"
if [ ! -f "$built" ] || [ ! -s "$built" ]; then
    echo "error: cargo 构建未产出可用的 openidea-server：$built" >&2
    exit 1
fi
mkdir -p "$out_dir"
tmp="$dest.tmp.$$"
marker_tmp="$source_marker.tmp.$$"
cleanup() {
    rm -f "$tmp" "$marker_tmp"
}
trap cleanup EXIT HUP INT TERM
cp "$built" "$tmp"
chmod +x "$tmp"
if [ ! -x "$tmp" ] || [ ! -s "$tmp" ]; then
    echo "error: sidecar 临时制品不可执行或为空：$tmp" >&2
    exit 1
fi
printf '%s' "$expected_source_pin" > "$marker_tmp"
mv -f "$tmp" "$dest"
mv -f "$marker_tmp" "$source_marker"
trap - EXIT HUP INT TERM
echo "sidecar: 新构建产物不比对 CHECKSUMS（源码 pin 已校验并写入 .source-pin）；$dest"
