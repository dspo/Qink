#!/bin/sh
# Composer suggest 三态验收截图（offscreen：命令弹层 / 高度帽 / 键盘选中）。
# 用法：script/suggest-shots.sh（需先完成一次 cmake 构建）
# 原理：与 thinking-shots.sh 同构——build/bench/Steer 源码副本 + qml 工具直跑
# Steer/thinking/suggest/SuggestBench.qml（不弹真窗）；QT_QPA_PLATFORM=offscreen
# 不骚扰用户。产物落 build/shots/suggest/：
#   01-command-popup.png   / 命令弹层（全高，窗口 560）
#   02-height-cap.png      高度帽（窗口 260，空间不足列表变矮不翻面）
#   03-keyboard-select.png 键盘选中（items 落地后 Down×2，第三行高亮）
#   04-files-popup.png     @ 文件弹层（bonus：真源同拍的 200ms debounce 路径）
# stdout 报 LATENCY 行（键入→弹层落地；files 态含 debounce）。
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

BENCH_DIR=build/bench
SHOTS_DIR=build/shots/suggest
# 整目录重建（run-qml-tests.sh testmod 同款）：纯 cp 覆盖会留源码已删/
# 改名的幽灵组件，台架可能误加载旧文件假绿
rm -rf "$BENCH_DIR/Steer"
mkdir -p "$BENCH_DIR/Steer/thinking/suggest" "$SHOTS_DIR"

cp build/Steer/qmldir "$BENCH_DIR/Steer/qmldir"
cp build/Steer/Steer.qmltypes "$BENCH_DIR/Steer/Steer.qmltypes"
cp Steer/*.qml "$BENCH_DIR/Steer/"
cp Steer/*.js "$BENCH_DIR/Steer/"
cp Steer/thinking/*.qml Steer/thinking/*.js "$BENCH_DIR/Steer/thinking/"
cp Steer/thinking/suggest/*.qml Steer/thinking/suggest/*.js "$BENCH_DIR/Steer/thinking/suggest/"
sed -e '/^prefer /d' -e 's/ 1\.0 / /' -e 's| Steer/| |g' "$BENCH_DIR/Steer/qmldir" > "$BENCH_DIR/Steer/qmldir.tmp"
mv "$BENCH_DIR/Steer/qmldir.tmp" "$BENCH_DIR/Steer/qmldir"
# 编辑器子树（Composer → ScintillaInput 换装）：源拷贝 + 引擎件同签名垫片
#（SteerScintillaEdit 是 QApplication 侧 C++ 件，qml 直跑以 TextEdit 垫片占位；
# qmldir 内 C++ 声明削除，垫片经 ScintillaInput 同目录隐式解析）
mkdir -p "$BENCH_DIR/Steer/thinking/editor"
cp Steer/thinking/editor/ScintillaInput.qml "$BENCH_DIR/Steer/thinking/editor/"
cp script/bench-shims/SteerScintillaEdit.qml "$BENCH_DIR/Steer/thinking/editor/SteerScintillaEdit.qml"
sed -e '/^SteerScintillaEdit/d' "$BENCH_DIR/Steer/qmldir" > "$BENCH_DIR/Steer/qmldir.tmp"
mv "$BENCH_DIR/Steer/qmldir.tmp" "$BENCH_DIR/Steer/qmldir"

QML_BIN=${QML_BIN:-qml}

run() {
    state=$1
    shot=$2
    echo "== $state -> $shot"
    printf '{"state":"%s","shot":"%s","light":false}\n' \
        "$state" "$ROOT/$SHOTS_DIR/$shot" \
        > "$ROOT/$BENCH_DIR/suggest-config.json"
    rc=0
    out=$(QT_QPA_PLATFORM=offscreen QT_QUICK_CONTROLS_STYLE=Basic QML_XHR_ALLOW_FILE_READ=1 \
        $QML_BIN -I "$ROOT/$BENCH_DIR" "$ROOT/Steer/thinking/suggest/SuggestBench.qml" 2>&1) || rc=$?
    if [ "$rc" -ne 0 ]; then
        printf '%s\n' "$out"
        echo "== suggest qml 非零退出 rc=$rc ($state)" >&2
        exit "$rc"
    fi
    printf '%s\n' "$out" | grep -Ev "^$|Populating font" || true
}

run popup 01-command-popup.png
run cap 02-height-cap.png
run keyboard 03-keyboard-select.png
run files 04-files-popup.png

ls -la "$SHOTS_DIR"
