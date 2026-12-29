// 工具输出行处置分类：区分「预期良性噪音（无需用户处理）」与常规输出。
// 专业日志原则：不盲信工具自报的 ERROR/warning 标签——由编排器据已知模式判定处置；
// 真正可处理的问题以步骤退出码与自包含审计为准（失败即 ✗ + 贴日志 + 中断）。
// 纯函数，便于单测；按工具扩展规则。
export type Disposition = "normal" | "benign";

interface BenignRule {
  tool: RegExp;
  line: RegExp;
}

const BENIGN_RULES: BenignRule[] = [
  // macdeployqt 对「本 app 不 import 的可选模块」收不齐 framework 时刷 ERROR，实为预期：
  // 这些插件随后被自包含审计剪掉，退出码仍 0，无需用户处理。
  { tool: /macdeployqt/i, line: /^ERROR: Cannot resolve rpath/ },
  { tool: /macdeployqt/i, line: /^ERROR:\s+using QList/ },
  // 新版 macOS（本地 27.2 实跑）的 hdiutil 对 `create` 的参数形式打「deprecated，
  // 请用 diskutil image create」警告：命令仍被支持且退出码 0，不换工具链。
  { tool: /hdiutil/i, line: /^hdiutil: WARNING: 'hdiutil create .*' is deprecated/ },
];

export function classifyLine(tool: string, line: string): Disposition {
  for (const r of BENIGN_RULES) {
    if (r.tool.test(tool) && r.line.test(line)) return "benign";
  }
  return "normal";
}
