#!/bin/sh
# qmllint 全量检查（qt-qml 技能要求的确定性门槛）。
# 用法：script/lint.sh   （需先完成一次 cmake 构建）
# 原理：qmllint 只有在「模块目录里有 qmldir」时才能正确解析 singleton 成员。
# 构建产物的 qmldir 指向 qrc，因此这里在 build/lint/Steer 生成一份
# 指向源码拷贝的 lint 副本（qmldir + qmltypes + 全部 QML 源文件）。
# 可移植：qmllint 从 PATH 找（macOS Homebrew 与 CI 的 Qt 安装目录都在 PATH），
# qmldir 改写用「sed 重定向 + mv」而不是 sed -i（BSD/GNU 语法不兼容）。
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

# STEER_LINT_SKIP_GUARDS=1：开发期只跑 qmllint（跳过下面的源码 grep 守卫），供并行
# 开发者在自己的 lint 副本目录上迭代尚未登记 CMake 的新 QML；门禁（make lint / CI）
# 不得设该变量。
if [ "${STEER_LINT_SKIP_GUARDS:-0}" != "1" ]; then

# ---- host 边界守卫（docs/subapp-framework.md §3.2 红线 3 / §11.5，评审 th_PYQ31R）----
# host/metrics 不得 include 应用头（依赖方向 app → host，永不反向）；纯源码 grep，
# 无需构建，先走失败得最快（与 make lint 的边界守卫同款 sibling）。
# LoginShellEnv.h 是共享机制白名单（SidecarRuntime 与集成终端共用），放行。
sh script/check-host-boundary.sh

# ---- 旧 Markdown 桥退役守卫（issues-1223 #4）----
# QuickIdea 弹层/预览改走 StreamDown StreamRichText 后，Steer/ libs/ script/ src/ 与根
# CMakeLists 活代码不得再出现 MarkdownCompat / escapeHtmlTags / Text(.Edit).MarkdownText（注释与
# *.md 豁免，口径见脚本头注）。纯源码 grep，无需构建，与 host 边界守卫同为快速失败。
python3 script/check-markdown-bridge-retired.py

# ---- Steer QML 主模块登记守卫 ----
# 被其他 Steer QML 引用的类型，源文件必须在主模块 qt_add_qml_module(Steer …) QML_FILES 里：
# run-qml-tests.sh 整目录拷进 testmod、qmllint 按目录解析类型，都抓不到 CMake 漏登记，
# 只在真机 qrc 模块里表现为 Type X unavailable。解析 CMakeLists 文本，无需构建。
python3 script/check-steer-qml-registered.py

fi  # STEER_LINT_SKIP_GUARDS

# lint 副本目录可经 STEER_LINT_DIR 覆盖（并行开发各用一份，不互踩）
LINT_DIR="${STEER_LINT_DIR:-build/lint/Steer}"
rm -rf "$LINT_DIR"
mkdir -p "$LINT_DIR/piano/suggest" "$LINT_DIR/piano/annotate" "$LINT_DIR/piano/editor"
mkdir -p "$LINT_DIR/quickidea"

# 模块产物目录分平台：Linux 的可执行文件占用了 build/Steer，QML 模块挪到
# build/Steer-qml（CMakeLists 的 STEER_QML_MODULE_DIR；run-qml-tests.sh 同款取法）
QMLMOD=build/Steer
[ "$(uname)" = "Darwin" ] || QMLMOD=build/Steer-qml
if [ ! -f "$QMLMOD/qmldir" ] || [ ! -f "$QMLMOD/Steer.qmltypes" ]; then
    echo "需先完成一次 cmake 构建（$QMLMOD/qmldir）" >&2
    exit 1
