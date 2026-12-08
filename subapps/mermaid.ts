// mermaid 子应用 manifest。现状无 sheet kind（SheetRegistry/ShellStore 无条目）：
// mermaid 是「无 surface 的 runtime」——四概念正交模型完备性的锚点之一
// （docs/subapp-framework.md §13；另一个锚点是 monitor「无 runtime 的 surface」）。
import type { SubAppManifest } from "@steer/protocol";

export default {
  schemaVersion: 1,
  id: "mermaid",
  version: "0.1.2",
  surfaces: [],
  // 独立 quickjs-ng 实例（边界守卫不变）；图表渲染供给走 C++ seam，
  // 与 thinking 同款 archetype，不发 Bun SDK（§7.4）。
  runtime: { type: "in-process-engine", engine: "quickjs-ng" },
  capabilities: [],
} satisfies SubAppManifest;