#version 440

// 字形趟片段着色器（PR4a）：atlas 里的字形以白色 + alpha 覆盖率光栅化，
// 本趟按实例前景色着色，开 blending（SrcAlpha, OneMinusSrcAlpha）。

layout(location = 0) in vec2 vUv;
layout(location = 1) in vec4 vFg;
layout(location = 2) in vec4 vBg;

layout(binding = 1) uniform sampler2D uAtlas;

layout(location = 0) out vec4 fragColor;

void main()
{
    float coverage = texture(uAtlas, vUv).a;
    fragColor = vec4(vFg.rgb, vFg.a * coverage);
}
