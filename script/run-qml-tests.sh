#!/bin/sh
# QtQuick.Test 用例跑法（qmltestrunner，offscreen 不弹窗）。
# 原理：Steer 模块按 bench 同构拷进 build/testmod（qrc 化 qmldir 改写后以
# -I 暴露给用例），qmltestrunner 跑 tests/qml/tst_*.qml。
# 用法：script/run-qml-tests.sh（需先完成一次 cmake 构建）
# 产物：交互拖选截图落 build/shots/finish/（用例内 grabToImage 驱动）。
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

[ -f build/Steer/qmldir ] || { echo "需先完成一次 cmake 构建（build/Steer/qmldir）" >&2; exit 1; }
[ -x "$(command -v qmltestrunner)" ] || { echo "找不到 qmltestrunner（需 Qt bin 在 PATH）" >&2; exit 1; }

TESTMOD=build/testmod
mkdir -p "$TESTMOD/Steer/thinking/annotate" "$TESTMOD/Steer/thinking/suggest" build/shots/finish

cp build/Steer/qmldir "$TESTMOD/Steer/qmldir"
cp build/Steer/Steer.qmltypes "$TESTMOD/Steer/Steer.qmltypes"
cp Steer/*.qml "$TESTMOD/Steer/"
cp Steer/thinking/*.qml Steer/thinking/*.js "$TESTMOD/Steer/thinking/"
# 生产 MarkdownBlocks 静态 import "math"/"mermaid"：子目录整树随拷贝
rm -rf "$TESTMOD/Steer/thinking/math" "$TESTMOD/Steer/thinking/mermaid"
cp -R Steer/thinking/math "$TESTMOD/Steer/thinking/math"
cp -R Steer/thinking/mermaid "$TESTMOD/Steer/thinking/mermaid"
cp Steer/thinking/annotate/*.qml "$TESTMOD/Steer/thinking/annotate/"
# QuoteComposer 经模块 singleton 加载链拉起 suggest 子树：qml + js 随拷贝
cp Steer/thinking/suggest/*.qml Steer/thinking/suggest/*.js "$TESTMOD/Steer/thinking/suggest/"
sed -e '/^prefer /d' -e 's/ 1\.0 / /' -e 's| Steer/| |g' "$TESTMOD/Steer/qmldir" > "$TESTMOD/Steer/qmldir.tmp"
mv "$TESTMOD/Steer/qmldir.tmp" "$TESTMOD/Steer/qmldir"

QT_QPA_PLATFORM=offscreen QT_QUICK_CONTROLS_STYLE=Basic \
    qmltestrunner -import "$ROOT/$TESTMOD" -input "$ROOT/tests/qml"

# ---- P3 泳道 J：IME 守卫用例不在本脚本跑 ----
# tests/ime/tst_ImeGuards.qml 需要 SteerIme/ImeInject（QInputMethodEvent 合成
# 注入的 C++ 单例），qmltestrunner 注不了类型——由 ime_guards_runner（根
# CMakeLists ime_guards_qmltest 目标）-input tests/ime -import build/testmod
# 承跑（ctest -R ime_guards_qmltest）。实测 qmltestrunner -input 会递归子目录，
# 故该组用例独立在 tests/ime/（不入 tests/qml/），本脚本天然不见它。
# 顺手备好泳道截图目录：
mkdir -p build/shots/approval_ime
