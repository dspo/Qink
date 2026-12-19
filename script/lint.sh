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

# ---- host 边界守卫（docs/subapp-framework.md §3.2 红线 3 / §11.5，评审 th_PYQ31R）----
# host/metrics 不得 include 应用头（依赖方向 app → host，永不反向）；纯源码 grep，
# 无需构建，先走失败得最快（与 make lint 的 thinking 边界守卫同款 sibling）。
# LoginShellEnv.h 是共享机制白名单（SidecarRuntime 与集成终端共用），放行。
sh script/check-host-boundary.sh

LINT_DIR=build/lint/Steer
rm -rf "$LINT_DIR"
mkdir -p "$LINT_DIR/thinking/suggest" "$LINT_DIR/thinking/annotate" "$LINT_DIR/thinking/editor"
mkdir -p "$LINT_DIR/quickidea"

cp build/Steer/qmldir "$LINT_DIR/qmldir"
cp build/Steer/Steer.qmltypes "$LINT_DIR/Steer.qmltypes"
cp Steer/*.qml "$LINT_DIR/"
# 模块根 .js（GlyphTable.js 字形表）：qmldir 条目与相对 import 的解析落点
# thinking/ 子目录同构拷贝（qmldir 里条目是 Steer/thinking/X.qml，改写后相对路径命中）
cp Steer/thinking/*.qml "$LINT_DIR/thinking/"
# thinking/suggest/ 子目录同构拷贝（Composer 以相对导入 import "suggest" 引用）
cp Steer/thinking/suggest/*.qml "$LINT_DIR/thinking/suggest/"
# math/ 与 mermaid/ 子目录整树拷贝（MarkdownBlocks 静态 import "math"/"mermaid"，
# vendor JS 与字体随目录就位；bench-only 验收页也一并过 lint）
cp -R Steer/thinking/math "$LINT_DIR/thinking/math"
cp -R Steer/thinking/mermaid "$LINT_DIR/thinking/mermaid"
cp Steer/thinking/annotate/*.qml "$LINT_DIR/thinking/annotate/"
# thinking/editor/ 子目录同构拷贝（Composer 输入区 EditorInput 包装面）
cp Steer/thinking/editor/*.qml "$LINT_DIR/thinking/editor/"
# quickidea/ 子目录同构拷贝（QuickIdea 原型 Sheet 组件）
cp Steer/quickidea/*.qml "$LINT_DIR/quickidea/"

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
OUT=$(qmllint -I "$ROOT/build" -i "$LINT_DIR/qmldir" "$LINT_DIR"/*.qml "$LINT_DIR"/thinking/*.qml \
    "$LINT_DIR"/thinking/suggest/*.qml "$LINT_DIR"/thinking/math/*.qml \
    "$LINT_DIR"/thinking/mermaid/*.qml "$LINT_DIR"/thinking/annotate/*.qml \
    "$LINT_DIR"/thinking/editor/*.qml "$LINT_DIR"/quickidea/*.qml 2>&1) || rc=$?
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
OUT2=$(qmllint -I "$ROOT/build/lint" -I "$ROOT/build" \
    script/ThinkingBench.qml script/FixaShots.qml \
    script/ComposerShots.qml script/AnnotateShots.qml script/EditForkShots.qml \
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
