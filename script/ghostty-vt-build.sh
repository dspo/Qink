#!/bin/sh
# libghostty-vt 1.4.0 vendored 安装树构建/校验入口（台账见 third_party/ghostty-vt/README.md）
#
# 用法：
#   script/ghostty-vt-build.sh verify   # 不碰 Zig/网络：校验 vendored 安装树与台账 SHA256/头一致
#   script/ghostty-vt-build.sh build    # 从 pin 源码 tarball + Zig 0.17.x 重建三平台安装树
#
# build 模式默认联网下载 pin tarball 到临时目录；也可用 GHOSTTY_VT_SRC_DIR 指向已解压源码根
# （tarball 内 build.zig.zon 版本 1.4.0，替代下载与 SHA 校验步骤，用于离线构建）。
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
DEST="$ROOT/third_party/ghostty-vt"
PIN="83fb95624b0439ee660c2679b43b38c8b63769cd"
URL="https://tip.files.ghostty.org/$PIN/libghostty-vt-source.tar.gz"
SRC_SHA="ed57ae9b95581c88f2614e976c1d3f146c02d443a3c26139200eb9de6e645eb4"
MAC_SHA="a28c11c6d2b9db5d87455c51f7f766bf03651ad3adba53cac13b097cc40f8b4c"
LINUX_SHA="e526aae169d4b6dce1c862be81a7e568776b13c98505c4a97e92cfa497ab6145"
WIN_SHA="a87bddccc06c877fe205e5fe4bfab22867e645dcc9f530dbd2a151af0c4972f6"
HEADER_SHA="73d009eba803ba9296688dff5a862281013e662d01aa84b49ed3329940ba50d7"

sha256_file() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | awk '{print $1}'
    else
        shasum -a 256 "$1" | awk '{print $1}'
    fi
}

expect_hash() {
    path=$1
    expected=$2
    if [ ! -f "$path" ]; then
        echo "ghostty-vt-build: 缺少文件 $path（见 third_party/ghostty-vt/README.md）" >&2
        exit 1
    fi
    actual=$(sha256_file "$path")
    if [ "$actual" != "$expected" ]; then
        echo "ghostty-vt-build: SHA256 不符 $path" >&2
        echo "  期望 $expected" >&2
        echo "  实际 $actual（更新台账前不得入库/升级）" >&2
        exit 1
    fi
}

verify_trees() {
    expect_hash "$DEST/macos/lib/libghostty-vt.a" "$MAC_SHA"
    expect_hash "$DEST/linux/lib/libghostty-vt.a" "$LINUX_SHA"
    expect_hash "$DEST/windows/lib/ghostty-vt-static.lib" "$WIN_SHA"
    expect_hash "$DEST/macos/include/ghostty/vt/terminal.h" "$HEADER_SHA"
    expect_hash "$DEST/linux/include/ghostty/vt/terminal.h" "$HEADER_SHA"
    expect_hash "$DEST/windows/include/ghostty/vt/terminal.h" "$HEADER_SHA"
    diff -r "$DEST/macos/include" "$DEST/linux/include" >/dev/null \
        || { echo "ghostty-vt-build: macos/linux headers differ" >&2; exit 1; }
    diff -r "$DEST/macos/include" "$DEST/windows/include" >/dev/null \
        || { echo "ghostty-vt-build: macos/windows headers differ" >&2; exit 1; }
    echo "ghostty-vt-build: vendored 1.4.0 trees OK (3 libs + 3 header trees, SHA256 ledger matched)"
}

build_trees() {
    command -v zig >/dev/null 2>&1 || {
        echo "ghostty-vt-build: 需要 Zig 0.17.x（https://ziglang.org/download/）" >&2
        exit 1
    }
    zig_ver=$(zig version)
    case "$zig_ver" in
        0.17.*) ;;
        *) echo "ghostty-vt-build: 需要 Zig 0.17.x，当前 $zig_ver" >&2; exit 1 ;;
    esac

    tmp=$(mktemp -d "${TMPDIR:-/tmp}/ghostty-vt-build.XXXXXX")
    trap 'rm -rf "$tmp"' EXIT INT TERM

    src=${GHOSTTY_VT_SRC_DIR:-}
    if [ -z "$src" ]; then
        mkdir -p "$tmp/unpack"
        tarball="$tmp/libghostty-vt-source.tar.gz"
        echo "ghostty-vt-build: downloading pinned 1.4.0 source tarball"
        curl -fsSL "$URL" -o "$tarball"
        expect_hash "$tarball" "$SRC_SHA"
        tar -xzf "$tarball" -C "$tmp/unpack"
        src=$(find "$tmp/unpack" -mindepth 1 -maxdepth 1 -type d | head -n 1)
    fi
    [ -f "$src/build.zig" ] && [ -f "$src/build.zig.zon" ] || {
        echo "ghostty-vt-build: 源码根缺 build.zig/build.zig.zon: $src" >&2
        exit 1
    }

    (
        cd "$src"
        zig build -Demit-lib-vt=true -Doptimize=ReleaseFast --prefix "$tmp/out-macos"
        zig build -Demit-lib-vt=true -Doptimize=ReleaseFast -Dtarget=x86_64-linux-gnu \
            --prefix "$tmp/out-linux"
        zig build -Demit-lib-vt=true -Doptimize=ReleaseFast -Dtarget=x86_64-windows-gnu \
            --prefix "$tmp/out-win"
    )

    install_tree() {
        platform=$1
        outname=$2
        librel=$3
        libname=$4
        out="$tmp/$outname"
        rm -rf "$DEST/$platform/include" "$DEST/$platform/lib"
        mkdir -p "$DEST/$platform/lib"
        cp -R "$out/include" "$DEST/$platform/include"
        cp "$out/$librel" "$DEST/$platform/lib/$libname"
    }
    install_tree macos out-macos lib/libghostty-vt.a libghostty-vt.a
    install_tree linux out-linux lib/libghostty-vt.a libghostty-vt.a
    install_tree windows out-win lib/ghostty-vt-static.lib ghostty-vt-static.lib

    verify_trees
    echo "ghostty-vt-build: 三平台安装树已重建并校验；若台账 SHA 漂移请按 README 更新台账"
}

case "${1:-verify}" in
    verify) verify_trees ;;
    build) build_trees ;;
    *)
        echo "用法: $0 [verify|build]（见 third_party/ghostty-vt/README.md）" >&2
        exit 2
        ;;
esac
