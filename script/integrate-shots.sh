#!/bin/sh
# Composer × ScintillaInput 集成验收截图（offscreen，不弹窗）。
# 用法：script/integrate-shots.sh（需先完成一次 cmake 构建）
# 产物落 build/shots/integrate/：①空态 caret/placeholder 同基线 ②2x 锐度
# ③输入中 suggest 锚定 ④IME 合成组合态 ⑤浅深双套 ⑥工具条 G2 面 ⑦外点收起。
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

SHOTS_DIR=build/shots/integrate
CONFIG=build/integrate-config.json
mkdir -p "$SHOTS_DIR"

# 退出码直通（评审三轮阻断项 5）：捕获二进制 rc，非零即 exit rc——
# 旧写法 `| grep … || true` 吞掉 main 的 exit(3/5) 与 QML 断言失败退出。
# 过滤行只做输出降噪，不再参与退出码。
run() {
    shot=$1
    extra=$2
    echo "== integrate -> $shot"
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
    echo "== integrate -> $shot (light)"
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

# ① 空态：caret 与 placeholder 同基线（聚焦，caret 即焦点指示）
run integrate-empty.png ',"kind":"empty","focus":true'
# ② 2x 锐度（dpr 校准实证：composer 画布 contentsScale 2 + 2x 抓图）：
#    像素对照由 editor_shots main 承担（同源通路），此处留目视帧
run integrate-sharp-2x.png ',"kind":"mono","text":"锐度对照：等宽编辑器 2x 画布\n第二行同源行距","focus":true'
# ③ 输入中 suggest 锚定："/" 触发命令弹层（drop-up 悬于光标顶边）
run integrate-suggest.png ',"kind":"suggest","focus":true'
# ④ IME 合成组合态：preedit 画布 + placeholder 让位 + composing 置位
run integrate-ime.png ',"kind":"ime","focus":true'
# ⑤ 浅深双套（等宽文本对照）
run integrate-mono-dark.png ',"kind":"mono","text":"深色主题：等宽编辑器行距对照\n第二行同行距","focus":true'
runlight integrate-mono-light.png ',"kind":"mono","text":"浅色主题：等宽编辑器行距对照\n第二行同行距","focus":true'
# ⑥ 工具条 G2 面保持：访问二档 + effort 五档 + 模型钮 + busy 发送模式行
run integrate-toolbar.png ',"kind":"toolbar","focus":true'
# ⑦ 外点收起：模型面板开 → main 投递面板外真鼠标事件（clickAt 窗口坐标）→ 面板收起
run integrate-outside.png ',"kind":"outside","focus":true,"clickAt":[30,20]'
# ② 补：editor_shots main 的锐度像素对照（1x 基帧 vs 2x 帧，边缘梯度均值）
# 锐度门 return 4 同样直通（旧 || true 吞码，校准失败静默）
runsharp() {
    rc=0
    out=$(QT_QUICK_BACKEND=software QML_XHR_ALLOW_FILE_READ=1 \
        "$ROOT/build/editor_shots" "$ROOT/$CONFIG" 2>&1) || rc=$?
    if [ "$rc" -ne 0 ]; then
        printf '%s\n' "$out"
        echo "== editor_shots 锐度对照非零退出 rc=$rc" >&2
        exit "$rc"
    fi
    printf '%s\n' "$out" | grep -E "ASSERT|BENCH|失败" || true
}
echo "== sharp 对比（editor_shots 通路）"
printf '{"shot":"%s","light":false,"assert":"sharp","focus":true,"text":"锐度对照：等宽编辑器锐度采样文本 ABCabc","dpr":1,"grabScale":2}\n' \
    "$ROOT/$SHOTS_DIR/integrate-sharp-base.png" > "$ROOT/$CONFIG"
runsharp
printf '{"shot":"%s","light":false,"assert":"sharp","focus":true,"text":"锐度对照：等宽编辑器锐度采样文本 ABCabc","dpr":2,"grabScale":2,"compare":"%s"}\n' \
    "$ROOT/$SHOTS_DIR/integrate-sharp-2x-metric.png" \
    "$ROOT/$SHOTS_DIR/integrate-sharp-base.png" > "$ROOT/$CONFIG"
runsharp

ls -la "$SHOTS_DIR"
