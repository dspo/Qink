#!/bin/sh
# 确保 QuickIdea 外部 sidecar（openidea-server）就位：固定版本预构建制品入口。
# 所有流程（本地开发 / CI / 发版）统一消费 third_party/openidea-server/PREBUILT
# 声明的固定版本预构建制品，不提供 cargo/源码构建路径：
#   - 本地已有 <os>-<arch>/openidea-server 且 CHECKSUMS 的二进制 sha256 与
#     .licenses-pin 的许可 pin 都通过 → 直接复用，不下载；
#   - 本地缺失、版本 pin 过期或 checksum 错误 → 重新下载预构建压缩包 → 校验压缩包
#     sha256 + 解压后二进制与 CHECKSUMS 的 sha256 → 按 OPENIDEA_COMMIT 从上游 raw
#     拉取许可文本（LICENSE/LICENSE-APACHE/NOTICE/THIRD_PARTY_LICENSES.md 存在者）。
# 落盘先写 .tmp 再原子替换，失败清理临时文件，不污染/破坏已有缓存。
# 通过后 <os>-<arch>/ 即完整分发目录：openidea-server + licenses/ + .licenses-pin
#           （许可来源 pin 与文件清单，缓存复用完整性判据）；这些标记不进包。
#           script/bundle-mac 把它整体打入 Steer.app/Contents/Resources/quickidea/。
# 用法：./script/quickidea/build-sidecar.sh [--force] [--skip-if-present] [--print-dist-dir]
#       （参数可任意组合；--force 跳过缓存重新下载；--print-dist-dir 只打印本机分发
#         目录绝对路径后退出，不构建、不联网，供打包管线取位）
# 环境：OPENIDEA_REPO_URL、OPENIDEA_RAW_URL、OPENIDEA_COMMIT（仅许可文本来源 pin）。
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
force=0
print_dist_dir=0
for arg in "$@"; do
    case "$arg" in
        --force) force=1 ;;
        --skip-if-present) ;;
        --print-dist-dir) print_dist_dir=1 ;;
        -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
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

# sha256 取哈希：coreutils 的 sha256sum 优先（Linux 发行版自带），回落 Perl 的
# shasum -a 256（macOS 自带）。Fedora 把 shasum 拆进 perl-Digest-SHA 子包，最小
# 安装上不存在；与 script/ghostty-vt-build.sh 的 sha256_file 同款。
sha256_file() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | awk '{print $1}'
    else
        shasum -a 256 "$1" | awk '{print $1}'
    fi
}

if [ "$print_dist_dir" = 1 ]; then
    printf '%s\n' "$out_dir"
    exit 0
fi

# 取哈希工具二选一都没有时当场点名：否则失败会以「校验和不匹配、实际为空」的面目出现
if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
    echo "error: 找不到 sha256sum / shasum（校验 sidecar 制品的 sha256 需要）" >&2
    exit 1
fi

if [ ! -f "$prebuilt_file" ]; then
    echo "error: 缺少固定版本预构建元数据：$prebuilt_file" >&2
    exit 1
fi
prebuilt_url=$(sed -n "s/^${platform}_url=//p" "$prebuilt_file" | head -n 1)
prebuilt_sha256=$(sed -n "s/^${platform}_sha256=//p" "$prebuilt_file" | head -n 1)
if [ -z "$prebuilt_url" ] || [ -z "$prebuilt_sha256" ]; then
    echo "error: PREBUILT 缺少 ${platform} 的 url/sha256：$prebuilt_file" >&2
    exit 1
fi

# 落盘一律先写 .tmp.<pid> 再原子替换；任何退出路径都清理临时文件（缓存命中的提前
# 退出同样走到 trap，此时临时文件并不存在，清理是空操作）。
tmp="$dest.tmp.$$"
prebuilt_archive="$out_dir/.prebuilt.tmp.$$.gz"
license_tmp="$license_dir.tmp.$$"
licenses_marker_tmp="$licenses_marker.tmp.$$"
cleanup() {
    rm -f "$tmp" "$prebuilt_archive" "$licenses_marker_tmp"
    rm -rf "$license_tmp"
}
trap cleanup EXIT HUP INT TERM

verify_checksum() {
    [ -f "$dest" ] || return 1
    if [ ! -f "$checksums" ]; then
        echo "error: 缺少 CHECKSUMS：$checksums" >&2
        return 1
    fi
    expected=$(awk -v rel="$rel" '$2 == rel { print $1 }' "$checksums")
    actual=$(sha256_file "$dest")
    if [ -z "$expected" ]; then
        echo "error: CHECKSUMS 中没有 $rel 条目" >&2
        return 1
    fi
    if [ "$expected" != "$actual" ]; then
        echo "error: 已有 sidecar 缓存校验失败：$dest" >&2
        echo "  期望 $expected" >&2
        echo "  实际 $actual" >&2
        return 1
    fi
    return 0
}

# 许可目录完整性：有 .licenses-pin 标记时，标记 pin 与当前 pin 一致且登记的每个文件
# 都在场（不需要网络）。无标记的旧分发目录按最严口径：三份已知许可文本齐全才算完整。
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

if [ -x "$dest" ] && [ "$force" != "1" ]; then
    if verify_checksum >/dev/null 2>&1 && licenses_complete; then
        echo "sidecar: 已存在分发缓存制品，CHECKSUMS 与许可 pin 校验通过，直接复用：$dest"
        exit 0
    fi
    echo "sidecar: 本地缓存缺失/版本或 checksum 不匹配，重新下载固定版本预构建制品：$dest"
fi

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
rm -f "$prebuilt_archive"
if ! curl -fsSL --retry 5 --retry-delay 2 --retry-all-errors --connect-timeout 20 \
    --speed-limit 1024 --speed-time 30 --max-time 300 \
    -o "$prebuilt_archive" "$prebuilt_url"; then
    echo "error: 预构建 sidecar 下载失败：$prebuilt_url" >&2
    exit 1
fi
archive_actual=$(sha256_file "$prebuilt_archive")
if [ "$archive_actual" != "$prebuilt_sha256" ]; then
    echo "error: 预构建 sidecar 压缩包 sha256 校验失败" >&2
    echo "  期望 $prebuilt_sha256" >&2
    echo "  实际 $archive_actual" >&2
    exit 1
fi
gzip -dc "$prebuilt_archive" > "$tmp"
chmod +x "$tmp"
expected=$(awk -v rel="$rel" '$2 == rel { print $1 }' "$checksums" 2>/dev/null || true)
actual=$(sha256_file "$tmp")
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
    code=$(curl -sSL --retry 2 --retry-delay 1 --connect-timeout 10 --max-time 30 \
        -o "$license_tmp/$license" -w '%{http_code}' \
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
