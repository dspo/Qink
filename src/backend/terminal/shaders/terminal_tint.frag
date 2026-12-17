#version 440

// 半透明叠加层片段着色器（block 光标 42% 混色）：vBg 携带非预乘 RGBA，
// 输出场景图约定 premultiplied alpha（材质带 Blending），在背景与字形之间
// 以普通 alpha 混合叠在格子底色上——与旧路径逐 cell blend 的数值等价，
// 但光标闪烁不再触碰主网格几何。
layout(location = 0) in vec2 vUv;
layout(location = 1) in vec4 vFg;
layout(location = 2) in vec4 vBg;

layout(location = 0) out vec4 fragColor;

void main()
{
    fragColor = vec4(vBg.rgb * vBg.a, vBg.a);
}
