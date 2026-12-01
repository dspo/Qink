#version 440

// 字形趟片段着色器：atlas 里的字形以白色 + alpha 覆盖率光栅化，本趟按实例
// 前景色着色，材质带 Blending 旗标。
// Scene graph 的 blending 约定是 premultiplied alpha（混合因子 One /
// OneMinusSrcAlpha），故 rgb 须先乘 alpha——与 QRhi 路径 SrcAlpha 混合的
// 视觉结果一致。

layout(location = 0) in vec2 vUv;
layout(location = 1) in vec4 vFg;
layout(location = 2) in vec4 vBg;

layout(binding = 1) uniform sampler2D uAtlas;

layout(location = 0) out vec4 fragColor;

void main()
{
    float coverage = texture(uAtlas, vUv).a;
    float alpha = vFg.a * coverage;
    fragColor = vec4(vFg.rgb * alpha, alpha);
}