fi
cp "$QMLMOD/qmldir" "$LINT_DIR/qmldir"
cp "$QMLMOD/Steer.qmltypes" "$LINT_DIR/Steer.qmltypes"
cp Steer/*.qml "$LINT_DIR/"
# 模块根 .js（GlyphTable.js 字形表）：qmldir 条目与相对 import 的解析落点
# piano/ 子目录同构拷贝（qmldir 里条目是 Steer/piano/X.qml，改写后相对路径命中）
cp Steer/piano/*.qml "$LINT_DIR/piano/"
# piano/suggest/ 子目录同构拷贝（Composer 以相对导入 import "suggest" 引用）
cp Steer/piano/suggest/*.qml "$LINT_DIR/piano/suggest/"
# math/ 与 mermaid/ 子目录整树拷贝（StreamHost 组件引用 math/mermaid，
# vendor JS 与字体随目录就位；bench-only 验收页也一并过 lint）
cp -R Steer/piano/math "$LINT_DIR/piano/math"
cp -R Steer/piano/mermaid "$LINT_DIR/piano/mermaid"
cp Steer/piano/annotate/*.qml "$LINT_DIR/piano/annotate/"
# piano/editor/ 子目录同构拷贝（Composer 输入区 EditorInput 包装面）
cp Steer/piano/editor/*.qml "$LINT_DIR/piano/editor/"
# quickidea/ 子目录同构拷贝（QuickIdea 原型 Sheet 组件）
cp Steer/quickidea/*.qml "$LINT_DIR/quickidea/"

# StreamDown 模块 QML 同口径纳入门禁（StreamRichText 等）；构建产物的 qmldir 经同样
# 改写后指向源码拷贝，typeinfo 文件名须与 qmldir 的 typeinfo 行一致
SD_LINT_DIR="${STEER_LINT_DIR_SD:-build/lint-streamdown/StreamDown}"
rm -rf "$(dirname "$SD_LINT_DIR")"
mkdir -p "$SD_LINT_DIR"
cp libs/streamdown/qml/*.qml "$SD_LINT_DIR/"
cp build/StreamDown/streamdown_quick.qmltypes "$SD_LINT_DIR/"
sed -e '/^prefer /d' -e '/^linktarget /d' -e '/^optional plugin /d' -e 's/ 1\.0 / /' \
    -e 's| qml/| |g' build/StreamDown/qmldir > "$SD_LINT_DIR/qmldir"

# 源码路径改写：去掉版本号与 Steer/ 前缀（保留 typeinfo，它声明 C++ singleton）
sed -e '/^prefer /d' -e 's/ 1\.0 / /' -e 's| Steer/| |g' "$LINT_DIR/qmldir" > "$LINT_DIR/qmldir.tmp"
mv "$LINT_DIR/qmldir.tmp" "$LINT_DIR/qmldir"

# qmllint 诊断走 stderr，门槛必须既看退出码也留诊断：
# - 诊断 2>&1 并入（qmllint 诊断不上 stdout，只抓 stdout 的旧写法 warning
#   一律放行，「确定性门槛」形同虚设）
# - set -e 下命令替换非零退出会先于 echo 把诊断连同脚本一起吞掉（error 级
#   语法/导入错就此静默），必须先 || rc=$? 接住退出码再输出
# - .qmllint.ini 定档：MaxWarnings=0 让告警参与退出码；OnlyExplicitCategories=
#   true 锁定类别清单，brew 浮动升级 Qt 冒出的新告警类别不偷袭门槛
rc=0
OUT=$(qmllint -I "$ROOT/build" -i "$LINT_DIR/qmldir" "$LINT_DIR"/*.qml "$LINT_DIR"/piano/*.qml \
    "$LINT_DIR"/piano/suggest/*.qml "$LINT_DIR"/piano/math/*.qml \
    "$LINT_DIR"/piano/mermaid/*.qml "$LINT_DIR"/piano/annotate/*.qml \
    "$LINT_DIR"/piano/editor/*.qml "$LINT_DIR"/quickidea/*.qml 2>&1) || rc=$?
# StreamDown 模块 QML（同一 .qmllint.ini 定档）
rc_sd=0
OUT_SD=$(qmllint -I "$ROOT/$(dirname "$SD_LINT_DIR")" -I "$ROOT/build" -i "$SD_LINT_DIR/qmldir" \
    "$SD_LINT_DIR"/*.qml 2>&1) || rc_sd=$?
if [ -n "$OUT_SD" ]; then
    echo "$OUT_SD"
elif [ "$rc_sd" -ne 0 ]; then
    echo "qmllint StreamDown 模块退出码 $rc_sd（无诊断输出）" >&2
fi
[ "$rc_sd" -eq 0 ] || exit 1
if [ -n "$OUT" ]; then
    echo "$OUT"
elif [ "$rc" -ne 0 ]; then
    echo "qmllint 退出码 $rc（无诊断输出）" >&2
fi
[ "$rc" -eq 0 ] || exit 1

# ---- 台架门禁扩面（评审三轮应修项）：script 全量台架 QML 纳入 qmllint ----
# import Steer 经 -I build/lint 命中上面的源码拷贝（qmldir 改写 + typeinfo）。
# 范围注记：
# - bench-shims/QuickMirror/Editor/EditorView.qml 已治本（包 TextEdit 的
#   FocusScope，无继承冒充/属性覆写），纳入本门禁无豁免。
# - .js 面：qmllint 只 lint QML 不 lint .js（仓库惯例；js 由 qmltest 与台架
#   运行行使覆盖），此处拷贝 .js 仅为 import 解析。
# - 台架确属豁免的告警用行内 `// qmllint disable <类别>` 局部豁免并注明
#   （上下文属性注入 / Loader.item 静态 QObject / TsShots 运行期注册 C++
#   模块无 qmldir），禁全局放宽。
rc2=0
OUT2=$(qmllint -I "$ROOT/$(dirname "$LINT_DIR")" -I "$ROOT/build" \
    script/AnnotateShots.qml \
    script/editor/EditorShots.qml script/integrate/IntegrateShots.qml \
    script/fixb/FixBShots.qml script/mathvisual/MathVisualShots.qml \
    script/render2/Render2Shots.qml script/ts/TsShotsView.qml \
    script/bench-shims/QuickMirror/Editor/EditorView.qml 2>&1) || rc2=$?
if [ -n "$OUT2" ]; then
    echo "$OUT2"
elif [ "$rc2" -ne 0 ]; then
    echo "qmllint 台架扩面退出码 $rc2（无诊断输出）" >&2
fi
[ "$rc2" -eq 0 ] || exit 1

# ---- sub-app 分派漂移守卫（docs/subapp-framework.md §6.2/§11.5）----
# manifest kinds ≡ SheetHost bodyByKind 分派表 keys（双向），漂移 exit 1
# 列差异。守卫纯函数面的正反例在 check-surface-dispatch.test.ts（bun test
# 根链 script/ 段承跑）。
bun script/check-surface-dispatch.ts
