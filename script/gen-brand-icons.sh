#!/usr/bin/env bash
# 从品牌母版重生成平台图标：resources/brand/{app-icon.icns,app-icon.ico}
# 用法：仓库根执行 script/gen-brand-icons.sh；依赖 magick，icns 另需
# rsvg-convert + iconutil（macOS 自带，非 macOS 跳过 icns 步只出 ico）。
#
# macOS icns 为什么不直接栅格母版：母版满幅 256 画布（rect 0,0,256,256），
# Apple 官方网格要求 1024 画布上内容区 824×824、四周各留 100px 透明边距
# （实测系统 Calculator：206×206+25+25 / 256，即 80.5%）。满幅图标在 Dock
# 与 Cmd+Tab 切换器里可见内容比网格图标线性大 1.24 倍（约 55% 面积）。
# 等比缩到网格后圆角 rx 56→45，与网格该尺寸的 46.35 几乎重合，纯缩放留白
# 即可同时命中尺寸与圆角，母版不动（/ 品牌一致性）。
#
# Windows ico 保持满幅多尺寸（16..256，Windows 惯例）；Linux hicolor 与
# 窗口图标直接用  交付的 app-icon.png/@2x 满幅栅格，不经本脚本。
set -euo pipefail

cd "$(dirname "$0")/.."
SVG=resources/brand/app-icon.svg
ICO=resources/brand/app-icon.ico
ICNS=resources/brand/app-icon.icns

command -v magick >/dev/null || { echo "缺少 magick（brew install imagemagick）" >&2; exit 1; }

# ---- Windows ico：满幅多尺寸（任何平台可生成）----
magick resources/brand/app-icon@2x.png \
	-define icon:auto-resize=256,128,64,48,32,16 "$ICO"
echo "已重生成 $ICO"

# ---- macOS icns：824/1024 网格留白（iconutil 仅 macOS 有）----
if command -v iconutil >/dev/null && command -v rsvg-convert >/dev/null; then
	WORK="$(mktemp -d)"
	trap 'rm -rf "$WORK"' EXIT

	# 内容区 824 居中到 1024 透明画布（等价于 256 空间里的 206+25 边距）
	rsvg-convert -w 824 -h 824 "$SVG" -o "$WORK/content.png"
	magick "$WORK/content.png" -background none -gravity center -extent 1024x1024 \
		"$WORK/padded.png"

	ICONSET="$WORK/app-icon.iconset"
	mkdir "$ICONSET"
	for s in 16 32 128 256 512; do
		magick "$WORK/padded.png" -resize "${s}x${s}" "$ICONSET/icon_${s}x${s}.png"
		magick "$WORK/padded.png" -resize "$((s * 2))x$((s * 2))" "$ICONSET/icon_${s}x${s}@2x.png"
	done
	iconutil -c icns "$ICONSET" -o "$ICNS"
	echo "已重生成 $ICNS"
else
	echo "跳过 icns（缺 iconutil / rsvg-convert；macOS: brew install librsvg）" >&2
fi
