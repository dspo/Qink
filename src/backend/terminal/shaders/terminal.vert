#version 440

// 终端顶点着色器（Scene Graph 公共 API 版，自 QRhi 实例化迁来）：
// CPU 侧已把 cell 实例展开为逐顶点数据（TerminalFrameNode::buildCellGeometry），
// 着色器不再做实例化拼装。背景趟、block 光标混色趟与字形趟共用本顶点着色器。

layout(location = 0) in vec2 aPos;   // 顶点位置（item 逻辑坐标，y 向下）
layout(location = 1) in vec2 aUv;    // atlas UV（归一化）
layout(location = 2) in vec4 aFg;    // 前景 RGBA（字形趟 tint）
layout(location = 3) in vec4 aBg;    // 背景 RGBA（背景趟填充）

layout(location = 0) out vec2 vUv;
layout(location = 1) out vec4 vFg;
layout(location = 2) out vec4 vBg;

// QSGMaterialShader 约定：binding 0 uniform 块由场景图供给
// combinedMatrix（item 变换 × 投影），updateUniformData 按偏移 0 写入
layout(std140, binding = 0) uniform buf {
    mat4 qt_Matrix;
};

void main()
{
    vUv = aUv;
    vFg = aFg;
    vBg = aBg;
    gl_Position = qt_Matrix * vec4(aPos, 0.0, 1.0);
}
