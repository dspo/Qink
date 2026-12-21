#!/bin/sh
# 数学台架截图采集（QuickTeX 差分验收用）：在当前仓库树的构建产物上跑
# mathvisual（默认 + fixb）、render2 两个台架可执行文件与 MathShots 页，
# 产物汇总拷到输出目录。改动前后各跑一次同一脚本，cmp 逐字节比对。
#
# 已知不稳定项：mathvisual/sum-baseline-probe.png 由定时器触发时抓帧，文字
# 亚像素抗锯齿的取整在同一构建的重复运行间会抖动（差异为个位像素行内的
# 灰阶分布，字形与布局不变），逐字节比对时不计；其余产物应逐字节一致。
#
# 用法（在待采集的仓库根执行；需先完成 cmake 构建）：
#   sh script/quicktex/capture-math-shots.sh <build目录> <输出目录>
# QT_QPA_PLATFORM=offscreen 不弹窗。
set -e
ROOT=$(pwd)
BUILD=${1:?用法: capture-math-shots.sh <build目录> <输出目录>}
OUT=${2:?用法: capture-math-shots.sh <build目录> <输出目录>}
BENCH="$BUILD/bench"
SHOTS="mathvisual mathmermaid render2 fixb"

# 旧产物挪走而非删除：台架按固定名覆写，残留文件会让比对口径失真
STALE="${TMPDIR:-/tmp}/quicktex-shots-prev-$$"
mkdir -p "$STALE"
for d in $SHOTS; do
    if [ -d "build/shots/$d" ]; then
        mv "build/shots/$d" "$STALE/$d"
    fi
done

# 非零退出的台架记录在案、不中止（后续台架照跑），其产物不参与比对。
# 台架名与产物目录同名。
FAILED=""

run_bench() {
    name=$1
    shift
    echo "== $name"
    rc=0
    QT_QPA_PLATFORM=offscreen "$@" || rc=$?
    if [ "$rc" -ne 0 ]; then
        echo "== $name 非零退出 rc=$rc（产物不参与比对）" >&2
        FAILED="$FAILED $name"
    fi
}

run_bench mathvisual "$BUILD/mathvisual_shots"
run_bench fixb "$BUILD/mathvisual_shots" fixb
run_bench render2 "$BUILD/render2_shots"

# MathShots 页：bench 拷贝 + qml 工具直跑（script/thinking-shots.sh 同款准备）
rm -rf "$BENCH/Steer" "$BENCH/QuickMirror"
# render2 / MathShots 页按固定路径写文件、不自建目录
mkdir -p build/shots/render2 build/shots/mathmermaid \
    "$BENCH/Steer/thinking/suggest" "$BENCH/Steer/thinking/annotate" \
    "$BENCH/Steer/thinking/editor" "$BENCH/QuickMirror/Editor"
cp "$BUILD/Steer/qmldir" "$BENCH/Steer/qmldir"
# qmltypes 只在构建了 Steer 模块目标时存在，页面加载不依赖它
[ -f "$BUILD/Steer/Steer.qmltypes" ] && cp "$BUILD/Steer/Steer.qmltypes" "$BENCH/Steer/Steer.qmltypes"
cp Steer/*.qml "$BENCH/Steer/"
cp Steer/thinking/*.qml "$BENCH/Steer/thinking/"
cp Steer/thinking/suggest/*.qml "$BENCH/Steer/thinking/suggest/"
cp -R Steer/thinking/math "$BENCH/Steer/thinking/math"
cp -R Steer/thinking/mermaid "$BENCH/Steer/thinking/mermaid"
cp Steer/thinking/annotate/*.qml "$BENCH/Steer/thinking/annotate/"
cp Steer/thinking/editor/EditorInput.qml "$BENCH/Steer/thinking/editor/"
cp script/bench-shims/QuickMirror/Editor/EditorView.qml script/bench-shims/QuickMirror/Editor/qmldir \
    "$BENCH/QuickMirror/Editor/"
sed -e '/^prefer /d' -e 's/ 1\.0 / /' -e 's| Steer/| |g' "$BENCH/Steer/qmldir" > "$BENCH/Steer/qmldir.tmp"
mv "$BENCH/Steer/qmldir.tmp" "$BENCH/Steer/qmldir"
# 页面按进程 CWD 相对路径落 build/shots/mathmermaid/math16.png
run_bench mathmermaid env QT_QUICK_CONTROLS_STYLE=Basic QML_XHR_ALLOW_FILE_READ=1 \
    "$BUILD/steer_qml_runner" -I "$BENCH" Steer/thinking/math/MathShots.qml

rm -rf "$OUT"
mkdir -p "$OUT"
for d in $SHOTS; do
    case " $FAILED " in
        *" $d "*) continue ;;
    esac
    [ -d "build/shots/$d" ] && cp -R "build/shots/$d" "$OUT/$d"
done
echo "== 汇总 -> $OUT"
find "$OUT" -name '*.png' | sort
[ -z "$FAILED" ] || { echo "== 非零退出的台架:$FAILED" >&2; exit 1; }
