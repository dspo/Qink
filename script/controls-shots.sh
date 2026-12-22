#!/bin/sh
# Controls 化重构验收截图（offscreen，不弹窗）。
# 用法：script/controls-shots.sh（需先完成一次 cmake 构建）
# 命名说明（评审 N-5 nit，不改目标名）：脚本名 controls-shots，但跑的是
# build/integrate_shots——Controls 化验收沿用 Composer 集成台架的同一 CMake
# 目标（无独立 controls_shots 目标），帧与断言由 config 的 kind 参数区分。
# 产物落 build/shots/controls/：
#   ① 窄宽三档 320/480/664（contain 帧逐帧断言 colLayout 子树不出根卡）
#   ② 多行 4 行（增高链路 lineCount→帽 280 + 键位提示随动不压正文）
#   ③ 菜单 Controls 化（锚定触发钮 + 窗口内定位 = 翻面语义实证）
#   ④ 浅深双套
# 断言行以 "ASSERT <name>: PASS/FAIL" 打印；任一 FAIL 台架非零退出，
# 脚本直通退出码（评审三轮阻断项 5：断言是判据，不是截图装饰）。
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

SHOTS_DIR=build/shots/controls
CONFIG=build/controls-config.json
mkdir -p "$SHOTS_DIR"

# 退出码直通（评审三轮阻断项 5）：捕获二进制 rc，非零即 exit rc——
# 旧写法 `| grep … || true` 吞掉 QML 断言失败退出，「按 FAIL 计数」是死承诺。
# 过滤行只做输出降噪，不再参与退出码。
run() {
    shot=$1
    extra=$2
    echo "== controls -> $shot"
    printf '{"shot":"%s","light":false%s}\n' \
        "$ROOT/$SHOTS_DIR/$shot" "$extra" \
        > "$ROOT/$CONFIG"
    rc=0
    out=$(QT_QUICK_BACKEND=software QML_XHR_ALLOW_FILE_READ=1 \
        "$ROOT/build/integrate_shots" "$ROOT/$CONFIG" 2>&1) || rc=$?
    if [ "$rc" -ne 0 ]; then
        printf '%s\n' "$out"
        echo "== integrate_shots 非零退出 rc=$rc ($shot)" >&2
        exit "$rc"
    fi
    printf '%s\n' "$out" | grep -E "ASSERT|BENCH|warn|失败" || true
}

runlight() {
    shot=$1
    extra=$2
    echo "== controls -> $shot (light)"
    printf '{"shot":"%s","light":true%s}\n' \
        "$ROOT/$SHOTS_DIR/$shot" "$extra" \
        > "$ROOT/$CONFIG"
    rc=0
    out=$(QT_QUICK_BACKEND=software QML_XHR_ALLOW_FILE_READ=1 \
        "$ROOT/build/integrate_shots" "$ROOT/$CONFIG" 2>&1) || rc=$?
    if [ "$rc" -ne 0 ]; then
        printf '%s\n' "$out"
        echo "== integrate_shots 非零退出 rc=$rc ($shot light)" >&2
        exit "$rc"
    fi
    printf '%s\n' "$out" | grep -E "ASSERT|BENCH|warn|失败" || true
}

# ① 窄宽三档（idle；逐帧 containment 断言 + 键位提示窄宽隐藏实证）
run controls-idle-320-dark.png ',"kind":"contain","width":320'
run controls-idle-480-dark.png ',"kind":"contain","width":480'
run controls-idle-664-dark.png ',"kind":"contain","width":664'
runlight controls-idle-664-light.png ',"kind":"contain","width":664'
runlight controls-idle-480-light.png ',"kind":"contain","width":480'

# ①b busy 态窄宽（480 收纳实证）：有草稿=56px split 槽
run controls-busy-480-dark.png ',"kind":"contain","width":480,"busy":true,"text":"草稿"'

# ② 多行 4 行（键位提示在工具条行内随动，不浮不压；含 containment 断言）
run controls-4lines-480-dark.png ',"kind":"contain","width":480,"lines":4'
runlight controls-4lines-664-light.png ',"kind":"contain","width":664,"lines":4'

# ②' busy 极档收纳（fixc U3/I-206）：320/384 busy 帧子件不出根卡断言
#    无草稿=32px 停止钮；有草稿=56px split 槽（320/384/480 双态对照）
run controls-busy-320-dark.png ',"kind":"contain","width":320,"busy":true'
run controls-busy-384-dark.png ',"kind":"contain","width":384,"busy":true'
run controls-busy-split-320-dark.png ',"kind":"contain","width":320,"busy":true,"text":"草稿"'
run controls-busy-split-384-dark.png ',"kind":"contain","width":384,"busy":true,"text":"草稿"'

# ③ 菜单 Controls 化：锚定触发钮弹出 + 窗口内定位（翻面）断言，抓窗口层
run controls-menu-access-dark.png ',"kind":"accessmenu","width":480'
runlight controls-menu-effort-light.png ',"kind":"effortmenu","width":664'
# ③' 发送道动作菜单（split caret 锚定、右缘对齐、上翻）：busy+草稿态弹出断言
run controls-menu-lane-dark.png ',"kind":"lanemenu","width":480,"busy":true,"text":"草稿"'

ls -la "$SHOTS_DIR"
