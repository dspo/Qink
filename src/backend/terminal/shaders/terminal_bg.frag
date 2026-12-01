#version 440

// 背景趟片段着色器：不透明实心填充（材质无 Blending 旗标，场景图按不透明
// 批渲染）。终端默认背景由整幅背景 quad 实例承担（取代 QRhi 路径的
// clear color 语义），本趟覆盖所有「有自己背景」的格子（含光标块）。

layout(location = 0) in vec2 vUv;
layout(location = 1) in vec4 vFg;
layout(location = 2) in vec4 vBg;

layout(location = 0) out vec4 fragColor;

void main()
{
    fragColor = vec4(vBg.rgb, 1.0);
}
