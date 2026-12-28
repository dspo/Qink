#!/bin/sh
# Composer suggest 三态验收截图（offscreen：命令弹层 / 高度帽 / 键盘选中）。
# 用法：script/suggest-shots.sh（需先完成一次 cmake 构建）
# 原理：bench 源码副本（build/bench/Steer）+ qml 工具直跑
# Steer/piano/suggest/SuggestBench.qml（不弹真窗）；QT_QPA_PLATFORM=offscreen
# 不骚扰用户。产物落 build/shots/suggest/：
#   01-command-popup.png   / 命令弹层（全高，窗口 560）
#   02-height-cap.png      高度帽（窗口 260，空间不足列表变矮不翻面）
#   03-keyboard-select.png 键盘选中（items 落地后 Down×2，第三行高亮）
# stdout 报 LATENCY 行（键入→弹层落地）。
# Phase 1（piano）：suggest 只剩 / 斜杠命令静态表（@ 文件随 Phase 2 回归）。
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

BENCH_DIR=build/bench
SHOTS_DIR=build/shots/suggest
# 整目录重建（run-qml-tests.sh testmod 同款）：纯 cp 覆盖会留源码已删/
# 改名的幽灵组件，台架可能误加载旧文件假绿
rm -rf "$BENCH_DIR/Steer" "$BENCH_DIR/QuickMirror"
mkdir -p "$BENCH_DIR/Steer/piano/suggest" "$SHOTS_DIR"

cp build/Steer/qmldir "$BENCH_DIR/Steer/qmldir"
cp build/Steer/Steer.qmltypes "$BENCH_DIR/Steer/Steer.qmltypes"
cp Steer/*.qml "$BENCH_DIR/Steer/"
cp Steer/piano/*.qml "$BENCH_DIR/Steer/piano/"
cp Steer/piano/suggest/*.qml "$BENCH_DIR/Steer/piano/suggest/"
sed -e '/^prefer /d' -e 's/ 1\.0 / /' -e 's| Steer/| |g' "$BENCH_DIR/Steer/qmldir" > "$BENCH_DIR/Steer/qmldir.tmp"
mv "$BENCH_DIR/Steer/qmldir.tmp" "$BENCH_DIR/Steer/qmldir"
# 编辑器子树（Composer → EditorInput 换装）：源拷贝 + QuickMirror.Editor
# 同签名垫片（qml 直跑载不了 C++ QML 模块，垫片模块放 import 根下）
mkdir -p "$BENCH_DIR/Steer/piano/editor" "$BENCH_DIR/QuickMirror/Editor"
cp Steer/piano/editor/EditorInput.qml "$BENCH_DIR/Steer/piano/editor/"
cp script/bench-shims/QuickMirror/Editor/EditorView.qml script/bench-shims/QuickMirror/Editor/qmldir "$BENCH_DIR/QuickMirror/Editor/"

QML_BIN=${QML_BIN:-$ROOT/build/steer_qml_runner}

run() {
    state=$1
    shot=$2
    echo "== $state -> $shot"
    printf '{"state":"%s","shot":"%s","light":false}\n' \
        "$state" "$ROOT/$SHOTS_DIR/$shot" \
        > "$ROOT/$BENCH_DIR/suggest-config.json"
    rc=0
    out=$(QT_QPA_PLATFORM=offscreen QT_QUICK_CONTROLS_STYLE=Basic QML_XHR_ALLOW_FILE_READ=1 \
        $QML_BIN -I "$ROOT/$BENCH_DIR" "$ROOT/Steer/piano/suggest/SuggestBench.qml" 2>&1) || rc=$?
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

ls -la "$SHOTS_DIR"
