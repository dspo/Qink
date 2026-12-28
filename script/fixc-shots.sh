#!/bin/sh
# 泳道 C 修复验收截图 + 断言（offscreen，不弹窗）。
# 用法：script/fixc-shots.sh（需先完成一次 cmake 构建）
#
# 泳道 B 修复验收页（FixBShots.qml）的运行说明（评审 N-5：入口隐蔽，无独立
# 脚本——它挂在 mathvisual_shots 目标里，按 argv[1] 切页）：
#   QT_QPA_PLATFORM=offscreen QT_QUICK_BACKEND=software ./build/mathvisual_shots fixb
# 产物落 build/shots/fixb/（默认页用 mathvisual、六图页用 mermaid 同款入口）。
# 产物落 build/shots/fixc/：
#   ⑤ Composer busy 极档 320/384 容纳断言 + 思考档位/发送道菜单开态
#     （U3/I-206，controls 同款通路；访问模式菜单随沙箱面 Phase 2 摘除）
# （①–④ 转录/查找/queue 断言原走 ThinkingBench + 生产 ThinkingSheet，该 sheet
# 已退役删除；Piano 转录重写落地后按新 body 补回。）
# 断言行以 "ASSERT ...=PASS/FAIL" 打印；任一 FAIL 台架非零退出，脚本直通
# 退出码（评审三轮阻断项 5：断言是判据，不是截图装饰）。
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

FIXC_DIR=build/shots/fixc
mkdir -p "$FIXC_DIR"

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

# Composer busy 极档容纳（integrate_shots 既有通路，帧落 fixc/）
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
runshot fixc-menu-effort.png ',"kind":"effortmenu","width":480'
runshot fixc-menu-lane.png ',"kind":"lanemenu","width":480,"busy":true,"text":"草稿"'

ls -la "$FIXC_DIR"
