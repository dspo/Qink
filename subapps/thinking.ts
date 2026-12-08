// thinking 子应用 manifest。surface 元数据逐字转录 Steer/SheetRegistry.qml
// spec("thinking") 与 Steer/ShellStore.qml kindSpecs；决策理由注释随迁。
import type { SubAppManifest } from "@steer/protocol";

export default {
  schemaVersion: 1,
  id: "thinking",
  version: "0.1.2",
  surfaces: [
    // thinking 会话（接线篇 §5）：qml 承载（ThinkingSheet body，进程内
    // harness 会话）；restore auto——JSONL v3 是持久身份（描述符 params.
    // sessionId），容器装载即重 open 走快照续跑；graceful + 8s 宽限——
    // 进程内引擎会话持有 worker 线程与在跑 turn，close 先 abort（sheet_close）
    // 再等 agent_end 落定，forceHook 统一 kill Spawn 台账进程组。
    {
      kind: "thinking",
      hosting: "qml",
      restore: "auto",
      termination: "graceful",
      graceMs: 8000,
      title: "Thinking",
      glyph: "pulse",
    },
  ],
  // 进程内 harness 会话（ThinkingLink QML 单例），会话身份是 sheetId 后缀
  // （"thinking:<cid>-n" → JSONL v3 文件名，跨启动同 id 走快照续跑）；
  // workspaceRoot 取容器 cwd（转录自 ShellStore.kindSpecs，P0b-2）。
  // 业务 JS 跑在 QuickJS worker 里，没有 Bun API——框架供给走 C++ seam
  // （SteerExecutionWorld provider 模式），不发 Bun SDK（§7.4）。
  runtime: { type: "in-process-engine", engine: "thinkingjs" },
  capabilities: ["exec.world"],
} satisfies SubAppManifest;