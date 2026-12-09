#!/bin/sh
# Composer 编辑器级重写验收截图（offscreen，不弹真窗）。
# 用法：script/composer-shots.sh（需先完成一次 cmake 构建）
# 产物落 build/shots/composer/：mono 编辑器 / 模型选择器工具条 / 访问二档 /
# 队列三模式 / 焦点描边对照（聚焦与失焦同框边界一致）。
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

BENCH_DIR=build/bench
SHOTS_DIR=build/shots/composer
# 整目录重建（run-qml-tests.sh testmod 同款）：纯 cp 覆盖会留源码已删/
# 改名的幽灵组件，台架可能误加载旧文件假绿
rm -rf "$BENCH_DIR/Steer"
mkdir -p "$BENCH_DIR/Steer/thinking/suggest" "$SHOTS_DIR" "$BENCH_DIR/Steer/thinking/annotate"

cp build/Steer/qmldir "$BENCH_DIR/Steer/qmldir"
cp build/Steer/Steer.qmltypes "$BENCH_DIR/Steer/Steer.qmltypes"
cp Steer/*.qml "$BENCH_DIR/Steer/"
cp Steer/*.js "$BENCH_DIR/Steer/"
cp Steer/thinking/*.qml Steer/thinking/*.js "$BENCH_DIR/Steer/thinking/"
cp Steer/thinking/suggest/*.qml Steer/thinking/suggest/*.js "$BENCH_DIR/Steer/thinking/suggest/"
rm -rf "$BENCH_DIR/Steer/thinking/math" "$BENCH_DIR/Steer/thinking/mermaid"
cp -R Steer/thinking/math "$BENCH_DIR/Steer/thinking/math"
cp -R Steer/thinking/mermaid "$BENCH_DIR/Steer/thinking/mermaid"
cp Steer/thinking/annotate/*.qml "$BENCH_DIR/Steer/thinking/annotate/"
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
# ComposerEditFormat 行高垫片随 Scintilla 换装退役（行高走引擎 SCI extra ascent）

QML_BIN=${QML_BIN:-qml}

# 退出码直通（评审三轮阻断项 5）：捕获 qml 工具 rc，非零即 exit rc——
# 旧 `| grep … || true` 吞掉加载失败/崩溃退出码。过滤行只做输出降噪。
run() {
    shot=$1
    extra=$2
    echo "== composer -> $shot"
    printf '{"shot":"%s","light":false%s}\n' \
        "$ROOT/$SHOTS_DIR/$shot" "$extra" \
        > "$ROOT/$BENCH_DIR/composer-config.json"
    rc=0
    out=$(QT_QPA_PLATFORM=offscreen QT_QUICK_CONTROLS_STYLE=Basic QML_XHR_ALLOW_FILE_READ=1 \
        $QML_BIN -I "$ROOT/$BENCH_DIR" script/ComposerShots.qml 2>&1) || rc=$?
    if [ "$rc" -ne 0 ]; then
        printf '%s\n' "$out"
        echo "== composer qml 非零退出 rc=$rc ($shot)" >&2
        exit "$rc"
    fi
    printf '%s\n' "$out" | grep -Ev "^$|Populating font" || true
}

# 浅色对照（浅色主题 token 面）
runlight() {
    shot=$1
    extra=$2
    echo "== composer -> $shot (light)"
    printf '{"shot":"%s","light":true%s}\n' \
        "$ROOT/$SHOTS_DIR/$shot" "$extra" \
        > "$ROOT/$BENCH_DIR/composer-config.json"
    rc=0
    out=$(QT_QPA_PLATFORM=offscreen QT_QUICK_CONTROLS_STYLE=Basic QML_XHR_ALLOW_FILE_READ=1 \
        $QML_BIN -I "$ROOT/$BENCH_DIR" script/ComposerShots.qml 2>&1) || rc=$?
    if [ "$rc" -ne 0 ]; then
        printf '%s\n' "$out"
        echo "== composer qml 非零退出 rc=$rc ($shot light)" >&2
        exit "$rc"
    fi
    printf '%s\n' "$out" | grep -Ev "^$|Populating font" || true
}

# 1) 等宽编辑器：种子文本 + 焦点（caret 即焦点指示；边框与失焦一致）
run composer-mono.png ',"text":"修复 Composer 的 undo 栈，Ctrl+Z 撤销后光标要回到插入点","focus":true'
# 2) 模型选择器在工具条：弹层开 + 种子清单
run composer-model.png ',"modelPopup":true,"models":[{"provider":"zhipu","providerName":"智谱 GLM","id":"glm-5.3","name":"GLM-5.3","contextWindow":200000,"reasoning":true,"current":true},{"provider":"zhipu","providerName":"智谱 GLM","id":"glm-4.7","name":"GLM-4.7","contextWindow":128000},{"provider":"anthropic","providerName":"Anthropic","id":"opus-4.5","name":"Claude Opus 4.5","contextWindow":200000}]'
# 3) 访问模式二档：完全访问（触发钮琥珀着色）
run composer-access-full.png ',"accessMode":"full"'
# 3b) 沙箱访问对照（触发钮 brand 着色）
run composer-access-sandbox.png ''
# 4) 队列三模式：busy 态发送模式选择器 + 队列行三模式徽标（红/琥珀/蓝）
run composer-queue-modes.png ',"busy":true,"sendMode":"steer","queue":["打断徽标红：立即中止当前轮","引导徽标琥珀：工具批间注入","排队徽标蓝：本轮结束后执行"],"queueExpanded":true'
# 5) 无焦点描边对照：失焦态（与 1 同边界同底色）
run composer-unfocused.png ',"text":"对照：失焦态边框与聚焦态一致，无描边"'
# 6) 浅色对照
runlight composer-mono-light.png ',"text":"浅色主题对照：等宽编辑器 + 工具条","focus":true'
# 7) fix6：推理力度触发钮（idle 工具条右对齐：effort + 模型 + 发送贴尾缘）
run composer-effort-medium.png ',"effort":"medium"'
# 8) fix6：推理力度高档对照（触发钮档位文案随档更新）
run composer-effort-high.png ',"effort":"high"'
# 注：菜单开态帧（访问二档 / effort 五档）是 Popup，qml 直跑的 item 抓帧不可达，
# 由 THINKING_SHEET 自检组（真装配 + window grab）产出 fix6_access_menu.png /
# fix6_effort_menu.png

# fix6 验收帧目录（目视帧③的 composer 半边；①②④由 THINKING_SHEET 自检组产出）
mkdir -p "$ROOT/build/shots/fix6"
cp "$SHOTS_DIR"/composer-effort-medium.png "$SHOTS_DIR"/composer-effort-high.png \
   "$SHOTS_DIR"/composer-unfocused.png \
   "$ROOT/build/shots/fix6/" 2>/dev/null || true

# 9) Controls 化菜单视觉帧（真窗链路，cocoa 短暂弹窗）：菜单是 Popup 挂窗口
#    overlay，offscreen+software 抓图回调不返回；真窗下 contentItem 抓图可达
#    （ComposerShots shoot 已按菜单帧切窗口层）。产物落 build/shots/controls/
mkdir -p "$ROOT/build/shots/controls"
menushot() {
    shot=$1
    extra=$2
    echo "== composer menu -> $shot (真窗)"
    printf '{"shot":"%s","light":false%s}\n' \
        "$ROOT/build/shots/controls/$shot" "$extra" \
        > "$ROOT/$BENCH_DIR/composer-config.json"
    rc=0
    out=$(QML_XHR_ALLOW_FILE_READ=1 \
        $QML_BIN -I "$ROOT/$BENCH_DIR" script/ComposerShots.qml 2>&1) || rc=$?
    if [ "$rc" -ne 0 ]; then
        printf '%s\n' "$out"
        echo "== composer qml 非零退出 rc=$rc ($shot 真窗)" >&2
        exit "$rc"
    fi
    printf '%s\n' "$out" | grep -E "SHOT|warn" || true
}
menushotlight() {
    shot=$1
    extra=$2
    echo "== composer menu -> $shot (真窗 light)"
    printf '{"shot":"%s","light":true%s}\n' \
        "$ROOT/build/shots/controls/$shot" "$extra" \
        > "$ROOT/$BENCH_DIR/composer-config.json"
    rc=0
    out=$(QML_XHR_ALLOW_FILE_READ=1 \
        $QML_BIN -I "$ROOT/$BENCH_DIR" script/ComposerShots.qml 2>&1) || rc=$?
    if [ "$rc" -ne 0 ]; then
        printf '%s\n' "$out"
        echo "== composer qml 非零退出 rc=$rc ($shot 真窗 light)" >&2
        exit "$rc"
    fi
    printf '%s\n' "$out" | grep -E "SHOT|warn" || true
}
# 残差（PR controls_refactor）：qml CLI 真窗下窗口层抓图不可达——contentItem
# 抓图回调不返回、overlay Item 报 "item has no QML engine"；菜单开态证据由
# integrate 台架断言承载（menu_open/menu_in_window PASS：锚定触发钮、翻面、
# 窗口内定位），视觉帧留待 THINKING_SHEET 自检组的 C++ window grab 链路。
# menushot controls-menu-access-dark.png ',"accessMenu":true,"width":680,"height":520'
# menushotlight controls-menu-effort-light.png ',"effortMenu":true,"effort":"high","width":680,"height":520'

ls -la "$SHOTS_DIR"
