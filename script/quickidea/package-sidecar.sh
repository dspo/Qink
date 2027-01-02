#!/usr/bin/env bash
# sidecar 跨平台打包/校验（外部依赖，不随仓）：复制二进制并产出完整分发目录
# third_party/openidea-server/<os>-<arch>/（openidea-server + licenses/ 许可文本）、
# 校验/更新 CHECKSUMS；默认校验输入制品与 CHECKSUMS 一致；升级时显式
# --update-checksums 更新 pin。分发时把整个 <os>-<arch>/ 目录内容放入
# Contents/Resources/quickidea/（或自行提供等价的 LICENSE/NOTICE）。
# 许可文本来源：OPENIDEA_SOURCE_DIR，未设置时使用本地 .source（手动打包辅助脚本）。
# 用法：script/quickidea/package-sidecar.sh [--os macos|linux|windows] [--arch arm64|x64]
#        [--dry-run] [--update-checksums] [--verify] [binary]
set -euo pipefail
REPO_ROOT=$(cd "$(dirname "$0")/../.." && pwd)
cd "$REPO_ROOT"
OS=""
ARCH=""
DRY_RUN=0
UPDATE_CHECKSUMS=0
VERIFY_ONLY=0
BIN=""
while [[ $# -gt 0 ]]; do
    case "$1" in
        --os) OS="${2:-}"; shift 2 ;;
        --arch) ARCH="${2:-}"; shift 2 ;;
        --dry-run) DRY_RUN=1; shift ;;
        --update-checksums) UPDATE_CHECKSUMS=1; shift ;;
        --verify) VERIFY_ONLY=1; shift ;;
        -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
        -*) echo "error: 未知参数 $1" >&2; exit 2 ;;
        *) BIN="$1"; shift ;;
    esac
done
if [[ -z "$OS" ]]; then
    OS=$(uname -s | tr '[:upper:]' '[:lower:]')
    case "$OS" in darwin) OS=macos ;; linux) OS=linux ;; *) OS="" ;; esac
fi
if [[ -z "$ARCH" ]]; then
    ARCH=$(uname -m)
    case "$ARCH" in arm64|aarch64) ARCH=arm64 ;; x86_64|amd64) ARCH=x64 ;; *) ARCH="" ;; esac
fi
case "$OS" in macos|linux|windows) ;; *) echo "error: 不支持的目标 OS：$OS" >&2; exit 1 ;; esac
case "$ARCH" in arm64|x64) ;; *) echo "error: 不支持的架构：$ARCH" >&2; exit 1 ;; esac
EXT=""
[[ "$OS" == "windows" ]] && EXT=".exe"
DEST_DIR="$REPO_ROOT/third_party/openidea-server/$OS-$ARCH"
DEST="$DEST_DIR/openidea-server$EXT"
REL="$OS-$ARCH/openidea-server$EXT"
CHECKSUMS="$REPO_ROOT/third_party/openidea-server/CHECKSUMS"

# sha256 取哈希：coreutils 的 sha256sum 优先，回落 shasum -a 256（同 build-sidecar.sh）。
sha256_file() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | awk '{print $1}'
    else
        shasum -a 256 "$1" | awk '{print $1}'
    fi
}

# 取哈希工具二选一都没有时当场点名：否则失败会以「校验和不匹配、实际为空」的面目出现
if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
    echo "error: 找不到 sha256sum / shasum（校验 sidecar 制品的 sha256 需要）" >&2
    exit 1
fi

if [[ "$VERIFY_ONLY" -eq 1 ]]; then
    if [[ ! -f "$DEST" ]]; then
        echo "error: 找不到 sidecar 制品：$DEST" >&2
        exit 1
    fi
    expected=$(awk -v rel="$REL" '$2 == rel { print $1 }' "$CHECKSUMS" 2>/dev/null || true)
    actual=$(sha256_file "$DEST")
    if [[ -z "$expected" || "$expected" != "$actual" ]]; then
        echo "error: sidecar 校验失败：${DEST}（期望 ${expected:-<无条目>}，实际 ${actual}）" >&2
        exit 1
    fi
    echo "verify ok: $REL $actual"
    exit 0
fi

