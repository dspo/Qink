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
mkdir -p "$BENCH_DIR/Steer/thinking/suggest" "$SHOTS_DIR" "$BENCH_DIR/Steer/thinking/annotate"

cp build/Steer/qmldir "$BENCH_DIR/Steer/qmldir"
cp build/Steer/Steer.qmltypes "$BENCH_DIR/Steer/Steer.qmltypes"
cp Steer/*.qml "$BENCH_DIR/Steer/"
cp Steer/thinking/*.qml Steer/thinking/*.js "$BENCH_DIR/Steer/thinking/"
cp Steer/thinking/suggest/*.qml Steer/thinking/suggest/*.js "$BENCH_DIR/Steer/thinking/suggest/"
rm -rf "$BENCH_DIR/Steer/thinking/math" "$BENCH_DIR/Steer/thinking/mermaid"
cp -R Steer/thinking/math "$BENCH_DIR/Steer/thinking/math"
cp -R Steer/thinking/mermaid "$BENCH_DIR/Steer/thinking/mermaid"
cp Steer/thinking/annotate/*.qml "$BENCH_DIR/Steer/thinking/annotate/"
sed -e '/^prefer /d' -e 's/ 1\.0 / /' -e 's| Steer/| |g' "$BENCH_DIR/Steer/qmldir" > "$BENCH_DIR/Steer/qmldir.tmp"
mv "$BENCH_DIR/Steer/qmldir.tmp" "$BENCH_DIR/Steer/qmldir"

QML_BIN=${QML_BIN:-qml}

run() {
    shot=$1
    extra=$2
    echo "== composer -> $shot"
    printf '{"shot":"%s","light":false%s}\n' \
        "$ROOT/$SHOTS_DIR/$shot" "$extra" \
        > "$ROOT/$BENCH_DIR/composer-config.json"
    QT_QPA_PLATFORM=offscreen QT_QUICK_CONTROLS_STYLE=Basic QML_XHR_ALLOW_FILE_READ=1 \
        $QML_BIN -I "$ROOT/$BENCH_DIR" script/ComposerShots.qml 2>&1 | grep -Ev "^$|Populating font" || true
}

# 浅色对照（浅色主题 token 面）
runlight() {
    shot=$1
    extra=$2
    echo "== composer -> $shot (light)"
    printf '{"shot":"%s","light":true%s}\n' \
        "$ROOT/$SHOTS_DIR/$shot" "$extra" \
        > "$ROOT/$BENCH_DIR/composer-config.json"
    QT_QPA_PLATFORM=offscreen QT_QUICK_CONTROLS_STYLE=Basic QML_XHR_ALLOW_FILE_READ=1 \
        $QML_BIN -I "$ROOT/$BENCH_DIR" script/ComposerShots.qml 2>&1 | grep -Ev "^$|Populating font" || true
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

ls -la "$SHOTS_DIR"
