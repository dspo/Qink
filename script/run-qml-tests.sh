#!/bin/sh
# QtQuick.Test 用例跑法（steer_qmltest_runner，offscreen 不弹窗）。
# 原理：Steer 模块按 bench 同构拷进 build/testmod（qrc 化 qmldir 改写后以
# -I 暴露给用例），自定义 runner 注册迁入 C++ 的 QML 单例（Highlight 等）
# 后跑 tests/qml/tst_*.qml；stock qmltestrunner 无法注册 C++ 类型。
# 用法：script/run-qml-tests.sh [tests/qml/tst_X.qml …]（需先完成一次 cmake 构建；
#       参数缺省跑整个 tests/qml）
# 产物：交互拖选截图落 build/shots/finish/（用例内 grabToImage 驱动）。
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

# 主模块 qmldir 产出目录：macOS 在 build/Steer（可执行是 bundle 无撞名）；
# Linux 可执行文件占用了 build/Steer，模块产物挪到 build/Steer-qml
#（CMakeLists 主模块 OUTPUT_DIRECTORY 段）
QMLMOD=build/Steer
[ "$(uname)" = "Darwin" ] || QMLMOD=build/Steer-qml
[ -f "$QMLMOD/qmldir" ] || { echo "需先完成一次 cmake 构建（$QMLMOD/qmldir）" >&2; exit 1; }
RUNNER="$ROOT/build/steer_qmltest_runner"
[ -x "$RUNNER" ] || { echo "找不到 build/steer_qmltest_runner（需先完成一次 cmake 构建）" >&2; exit 1; }

# 副本目录可经 STEER_TESTMOD 覆盖（并行开发者各用一份，不互踩）
TESTMOD="${STEER_TESTMOD:-build/testmod}"
# 整目录重建（评审三轮应修项 6）：旧写法只清 math/mermaid、其余纯 cp 覆盖——
# 源码已删/改名的组件在 testmod 留幽灵文件，用例可能误加载旧组件假绿。
# rm -rf 后全量重拷（qmldir 剥离逻辑不变）。
rm -rf "$TESTMOD/Steer" "$TESTMOD/QuickMirror" "$TESTMOD/StreamDown"
mkdir -p "$TESTMOD/Steer/piano/annotate" "$TESTMOD/Steer/piano/suggest" "$TESTMOD/Steer/quickidea" \
    "$TESTMOD/QuickMirror/Editor" build/shots/finish
mkdir -p "$TESTMOD/StreamDown"

cp "$QMLMOD/qmldir" "$TESTMOD/Steer/qmldir"
cp "$QMLMOD/Steer.qmltypes" "$TESTMOD/Steer/Steer.qmltypes"
cp Steer/*.qml "$TESTMOD/Steer/"
cp Steer/piano/*.qml "$TESTMOD/Steer/piano/"
# 生产 thinking 子树（math/mermaid/annotate/suggest）整树随拷贝
#（目录已重建，无幽灵残留，直接 cp -R）
cp -R Steer/piano/math "$TESTMOD/Steer/piano/math"
cp -R Steer/piano/mermaid "$TESTMOD/Steer/piano/mermaid"
cp Steer/piano/annotate/*.qml "$TESTMOD/Steer/piano/annotate/"
# QuoteComposer 经模块 singleton 加载链拉起 suggest 子树：qml 随拷贝
cp Steer/piano/suggest/*.qml "$TESTMOD/Steer/piano/suggest/"
# 编辑器子树（Composer → EditorInput 换装）：源拷贝 + QuickMirror.Editor
# 同签名垫片（C++ QML 模块在自定义 runner 注不了，垫片模块放 import 根下）
mkdir -p "$TESTMOD/Steer/piano/editor"
cp Steer/piano/editor/EditorInput.qml "$TESTMOD/Steer/piano/editor/"
# QuickIdea 弹层/预览用例（tst_QuickIdeaMarkdown）：quickidea 子树随拷，controller/
# hover 由 runner 以测试替身注册（tests/support/quickidea_qml_mocks.h）
cp Steer/quickidea/*.qml "$TESTMOD/Steer/quickidea/"
cp script/bench-shims/QuickMirror/Editor/EditorView.qml script/bench-shims/QuickMirror/Editor/qmldir "$TESTMOD/QuickMirror/Editor/"
cp libs/streamdown/qml/*.qml "$TESTMOD/StreamDown/"
# 复用 qt_add_qml_module 产出的 qmldir（避免手写清单与模块漂移）：
# 去掉可执行/插件/typeinfo 与 prefer 行，重写版本号与 qml/ 相对路径。
sed -e '/^prefer /d' -e '/^linktarget /d' -e '/^optional plugin /d' \
    -e '/^classname /d' -e '/^typeinfo /d' -e 's/ 1\.0 / /' -e 's| qml/| |g' \
    "$ROOT/build/StreamDown/qmldir" > "$TESTMOD/StreamDown/qmldir"
sed -e '/^prefer /d' -e 's/ 1\.0 / /' -e 's| Steer/| |g' \
    "$TESTMOD/Steer/qmldir" > "$TESTMOD/Steer/qmldir.tmp"
mv "$TESTMOD/Steer/qmldir.tmp" "$TESTMOD/Steer/qmldir"

# 可选参数：只跑指定用例文件（相对仓库根），缺省跑整个 tests/qml
INPUTS="$ROOT/tests/qml"
if [ "$#" -gt 0 ]; then
    INPUTS=""
    for f in "$@"; do INPUTS="$INPUTS $ROOT/$f"; done
fi
QT_QPA_PLATFORM=offscreen QT_QUICK_CONTROLS_STYLE=Basic \
    "$RUNNER" -import "$ROOT/$TESTMOD" -input $INPUTS

# ---- P3 泳道 J：IME 守卫用例不在本脚本跑 ----
# tests/ime/tst_ImeGuards.qml 需要 SteerIme/ImeInject（QInputMethodEvent 合成
# 注入的 C++ 单例），qmltestrunner 注不了类型——由 ime_guards_runner（根
# CMakeLists ime_guards_qmltest 目标）-input tests/ime -import build/testmod
# 承跑（ctest -R ime_guards_qmltest）。实测 qmltestrunner -input 会递归子目录，
# 故该组用例独立在 tests/ime/（不入 tests/qml/），本脚本天然不见它。
# 顺手备好泳道截图目录：
mkdir -p build/shots/approval_ime
