#!/bin/sh
# 泳道 C 修复验收截图 + 断言（offscreen，不弹窗）。
# 用法：script/fixc-shots.sh（需先完成一次 cmake 构建）
#
# 泳道 B 修复验收页（FixBShots.qml）的运行说明（评审 N-5：入口隐蔽，无独立
# 脚本——它挂在 mathvisual_shots 目标里，按 argv[1] 切页）：
#   QT_QPA_PLATFORM=offscreen QT_QUICK_BACKEND=software ./build/mathvisual_shots fixb
# 产物落 build/shots/fixb/（默认页用 mathvisual、六图页用 mermaid 同款入口）。
# 产物落 build/shots/fixc/：
#   ① 生产 stress 转录：左侧 rail 有刻度且隐藏轮头（turn_headers_hidden / rail_items）
#   ② 查找命中（find_hits / findbar_contained）
#   ③ FindBar 计数态不溢宿主（I-107 断言 findbar_contained）
#   ④ queue 芯片收折 +N 与 bottomInset 补偿（I-401/I-402 断言）
#   ⑤ Composer busy 极档 320/384 容纳断言 + 菜单开态（U3/I-206，controls 同款通路）
# 断言行以 "ASSERT ...=PASS/FAIL" 打印；任一 FAIL 台架非零退出，脚本直通
# 退出码（评审三轮阻断项 5：断言是判据，不是截图装饰）。
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

FIXC_DIR=build/shots/fixc
BENCH_DIR=build/bench
CONFIG=build/bench/bench-config.json
# 整目录重建（run-qml-tests.sh testmod 同款）：纯 cp 覆盖会留源码已删/
# 改名的幽灵组件，台架可能误加载旧文件假绿
rm -rf "$BENCH_DIR/Steer" "$BENCH_DIR/QuickMirror"
mkdir -p "$FIXC_DIR" "$BENCH_DIR/Steer/thinking/suggest" "$BENCH_DIR/Steer/thinking/annotate" "$BENCH_DIR/Steer/thinking/editor" "$BENCH_DIR/QuickMirror/Editor"

