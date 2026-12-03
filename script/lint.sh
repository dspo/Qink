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

LINT_DIR=build/lint/Steer
rm -rf "$LINT_DIR"
mkdir -p "$LINT_DIR/thinking/suggest" "$LINT_DIR/thinking/annotate"

cp build/Steer/qmldir "$LINT_DIR/qmldir"
cp build/Steer/Steer.qmltypes "$LINT_DIR/Steer.qmltypes"
cp Steer/*.qml "$LINT_DIR/"
# thinking/ 子目录同构拷贝（qmldir 里条目是 Steer/thinking/X.qml，改写后相对路径命中）
cp Steer/thinking/*.qml Steer/thinking/*.js "$LINT_DIR/thinking/"
# thinking/suggest/ 子目录同构拷贝（Composer 以相对导入 import "suggest" 引用）
cp Steer/thinking/suggest/*.qml Steer/thinking/suggest/*.js "$LINT_DIR/thinking/suggest/"
# math/ 与 mermaid/ 子目录整树拷贝（MarkdownBlocks 静态 import "math"/"mermaid"，
# vendor JS 与字体随目录就位；bench-only 验收页也一并过 lint）
cp -R Steer/thinking/math "$LINT_DIR/thinking/math"
cp -R Steer/thinking/mermaid "$LINT_DIR/thinking/mermaid"
cp Steer/thinking/annotate/*.qml "$LINT_DIR/thinking/annotate/"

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
OUT=$(qmllint -i "$LINT_DIR/qmldir" "$LINT_DIR"/*.qml "$LINT_DIR"/thinking/*.qml \
    "$LINT_DIR"/thinking/suggest/*.qml "$LINT_DIR"/thinking/math/*.qml \
    "$LINT_DIR"/thinking/mermaid/*.qml 2>&1) || rc=$?
if [ -n "$OUT" ]; then
    echo "$OUT"
elif [ "$rc" -ne 0 ]; then
    echo "qmllint 退出码 $rc（无诊断输出）" >&2
fi
[ "$rc" -eq 0 ] || exit 1
