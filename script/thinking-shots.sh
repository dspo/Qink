#!/bin/sh
# thinking sheet P1 验收截图（offscreen 四场景 + 浅色对照 + 顶部视图 + 流式帧采样）。
# 用法：script/thinking-shots.sh（需先完成一次 cmake 构建）
# 原理：ThinkingPort 单例 + ThinkingSheet body 经 build/bench/Steer 的源码副本
# 布局由 qml 工具直跑（不弹真窗）；QT_QPA_PLATFORM=offscreen 不骚扰用户。
# 产物落 build/shots/thinking/：tour / tour-light / tour-top / snapshot-stream /
# stress / long（stdout 报 stream 帧采样 p95）。
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

BENCH_DIR=build/bench
SHOTS_DIR=build/shots/thinking
# 整目录重建（run-qml-tests.sh testmod 同款）：纯 cp 覆盖会留源码已删/
# 改名的幽灵组件，台架可能误加载旧文件假绿
rm -rf "$BENCH_DIR/Steer" "$BENCH_DIR/QuickMirror"
mkdir -p "$BENCH_DIR/Steer/thinking/suggest" "$SHOTS_DIR" "$BENCH_DIR/Steer/thinking/annotate"

cp build/Steer/qmldir "$BENCH_DIR/Steer/qmldir"
cp build/Steer/Steer.qmltypes "$BENCH_DIR/Steer/Steer.qmltypes"
rm -rf "$BENCH_DIR/StreamDown"
mkdir -p "$BENCH_DIR/StreamDown"
cp libs/streamdown/qml/*.qml "$BENCH_DIR/StreamDown/"
sed -e '/^prefer /d' -e '/^linktarget /d' -e '/^optional plugin /d' \
    -e '/^classname /d' -e '/^typeinfo /d' -e 's/ 1\.0 / /' -e 's| qml/| |g' \
    build/StreamDown/qmldir > "$BENCH_DIR/StreamDown/qmldir"
cp Steer/*.qml "$BENCH_DIR/Steer/"
cp Steer/thinking/*.qml "$BENCH_DIR/Steer/thinking/"
cp Steer/thinking/suggest/*.qml "$BENCH_DIR/Steer/thinking/suggest/"
# 生产 thinking 子树（math/mermaid/annotate/suggest）整树必须随拷贝
rm -rf "$BENCH_DIR/Steer/thinking/math" "$BENCH_DIR/Steer/thinking/mermaid"
cp -R Steer/thinking/math "$BENCH_DIR/Steer/thinking/math"
cp -R Steer/thinking/mermaid "$BENCH_DIR/Steer/thinking/mermaid"
cp Steer/thinking/annotate/*.qml "$BENCH_DIR/Steer/thinking/annotate/"
sed -e '/^prefer /d' -e 's/ 1\.0 / /' -e 's| Steer/| |g' "$BENCH_DIR/Steer/qmldir" > "$BENCH_DIR/Steer/qmldir.tmp"
mv "$BENCH_DIR/Steer/qmldir.tmp" "$BENCH_DIR/Steer/qmldir"
# 编辑器子树（Composer → EditorInput 换装）：源拷贝 + QuickMirror.Editor
# 同签名垫片（qml 直跑载不了 C++ QML 模块，垫片模块放 import 根下）
mkdir -p "$BENCH_DIR/Steer/thinking/editor" "$BENCH_DIR/QuickMirror/Editor"
cp Steer/thinking/editor/EditorInput.qml "$BENCH_DIR/Steer/thinking/editor/"
cp script/bench-shims/QuickMirror/Editor/EditorView.qml script/bench-shims/QuickMirror/Editor/qmldir "$BENCH_DIR/QuickMirror/Editor/"

QML_BIN=${QML_BIN:-$ROOT/build/steer_qml_runner}

run() {
    scenario=$1
    shot=$2
    light=$3
    perf=$4
    top=$5
    echo "== $scenario -> $shot (light=$light perf=$perf top=$top)"
    printf '{"scenario":"%s","shot":"%s","light":%s,"perf":%s,"top":%s}\n' \
        "$scenario" "$ROOT/$SHOTS_DIR/$shot" "$light" "$perf" "$top" \
        > "$ROOT/$BENCH_DIR/bench-config.json"
    rc=0
    out=$(QT_QPA_PLATFORM=offscreen QT_QUICK_CONTROLS_STYLE=Basic QML_XHR_ALLOW_FILE_READ=1 \
        $QML_BIN -I "$ROOT/$BENCH_DIR" script/ThinkingBench.qml 2>&1) || rc=$?
    if [ "$rc" -ne 0 ]; then
        printf '%s\n' "$out"
        echo "== bench qml 非零退出 rc=$rc ($scenario -> $shot)" >&2
        exit "$rc"
    fi
    printf '%s\n' "$out" | grep -Ev "^$|Populating font" || true
}

run tour tour.png false false false
run tour tour-light.png true false false
run tour tour-top.png false false true
run snapshot-stream snapshot-stream.png false false false
run stress stress.png false false false
run long long.png false false false
run stream stream.png false true false

# ---- P3-H 泳道（queue/steer 面板 + subagent 下钻 + todo 卡）：build/shots/queue/ ----
# runext：带附加 config 的场景（queue 种子 / open 按类开卡）
QUEUE_DIR="$ROOT/build/shots/queue"
mkdir -p "$QUEUE_DIR"
runext() {
    scenario=$1
    shot=$2
    extra=$3
    echo "== $scenario -> $shot (extra: $extra)"
    printf '{"scenario":"%s","shot":"%s","light":false,"perf":false,"top":false%s}\n' \
        "$scenario" "$shot" "$extra" \
        > "$ROOT/$BENCH_DIR/bench-config.json"
    rc=0
    out=$(QT_QPA_PLATFORM=offscreen QT_QUICK_CONTROLS_STYLE=Basic QML_XHR_ALLOW_FILE_READ=1 \
        $QML_BIN -I "$ROOT/$BENCH_DIR" script/ThinkingBench.qml 2>&1) || rc=$?
    if [ "$rc" -ne 0 ]; then
        printf '%s\n' "$out"
        echo "== bench qml 非零退出 rc=$rc ($scenario -> $shot)" >&2
        exit "$rc"
    fi
    printf '%s\n' "$out" | grep -Ev "^$|Populating font" || true
}
# 暂存面板（注入两条暂存：已暂停徽标 + 双泳道分隔线 + 批注摘要）
runext wave3h "$QUEUE_DIR/queue-paused.png" \
    ',"queue":["先跑 lint 与 qmllint 再继续","补充 todo 快照恢复用例"]'
# subagent 下钻（task 工具行 agent 泳道 + 子会话行展开）
runext wave3h "$QUEUE_DIR/subagent-drill.png" ',"open":["agent","subagent"]'
# todo 卡三态（todo_write 工具行展开 TodoCard：completed / in_progress / pending）
runext wave3h "$QUEUE_DIR/todo-states.png" ',"open":["todo"]'
# todo 快照恢复（resume 后 custom entry 回放 → 独立 todo 行）
runext snapshot-todo-restore "$QUEUE_DIR/todo-restore.png" ''

ls -la "$SHOTS_DIR" "$QUEUE_DIR"
