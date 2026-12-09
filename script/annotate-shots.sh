#!/bin/sh
# P2 泳道 N 验收截图：注释矩阵（生产 MarkdownBlocks 块面 × 生产 annotate 组件）+
# 轮折叠/导航/查找（生产 ThinkingSheet）+ recap chips（生产 tour）。
# 用法：script/annotate-shots.sh（需先完成一次 cmake 构建）
# 产物落 build/shots/annotate/：
#   01-single-block-menu.png  单块跨行选区 + 菜单
#   02-cross-block-menu.png   跨行跨块选区 + 菜单（含表格块清洗面）
#   03-chips-comment.png      chips + 批注编辑
#   04-payload.png            payload（sendUser 入参形状）
#   05-anchor-stable.png      锚定稳定性演练（流式追加后引用不变）
#   06-send-recap.png         发送后 payload + composer 清空
#   recap.png                 生产 tour 顶部：userQuoted 行 recap chips
#   fold.png                  生产 stress：第一轮折叠头「已工作 {duration}」
#   nav.png                   生产 stress：TurnNavigator 侧轨（60 轮刻度）
#   find.png                  生产 stress：FindBar + 命中环
# stdout 报 ANCHOR OK/DRIFT（锚定演练断言）。
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

BENCH_DIR=build/bench
SHOTS_DIR=build/shots/annotate
# 整目录重建（run-qml-tests.sh testmod 同款）：纯 cp 覆盖会留源码已删/
# 改名的幽灵组件，台架可能误加载旧文件假绿
rm -rf "$BENCH_DIR/Steer"
mkdir -p "$BENCH_DIR/Steer/thinking/annotate" "$BENCH_DIR/Steer/thinking/suggest" "$SHOTS_DIR"

cp build/Steer/qmldir "$BENCH_DIR/Steer/qmldir"
cp build/Steer/Steer.qmltypes "$BENCH_DIR/Steer/Steer.qmltypes"
cp Steer/*.qml "$BENCH_DIR/Steer/"
cp Steer/*.js "$BENCH_DIR/Steer/"
cp Steer/thinking/*.qml Steer/thinking/*.js "$BENCH_DIR/Steer/thinking/"
# 生产 MarkdownBlocks 静态 import "math"/"mermaid"：子目录整树必须随拷贝
# （否则 bench 加载 MarkdownBlocks 即失败，同 thinking-shots.sh）
rm -rf "$BENCH_DIR/Steer/thinking/math" "$BENCH_DIR/Steer/thinking/mermaid"
cp -R Steer/thinking/math "$BENCH_DIR/Steer/thinking/math"
cp -R Steer/thinking/mermaid "$BENCH_DIR/Steer/thinking/mermaid"
cp Steer/thinking/annotate/*.qml "$BENCH_DIR/Steer/thinking/annotate/"
# Composer 经模块 singleton 加载链拉起 suggest 子树：qml + js 必须随拷贝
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

# ---- 注释矩阵（AnnotateShots fixture 台架）----
run_step() {
    step=$1
    shot=$2
    light=$3
    echo "== annotate step=$step -> $shot (light=$light)"
    printf '{"step":"%s","shot":"%s","light":%s}\n' \
        "$step" "$ROOT/$SHOTS_DIR/$shot" "$light" \
        > "$ROOT/$BENCH_DIR/annotate-config.json"
    rc=0
    out=$(QT_QPA_PLATFORM=offscreen QT_QUICK_CONTROLS_STYLE=Basic QML_XHR_ALLOW_FILE_READ=1 \
        $QML_BIN -I "$ROOT/$BENCH_DIR" script/AnnotateShots.qml 2>&1) || rc=$?
    if [ "$rc" -ne 0 ]; then
        printf '%s\n' "$out"
        echo "== annotate qml 非零退出 rc=$rc (step=$step)" >&2
        exit "$rc"
    fi
    printf '%s\n' "$out" | grep -E "ANCHOR|SHOT|config 解析失败|TypeError|Error" || true
}

run_step select1 01-single-block-menu.png false
run_step select2 02-cross-block-menu.png false
run_step chips 03-chips-comment.png false
run_step payload 04-payload.png false
run_step anchor 05-anchor-stable.png false
run_step send 06-send-recap.png false

# ---- 生产面（ThinkingBench）：fold / nav / find / recap ----
run_bench() {
    scenario=$1
    shot=$2
    fold=$3
    query=$4
    top=$5
    echo "== bench $scenario -> $shot (fold=$fold query=$query top=$top)"
    printf '{"scenario":"%s","shot":"%s","light":false,"perf":false,"top":%s,"fold":%s,"query":"%s"}\n' \
        "$scenario" "$ROOT/$SHOTS_DIR/$shot" "$top" "$fold" "$query" \
        > "$ROOT/$BENCH_DIR/bench-config.json"
    rc=0
    out=$(QT_QPA_PLATFORM=offscreen QT_QUICK_CONTROLS_STYLE=Basic QML_XHR_ALLOW_FILE_READ=1 \
        $QML_BIN -I "$ROOT/$BENCH_DIR" script/ThinkingBench.qml 2>&1) || rc=$?
    if [ "$rc" -ne 0 ]; then
        printf '%s\n' "$out"
        echo "== bench qml 非零退出 rc=$rc ($scenario -> $shot)" >&2
        exit "$rc"
    fi
    printf '%s\n' "$out" | grep -E "SHOT|BENCH|Error" || true
}

run_bench stress nav.png false "" false
run_bench stress fold.png true "" false
run_bench stress find.png false "模块" false
run_bench tour recap.png false "" true

ls -la "$SHOTS_DIR"
