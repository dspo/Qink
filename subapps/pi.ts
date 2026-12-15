// pi 子应用 manifest。surface 元数据逐字转录 Steer/SheetRegistry.qml 的
// spec("session") / spec("subsession") 与 Steer/ShellStore.qml kindSpecs；
// 决策理由注释随迁（docs/subapp-framework.md §4.1：TS 而非 JSON，理由注释落盘）。
import type { SubAppManifest } from "@steer/protocol";

export default {
  schemaVersion: 1,
  id: "pi",
  version: "0.1.2",
  // web-app 入口（Pi 迁移 qink-plugin-shell：两个 surface 共用通用 WebAppSheet，
  // 宿主 QML 里没有 Pi 专属的 sheet）。不带 hash 路由——页面从频道的 address
  // 知道自己是谁（桥才是地址）
  webApp: { entry: "qrc:///steer/pi-app/index.html" },
  surfaces: [
    // restore auto：容器装载即后台重建 body——会话 id 是持久身份
    // （docs/canvas-persistence.md）。
    {
      kind: "session",
      hosting: "web-app",
      restore: "auto",
      termination: "graceful",
      graceMs: 10000,
      title: "对话",
      glyph: "chat",
    },
    // 子代理只读页签：同 web-app 承载（通用 WebAppSheet，频道由它声明、地址 = sheet id
    // 去 kind 前缀），地址是只读镜像 `subsession:<captainId>/<runId>`（docs/pi-harness-decisions.md Q46）。
    // restore never 是 User 拍板「参考 ：subagent tabs 只存 renderer 内存，
    // 不跨刷新恢复」——镜像地址本身随时可以从名册重算，落盘没有意义。
    // graceful 是因为镜像在后端占一条表项和一个事件订阅：不摘就挂到进程退出。
    // 但**释放镜像表项绝不等于 drain captain**——close 只摘查看器自己的订阅，
    // 主会话与那条 run 一概不动（Q46 的「不牵连」「不级联」）。
    {
      kind: "subsession",
      hosting: "web-app",
      restore: "never",
      termination: "graceful",
      graceMs: 2000,
      title: "子代理会话",
      // 只读镜像：通用 sheet 的三条规则全由此派生——不计 unread（看的是别人的
      // 转录，没有自己错过的东西）、终止不问用户直接 needsTime（关一个查看器没有
      // 可打断的工作，Q46「不牵连」）、页面从自己的后端读 readOnly。sheet 侧不认
      // subsession 这个 kind
      readOnly: true,
      // 图标沿用名册那一行的 "branch"（Glyph.qml 已有同名图形，
      // 页签与名册行认得同一件事），无需新画（转录自 ShellStore.kindSpecs）
      glyph: "branch",
    },
  ],
  // 两个 surface 共享一个 runtime：Bun 单文件子进程（产物名 "zu"，d9edcc6 更名后）。
  // 声明字段是宿主插件（qink-plugin-shell）与打包脚本的共同事实源：开发态按
  // STEER_SOURCE_DIR/distDir/binary 找产物，打包按 distDir/bundle 取件，不再各自写死。
  runtime: {
    type: "sidecar",
    binary: "zu",
    // 开发树产物目录（相对仓库根）：pi-harness 的 bun compile 产物落 dist/。开发态的
    // 程序路径由宿主按 STEER_SOURCE_DIR/distDir/binary 推导（SidecarRuntime 的 devPath
    // 候选），打包按 distDir/bundle 取件，不再各自写死。
    distDir: "pi-harness/dist",
    envOverride: "STEER_PI_HARNESS",
    // v3 = 频道化：信封地址即频道地址（无 /sessions/ 前缀）、控制面只剩 hello、
    // 频道 op（channel.open/close/state）走 /host（@steer/protocol PROTOCOL_VERSION）
    protocolVersion: 3,
    // 单实例：一个 zu 进程服务全部会话，由宿主监管（qink-plugin-shell 的 SidecarPlugin
    // 持有唯一的 SidecarProcess，组合 SidecarRuntime：懒启 + hello 握手 + 退出收尾）；
    // 不是前端每次 spawn 的多实例模型
    singleton: true,
    // framing 缺省 newline：既有按行分帧（docs/pi-harness-transport.md），不另声明
    bundle: {
      // 旁件与 zu 同源，缺一件 app 就不完整（打包预检拒绝出包）：
      // photon wasm 是 Pi SDK 图片处理运行时要用的资产（copy-wasm 从 bun 隔离 store
      // 取到 dist）；skills 是随包技能目录——编译后 registry.skillsBase() 读
      // dirname(execPath)/skills，不在旁边扩展就会宣传一个不存在的技能
      files: ["photon_rs_bg.wasm"],
      dirs: ["skills"],
    },
  },
  capabilities: [
    "shell.openExternal",
    "shell.openFile",
    "shell.openFileInBrowser",
    "shell.openBrowserSheet",
    "shell.closeSheet",
    "shell.openSubagentSheet",
    "shell.focusSession",
    "metrics.report",
  ],
  settings: {
    sections: [
      {
        id: "pi",
        title: "Pi 会话",
        fields: [
          // 写既有顶层键 disabledExtensions（pi-harness 装配层已在读，§5.5）。
          // enumValues 与 pi-harness 扩展名册同步（维护纪律，§10.2）：名册事实源是
          // pi-harness/src/registry.ts 的 ZU_EXTENSIONS + runtime.ts 装配点追加的
          // per-session 条目（ask/title/todos/queue/context）；增删扩展须同步本表。
          // 常开的门禁、artifacts 守卫与派发不是注册表条目，不可关，不在表内。
          {
            key: "disabledExtensions",
            type: "string-set",
            label: "禁用的扩展",
            // topLevel：写到 settings.json 根键——读者只认 raw["disabledExtensions"]
            // （pi-harness/src/settings.ts:48），错位静默失效（docs §5.5 提升规则）
            topLevel: true,
            default: [],
            enumValues: [
              { value: "visualize", label: "可视化" },
              { value: "ask", label: "Ask 提问" },
              { value: "title", label: "标题条目" },
              { value: "todos", label: "待办清单" },
              { value: "queue", label: "消息队列" },
              { value: "context", label: "上下文组成" },
            ],
          },
        ],
      },
    ],
  },
  metrics: [
    // 声明归属 pi 应用；写入方分层（docs §9.2）：sessions_active 由宿主侧计（频道
    // open/close 的控制面事实），其余由 mux 计（信纸语义，/host metrics 推送）。
    { name: "steer_sessions_active", kind: "gauge", help: "活会话 runtime 数" },
    {
      name: "steer_messages_total",
      kind: "counter",
      help: "累计消息",
      labels: [{ key: "role", values: ["user", "assistant"] }],
    },
    {
      name: "steer_tokens_total",
      kind: "counter",
      help: "累计 token",
      labels: [{ key: "kind", values: ["input", "output"] }],
    },
    {
      name: "steer_tool_calls_total",
      kind: "counter",
      help: "累计工具调用",
      // 开放词汇（含 MCP 工具）：名册外值由写入方归 other 桶（docs §9.1）。
      // 已知工具名册随 PR-M1 的 mux 映射枚举补全，不预猜。
      labels: [{ key: "tool", values: ["other"] }],
    },
    { name: "steer_turns_total", kind: "counter", help: "累计 turn" },
  ],
} satisfies SubAppManifest;