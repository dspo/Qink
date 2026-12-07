#!/bin/sh
# Composer 输入区 Scintilla 重写验收截图（offscreen，不弹真窗）。
# 用法：script/editor-shots.sh（需先完成一次 cmake 构建）
# 产物落 build/shots/editor/：空态 placeholder/caret 基线 / 等宽行距 /
# 中文 IME 组合态 / undo / 补全锚定断言 / 浅深双套 / 无焦点描边对照。
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

SHOTS_DIR=build/shots/editor
CONFIG=build/editor-config.json
mkdir -p "$SHOTS_DIR"

# 退出码直通（评审三轮阻断项 5）：捕获二进制 rc，非零即 exit rc——
# 旧写法 `| grep … || true` 吞掉 main 的 return 4/5、exit(3) 与 QML 断言
# 失败退出，台架断言永不失败。过滤行只做输出降噪，不再参与退出码。
run() {
    shot=$1
    extra=$2
    echo "== editor -> $shot"
    printf '{"shot":"%s","light":false%s}\n' \
        "$ROOT/$SHOTS_DIR/$shot" "$extra" \
        > "$ROOT/$CONFIG"
    rc=0
    out=$(QT_QUICK_BACKEND=software QML_XHR_ALLOW_FILE_READ=1 \
        "$ROOT/build/editor_shots" "$ROOT/$CONFIG" 2>&1) || rc=$?
    if [ "$rc" -ne 0 ]; then
        printf '%s\n' "$out"
        echo "== editor_shots 非零退出 rc=$rc ($shot)" >&2
        exit "$rc"
    fi
    printf '%s\n' "$out" | grep -E "ASSERT|BENCH|warn|失败" || true
}

# 评审 A1/B3：通道差显著取色像素真值帧（R/B 互换门槛）
run editor-theme-truth.png ',"assert":"themetruth","text":"","pixel":{"x":-6,"y":-6,"r":200,"g":10,"b":30}'

runlight() {
    shot=$1
    extra=$2
    echo "== editor -> $shot (light)"
    printf '{"shot":"%s","light":true%s}\n' \
        "$ROOT/$SHOTS_DIR/$shot" "$extra" \
        > "$ROOT/$CONFIG"
    rc=0
    out=$(QT_QUICK_BACKEND=software QML_XHR_ALLOW_FILE_READ=1 \
        "$ROOT/build/editor_shots" "$ROOT/$CONFIG" 2>&1) || rc=$?
    if [ "$rc" -ne 0 ]; then
        printf '%s\n' "$out"
        echo "== editor_shots 非零退出 rc=$rc ($shot light)" >&2
        exit "$rc"
    fi
    printf '%s\n' "$out" | grep -E "ASSERT|BENCH|warn|失败" || true
}

# 1) 空态：placeholder 可见且 caret 与其同基线（聚焦，caret 即焦点指示）
run editor-empty.png ',"assert":"baseline","focus":true'
# 2) 等宽 + 行距（14px × 1.5 = 21px 行框；两行种子）
run editor-mono.png ',"assert":"mono","focus":true,"text":"修复 Composer 的 undo 栈\nCtrl+Z 撤销后光标回到插入点"'
# 3) 中文 IME 组合态：preedit 在光标处 + 组合中 Enter 不发送
run editor-ime.png ',"assert":"ime","focus":true,"seed":[{"op":"preedit","s":"你好世界"}]'
# 4) undo 键道：两插一撤（one two → one）
run editor-undo.png ',"assert":"undo","focus":true,"seed":[{"op":"insert","at":0,"s":"one "},{"op":"insert","at":4,"s":"two"},{"op":"undo"}]'
# 5) 补全锚定：pointFromPosition/cursorRectangle → 场景坐标映射断言
run editor-anchor.png ',"assert":"anchor","focus":true,"text":"补全锚定采样文本"'
# 5b) 软换行增高（评审 B-3/I-4）：宽 200 + 100+ 汉字单行，物理行数恒 1，
#     displayLineCount 按 SCI_WRAPCOUNT 折算 ≥ 7 → 高度链增高且 ≤ 280 帽
run editor-wrap.png ',"assert":"wrap","focus":true,"width":200,"text":"这是一段用于验证软换行增高的一百多个汉字长句输入框必须随折行逐行增高而不是只露一行用户粘贴长段中文提示词时后半段必须可见光标滚动与高度帽都需要在真实折行布局下验证通过长句继续延伸确保超过一百字宽帽二百八十像素行高二十一像素同时生效"'
# 6) 浅色对照
runlight editor-mono-light.png ',"assert":"mono","focus":true,"text":"浅色主题对照：等宽编辑器\n第二行行距同源"'
# 7) 无焦点描边对照（失焦态；与 2 同边界同底色）
run editor-unfocused.png ',"assert":"nofocus","focus":false,"text":"对照：失焦态边框与聚焦态一致，无描边"'
# 8) dpr 校准 2x 锐度对照：1x 画布基帧 vs 2x 画布帧（同文本同版式，同为 2x
#    目标尺寸抓图），边缘梯度均值 2x 须显著更高（main 落盘后对照，非零退出
#    即校准失败）；editor-sharp-2x.png 留 2x 目视帧
run editor-sharp-base.png ',"assert":"sharp","focus":true,"text":"锐度对照：等宽编辑器锐度采样文本 ABCabc","dpr":1,"grabScale":2'
run editor-sharp-2x.png ',"assert":"sharp","focus":true,"text":"锐度对照：等宽编辑器锐度采样文本 ABCabc","dpr":2,"grabScale":2,"compare":"'"$ROOT"'/build/shots/editor/editor-sharp-base.png"'

ls -la "$SHOTS_DIR"
