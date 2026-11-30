#version 440

// 终端实例化顶点着色器（PR4a）：单位 quad（PerVertex）× 每 cell 一实例
// （PerInstance）拼出格子矩形，背景趟与字形趟共用本顶点着色器。

layout(location = 0) in vec2 aPos;       // 单位 quad 角点 (0..1)²，TriangleStrip
layout(location = 1) in vec2 aInstPos;   // 实例：quad 左上角（设备像素，y 向下）
layout(location = 2) in vec2 aInstSize;  // 实例：quad 尺寸（宽字符为 2 格宽）
layout(location = 3) in vec4 aInstUv;    // 实例：atlas UV 矩形（归一化，xy=左上 zw=右下）
layout(location = 4) in vec4 aInstFg;    // 实例：前景 RGBA（字形趟着色）
layout(location = 5) in vec4 aInstBg;    // 实例：背景 RGBA（背景趟填充）

layout(location = 0) out vec2 vUv;
layout(location = 1) out vec4 vFg;
layout(location = 2) out vec4 vBg;

layout(std140, binding = 0) uniform Buf {
    mat4 uMvp; // clipSpaceCorrMatrix × y 翻转 × 像素正交投影（CPU 侧合成）
};

void main()
{
    vec2 px = aInstPos + aPos * aInstSize;
    vUv = mix(aInstUv.xy, aInstUv.zw, aPos);
    vFg = aInstFg;
    vBg = aInstBg;
    gl_Position = uMvp * vec4(px, 0.0, 1.0);
}
