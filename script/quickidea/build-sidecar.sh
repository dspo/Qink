#!/bin/sh
# 确保 QuickIdea 外部 sidecar（openidea-server）可用：固定版本预构建制品 / 源码构建入口。
# 所有默认流程（本地开发 / CI / 发版）都消费 third_party/openidea-server/PREBUILT
# 声明的固定版本预构建制品，不跑 cargo：
#   - 本地已有 <os>-<arch>/openidea-server 且 CHECKSUMS 与许可 pin 校验通过 → 直接复用，不下载；
#   - 本地缺失、版本 pin 过期或 checksum 错误 → 重新下载预构建压缩包 → 校验压缩包 sha256
#     + 解压后二进制与 CHECKSUMS 的 sha256 → 按 OPENIDEA_COMMIT 拉取上游许可文本。
# 仅显式 --from-source（维护者离线/升级重建）才按源码 pin 走完整 cargo 构建；--force 强制
# 重新下载（无 PREBUILT 元数据时退回源码构建）；源码构建产物校验源码 pin（git HEAD ==
# OPENIDEA_COMMIT 且 Cargo.lock 干净存在），不与 CHECKSUMS 逐字节比对。落盘先写 .tmp
# 再原子替换，失败清理临时文件。
# 构建/校验通过后 <os>-<arch>/ 即完整分发目录：openidea-server + licenses/（上游
#           Apache-2.0 的 LICENSE/NOTICE 等存在者）+ .source-pin（仅本机构建标记）+
#           .licenses-pin（许可来源 pin 与文件清单）。两个标记都不进包；缓存命中
#           时许可不完整就按同一源码 pin 补齐（校验 HEAD，源码不在才联网取）。
#           script/bundle-mac 把它整体打入 Steer.app/Contents/Resources/quickidea/。
# 用法：./script/quickidea/build-sidecar.sh [--force] [--from-source] [--prebuilt] [--skip-if-present] [--print-dist-dir]
#       （参数可任意组合；--print-dist-dir 只打印本机分发目录绝对路径后退出，不构建
#         不联网，供打包管线取位）
# 环境：OPENIDEA_SOURCE_DIR（显式源码检出；未设置时按固定 commit 浅克隆/更新到
#       third_party/openidea-server/.source，并以 .source/.pin 跟踪 repo+commit）、
#       CARGO_TARGET_DIR（默认 third_party/openidea-server/.target）、
#       OPENIDEA_REPO_URL、OPENIDEA_RAW_URL、OPENIDEA_COMMIT。
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
force=0
if [ -n "${STEER_QUICKIDEA_FORCE_BUILD:-}" ] && [ "$STEER_QUICKIDEA_FORCE_BUILD" != "0" ]; then
    force=1
fi
print_dist_dir=0
from_source=0
want_prebuilt=0
for arg in "$@"; do
    case "$arg" in
        --force) force=1 ;;
        --from-source) force=1; from_source=1 ;;
        --prebuilt) want_prebuilt=1 ;;
        --skip-if-present) ;;
        --print-dist-dir) print_dist_dir=1 ;;
        -h|--help) sed -n '2,24p' "$0"; exit 0 ;;
        *) echo "error: 未知参数 $arg" >&2; exit 2 ;;
    esac