# bench 源拷贝（与 thinking-shots.sh 同构）
cp build/Steer/qmldir "$BENCH_DIR/Steer/qmldir"
cp build/Steer/Steer.qmltypes "$BENCH_DIR/Steer/Steer.qmltypes"
cp Steer/*.qml "$BENCH_DIR/Steer/"
cp Steer/thinking/*.qml "$BENCH_DIR/Steer/thinking/"
cp Steer/thinking/suggest/*.qml "$BENCH_DIR/Steer/thinking/suggest/"
rm -rf "$BENCH_DIR/Steer/thinking/math" "$BENCH_DIR/Steer/thinking/mermaid"
cp -R Steer/thinking/math "$BENCH_DIR/Steer/thinking/math"
cp -R Steer/thinking/mermaid "$BENCH_DIR/Steer/thinking/mermaid"
cp Steer/thinking/annotate/*.qml "$BENCH_DIR/Steer/thinking/annotate/"
cp Steer/thinking/editor/EditorInput.qml "$BENCH_DIR/Steer/thinking/editor/"
cp script/bench-shims/QuickMirror/Editor/EditorView.qml script/bench-shims/QuickMirror/Editor/qmldir "$BENCH_DIR/QuickMirror/Editor/"
sed -e '/^prefer /d' -e 's/ 1\.0 / /' -e 's| Steer/| |g' \
    "$BENCH_DIR/Steer/qmldir" > "$BENCH_DIR/Steer/qmldir.tmp"
mv "$BENCH_DIR/Steer/qmldir.tmp" "$BENCH_DIR/Steer/qmldir"

QML_BIN=${QML_BIN:-$ROOT/build/steer_qml_runner}

# 台架仅做 shim 的 C++ 单例在 QML 直跑环境不可用（既有已知项）；其余 QML
# 错误（新单例/组件缺失等）一律 fail，避免 grep 仅看 ASSERT 时静默放过。
check_qml_errors() {
    errs=$(printf '%s\n' "$1" | grep -E "ReferenceError|TypeError|is not a type|failed to load component" \
        | grep -v -E "MermaidService is not defined|AnsiHighlighter is not defined" || true)
    if [ -n "$errs" ]; then
        printf '%s\n' "$errs"
        echo "== fixc QML 错误 ($2)" >&2
        exit 1
    fi
}

# 退出码直通（评审三轮阻断项 5）：qml 工具按 QML 侧 Qt.exit 退出——
# ASSERT FAIL 累计 failCount → exit 1；旧 `| grep … || true` 吞码。
runbench() {
    shot=$1
    extra=$2
    echo "== bench -> $shot (extra: $extra)"
    printf '{"scenario":"stress","shot":"%s/%s","light":false,"perf":false,"top":false,"assert":true%s}\n' \
        "$ROOT/$FIXC_DIR" "$shot" "$extra" \
        > "$ROOT/$CONFIG"
    rc=0
    out=$(QT_QPA_PLATFORM=offscreen QT_QUICK_CONTROLS_STYLE=Basic QML_XHR_ALLOW_FILE_READ=1 \
        $QML_BIN -I "$ROOT/$BENCH_DIR" script/ThinkingBench.qml 2>&1) || rc=$?
    if [ "$rc" -ne 0 ]; then
        printf '%s\n' "$out"
        echo "== fixc qml 非零退出 rc=$rc ($shot)" >&2
        exit "$rc"
    fi
    check_qml_errors "$out" "$shot"
    printf '%s\n' "$out" | grep -E "ASSERT|FAIL" || true
}

runqueue() {
    shot=$1
    extra=$2
    echo "== bench -> $shot (extra: $extra)"
    printf '{"scenario":"tour","shot":"%s/%s","light":false,"perf":false,"top":false,"assert":true%s}\n' \
        "$ROOT/$FIXC_DIR" "$shot" "$extra" \
        > "$ROOT/$CONFIG"
    rc=0
    out=$(QT_QPA_PLATFORM=offscreen QT_QUICK_CONTROLS_STYLE=Basic QML_XHR_ALLOW_FILE_READ=1 \
        $QML_BIN -I "$ROOT/$BENCH_DIR" script/ThinkingBench.qml 2>&1) || rc=$?
    if [ "$rc" -ne 0 ]; then
        printf '%s\n' "$out"
        echo "== fixc qml 非零退出 rc=$rc ($shot)" >&2
        exit "$rc"
    fi
    check_qml_errors "$out" "$shot"
    printf '%s\n' "$out" | grep -E "ASSERT|FAIL" || true
}

# ① 生产 stress 转录：rail 刻度存在且隐藏轮头不占可见高度
runbench fixc-rail-stress.png ''
# ② 查找命中（命中只落可见行，FindBar 计数在位）
runbench fixc-find-stress.png ',"query":"边界条件"'
# ③ FindBar 计数态（多命中计数撑宽不溢宿主）
runbench fixc-findbar-count.png ',"query":"轮"'
# ④ queue 芯片收折 +N / bottomInset（tour + 6 条长消息）
runqueue fixc-queue-chips.png ',"queue":["先跑 lint 与 qmllint 再继续，顺带核对 qmldir 单例声明","补充 subagent 下钻用例并回放验证","把 FindBar 防抖抽成可复用计时器","核对 diff 行号漂移修复的解析分支","生成交叉编译产物清单","准备发版说明草稿"]'

# ⑤ Composer busy 极档容纳（integrate_shots 既有通路，帧落 fixc/）
runshot() {
    shot=$1
    extra=$2
    echo "== integrate -> $shot (extra: $extra)"
    printf '{"shot":"%s/%s","light":false%s}\n' \
        "$ROOT/$FIXC_DIR" "$shot" "$extra" \
        > "$ROOT/build/controls-config.json"
    rc=0
    out=$(QT_QUICK_BACKEND=software QML_XHR_ALLOW_FILE_READ=1 \
        "$ROOT/build/integrate_shots" "$ROOT/build/controls-config.json" 2>&1) || rc=$?
    if [ "$rc" -ne 0 ]; then
        printf '%s\n' "$out"
        echo "== integrate_shots 非零退出 rc=$rc ($shot)" >&2
        exit "$rc"
    fi
    check_qml_errors "$out" "$shot"
    printf '%s\n' "$out" | grep -E "ASSERT|FAIL" || true
}
runshot fixc-composer-busy-320.png ',"kind":"contain","width":320,"busy":true'
runshot fixc-composer-busy-384.png ',"kind":"contain","width":384,"busy":true'
runshot fixc-composer-busy-480.png ',"kind":"contain","width":480,"busy":true'
runshot fixc-composer-idle-320.png ',"kind":"contain","width":320'
runshot fixc-menu-access.png ',"kind":"accessmenu","width":480'
runshot fixc-menu-effort.png ',"kind":"effortmenu","width":480'
runshot fixc-menu-lane.png ',"kind":"lanemenu","width":480,"busy":true,"text":"草稿"'

ls -la "$FIXC_DIR"
