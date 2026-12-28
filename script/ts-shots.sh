#!/bin/sh
# P2 高亮验收台架（offscreen，不弹窗）：ts vs 词法器对照截图（深/浅）+
# 1000 行性能数字 + SPDX 清单，产物落 build/shots/ts/。
# 用法：script/ts-shots.sh（需先完成一次 cmake 构建）
#（CodeCard/AnsiOutput/DiffBlock 的生产路径帧原由 script/thinking-shots.sh 产出，
# ThinkingSheet 已退役删除；Piano 转录重写后再补。）
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

SHOTS_DIR=build/shots/ts
mkdir -p "$SHOTS_DIR"

# ---- 对照截图 + 性能（ts_shots 台架自走，offscreen 强制）----
./build/ts_shots --out "$SHOTS_DIR" 2>&1 | tee "$SHOTS_DIR/ts-shots.log"

# ---- SPDX 清单（逐仓 tag LICENSE 实证；Unicode-DFS 例外如实披露）----
cat > "$SHOTS_DIR/spdx-manifest.txt" <<'EOF'
# Steer thinking 高亮第三方 SPDX 清单（P2，方案 §3.2/§3.5）
# 形态：FetchContent URL+SHA256 固定 tag tarball；LICENSE 逐仓 tag 实证。
# 本清单由 script/ts-shots.sh 生成；版本锚点见根 CMakeLists.txt。

tree-sitter                      v0.27.2   MIT              https://github.com/tree-sitter/tree-sitter/archive/refs/tags/v0.27.2.tar.gz
tree-sitter-javascript           v0.25.0   MIT              https://github.com/tree-sitter/tree-sitter-javascript/archive/refs/tags/v0.25.0.tar.gz
tree-sitter-python               v0.25.0   MIT              https://github.com/tree-sitter/tree-sitter-python/archive/refs/tags/v0.25.0.tar.gz
tree-sitter-cpp                  v0.23.4   MIT              https://github.com/tree-sitter/tree-sitter-cpp/archive/refs/tags/v0.23.4.tar.gz
tree-sitter-c                    v0.24.1   MIT              https://github.com/tree-sitter/tree-sitter-c/archive/refs/tags/v0.24.1.tar.gz
tree-sitter-bash                 v0.25.1   MIT              https://github.com/tree-sitter/tree-sitter-bash/archive/refs/tags/v0.25.1.tar.gz
tree-sitter-json                 v0.24.8   MIT              https://github.com/tree-sitter/tree-sitter-json/archive/refs/tags/v0.24.8.tar.gz
tree-sitter-rust                 v0.24.2   MIT              https://github.com/tree-sitter/tree-sitter-rust/archive/refs/tags/v0.24.2.tar.gz
tree-sitter-go                   v0.25.0   MIT              https://github.com/tree-sitter/tree-sitter-go/archive/refs/tags/v0.25.0.tar.gz
tree-sitter-markdown             v0.5.4    MIT              https://github.com/tree-sitter-grammars/tree-sitter-markdown/archive/refs/tags/v0.5.4.tar.gz
tree-sitter-typescript (+tsx)    v0.23.2   MIT              https://github.com/tree-sitter/tree-sitter-typescript/archive/refs/tags/v0.23.2.tar.gz
libghostty-vt (vendored 预编译)  1.0.x     MIT              third_party/ghostty-vt/README.md
JetBrains Mono (codespace/QML 壳/终端) v2.304 OFL-1.1      theme/assets/fonts/jetbrains-mono/JetBrainsMono-OFL.txt
Geist (web UI 正文)              variable  OFL-1.1          theme/assets/fonts/geist/Geist-OFL.txt
Geist Mono (pi-app web 字体，fontsource) variable OFL-1.1   pi-app/licenses/GeistMono-Fontsource-OFL.txt（Geist 同理，Geist-Fontsource-OFL.txt）

# 例外披露：tree-sitter 核心内嵌 Unicode 表 = Unicode-DFS-2016（宽松许可，
# 非 copyleft，不触 GPL 红线）。核对入口：任一语法库 parser.c 头部
# "Generated ... from unicode/Bidirectional_Character_Types" 与 tree-sitter
# LICENSE（MIT）。
# 排除记录：KSyntaxHighlighting（库 MIT 但语法数据含 GPL-3.0-or-later/LGPL）
# 按红线直接出局，不留后备；本分支不引入其任何数据面。
EOF

echo "== SPDX manifest -> $SHOTS_DIR/spdx-manifest.txt"
ls -la "$SHOTS_DIR"