BIN="${BIN:-${OPENIDEA_SERVER_BIN:-$REPO_ROOT/third_party/openidea-server/.target/release/openidea-server}}"
if [[ ! -f "$BIN" ]]; then
    echo "error: 找不到 sidecar 二进制：$BIN" >&2
    exit 1
fi
HASH=$(sha256_file "$BIN")
if [[ "$DRY_RUN" -eq 1 ]]; then
    if [[ "$UPDATE_CHECKSUMS" -eq 0 ]]; then
        expected=$(awk -v rel="$REL" '$2 == rel { print $1 }' "$CHECKSUMS" 2>/dev/null || true)
        if [[ -z "$expected" || "$expected" != "$HASH" ]]; then
            echo "error: $BIN 的 sha256 ($HASH) 与 CHECKSUMS 中的 $REL 不一致（${expected:-无条目}）" >&2
            echo "  升级 sidecar 请显式加 --update-checksums 更新 pin" >&2
            exit 1
        fi
    fi
    echo "dry-run: src=$BIN"
    echo "dry-run: dest=$DEST"
    echo "dry-run: licenses-dir=$DEST_DIR/licenses"
    echo "dry-run: checksum-entry=$REL"
    echo "dry-run: sha256=$HASH"
    exit 0
fi
expected=$(awk -v rel="$REL" '$2 == rel { print $1 }' "$CHECKSUMS" 2>/dev/null || true)
if [[ "$UPDATE_CHECKSUMS" -eq 0 && ( -z "$expected" || "$expected" != "$HASH" ) ]]; then
    echo "error: $BIN 的 sha256 ($HASH) 与 CHECKSUMS 中的 $REL 不一致（${expected:-无条目}）" >&2
    echo "  升级 sidecar 请显式加 --update-checksums 更新 pin" >&2
    exit 1
fi

# 完整分发目录：二进制旁必须携带上游 Apache-2.0 许可文本（§4）。
OPENIDEA_SRC="${OPENIDEA_SOURCE_DIR:-$REPO_ROOT/third_party/openidea-server/.source}"
if [[ ! -d "$OPENIDEA_SRC" ]]; then
    echo "error: 找不到许可文本来源目录：$OPENIDEA_SRC" >&2
    echo "  请设置 OPENIDEA_SOURCE_DIR，或准备本地 .source 许可文本" >&2
    exit 1
fi
if [[ ! -f "$OPENIDEA_SRC/LICENSE" && ! -f "$OPENIDEA_SRC/LICENSE-APACHE" ]]; then
    echo "error: 上游许可文本缺失：$OPENIDEA_SRC 下需有 LICENSE 或 LICENSE-APACHE" >&2
    exit 1
fi

mkdir -p "$DEST_DIR"
TMP_BIN="$DEST.tmp.$$"
cleanup() { rm -f "$TMP_BIN"; }
trap cleanup EXIT HUP INT TERM
cp "$BIN" "$TMP_BIN"
[[ "$OS" != "windows" ]] && chmod +x "$TMP_BIN"
mv -f "$TMP_BIN" "$DEST"
trap - EXIT HUP INT TERM
VERSION=$("$DEST" --version 2>/dev/null | head -n 1 || true)

rm -rf "$DEST_DIR/licenses"
mkdir -p "$DEST_DIR/licenses"
for LICENSE in LICENSE LICENSE-APACHE NOTICE THIRD_PARTY_LICENSES.md; do
    if [[ -f "$OPENIDEA_SRC/$LICENSE" ]]; then
        cp "$OPENIDEA_SRC/$LICENSE" "$DEST_DIR/licenses/$LICENSE"
    fi
done
if [[ "$UPDATE_CHECKSUMS" -eq 1 ]]; then
    {
        if [[ -f "$CHECKSUMS" ]]; then
            grep -v "  $REL$" "$CHECKSUMS" || true
        fi
        echo "$HASH  $REL"
    } | awk 'NF > 0' | sort -u > "$CHECKSUMS.tmp"
    mv "$CHECKSUMS.tmp" "$CHECKSUMS"
fi
echo "packaged: $DEST"
echo "licenses: $DEST_DIR/licenses"
echo "sha256:   $HASH"
[[ -n "$VERSION" ]] && echo "version:  $VERSION"
echo "分发：将目录 $DEST_DIR 内容整体放入 Contents/Resources/quickidea/（或自备同等许可文本）"
