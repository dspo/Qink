#!/bin/sh
# 泳道 A 修复验收截图（offscreen 不弹窗，产物型不进 ctest）。
# 用法：script/fixa-shots.sh（需先完成一次 cmake 构建）
# 产物落 build/shots/fixa/：
#   01-user-row-buttons.png   用户行命令排（改 / 分叉，D-101 接线）
#   02-row-inline-editing.png 行内编辑态（编辑器撑高不溢出，D-203）
#   03-queue-chip-edit.png    待发芯片编辑面（D-401 点击通路见 qmltest）
#   （模型弹层开态不落帧：弹层是挂窗口 overlay 的 Popup，board 抓帧拍不到；
#     picker 步只出 ASSERT 行——开态 + 锚定几何；开态帧见自检 fix5_model_panel.png）
#   05-esc-after-close.png    Esc 后：面板关、焦点回输入框（键盘活；附关态 ASSERT 行）
#   06-reuse-selection-anchor.png 复用池同文行选区锚（D-403；stdout ASSERT 行）
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

BENCH_DIR=build/bench
SHOTS_DIR=build/shots/fixa
# 整目录重建（run-qml-tests.sh testmod 同款）：纯 cp 覆盖会留源码已删/
# 改名的幽灵组件，台架可能误加载旧文件假绿
rm -rf "$BENCH_DIR/Steer" "$BENCH_DIR/QuickMirror"
mkdir -p "$BENCH_DIR/Steer/thinking/suggest" "$BENCH_DIR/Steer/thinking/annotate" "$SHOTS_DIR"
# 旧帧清场：步骤改版后不留上一轮的幽灵帧（如已退役的 04-model-picker-open.png）
rm -f "$SHOTS_DIR"/*.png

cp build/Steer/qmldir "$BENCH_DIR/Steer/qmldir"
cp build/Steer/Steer.qmltypes "$BENCH_DIR/Steer/Steer.qmltypes"
cp Steer/*.qml "$BENCH_DIR/Steer/"
cp Steer/thinking/*.qml "$BENCH_DIR/Steer/thinking/"
cp Steer/thinking/suggest/*.qml "$BENCH_DIR/Steer/thinking/suggest/"
cp Steer/thinking/annotate/*.qml "$BENCH_DIR/Steer/thinking/annotate/"
rm -rf "$BENCH_DIR/Steer/thinking/math" "$BENCH_DIR/Steer/thinking/mermaid"
cp -R Steer/thinking/math "$BENCH_DIR/Steer/thinking/math"
cp -R Steer/thinking/mermaid "$BENCH_DIR/Steer/thinking/mermaid"
sed -e '/^prefer /d' -e 's/ 1\.0 / /' -e 's| Steer/| |g' "$BENCH_DIR/Steer/qmldir" > "$BENCH_DIR/Steer/qmldir.tmp"
mv "$BENCH_DIR/Steer/qmldir.tmp" "$BENCH_DIR/Steer/qmldir"
# 编辑器子树（Composer → EditorInput 换装）：源拷贝 + QuickMirror.Editor
# 同签名垫片（qml 直跑载不了 C++ QML 模块，垫片模块放 import 根下）
mkdir -p "$BENCH_DIR/Steer/thinking/editor" "$BENCH_DIR/QuickMirror/Editor"
cp Steer/thinking/editor/EditorInput.qml "$BENCH_DIR/Steer/thinking/editor/"
cp script/bench-shims/QuickMirror/Editor/EditorView.qml script/bench-shims/QuickMirror/Editor/qmldir "$BENCH_DIR/QuickMirror/Editor/"

QML_BIN=${QML_BIN:-$ROOT/build/steer_qml_runner}

# 退出码直通（评审三轮阻断项 5）：qml 工具按 QML 侧 Qt.exit 退出——
# ASSERT pass=false 累计 failCount → exit 1；旧 `| grep … || true` 吞码。
run_step() {
    step=$1
    shot=$2
    # 无帧步骤（纯断言，如 picker）：shot 传空
    shot_path=""
    if [ -n "$shot" ]; then
        shot_path="$ROOT/$SHOTS_DIR/$shot"
    fi
    echo "== fixa step=$step${shot:+ -> $shot}"
    printf '{"step":"%s","shot":"%s","light":false}\n' \
        "$step" "$shot_path" \
        > "$ROOT/$BENCH_DIR/fixa-config.json"
    rc=0
    out=$(QT_QPA_PLATFORM=offscreen QT_QUICK_CONTROLS_STYLE=Basic QML_XHR_ALLOW_FILE_READ=1 \
        $QML_BIN -I "$ROOT/$BENCH_DIR" script/FixaShots.qml 2>&1) || rc=$?
    if [ "$rc" -ne 0 ]; then
        printf '%s\n' "$out"
        echo "== fixa qml 非零退出 rc=$rc (step=$step)" >&2
        exit "$rc"
    fi
    printf '%s\n' "$out" | grep -E "ASSERT|SHOT|config 解析失败|TypeError|Error" || true
}

run_step buttons 01-user-row-buttons.png
run_step editing 02-row-inline-editing.png
run_step queuechip 03-queue-chip-edit.png
run_step picker "" # 纯断言步（开态 + 锚定几何），不落帧
run_step escafter 05-esc-after-close.png
run_step reuse 06-reuse-selection-anchor.png