done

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
license_dir="$out_dir/licenses"
licenses_marker="$out_dir/.licenses-pin"
checksums="$root/third_party/openidea-server/CHECKSUMS"
prebuilt_file="$root/third_party/openidea-server/PREBUILT"
rel="$platform/openidea-server"
openidea_repo=${OPENIDEA_REPO_URL:-https://github.com/l0ng-ai/openidea.git}
openidea_commit=${OPENIDEA_COMMIT:-521e991cbaa7539e617fc8765d4eb698074d2d43}
expected_source_pin=$(printf '%s\n%s' "$openidea_repo" "$openidea_commit")

if [ "$print_dist_dir" = 1 ]; then
    printf '%s\n' "$out_dir"
    exit 0
fi

prebuilt_url=""
prebuilt_sha256=""
if [ -f "$prebuilt_file" ]; then
    prebuilt_url=$(sed -n "s/^${platform}_url=//p" "$prebuilt_file" | head -n 1)
    prebuilt_sha256=$(sed -n "s/^${platform}_sha256=//p" "$prebuilt_file" | head -n 1)
fi
use_prebuilt=0
if [ "$from_source" != 1 ]; then
    if [ -n "$prebuilt_url" ] && [ -n "$prebuilt_sha256" ]; then
        use_prebuilt=1
    elif [ "$want_prebuilt" = 1 ]; then
        echo "error: PREBUILT 缺少 ${platform} 的 url/sha256：$prebuilt_file" >&2
        exit 1
    fi
fi

# 落盘一律先写 .tmp.<pid> 再原子替换；任何退出路径都清理临时文件（缓存命中的提前
# 退出同样走到 trap，此时临时文件并不存在，清理是空操作）。
tmp="$dest.tmp.$$"
prebuilt_archive="$out_dir/.prebuilt.tmp.$$.gz"
marker_tmp="$source_marker.tmp.$$"
license_tmp="$license_dir.tmp.$$"
licenses_marker_tmp="$licenses_marker.tmp.$$"
cleanup() {
    rm -f "$tmp" "$prebuilt_archive" "$marker_tmp" "$licenses_marker_tmp"
    rm -rf "$license_tmp"
}
trap cleanup EXIT HUP INT TERM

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

# 源码检出就位（结果写入 openidea）：只认 OPENIDEA_SOURCE_DIR 显式检出，否则按
# repo+commit pin 浅克隆/更新到 ignored .source（.source/.pin 跟踪 pin，变化自动重取）。
prepare_source() {
    if [ -n "${OPENIDEA_SOURCE_DIR:-}" ]; then
        openidea=$OPENIDEA_SOURCE_DIR
        return 0
    fi
    cache="$root/third_party/openidea-server/.source"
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
    if [ "$current_pin" != "$expected_source_pin" ] || [ ! -d "$cache/crates/ide-host" ]; then
        echo "sidecar: 准备 OpenIDEA 源码 pin（${openidea_commit}）到 $cache"
        git -C "$cache" fetch -q --depth 1 origin "$openidea_commit"
        git -C "$cache" checkout -q -f --detach FETCH_HEAD
        printf '%s\n%s\n' "$openidea_repo" "$openidea_commit" > "$cache/.pin.tmp"
        mv -f "$cache/.pin.tmp" "$cache/.pin"
    fi
    openidea=$cache
}

# 源码 pin 校验（构建与许可补齐共用）：HEAD 必须等于 OPENIDEA_COMMIT。许可文本必须
# 出自与二进制同一 pin 的源码——错 pin 的显式检出不得静默混入分发目录。
require_pinned_source() {
    source_head=$(git -C "$openidea" rev-parse HEAD 2>/dev/null || true)
    if [ "$source_head" != "$openidea_commit" ]; then
        echo "error: OpenIDEA 源码 commit 与 pin 不一致：期望 ${openidea_commit}，实际 ${source_head:-<非 git 仓库>}" >&2
        exit 1
    fi
}

# 上游许可文本是分发单元的一部分（Apache-2.0 §4）：源码树缺 LICENSE/LICENSE-APACHE 即拒
require_license_source() {
    if [ ! -f "$openidea/LICENSE" ] && [ ! -f "$openidea/LICENSE-APACHE" ]; then
        echo "error: 上游许可文本缺失：${openidea} 下需有 LICENSE 或 LICENSE-APACHE" >&2
        exit 1
    fi
}

# 许可文本随二进制落盘：LICENSE/LICENSE-APACHE/NOTICE/THIRD_PARTY_LICENSES.md 存在者
# 复制为 licenses/（文件清单与 package-sidecar.sh 一致）；先写临时目录再整体替换。
# .licenses-pin 登记「repo + commit + 实际落盘的许可文件清单」——完整性判据的事实源
# （清单里每个文件都必须在场，只丢 NOTICE/THIRD_PARTY_LICENSES.md 也算不完整）。
stage_licenses() {
    require_license_source
    mkdir -p "$out_dir"
    rm -rf "$license_tmp"
    mkdir "$license_tmp"
    printf '%s\n' "$expected_source_pin" > "$licenses_marker_tmp"
    for license in LICENSE LICENSE-APACHE NOTICE THIRD_PARTY_LICENSES.md; do
        if [ -f "$openidea/$license" ]; then
            cp "$openidea/$license" "$license_tmp/$license"
            printf '%s\n' "$license" >> "$licenses_marker_tmp"
        fi
    done
    rm -rf "$license_dir"
    mv "$license_tmp" "$license_dir"
    mv -f "$licenses_marker_tmp" "$licenses_marker"
}

# 许可目录完整性：有 .licenses-pin 标记时，标记 pin 与当前 pin 一致且登记的每个文件
# 都在场（不需要源码）。无标记的旧分发目录（旧脚本或 package-sidecar.sh 产出）没有
# 清单可查，按最严口径：三份已知许可文本齐全才算完整，否则按当前 pin 重新补齐。
licenses_complete() {
    if [ -f "$licenses_marker" ]; then
        [ "$(head -n 2 "$licenses_marker")" = "$expected_source_pin" ] || return 1
        for license in $(tail -n +3 "$licenses_marker"); do
            [ -f "$license_dir/$license" ] || return 1
        done
        return 0
    fi
    [ -f "$license_dir/LICENSE" ] || [ -f "$license_dir/LICENSE-APACHE" ] || return 1
    [ -f "$license_dir/NOTICE" ] && [ -f "$license_dir/THIRD_PARTY_LICENSES.md" ]
}

# 缓存命中路径的许可补齐：旧脚本产出的缓存（或他机拷来的分发制品）可能没有
# licenses/，或只落了一部分——分发单元必须完整，缺了按同一源码 pin 取得并补齐，
# 补不了（源码不在、错 pin、缺许可文本）则明确失败：不带许可文本的二进制不可分发。
# 许可齐全则不碰源码、不联网。
stage_licenses_if_missing() {
    if licenses_complete; then
        return 0
    fi
    echo "sidecar: 缓存制品的许可目录不完整，按源码 pin 补齐上游许可文本"
    prepare_source
    if [ ! -d "$openidea" ]; then
        echo "error: OpenIDEA 源码不存在：${openidea}（检查 OPENIDEA_SOURCE_DIR；未设置时按 pin 浅克隆到 .source）" >&2
        exit 1
    fi
    require_pinned_source
    # 无 .source-pin 的分发缓存（CHECKSUMS 裁决）不携带构建 commit，而许可只能按当前
    # pin 取：OPENIDEA_COMMIT 被显式覆盖时二者可能错配，CHECKSUMS 无 commit 映射可查，
    # 无法在此裁决——点名警告并给出许可的实际来源 commit。
    if [ ! -f "$source_marker" ]; then
        echo "sidecar: 警告：分发缓存制品的构建 commit 未知（无 .source-pin），许可按当前 pin 补齐，二者可能错配；请确认 CHECKSUMS 的制品出自 commit ${openidea_commit}"
    fi
    stage_licenses
    echo "sidecar: 许可文本来源：commit ${openidea_commit}（${openidea}）"
}

# 预构建制品：下载固定版本压缩包 → 双校验 sha256 → 从 pinned commit 拉取许可文本。
install_prebuilt() {
    if ! command -v curl >/dev/null 2>&1; then
        echo "error: 找不到 curl（下载固定版本预构建 sidecar 需要）" >&2
        exit 1
    fi
    if ! command -v gzip >/dev/null 2>&1; then
        echo "error: 找不到 gzip（解压固定版本预构建 sidecar 需要）" >&2
        exit 1
    fi
    mkdir -p "$out_dir"
    echo "sidecar: 下载固定版本预构建制品（OpenIDEA commit ${openidea_commit}）：$prebuilt_url"
    if ! curl -fsSL --retry 3 --max-time 180 -o "$prebuilt_archive" "$prebuilt_url"; then
        echo "error: 预构建 sidecar 下载失败：$prebuilt_url" >&2
        exit 1
    fi
    archive_actual=$(shasum -a 256 "$prebuilt_archive" | awk '{ print $1 }')
    if [ "$archive_actual" != "$prebuilt_sha256" ]; then
        echo "error: 预构建 sidecar 压缩包 sha256 校验失败" >&2
        echo "  期望 $prebuilt_sha256" >&2
        echo "  实际 $archive_actual" >&2
        exit 1
    fi
    gzip -dc "$prebuilt_archive" > "$tmp"
    chmod +x "$tmp"
    expected=$(awk -v rel="$rel" '$2 == rel { print $1 }' "$checksums" 2>/dev/null || true)
    actual=$(shasum -a 256 "$tmp" | awk '{ print $1 }')
    if [ -z "$expected" ] || [ "$expected" != "$actual" ]; then
        echo "error: 预构建 sidecar 二进制与 CHECKSUMS 不一致（$rel）" >&2
        echo "  期望 ${expected:-<无条目>}" >&2
        echo "  实际 $actual" >&2
        exit 1
    fi

    raw_base=${OPENIDEA_RAW_URL:-https://raw.githubusercontent.com/l0ng-ai/openidea}/${openidea_commit}
    rm -rf "$license_tmp"
    mkdir -p "$license_tmp"
    printf '%s\n' "$expected_source_pin" > "$licenses_marker_tmp"
    for license in LICENSE LICENSE-APACHE NOTICE THIRD_PARTY_LICENSES.md; do
        code=$(curl -sSL --retry 3 --max-time 30 -o "$license_tmp/$license" -w '%{http_code}' \
            "$raw_base/$license" 2>/dev/null || true)
        if [ "$code" = "200" ]; then
            printf '%s\n' "$license" >> "$licenses_marker_tmp"
        elif [ "$code" = "404" ]; then
            rm -f "$license_tmp/$license"
        elif [ "$code" = "000" ] && [ -s "$license_tmp/$license" ]; then
            # file:// 本地源（脚本夹具）无 HTTP 状态码，非空文件视为就位
            printf '%s\n' "$license" >> "$licenses_marker_tmp"
        elif [ "$code" = "000" ]; then
            case "$raw_base" in
                file://*) rm -f "$license_tmp/$license" ;; # 本地源没有该许可文件
                *) echo "error: 拉取上游许可文本失败：$raw_base/$license（无响应）" >&2; exit 1 ;;
            esac
        else
            echo "error: 拉取上游许可文本失败：$raw_base/$license（HTTP ${code:-?}）" >&2
            exit 1
        fi
    done
    if [ ! -f "$license_tmp/LICENSE" ] && [ ! -f "$license_tmp/LICENSE-APACHE" ]; then
        echo "error: 拉取上游许可文本失败：$raw_base（需有 LICENSE 或 LICENSE-APACHE）" >&2
        exit 1
    fi

    rm -f "$source_marker"
    rm -rf "$license_dir"
    mv "$license_tmp" "$license_dir"
    mv -f "$licenses_marker_tmp" "$licenses_marker"
    mv -f "$tmp" "$dest"
    rm -f "$prebuilt_archive"
    echo "sidecar: 固定版本预构建制品就位（压缩包 + 二进制 sha256 校验通过，许可来源 commit ${openidea_commit}）：$dest"
}

if [ -x "$dest" ] && [ "$force" != "1" ]; then
    if [ -f "$source_marker" ]; then
        if [ "$(cat "$source_marker")" = "$expected_source_pin" ]; then
            echo "sidecar: 已存在本机构建制品（源码 pin 一致），跳过 cargo 构建：$dest"
            stage_licenses_if_missing
            exit 0
        fi
        echo "sidecar: 本机构建制品源码 pin 已变化，重新构建：$dest"
    else
        if verify_checksum >/dev/null 2>&1 && licenses_complete; then
            echo "sidecar: 已存在分发缓存制品，CHECKSUMS 与许可 pin 校验通过，直接复用：$dest"
            exit 0
        fi
        if [ "$use_prebuilt" = 1 ]; then
            echo "sidecar: 本地缓存缺失/版本或 checksum 不匹配，重新下载固定版本预构建制品：$dest"
        else
            verify_checksum
            echo "sidecar: 已存在分发缓存制品，CHECKSUMS 校验通过，跳过 cargo 构建：$dest"
            stage_licenses_if_missing
            exit 0
        fi
    fi
fi

if [ "$use_prebuilt" = 1 ]; then
    install_prebuilt
    exit 0
fi

prepare_source
if [ ! -d "$openidea/crates/ide-host" ]; then
    echo "error: OpenIDEA 源码不存在：${openidea}（设置 OPENIDEA_SOURCE_DIR）" >&2
    exit 1
fi
if [ ! -f "$openidea/Cargo.lock" ]; then
    echo "error: OpenIDEA 源码缺少 Cargo.lock：$openidea" >&2
    exit 1
fi
# 许可与 pin 一并在构建前校验：缺了不白跑 cargo
require_license_source
require_pinned_source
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
cp "$built" "$tmp"
chmod +x "$tmp"
if [ ! -x "$tmp" ] || [ ! -s "$tmp" ]; then
    echo "error: sidecar 临时制品不可执行或为空：$tmp" >&2
    exit 1
fi
printf '%s' "$expected_source_pin" > "$marker_tmp"
mv -f "$tmp" "$dest"
mv -f "$marker_tmp" "$source_marker"
stage_licenses
trap - EXIT HUP INT TERM
echo "sidecar: 新构建产物不比对 CHECKSUMS（源码 pin 已校验并写入 .source-pin）；$dest"
