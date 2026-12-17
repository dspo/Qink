// terminal 子应用 manifest。surface 元数据逐字转录 Steer/SheetRegistry.qml
// spec("terminal") 与 Steer/ShellStore.qml kindSpecs；决策理由注释随迁。
import type { SubAppManifest } from "@steer/protocol";

export default {
  schemaVersion: 1,
  id: "terminal",
  version: "0.1.2",
  surfaces: [
    // 集成终端：qml 承载（TerminalSheet body），PTY 进程状态不可序列化
    // 故 restore never；持有在跑子进程故 graceful（docs/terminal-architecture.md §7）
    {
      kind: "terminal",
      hosting: "qml",
      restore: "never",
      termination: "graceful",
      graceMs: 5000,
      title: "终端",
      glyph: "terminal",
    },
  ],
  // C++ 进程内服务（PTY 监管；数据面是终端字节流，不过 JSON 行协议）
  runtime: { type: "native" },
  capabilities: [],
  // 仅 shell integration 开关（D8：不新增终端外观/字体/字号设置入口）。
  // 写入 settings.json 分区 terminal.marks（string-set），默认 [] = 不注入；
  // 取值 id 对齐 ShellIntegration::id()（pwsh/powershell/cmd/gitbash/wsl）。
  settings: {
    sections: [
      {
        id: "terminal",
        title: "终端",
        fields: [
          {
            key: "marks",
            type: "string-set",
            label: "标记命令（OSC 133）",
            description: "为所选 shell 注入提示符标记；Nushell 自带标记。",
            default: [],
            enumValues: [
              { value: "pwsh", label: "PowerShell 7" },
              { value: "powershell", label: "Windows PowerShell" },
              { value: "cmd", label: "cmd" },
              { value: "gitbash", label: "Git Bash" },
              { value: "wsl", label: "WSL" },
            ],
          },
        ],
      },
    ],
  },
} satisfies SubAppManifest;
