#!/bin/sh
# P3 泳道 I 验收截图：RowActions 四动作态（edit 输入态 / 轮头重试+回卷 / 分叉菜单 /
# rewind 确认对话框）。
# 用法：script/editfork-shots.sh（需先完成一次 cmake 构建）
# 产物落 build/shots/editfork/：
#   01-user-row-buttons.png   用户行命令排（改 / 分叉）
#   02-editing.png            用户行编辑输入态（TextArea + 提交重跑/取消）
#   03-turn-header.png        轮头命令排（重试 / 回卷）
#   04-fork-menu.png          分叉目标选择菜单（从此行分叉 / 全量副本）
#   05-rewind-confirm.png     rewind 确认对话框
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

BENCH_DIR=build/bench
SHOTS_DIR=build/shots/editfork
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

run_step() {
    step=$1
    shot=$2
    echo "== editfork step=$step -> $shot"
    printf '{"step":"%s","shot":"%s","light":false}\n' \
        "$step" "$ROOT/$SHOTS_DIR/$shot" \
        > "$ROOT/$BENCH_DIR/editfork-config.json"
    rc=0
    out=$(QT_QPA_PLATFORM=offscreen QT_QUICK_CONTROLS_STYLE=Basic QML_XHR_ALLOW_FILE_READ=1 \
        $QML_BIN -I "$ROOT/$BENCH_DIR" script/EditForkShots.qml 2>&1) || rc=$?
    if [ "$rc" -ne 0 ]; then
        printf '%s\n' "$out"
        echo "== editfork qml 非零退出 rc=$rc (step=$step)" >&2
        exit "$rc"
    fi
    printf '%s\n' "$out" | grep -E "CMD|SHOT|config 解析失败|TypeError|Error" || true
}

run_step buttons 01-user-row-buttons.png
run_step editing 02-editing.png
run_step retry 03-turn-header.png
run_step forkmenu 04-fork-menu.png
run_step rewind 05-rewind-confirm.png
