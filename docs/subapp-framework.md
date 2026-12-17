# Sub-app 框架：统一宿主底座与 Host API（代码详设）

> 状态：**已落地**——PR1/PR2/PR3 squash 进 main（`09cac15` 宿主底座 + manifest 注册 / `cee1fce` 设置写者 + capabilities 断言 / `cc02a55` SDK 固化）。合并后架构复审 rv_ZKVN8W（approve-with-comments）意见修复中。余下事项划给 PR-M1（监视器首纵切片：指标库/清单/采样服务/SheetHandle 扩展随消费方同 PR）。事实基线：HEAD `0f542c5`。
> 2026-12-15 增量：Pi 原生对接 qink-plugin-shell 已落地（线协议 v3、通用 WebAppSheet、SheetBridge 可创建、插件能力补齐、终止裁决改读状态快照；§5.2 / §5.3 / §5.7 / §6.2 / §7.4 / §11.5 / §13）。文中 PR1 时代的 `PiSessionLink` / `PiSessionBridge` / `SheetBridgeBase` / `PiSessionSheet` 均已删除，提到它们的地方是历史记录（§11）或已改口。
> 修订记录：v1 → 监视器碰撞 → 一轮评审（request changes，全吸收）→ v2 → 二轮复审（request changes 收窄，全吸收）→ v3 → 三 PR 落地 → 合并后复审 rv_ZKVN8W 修复。评审原文与 spike 实测依据已入库：[docs/reviews/](reviews/)（subapp-framework-review.md / -r2.md / spike/，复现命令见各附录）。
> 碰撞输入：[活动监视器方案](../.agents/artifacts/活动监视器方案.md)（已入库，顶部带失效声明）——先于框架写就的应用设计，用作应用形态的压力测试；多处已被本框架改判，实施前按框架适配复审。User 拍板项（Prometheus 数据模型无传输层、GPU 仅 Windows、sheet 形态）已吸纳为框架决策。
> 依据标签沿用 [docs/README.md](README.md) 约定：【源码】读源码确认、【实测】本机跑出（含评审 spike，附录见评审原文）、【探查】只读探查未逐行复核、【推断】尚未验证。

## 1. 一句话

把 pi、codespace、terminal、thinking、browser、mermaid 这些各自手写的集成收敛为显式的 **sub-app** 模型：每个子应用用一份 TS manifest 声明自己的呈现面（surface）、运行时（runtime）与能力（capability）；宿主提供统一的 C++ 底座（进程监管、桥基类、注册表、指标库、设置写者）与两套 TS SDK（sidecar 侧、页面侧）；**负载协议永不进宿主**——宿主只认声明、地址与生命周期契约。

## 2. 目标 / 非目标

目标：

- 新增一个子应用 = 一份 manifest + 实现文件 + SheetHost 分派表一个条目（§6.2），元数据不再散改 SheetRegistry / ShellStore 硬编码表。
- C++ 中间层的共性抽成宿主底座：sidecar 进程监管（PiSessionLink 约 250 行监管机制）、桥公共面（dark/title 两处重复【源码】PiSessionBridge.h / CodespaceBridge.h 对照）——这是 PR1 立项时的现状；Pi 原生对接 qink-plugin-shell 后 PiSessionLink / PiSessionBridge 已删（§13，2026-12-15），监管机制归 `SidecarRuntime`、路由归插件频道、桥公共面归 `SheetBridge`。
- 配置页以框架能力落地：**SettingsStore 做既有 `~/.steer/settings.json` 缺失的写者**（§5.5），首批分区 pi 扩展开关（消费方已在）。
- 指标库（Prometheus 数据模型）+ 进程清单面宿主公共品，供活动监视器及未来消费方（侧栏角标、阈值提醒）使用；监视器无特权。
- 给 Bun sidecar 与 web 页面各一套 SDK，共享同一份协议类型包。

非目标：

- 不做运行时动态加载 / 第三方子应用分发（License 合规与 qrc 打包模型都不支持，§13）。
- 不统一三种 runtime archetype 的数据面（terminal GPU 直渲、thinking 进程内事件、pi JSON 行各保持最优传输）。
- 不改现有线协议与冻结契约：Pi RPC 信纸、`_zu/*`、控制面 op、ThinkingPort API、SheetLifecycle 协议原样；SheetHandle 有一处框架级扩展（renderer 上报，§6.1）。
- 不迁移各应用权威存储（`~/.pi`、thinking JSONL、session loadout）；`settings.json` 是共享契约，本框架补写者而非另立权威（§10.3）。
- 具体应用（含活动监视器）的 UI、实现与排期不在本文范围：本文只定宿主面与接入契约；先于框架写就的应用设计实施前按本框架复审适配（§3.3）。
- 不造无消费方的机制（评审 P2 裁决）：`settings.get` / `log` 控制 op、JSON Schema 导出、capability 执法机器均移出 v1（§5.2 / §8.2 / §10.1）。

## 3. 概念模型：四个正交概念

**sub-app ≠ sheet。** 一个子应用捆四件事，必须拆开声明：

| 概念 | 是什么 | 现状对应 |
|---|---|---|
| **Surface** | 呈现面：sheet kind（将来还有配置分区、侧栏入口、overlay）。声明 hosting / restore / termination / graceMs / 静态标题字形 | `AppRegistry.surfaceSpec` + `ShellStore.kindSpecs` |
| **Runtime** | 执行体：sidecar / in-process-engine / native / webengine。声明启动方式、生命周期归属、指标来源 | qink-plugin-shell 的 `SidecarProcess`（Pi）/ ThinkingLink / TerminalSession / WebEngineInit |
| **Capability** | 宿主提供给子应用的 host API：外壳动作、沙箱 fs、ExecutionWorld、主题、持久化、指标、清单、设置 | ShellBridge 白名单、CodespaceBridge 沙箱、SteerExecutionWorld |
| **Manifest** | 把以上三者绑在一起 + 身份 / 版本 / 能力声明 | 无（散在硬编码表里）——本方案新增 |

多对多关系是模型的核心，现状给出全部四个象限的证据：

```mermaid
flowchart LR
    subgraph Apps["Sub-app（manifest）"]
        PI["pi"]
        CS["codespace"]
        TERM["terminal"]
        TH["thinking"]
        BR["browser"]
        MM["mermaid"]
        MON["monitor（新）"]
    end
    subgraph Surfaces["Surface（sheet kind）"]
        S1["session"]
        S2["subsession"]
        S3["codespace"]
        S4["terminal"]
        S5["thinking"]
        S6["web / wasm"]
        S7["monitor"]
    end
    subgraph Runtimes["Runtime"]
        R1["sidecar：pi-harness（Bun，产物 zu）"]
        R2["native：fs / git / PTY+VT"]
        R3["in-process-engine：thinkingjs / quickjs-ng"]
        R4["webengine：Chromium 宿主设施"]
    end
    PI --> S1
    PI --> S2
    PI --> R1
    CS --> S3
    CS --> R2
    TERM --> S4
    TERM --> R2
    TH --> S5
    TH --> R3
    BR --> S6
    BR --> R4
    MM --> R3
    MON --> S7
```

- **一个 runtime 服务 N 个 surface**：pi-harness 同时服务 session 与 subsession（只读镜像地址，同一 WebAppSheet 同一频道模型）。【源码】`subapps/pi.ts`（两 surface 共享一个 runtime）
- **一个 surface 契约可换 runtime**：thinking 接线方案冻结 ThinkingPort 契约，「sidecar 共存，切换 = 换 Link 实现，UI 零改动」——pi 与 thinking 事件词汇同构是**应用层契约**，框架只保证两者都能注册 surface，不在框架层统一事件词汇。
- **runtime 可以没有 surface**：mermaid 是纯共享服务（QML Image 消费 SVG），无 sheet。【源码】`src/backend/mermaid/MermaidService.h`
- **surface 可以没有 runtime**：monitor 看板是纯 QML 消费方，读宿主公共品（指标库 / 进程清单 / 负载采样服务），自己不声明 runtime。**采样服务是宿主组件而非应用组件**（§5.6）——它随消费 surface 可见性启停是宿主接线，不是应用 runtime 声明。

### 3.1 现状 → 目标映射

「现状」列是 v1 立项时的样子；pi 与 codespace 两行按 2026-12-15 落地后的归属改口。

| 子应用 | Surface | Runtime | C++ 中间层（v1 现状） | 目标归属（已落地） |
|---|---|---|---|---|
| pi | session、subsession | sidecar（Bun 单文件，产物 `zu`） | PiSessionLink（进程级单例）+ PiSessionBridge（per-sheet）+ ShellBridge | 全部删除：进程监管 → SidecarRuntime，路由/频道 → qink-plugin-shell（SidecarProcess / SidecarChannel），页面 → `@steer/plugin-shell` 直接消费频道；dark/title → SheetBridge（§5.7、§7.4） |
| codespace | codespace | native（进程内 fs/git） | CodespaceBridge + GitService + ChangelistStore | dark/title → SheetBridge（CodespaceBridge 继承它）；uiState/request/watch 留应用桥，经 WebAppSheet 的 extraBridges 扩展槽注册 |
| terminal | terminal | native（PTY + libghostty-vt + GPU 渲染） | Pty / TerminalSession / TerminalItem / GlyphAtlas / TerminalRenderer | 整栈留应用侧；业务计数直调指标库 |
| thinking | thinking | in-process-engine（thinkingjs，QuickJS worker） | ThinkingLink + ThinkingChannel + SteerExecutionWorld | 整栈留应用侧；ExecutionWorld 是 capability provider 范例 |
| browser | web、wasm | webengine | WebEngineInit / BrowserProfile / Omnibox | WebEngine 宿主设施归框架；browser 应用是薄消费方 |
| mermaid | —（无 surface） | in-process-engine（quickjs-ng 独立实例） | MermaidService | 留应用侧；与 thinking 零共享的边界守卫不变 |
| monitor（新） | monitor | —（纯 host API 消费） | — | MonitorSheet.qml + subapps/monitor.ts；采样器/指标库/清单归宿主核心（§5.4 / §5.6） |

### 3.2 框架宪法（三条红线）

1. **宿主不解应用负载。** pi 的盲透传纪律（[pi-harness-architecture.md](pi-harness-architecture.md) §3）升级为框架宪法：宿主核心只认四种东西——manifest（声明）、信封地址（路由）、框架控制 op（hello / metrics，§5.2）、生命周期契约信号。应用负载（Pi JSON、fs 请求、VT 字节流）永远 opaque。**推论：谁解释语义，谁拥有计数器**（§9.2）。
2. **数据面不统一，生命周期统一。** 三种 archetype 的失败模型与线程模型本质不同（进程边界 / 线程边界 / 进程内直调），强行共同接口是错的。统一的是：注册、终止 drain、handle 上报、指标模型、设置契约、能力声明。
3. **依赖方向 app → host，永不反向。** `src/backend/host/`、`src/backend/plugins/` 与 `src/backend/metrics/` 不得 include 任何应用头（ThinkingLink.h、terminal/*、codespace/*、mermaid/*）；`check-host-boundary.sh` 已交付（接 make lint 与 CI，LoginShellEnv.h 作共享机制白名单——SidecarRuntime 与 TerminalSession 共用，归宿主公共品），照搬 `check-thinking-boundary.sh` 纪律。插件（§5.7）依赖 host，host 不依赖插件。

### 3.3 框架与应用设计的优先级

本框架是宿主-子应用关系的权威抽象。先于框架写就的应用设计（如活动监视器方案）不构成推翻框架的依据；冲突处由应用设计适配框架。应用设计中的 User 拍板项是用户决策，框架吸纳为决策依据（如 Prometheus 数据模型、GPU 平台策略）。应用自身的 UI / 实现 / 排期归其自己的文档，本文不代决。

## 4. Manifest：声明与注册

### 4.1 存放与形态

集中式 **`subapps/<id>.ts`**（仓库根新目录；命名与核心术语一致，不与 pi-app/ 等前端包目录撞名——评审 §14.4）。**TS 而非 JSON**（评审 P2）：原 SheetRegistry.qml 的 switch 每条 spec 都带决策理由注释（如 subsession restore never 是 User 拍板；PR1 已随迁 subapps/*.ts），JSON 放不下注释也谈不上 typecheck；TS 配 `satisfies SubAppManifest` 两者兼得，理由注释逐字转录。类型检查接线（二轮 P2，PR1 已落地）：根 devDependencies 加 `@steer/protocol: workspace:*`（isolated 布局下根目录与 subapps/ 的解析入口）；protocol 包 tsconfig 的 include 覆盖 subapps/ 与 gen 脚本并进根 typecheck 链——satisfies 真受 tsc 门禁，不止运行时校验。

**编译期注册，configure 期生成**（评审 P2）：CMake `execute_process` 跑 bun 脚本（仓库已有先例【源码】`CMakeLists.txt:574、647` 的 fresh-clone 前端构建），聚合校验 `subapps/*.ts` → `manifests.json` 落**二进制目录** → `qt_add_resources`。产物不入库、无 stamp；manifest 非法则 configure 失败并定位到文件（fail-fast）。**重新配置触发**（二轮 P2，PR1 已落地）：`file(GLOB … CONFIGURE_DEPENDS)` 覆盖 subapps/*.ts 与 protocol src，`CMAKE_CONFIGURE_DEPENDS` 挂 gen 脚本——声明/schema/脚本变更自动触发重新 configure，产物不过期。

### 4.2 Schema（TypeBox，`@steer/protocol/manifest` 子路径）

校验器选 TypeBox：pi-harness 已在用（**钉 1.3.27**，随 pi-coding-agent 对齐；npm 最新 1.4.8【探查】，bun isolated 布局下不同版本是两个实例，bump 须全工作区同 PR——CM6 同款纪律）。TypeBox 定义只在 `/manifest` 子路径（构建脚本用），根入口保持纯类型纯函数（§7.1）。

```ts
// framework/protocol/src/manifest.ts（形状示意，实现以 TypeBox 定义为准）
const SurfaceDecl = Type.Object({
  kind: Type.String(),                      // sheet kind，全局唯一
  hosting: Type.Union([                     // 现状只有三值；wasm 是 kind 不是 hosting
    Type.Literal("qml"), Type.Literal("web"), Type.Literal("web-app")]),
  restore: Type.Union([Type.Literal("auto"), Type.Literal("manual"), Type.Literal("never")]),
  termination: Type.Union([Type.Literal("immediate"), Type.Literal("graceful")]),
  graceMs: Type.Integer({ minimum: 0 }),
  title: Type.Optional(Type.String()),      // 静态初值源串；缺省走 id 前缀兜底（wasm 现状）
  glyph: Type.Optional(Type.String()),      // 缺省 "file"（ShellStore.qml 兜底路径语义保持）
  readOnly: Type.Optional(Type.Boolean()),  // 只读查看器类 surface（如子代理镜像页）：不计 unread、
                                            // 终止不问用户直接 needsTime、页面从自己的后端读 readOnly——
                                            // 三条都由这一个旗标派生，sheet 侧不认具体 kind（缺省 false）
})                                          // 不设 singleton 字段：ensureSheet 本就按 id 幂等，
                                            // 固定 id 即单例（二轮 P3），无需声明位

const RuntimeDecl = Type.Union([
  Type.Object({                             // sidecar：Bun 单文件子进程
    type: Type.Literal("sidecar"),
    binary: Type.String(),                  // 产物名 "zu"（d9edcc6 更名后）
    distDir: Type.String(),                 // 开发树产物目录（相对仓库根）：宿主开发态与打包脚本同一字段喂两处
    envOverride: Type.String(),             // "STEER_PI_HARNESS"
    protocolVersion: Type.Integer(),        // hello 期望版本（现 pi = 3：频道化，@steer/protocol PROTOCOL_VERSION）
    controlRoute: Type.Optional(Type.String()),  // 应用控制路由，缺省 "/process"
    loginShellEnv: Type.Optional(Type.Boolean()), // 缺省 true
    // 进程级句柄模型（qink-plugin-shell）：true 单实例（宿主监管，一个进程服务多个会话/频道，Pi）；
    // false 多实例（前端每次 spawn）。必填——两种模型的所有权与退出语义截然不同，没有安全缺省。
    // 与已删除的 surface 级 singleton（§13）不是一回事：那个说 sheet 幂等，这个说进程
    singleton: Type.Boolean(),
    framing: Type.Optional(Type.Union([     // 分帧由 sidecar 声明（线协议不绑定序列化）：缺省 newline；
      Type.Literal("newline"),             // length-prefix = 4 字节大端长度 + 帧体，握手帧同此
      Type.Literal("length-prefix")])),
    devOnly: Type.Optional(Type.Boolean()), // 仅开发态：打包跳过（缺省 false）
    bundle: Type.Optional(Type.Object({     // 随包旁件，相对 distDir，打包按声明拷贝（script/bundle/macho.ts）
      files: Type.Optional(Type.Array(Type.String())),  // 如 photon_rs_bg.wasm
      dirs: Type.Optional(Type.Array(Type.String())),   // 整目录，如 skills
    })),
  }),
  Type.Object({                             // 进程内 JS 引擎（thinkingjs / quickjs-ng）
    type: Type.Literal("in-process-engine"),
    engine: Type.String(),
  }),
  Type.Object({ type: Type.Literal("native") }),      // C++ 进程内服务
  Type.Object({ type: Type.Literal("webengine") }),   // Chromium 宿主设施
])

const MetricDecl = Type.Object({
  // Prometheus 形命名：steer_ 前缀 + snake_case + 单位后缀，counter 以 _total 结尾
  name: Type.String(),                      // 如 "steer_tokens_total"
  kind: Type.Union([Type.Literal("gauge"), Type.Literal("counter")]),
  help: Type.String(),                      // HELP 文本（OpenMetrics dump 用）
  // 标签维度：键声明；values 声明则值域强制——开放词汇（如工具名含 MCP）由写入方
  // 把名册外值归入声明的 "other" 桶，保基数有界（二轮 P2）；禁止 sessionId/路径/URL/标题作标签
  labels: Type.Optional(Type.Array(Type.Object({
    key: Type.String(),                     // 如 "role" / "kind" / "tool"
    values: Type.Optional(Type.Array(Type.String())),
  }))),
})

const SubAppManifest = Type.Object({
  schemaVersion: Type.Literal(1),
  id: Type.String(),                        // "pi" | "codespace" | ...
  version: Type.String(),
  surfaces: Type.Array(SurfaceDecl),        // 可为空（mermaid）
  runtime: Type.Optional(RuntimeDecl),      // 可缺省（monitor：纯消费方）
  webApp: Type.Optional(Type.Object({       // hosting "web-app" 的 surface 由它给入口 URL；有 web-app
    entry: Type.String(),                   // surface 的应用必声明（通用 WebAppSheet 的入口，configure 期校验）
  })),
  capabilities: Type.Array(Type.String()),  // §8 词汇表 + 声明==接线断言
  settings: Type.Optional(SettingsSchema),  // §10，sections/fields 自定义形状
  metrics: Type.Optional(Type.Array(MetricDecl)),
})
```

示例（pi，两个 surface 共享一个 runtime；决策理由注释随 TS 落盘；与 `subapps/pi.ts` 同形）：

```ts
// subapps/pi.ts
import type { SubAppManifest } from "@steer/protocol";

export default {
  schemaVersion: 1,
  id: "pi",
  version: "0.1.2",
  // web-app 入口：两个 surface 共用通用 WebAppSheet，宿主 QML 里没有 Pi 专属的 sheet。
  // 不带 hash 路由——页面从频道的 address 知道自己是谁（频道才是地址）
  webApp: { entry: "qrc:///steer/pi-app/index.html" },
  surfaces: [
    { kind: "session", hosting: "web-app", restore: "auto",
      termination: "graceful", graceMs: 10000, title: "对话", glyph: "chat" },
    // restore never 是 User 拍板「subagent tabs 只存 renderer 内存，不跨刷新恢复」；
    // graceful 因镜像在后端占一条表项和一个事件订阅（决策记录 Q46，转录自 SheetRegistry）
    { kind: "subsession", hosting: "web-app", restore: "never",
      termination: "graceful", graceMs: 2000, title: "子代理会话", glyph: "branch",
      // 只读镜像：通用 sheet 的三条规则全由此派生（不计 unread / 终止不问用户 /
      // 页面从自己的后端读 readOnly）
      readOnly: true },
  ],
  runtime: { type: "sidecar", binary: "zu", distDir: "pi-harness/dist", envOverride: "STEER_PI_HARNESS",
             protocolVersion: 3, singleton: true, bundle: { files: ["photon_rs_bg.wasm"], dirs: ["skills"] } },
  capabilities: ["shell.openExternal", "shell.openFile", "shell.openFileInBrowser",
                 "shell.openBrowserSheet", "shell.closeSheet", "shell.openSubagentSheet",
                 "metrics.report"],
  settings: { sections: [{ id: "pi", title: "Pi 会话", fields: [
    // topLevel: true → 写到 settings.json 根键（读者只认顶层，§5.5 提升规则）
    { key: "disabledExtensions", type: "string-set", label: "禁用的扩展", topLevel: true,
      default: [], enumValues: [/* ask/todos/title/… 与 pi-harness 扩展名册同步 */] },
  ]}]},
  metrics: [
    // 声明归属 pi 应用；写入方分层：sessions_active 由宿主侧计（频道 open/close 的
    // 控制面事实），其余由 mux 计（信纸语义）——§9.2
    { name: "steer_sessions_active", kind: "gauge", help: "活会话 runtime 数" },
    { name: "steer_messages_total", kind: "counter", help: "累计消息",
      labels: [{ key: "role", values: ["user", "assistant"] }] },
    { name: "steer_tokens_total", kind: "counter", help: "累计 token",
      labels: [{ key: "kind", values: ["input", "output"] }] },
    { name: "steer_tool_calls_total", kind: "counter", help: "累计工具调用",
      labels: [{ key: "tool", values: [/* 已知工具名 */ "other"] }] },  // 名册外（含 MCP）归 other
    { name: "steer_turns_total", kind: "counter", help: "累计 turn" },
  ],
} satisfies SubAppManifest;
```

其余应用：codespace（surface codespace / runtime native / fs.read）、terminal（surface terminal / runtime native）、thinking（surface thinking / in-process-engine engine=thinkingjs / exec.world）、browser（surfaces web+wasm，**wasm kind 映射 hosting web**【源码】`subapps/browser.ts` / runtime webengine）、mermaid（surfaces [] / in-process-engine engine=quickjs-ng）、monitor（surface monitor / 无 runtime / metrics.read + inventory.read，入口按固定 id `monitor:app` 走 ensureSheet 幂等）。各 surface 的 restore/termination/graceMs 逐字转录现注册表，行为不变。

### 4.3 构建期聚合与注册流

```mermaid
flowchart TB
    M["subapps/*.ts（satisfies SubAppManifest，理由注释随文件）"] --> G["configure 期 execute_process：bun script/gen-app-registry.ts"]
    SCH["@steer/protocol/manifest：TypeBox 校验（钉 1.3.27）"] --> G
    G -->|"非法 → configure 失败定位文件"| J["manifests.json（二进制目录，不入库）"]
    J -->|"qt_add_resources PREFIX /steer/apps"| QRC["qrc 资源"]
    QRC --> AR["C++ AppRegistry（启动读取 + fail-safe 兜底）"]
    AR --> SR["AppRegistry::surfaceSpec"]
    AR --> SS["ShellStore（kindSpecs 改读注册表）"]
    AR --> SH["SheetHost（元数据读 spec；web-app 类 kind 一律 WebAppSheet，§6.2）"]
    GUARD["CI / selftest 守卫：manifest kinds ≡ SheetHost 分派表 kinds"] --> SH
    GUARD --> M
```

- **fail-safe**：运行时单份 manifest 非法 → 该应用禁用 + qWarning，外壳不崩；未知 kind 兜底与现状逐字一致（qml / manual / immediate / graceMs 0，title/glyph 走 id 前缀与 "file" 兜底）。【源码】`AppRegistry::surfaceSpec` 兜底分支、`ShellStore.qml` 兜底路径
- 持久化兼容：落盘描述符是 `{ kind, restore, titleCache, params }` 四字段（[canvas-persistence.md](canvas-persistence.md) §2），manifest 迁移不改 kind 命名，旧布局零迁移。
- **i18n**：仓库没有任何翻译管线（无 `qt_add_translations`、无 `.ts` 翻译文件【源码】grep 实证，评审 P2）——title 只有一份表示：manifest 源串 → AppRegistry → QML 直读。不生成 QML 标题表（v1 的 SurfaceTitlesGen 前提不存在，撤销）；将来引入翻译管线时再抽。

## 5. C++ 宿主核心（`src/backend/host/` + `src/backend/metrics/`，namespace `steer::host` / `steer::metrics`）

新增目录与命名空间（与现有 `steer::mermaid`、`steer::thinking` 同款惯例），进 Steer QML 模块 SOURCES（现 CMake 惯例）。

```mermaid
classDiagram
    class AppRegistry {
        <<QML_SINGLETON>>
        +surfaceSpec(kind) QVariantMap
        +app(appId) QVariantMap
        +apps() QVariantList
        +settingsSections() QVariantList
    }
    class SidecarRuntime {
        <<QObject，steer::host>>
        +sendFrame(frameBody)
        +stop()
        +ready(helloReply)
        +frameReceived(address, body)
        +hostLine(payload)
        +exited(exitCode)
        +startFailed(reason)
    }
    class SidecarPlugin {
        <<QML_SINGLETON，steer::plugin>>
        +instance(appId) SidecarProcess
        +spawn(appId, options) SidecarProcess
        +lastError QString
    }
    class SidecarProcess {
        <<QML_ELEMENT，进程级句柄>>
        +mintAddress() QString
        +newChannel(params) SidecarChannel
        +getChannel(address) SidecarChannel
        +findChannel(address) SidecarChannel
        +send(text)
        +ready(helloReply) / exited(exitCode) / startFailed(reason) / pendingDropped()
    }
    class SidecarChannel {
        <<QML_ELEMENT，频道级句柄>>
        +address QString
        +established bool
        +state / stateData / stateSummary / lastActiveAt
        +establish(params) / attach(address) / send(text) / close(params)
        +opened() / openFailed(reason) / closed()
        +messageReceived(text) / stateChanged()
        +exited(exitCode) / startFailed(reason) / pendingDropped()
    }
    class SheetBridge {
        <<QML_ELEMENT，steer::host>>
        +dark bool
        +title QString
        +attached bool
        +attach()
        +notice(name, data)
        +noticed(name, data)
    }
    class CodespaceBridge {
        <<QML_ELEMENT>>
        +root QString
        +uiState QString
        +request(id, method, paramsJson)
        +watch(pathsJson)
    }
    class ShellBridge {
        <<QML_ELEMENT>>
        +openExternal(url)
        +openFile(path)
        +closeSheet()
    }
    class WebAppSheet {
        <<QML 组件，Steer/WebAppSheet.qml>>
        +sheetId / shown / handle / lifecycle / seed
        +extraBridges list
    }
    class Registry {
        <<纯 C++，无 Qt>>
        +Define(def)
        +Report(name, labels, value)
        +TakeSnapshot()
        +SerializeOpenMetrics()
    }
    class MetricsBus {
        <<QML_SINGLETON，GUI 线程>>
        +report(name, labels, value) bool
        +snapshot() QVariantMap
    }
    class SystemMonitor {
        <<QML_SINGLETON，宿主服务>>
        +start() / stop()
        +snapshot NOTIFY
        +caps()
    }
    class ProcessInventory {
        <<宿主公共品>>
        +tree() 进程树+角色+sheet关联
    }
    class SettingsStore {
        <<QML_SINGLETON>>
        +get(appId) QVariantMap
        +set(appId, patch) bool
    }
    SidecarPlugin *-- SidecarProcess : instance（单实例，父为插件）/ spawn（多实例）
    SidecarProcess *-- SidecarRuntime : 组合（进程监管、握手、分帧、收尾）
    SidecarProcess o-- SidecarChannel : 频道表（地址 1:1，QPointer）
    SidecarRuntime --> MetricsBus : /host metrics op
    WebAppSheet *-- SidecarChannel : 声明，WebChannel.id "channel"（sidecar 类应用才有）
    WebAppSheet *-- SheetBridge : 声明，WebChannel.id "sheet"
    WebAppSheet *-- ShellBridge : 声明，WebChannel.id "shell"
    WebAppSheet o-- CodespaceBridge : extraBridges 扩展槽（"codespace"）
    SheetBridge <|-- CodespaceBridge
    MetricsBus *-- Registry : Qt 面包纯 C++ 核心
    SystemMonitor --> Registry : 1Hz 采样写入
    SystemMonitor --> ProcessInventory : 树组装 + sheet 关联
    AppRegistry --> SidecarProcess : runtime 声明
```

注：图中只列代表成员（频道与进程句柄的完整面见 `SidecarChannel.h` / `SidecarProcess.h`）。ShellBridge 是 host API 桥，不继承 SheetBridge，与频道、sheet 桥并列注册进同一 QWebChannel；SystemMonitor 启停由宿主接线到 monitor surface 可见性（§5.6），不是应用 runtime 声明。宿主里没有 Pi 专属的 C++ 或 QML：Pi 的通信走插件，Pi 的页面走通用 WebAppSheet，Pi 的差异全在 manifest。

### 5.1 AppRegistry（PR1）

manifest 的运行时读侧。QML 单例纪律（SidecarPlugin、AppRegistry 同款）：带默认构造时引擎不经 `create()`，C++ 侧取同一实例须向引擎要（`singletonInstance`），不得自行 new。【源码】`SidecarPlugin::create()` / `AppRegistry` 头注；评审 spike 在 6.12.1 实测成立。

```cpp
class AppRegistry : public QObject {
    Q_OBJECT QML_ELEMENT QML_SINGLETON
public:
    static QObject *create(QQmlEngine *, QJSEngine *);
    // 未知 kind 返回兜底 spec（与现 SheetRegistry default 分支逐字一致）
    Q_INVOKABLE QVariantMap surfaceSpec(const QString &kind) const;
    Q_INVOKABLE QVariantMap app(const QString &appId) const;
    Q_INVOKABLE QVariantList apps() const;
    Q_INVOKABLE QVariantList settingsSections() const;   // 带 settings schema 的应用
    Q_INVOKABLE QVariantList metricDecls(const QString &appId) const;
};
```

构造时读 `:/steer/apps/manifests.json`（**`:/` 形态**——本机 Qt 6.12.1 上 `qrc:/` scheme 解析失败而 `:/` 正常【实测】，MermaidService::readQrcText 同款先例）；深度校验在 configure 期（TypeBox），运行时只做 fail-safe 兜底（解析抽成纯函数 parseManifests 供 headless 测试）。无 NOTIFY——注册表启动后静态。

### 5.2 SidecarRuntime（PR1，抽自当时的 PiSessionLink）

PiSessionLink 里约 250 行进程监管机制对任何 Bun sidecar 都成立（评审核验：切分干净，常量与行为逐条属实）。PR1 抽取后 PiSessionLink = SidecarRuntime + pi 路由/控制面语义，QML API 表面冻结不变。2026-12-15 Pi 原生对接 qink-plugin-shell 后 PiSessionLink 整个删除：现在由插件的 `SidecarProcess` 组合 SidecarRuntime 并解释插件自己的路由词汇（帧体地址、`/host` 的应答），生产路径只有这一条消费者；`sendLine` / `lineReceived` / `appControlLine` 文本面保留给 headless 测试与不走插件的调用方。

```cpp
struct SidecarSpec {                 // 由 manifest runtime 声明 + 编译期源码根填充
    QString envOverride;             // "STEER_PI_HARNESS"
    QStringList bundleCandidates;    // {"../Helpers/zu", "zu"}（相对 applicationDirPath）
    QString devPath;                 // 开发树产物：STEER_SOURCE_DIR 编译定义 + manifest distDir/binary 拼接
                                     // （SidecarProcess::makeSpec；旧的 STEER_PI_HARNESS_DEV_PATH 已删）
    QStringList argv;
    int protocolVersion = 0;         // hello 应答期望值（manifest runtime.protocolVersion）
    QString controlRoute = u"/process"_qs;   // 应用控制路由（v3 起只剩 hello）
    QString hostRoute = u"/host"_qs;         // 框架路由（频道 op、metrics，§5.7）；空 = 不设
    SidecarFraming framing = SidecarFraming::Newline;   // 分帧方式（manifest runtime.framing）
    int maxLineBytes = 32 * 1024 * 1024;
    int stderrTailLines = 200;
    int quitWaitMs = 2000;
    bool loginShellEnv = true;
    QMap<QString, QString> hostEnv;  // 最后写、不被登录环境盖掉：STEER_STATE_DIR（插件注入，见下）
};
// 字段来源（二轮 P3）：envOverride / binary / protocolVersion / controlRoute / loginShellEnv
// 来自 manifest runtime 块；bundleCandidates / argv / workingDir 是编译期与宿主常量，devPath 由
// 编译期源码根（STEER_SOURCE_DIR）拼 manifest 的 distDir/binary；maxLineBytes / stderrTailLines /
// quitWaitMs 是宿主默认常量。hostEnv 由插件对全部 sidecar 注入：STEER_STATE_DIR =
// steer::host::stateRoot()（宿主的状态根，自检经 STEER_STATE_ROOT 隔离到临时目录），值随进程
// 环境而变，每次冷启前经 setHostEnv 重算（SidecarProcess::ensureHostEnv）；通用层不知道状态根，
// 只负责最后写。旧「Link 算好值填进来」的 PI_CODING_AGENT_DIR 不再由宿主注入——Pi 的 agent
// 目录归 pi-harness 自己管。

class SidecarRuntime : public QObject {   // 非 QML 暴露，应用 Link 持有
    Q_OBJECT
public:
    explicit SidecarRuntime(const SidecarSpec &spec, QObject *parent = nullptr);
    void sendFrame(const QByteArray &frameBody);   // 字节面：address + ' ' + payload，就绪前排队
    void sendLine(const QString &line);            // 文本面 = sendFrame(line.toUtf8())（Pi 现用）
    void stop();                          // 关 stdin → quitWaitMs → 杀进程组
    bool running() const;
    qint64 pid() const;
    QString stderrTail() const;
signals:
    void ready(const QVariantMap &helloReply);
    void frameReceived(const QString &address, const QByteArray &payload);  // 字节面盲转发
    void lineReceived(const QString &route, const QString &letter);  // 文本面 = frameReceived 的 UTF-8 视图
    void appControlLine(const QVariantMap &payload);                 // 应用控制 op
    void hostLine(const QVariantMap &payload);                       // 框架路由 /host 的 JSON 行
    void exited(int exitCode);            // 信号终止时 exitCode = 信号号（Qt 实测语义）
    void startFailed(const QString &reason);
    void runningChanged();
    void stderrTailChanged();
};
```

**分帧层泛化（2026-12-14，插件 qink-plugin-shell 铺路，§5.7）**：按行分帧搬进 `SidecarFraming`（纯 C++ 分帧器：`Newline` 逐字搬自原实现；`LengthPrefix` = 4 字节大端长度 + 帧体，帧头超限即按计数跳过不失步），`SidecarSpec.framing` 声明（缺省换行，Pi 不受影响）；帧体 = `address + ' ' + payload`（按第一个空格切，无空格帧 address 为空 = 公共频道），控制路由之外新增框架路由 `/host`（`hostLine`，JSON 解析后转发）；出站 `sendFrame` 字节面、`sendLine` 文本面；`lineReceived` 只在有连接时才解码发出。Pi 的文本面逐字保持，`sidecar_runtime_test` 原 9 相位 + 新 5 相位（0 / 10 / 11 / 12 / 13）全绿【实测】。

职责迁移表（**主路径**行为逐条保持，出处为**抽取前** PiSessionLink 实现与 [pi-harness-transport.md](pi-harness-transport.md) §6；错误/边界路径三处无害偏移见下方注）：

| 机制 | 去向 |
|---|---|
| 程序路径解析（env 覆盖 → bundle Helpers/zu → exe 同目录 → dev 编译定义）【源码】抽取前 `PiSessionLink.cpp` resolveBackendPath | SidecarRuntime（候选与覆盖键来自 SidecarSpec） |
| 懒启动 + 启动前排队 + 登录环境一次性异步解析（LoginShellEnv 复用）+ 宿主自定键最后写 | SidecarRuntime |
| hello 握手 + 版本校验 + 握手失败按程序路径拉黑（本次运行不再自动重启） | SidecarRuntime |
| 按行分帧（32 MiB 上限、超限半行丢到下一换行）+ stderr 尾部 200 行持续读 | SidecarRuntime |
| 退出：关 stdin 等 2s 杀进程组；aboutToQuit + 析构双路 | SidecarRuntime |
| 框架控制 op 拦截（见下） | SidecarRuntime |
| 路由表（sessionId ↔ 桥，QPointer，1:1 约束）、`/sessions/<id>` 信封加减 | PR1 留 PiSessionLink；**现归插件**：`SidecarProcess` 的频道表（地址 ↔ 频道句柄）+ 帧体地址，无前缀（§5.7） |
| 控制面 open / close / status / progress / activity 语义、openSent 协调、bootState/activity 转发 | PR1 留 PiSessionLink（经 appControlLine 接收）；**现已不在宿主**：open/close 是 `/host` 频道 op（插件发、sidecar-sdk 编排应答），status 删除，progress/activity 合并为 channel.state（插件转成交道的属性）（§5.7） |

**错误/边界路径三处无害偏移**（合并后复审 th_1HQX9M 实测对照，主路径不受影响）：① hello 版本不匹配时旧代码先把应答版本写进属性发一次 piVersionChanged 再判不匹配（瞬时暴露便于诊断），新代码不写不发、只由 onExited 发一次；② 收尾跨信号序由 piVersionChanged→runningChanged→backendExited 变为 runningChanged→piVersionChanged→backendExited（绑定求值延迟到事件循环，观测不可达，自检无跨信号序断言）；③ 裸 `/sessions/x`（无空格无负载；v2 的路由前缀形，v3 起地址无前缀）旧投空信纸给会话 x，新归一为 default 兜底（协议帧恒带 JSON 负载，桩与真实后端均不产生此形）。分帧层泛化再添两处，同样只在违规输入下可见：④ 裸 `/process`（无空格无负载）归数据面（address 为空），不再当控制行解析失败丢弃；⑤ 控制/宿主行 JSON 直接吃字节，非法 UTF-8 按解析失败丢弃（旧先经 QString 解码替换再解析；Bun 侧恒输出合法 UTF-8）。

**框架 op v1 只有两个，新 op 走专用路由**（评审 P2：保留字与应用 op 共用命名空间贴红线太近；v3 的频道 op 遵守这条，全部在 `/host`）：

- `hello`：历史例外，留在应用控制路由 `/process`（pi 现行握手词；sidecar-sdk 编排应答，应用只供内容字段【源码】`framework/sidecar-sdk/src/index.ts` handleControl）。
- `metrics`：走专用路由 **`/host`**，SidecarRuntime 拦截后转 MetricsBus；纯增量，应用路由词汇零污染。
- **频道 op（v3）**：`channel.open` / `channel.close`（宿主 → sidecar）与同名应答、`channel.state`（sidecar → 宿主）都走 `/host`——频道面归插件（§5.7），`SidecarProcess` 解释，Pi 的应用路由 `/process` 因此只剩 hello。
- **`settings.get` 与 `log` 移出 v1**（评审 P2，无消费方）：pi-harness 已按文件直读 settings.json（§5.5），没有 sidecar 设置读者；日志已有 stderr 尾部 200 行通道【源码】`SidecarRuntime.cpp`（持续读 stderr）。将来出现真实消费方再按 `/host` 路由增量添加。

pi-harness 侧配套：业务计数挂 **mux 出站路径**（应用侧解析信纸合法，§9.2）+ 既有 **1s 状态拍**（`tickActivity`，即 channel.state 的采样）推送【源码】`mux.ts`。评审 P1-3 实证：RSS 只在回收分支命中时读（约 11s 一拍且仅全部会话空闲时）——turn 在跑永远不读，不能支撑「随用随变」的验收；**进程内存改由宿主 SystemMonitor OS 采样（1Hz），sidecar 不自报 rss**，sidecar 只推业务计数。

### 5.3 SheetBridge（web sheet 的宿主集成面：PR1 收窄，2026-12-15 转为可创建）

PR1 时叫 `SheetBridgeBase`：评审 P2 实证 PiSessionBridge 没有 uiState、CodespaceBridge 没有 pageLoaded/pageUnloaded——真实重合面只有 dark 与 title，于是收窄成 `QML_UNCREATABLE` 基类、不新增 API（§13 的 2026-12-08 决定）。**这条决定已推翻**：Pi 原生对接 qink-plugin-shell 后页面直接经频道说话，宿主里不再有 PiSessionBridge；而通用 WebAppSheet 需要一座**跟 sidecar 无关**的桥，把外壳主题、标题、页面在不在、宿主 → 页面的通知交给任何 web-app 页面——它就是 Tauri `@tauri-apps/api` 里窗口主题/标题/事件那一类，是框架级通用面，除了这里没别处可放。所以基类转为可直接创建的 `SheetBridge`（`Steer/WebAppSheet.qml` 以 `WebChannel.id "sheet"` 声明并注册），并补两员 `attached` / `notice`；应用自带的桥（CodespaceBridge）继承它，把自有面挂在同一个对象上。

```cpp
class SheetBridge : public QObject {      // steer::host，src/backend/host/SheetBridge.h
    Q_OBJECT QML_ELEMENT                  // 可创建：一个 sheet 一座桥，WebChannel.id 在 QML 实例上设置
    Q_PROPERTY(bool dark READ dark WRITE setDark NOTIFY darkChanged)         // 外壳主题（sheet 绑 Theme.dark）
    Q_PROPERTY(QString title READ title WRITE setTitle NOTIFY titleChanged) // 页面 → 宿主，sheet 转写 handle
    Q_PROPERTY(bool attached READ attached WRITE setAttached NOTIFY attachedChanged) // 页面活着与否
    Q_PROPERTY(QString pageState READ pageState WRITE setPageState NOTIFY pageStateChanged) // 页面状态备忘（不透明文本）
public:
    Q_INVOKABLE void attach();            // 页面接上通道后调一次，attached = true
    Q_INVOKABLE void notice(const QString &name, const QVariantMap &data);  // 宿主 → 页面的通知
signals:
    void darkChanged(); void titleChanged(); void attachedChanged(); void pageStateChanged();
    void noticed(const QString &name, const QVariantMap &data);            // 页面订阅的面
};
```

- `attached` / `attach()`：页面每次加载成功、连上通道后调一次；视图卸载（隐藏即卸载）时 WebAppSheet 写回 false。宿主据此判断「这座桥后面有没有活页面」——宿主 → 页面的通知只投给已连接的页面，没投的留在 ShellStore 待投表里等补投；handle 的 `pageAttached` 跟着它（[sheet-handle-protocol.md](sheet-handle-protocol.md) §9）。
- `notice(name, data)` / `noticed`：name 是框架级词汇（宿主定，现为 `steer.jumpToPending` / `steer.notificationReply`），data 不透明原样投递。实现就是发信号——信号是页面订阅的面，方法让 QML 侧（sheet）与 C++ 侧同一个入口。ask 跳转因此宿主通用，ShellStore 不认 Pi；跨 sheet 注意力 toast 的注意力事实已改由宿主事件/事实面的 `steer.attention` / `steer.attentionCleared` 事件驱动（issues-1208 issue_7，§5.8；`handle.waiting` 电平仍供容器行/页签/终止询问）。
- `pageState`：**页面状态备忘**——页面被卸载（隐藏即卸载）或重载后还要接着用的东西（页面自己的不透明文本，宿主不解析）放这里。槽住在这座 per-sheet 的桥里：桥随 `WebAppSheet` 存活、卸载只拆 `WebEngineView`，所以跨页面重载仍在；sheet 关闭随桥销毁；只在内存，应用重启清空。页面重连时在 QWebChannel 初始化应答里读到现值（与 dark/title 同款属性同步）。pi-app 用它存 composer 未完成的输入（草稿/就绪附件/批注作用域/节草稿/派发草稿）与失败的消息行（`store/page-state.ts`）。
- `dark` 不走 WebEngine 的 colorScheme 设置——本机 Qt WebEngine 6.140 的 QML WebEngineSettings 没有这个属性【实测】，带 NOTIFY 的属性经 QWebChannel 同步给页面。
- `CodespaceBridge : public SheetBridge`（QML_ELEMENT）：root / uiState / request / response / watch / fsChanged 留子类，经 WebAppSheet 的 `extraBridges` 扩展槽以 `"codespace"` 注册。Pi 不再有专属桥：页面经 `@steer/plugin-shell` 直接消费频道（§7.4）。
- `ShellBridge` 不继承——host API 桥（无 dark/title 面），与频道、sheet 桥并列注册（`"shell"`）。
- 继承链 + WebChannel 附加属性已实测成立（评审 spike C：子类实例的发布面含继承的属性与方法）。`QML_UNCREATABLE` 须与 `QML_ELEMENT` 并用且带原因串的写法（二轮 P3【实测】评审 spike A：单独写时基类名不注册，报 "SheetBridgeBase is not a type"）随基类转为可创建而不再需要，记在这里备查——将来若有不可创建的基类，仍按那条写。

### 5.4 指标库：Registry（纯 C++）+ MetricsBus（Qt 面）（PR-M1，随监视器首纵切片交付）

Prometheus 数据模型（User 拍板，监视器方案 §4 吸纳），两层结构，ThinkingChannel 同款先例（Qt 无关核心 + headless 测试【源码】`src/backend/ThinkingChannel.h` 头注）：

```cpp
// src/backend/metrics/Registry.h —— 纯 C++，无 Qt 类型，headless 可测
namespace steer::metrics {
struct MetricDef { std::string name, help; Kind kind;          // gauge | counter
                   std::vector<LabelDef> labels; };            // 键 + 可枚举值域
class Registry {
public:
    void Define(const MetricDef &def);                          // 启动时自 manifest / 宿主内置表注册
    bool Report(std::string_view name, const LabelSet &labels, double value);
        // 未声明名/未声明标签键/值域外/超系列上限 → 拒绝 + 告警计数
    Snapshot TakeSnapshot() const;                              // 当前值表（名+标签集 → 值）
    std::string SerializeOpenMetrics(const Snapshot &) const;   // TYPE/HELP/样本，转义舱
};
}

// src/backend/metrics/MetricsBus.h —— Qt/QML 面（QML_SINGLETON）
class MetricsBus : public QObject {
    Q_OBJECT QML_ELEMENT QML_SINGLETON
public:
    static QObject *create(QQmlEngine *, QJSEngine *);
    Q_INVOKABLE bool report(const QString &name, const QVariantMap &labels, double value);
    Q_INVOKABLE QVariantMap snapshot() const;
signals:
    void changed();    // 任何写入触发的合帧广播——不绑采样器生命周期（采样器停了
                       // 业务指标变更照样广播，侧栏角标/阈值提醒才成立；二轮批注）
};
```

- **线程归属（评审 P2）**：`report` 只在 GUI 线程调用；worker 生产者（ThinkingLink 的 QuickJS worker、终端 PTY 线程）经 queued 信号投递到 GUI 线程再入 Registry。Registry 纯 C++ 核心本身不做线程假设，同步点归 Qt 面。
- **存储**：系列表（name + labelset → 当前值），软上限 256 系列，超限拒新 + qWarning。**不做历史环形缓冲**——2 分钟曲线 / sparkline 的环形历史归看板自管（监视器方案 §3.3 同款切分）。
- **rate 归查询侧**：counter 只存累计值，CPU% = 消费方每 tick 差分 ×100。sidecar **进程退出重启**（含内存回收触发的退出）会重置其推送的 counter；会话休眠/回收不重置（二轮 P3 措辞纠正）。消费方按 rate 重置检测处理，不假装连续。
- **CPU 聚合 counter 的单调性**（二轮 P1-2）：`steer_proc_cpu_seconds_total{kind}` **不是活进程累计值求和**——同角色进程有生有灭，求和随退出下降，差分误判重置丢拍（renderer 卸载后 250ms 内退出、重显拿新 PID【实测】评审 spike B）。规则：采样器维护 per-PID 上次累计值，每 tick 把差分累加进单调 counter（新 PID 计全额、消失 PID 已计至末次采样、PID 复用按进程启动时刻甄别）；逐进程累计与速率留清单行。
- **逃生舱**：`STEER_METRICS_DUMP=<path>` 退出/定期写 OpenMetrics 文本——对账、调试、golden 测试共用，无 HTTP、无 /metrics endpoint（User 拍板）。
- 指标面与清单面分家、写入点归属见 §9；C++ 应用侧取单例走引擎 `singletonInstance` 纪律。

### 5.5 SettingsStore：既有 settings.json 缺失的写者（PR2）

评审 P1-2 实证：`pi-harness/src/settings.ts:1-13` 明写「**应用是唯一的写者**，位置 `~/.steer/settings.json`」，装配层每次建会话读 `disabledExtensions`（`settings.ts:42-55`），读取刻意宽容（未知键留在 raw）；而宿主侧至今没有任何写者【源码】src/、Steer/ grep 零命中。**SettingsStore 就做这个缺失的写者，不另立第二权威**（v1 的 `<stateRoot>/settings/<appId>.json` 方案撤销）。

```cpp
class SettingsStore : public QObject {
    Q_OBJECT QML_ELEMENT QML_SINGLETON
public:
    static QObject *create(QQmlEngine *, QJSEngine *);
    Q_INVOKABLE QVariantMap get(const QString &appId) const;      // 缺省值来自 schema default
    Q_INVOKABLE bool set(const QString &appId, const QVariantMap &patch);
signals:
    void settingsChanged(const QString &appId);
};
```

- 落盘：**`<stateRoot>/settings.json` 单文件**（stateRoot 正常 `~/.steer`，自检隔离到临时目录——与 Workspaces 同款 STEER_STATE_ROOT 纪律）。**默认规则**：分区 id 即顶层键，字段写 `<appId>.<key>`。**提升规则（显式标记，二轮 P1-1）**：字段声明 `topLevel: true` 时写到根键 `<key>`——pi 的 `disabledExtensions` 声明 topLevel，因为读者只认顶层（`pi-harness/src/settings.ts:48` 读 `raw["disabledExtensions"]`）；读取方对未知键宽容意味着错位**静默失效**，映射必须是可执行规则而非意图。**golden 双向锁定**：同一份 golden settings.json 夹具，C++ settings_store_test 断言写侧产物、pi-harness settings.test.ts 断言读侧解释，两边对同一份文件负责。
- 写纪律：read-modify-write **保留未知键**（手工编辑与其他写者遗留是合理输入，settings.ts 头注同款宽容）；声明分区按 schema 校验；QSaveFile 原子换名（Workspaces::writeJson 同款事务纪律）。宿主是唯一写者，sidecar 只读——无写竞争。
- sidecar 继续按既有路径直读文件（每次建会话一次），**不经控制面**（settings.get op 已移出 v1）。
- 首批分区：**pi 扩展开关**（真实消费方已在，§10.2）+ browser 主页（验证性消费方）。

### 5.6 负载采样与进程清单（host 公共品，PR-M1）

活动监视器需要的两样东西**不是 monitor 应用私有**，而是宿主公共品（与 Workspaces / LoginShellEnv 同级）——否则未来第二个消费方（侧栏负载角标、阈值提醒）就得依赖 monitor 应用，破坏「monitor 无特权」。**交付归属（二轮 P1-3）：随监视器首个纵切片同 PR 交付**（代码仍归宿主核心）——供给面与消费方同 PR 验证，不先合并未经使用的 API（§11.4）。

- **SystemMonitor（QML 单例，宿主服务）**：定时采样本 app 进程树（CPU 累计秒 / 内存 / 线程 / 角色），写入 Registry；平台采集与角色解析是实现细节（首个消费方的设计见其自身文档）。**启停由宿主接线到消费 surface 的可见性**（shown → start/stop）——关闭即停、零常驻成本；这是宿主服务生命周期策略，不是应用 runtime 声明。Registry 常驻，业务写入不随采样器停。
- **ProcessInventory（清单面）**：进程树 + 角色 + renderer↔sheet 关联（按 SheetHandle 上报的 renderProcessPid 反查 open sheets，填 sheet 标题与状态）。**高基数瞬态明细归这里，不进指标系列**（§9.1）。只读本 app 进程树；角色未分类不猜（显示 WebEngine，faint）。
- 平台特性探测（`caps.gpu` 等）归 SystemMonitorBackend.caps()，经宿主特性面供给 surface 条件渲染（§8.3）。

### 5.7 插件（plugin）与 qink-plugin-shell（issues-1210 issue_2，2026-12-14）

**插件是什么**：宿主能力的打包单位，**编译期注册**（与子应用同一条纪律：运行时不扫描、不动态加载；Tauri 的插件同样是编进应用的 crate）。一个插件由四件东西组成：

1. **宿主侧 C++ 对象**：入口单例（`QML_ELEMENT` + `QML_SINGLETON`，QML 前端直接调用）+ 句柄对象（`QML_ELEMENT`；网页前端在 sheet 里声明它并挂 `WebChannel.id`，经 Qt 自带的桥调用，结果用信号发回）。从网页一侧看，插件是夹在 QWebChannel 和 sidecar 之间的**通用原生后端**：只做传递（监管进程、握手、切分消息、按地址投递），不实现功能、不看消息内容。
2. **一个封闭的操作词汇**（日志、文档与将来的权限声明共用）。
3. **一处权限闸门 `permit(op, appId)`**：v1 **不做「操作/范围」校验机制，等同允许所有操作与范围**（User 2026-12-14），但全部可执行操作都经此一处——将来按应用在 manifest `capabilities` 里声明的权限加「操作」（允许哪些命令）与「范围」（参数取值限定，写法参考 Tauri 的 scope）两层判定时，只改这里。
4. **源码在 `src/backend/plugins/<name>/`**（namespace `steer::plugin`），进 Steer QML 模块 SOURCES，受 §3.2 红线 3 的边界守卫约束（插件依赖 host，host 不依赖插件）。插件 id 沿 Tauri 命名惯例：`qink-plugin-<name>`。

不拆成独立 QML 模块 / 链接单元：本仓库的 qrc 打包模型下，第二个 QML 模块要付 macdeployqt 部署与静态导入的代价，换来的只是目录隔离——目录 + 命名空间 + 边界守卫已给出同等边界；出现第二个插件且有独立分发需求时再议。

**qink-plugin-shell**（sidecar 类子应用的前后端通信，源码 `src/backend/plugins/shell/`）：

- **适用范围**：后端是独立进程的两种形态（原生前端 × sidecar、网页前端 × sidecar）。原生后端（codespace、终端、监视器）用 Qt 自带方式（§3.1），不经插件。
- **两级句柄**（通信句柄与 sidecar 生命周期分离，manifest `runtime.singleton` 声明进程模型）：

  | 句柄 | 取得 | 语义 |
  |---|---|---|
  | 进程级 `SidecarProcess` | 单实例：`SidecarPlugin.instance(appId)`（宿主监管、进程内唯一、父为插件）；多实例：`SidecarPlugin.spawn(appId, {argv, cwd})`（每次新进程，前端自管生命周期，析构即 stop） | 直接写 = 写**公共频道**（帧体地址为空）；进程事件 `ready` / `exited` / `startFailed` / `pendingDropped` |
  | 频道级 `SidecarChannel` | **new**：`establish(params)`（QML 声明式）或 `newChannel(params)`（命令式）——地址未写则铸不透明地址 + 通知 sidecar 建立（一步完成）；**地址已写则用它、不铸新地址**（调用方的地址在前、开频道在后的形态：sheet 的 id 落盘在前，WebAppSheet 把 sheet id 去前缀写进 `address` 再 establish），重发 `channel.open` 也走 establish（幂等 open 的重发面：页面重载后重放在途一轮）；params 省略 = 复用上次 open 的参数。**get**：`attach(address)` / `address` 属性写入 = 找回不重建、不通知 sidecar（页面重载续接）；`SidecarProcess::getChannel(address)` 同义；`findChannel(address)` 只读查找、**不建句柄**（QML 绑定与自检探针用）；`mintAddress()` 纯铸造 uuid（建 sheet 前 id 就要有，QML 没有 uuid 函数）。地址 1:1：同一地址已被别的活频道占用时拒绝写入并告警 | 带地址的帧只投本频道（结构隔离，其他频道收不到）；`opened` / `openFailed`（应答可选）/ `messageReceived` / `closed`（**等 sidecar 的 close ack 才发**；进程没跑不拉起、立即收口）；进程事件 `exited` / `startFailed` / `pendingDropped` 各转发一份；sidecar 可报告状态：`state`（loading / ready / running / waiting / error）+ `stateData`（不透明）+ 框架级 `stateSummary` / `lastActiveAt`（+ 整条通知 `stateReceived`） |

  不防止跨频道读写（同一应用内部无此安全顾虑）；提供 `filter` 接收端过滤，它不改变投递规则——消息仍按地址送达，一个句柄只收自己的。
- **线协议三层**（通道 / 分帧 / 信封，报文永远 opaque）：通道 = `SidecarRuntime`（§5.2：进程监管、握手、排队、收尾）；分帧 = `SidecarFraming`，由 sidecar 在 manifest `runtime.framing` 声明（`newline` 缺省，Pi 不受影响；`length-prefix` = 4 字节大端长度 + 帧体，握手帧同此分帧）；信封 = 帧体 `address + ' ' + payload`（按第一个空格切，无空格帧 address 为空 = 公共频道）。
- **宿主路由 `/host`**（框架 op，遵守 §5.2「新 op 走专用路由」）：宿主 → sidecar 的 `{"op":"channel.open","address","params"}`、`{"op":"channel.close","address","params"}`（params 原样，归应用解释：Pi 的 `cwd` / `graceMs`）；sidecar 的应答可选：`{"op":"channel.open","address","ok":true|false,"error"?}` → 频道 `opened` / `openFailed`，close 的同名应答 → 频道 `closed`；sidecar → 宿主还有状态通知 `{"op":"channel.state","address","state","summary","lastActiveAt","data"}` → 频道的 `state` / `stateData` / `stateSummary` / `lastActiveAt` 属性（宿主只消费三个框架级字段推 sheet handle，`data` 原样给页面）；sidecar → 宿主还有事件通知 `{"op":"event","address?","name","summary?","data?"}` → 宿主 EventBus（§5.8；`appId` 由插件按声明补、`address` 须为本进程活频道）。类型事实源 `framework/protocol/src/host.ts`（事件类型在 `events.ts`）；sidecar-sdk 原生编排 open/close 的应答（应用只给 `channels.open / close` 回调与 `channelState()` / `emitEvent()`）。应用自己的控制 op 仍走 `controlRoute`（原样 `controlReceived`；Pi 的 `/process` 因此只剩 hello）。
- **字节面为主、文本面为辅**【实测】Qt 6.12.1：QML 里 `QByteArray` ↔ JS `ArrayBuffer`（JS 字符串可作实参；`Uint8Array` 视图不行；QML 的 JS 引擎没有 TextDecoder）；QWebChannel 里 `QByteArray` 以 UTF-8 **字符串**过桥（二进制不安全）。因此句柄同时给字节面 `sendBytes` / `bytesReceived` 与文本面 `send` / `messageReceived`（= 字节面的 UTF-8 编解码），同一帧先发 bytes 再发 text。**不绑定序列化方式**：JSON、二进制还是别的由通信双方约定；持续的大量数据（如视频流转码）不走消息通道，写文件或另寻直连，通道只传通知（终端字节流由宿主自己消费，是例外）。
- **声明来源**：manifest `runtime` 块（§4.2）——`distDir`（开发树产物目录，相对仓库根：开发态宿主按 `STEER_SOURCE_DIR/distDir/binary` 找产物，打包脚本按同一字段取件）、`singleton`（两种句柄模型，必填）、`framing`、`devOnly`（仅开发态：打包跳过；其 surface 进「开发」菜单，`STEER_DEV_MENU=1` 才显示）、`bundle{files,dirs}`（随包旁件）。按 **appId** 查找（一个子应用一个 sidecar）；声明之外的 id 无从启动。
- **演示已移除**（2026-12-15）：calc 子应用（`subapps/calc.ts` + `demos/shell-calc/` + `Steer/CalcSheet.qml`）是 qink-plugin-shell 的验证演示（「原生前端 × sidecar」：多实例 spawn + 公共频道，一行算式换一行结果，`devOnly`，入口 `STEER_DEV_MENU=1` 的「开发」菜单）；Pi 原生接线（同日）后「网页前端 × sidecar」有了真实消费者，演示使命完成、整体移除——「网页前端 × sidecar」的发布面回归用例 `tests/bridge/tst_SidecarChannelWebChannel.qml`（FakeTransport 捕获初始化应答，钉住频道对象的属性/方法/信号名单）保留。
- **Pi 已迁移**（2026-12-15）：pi-app 经 `@steer/plugin-shell` 直接消费频道（§7.4），pi-harness 经 sidecar-sdk 的 `channels` 回调接 open/close、经 `channelState()` 报告状态；宿主里没有 Pi 的 C++ 或 QML 文件。`SidecarRuntime` 的文本面（`sendLine` / `lineReceived` / `appControlLine`）保留给 headless 测试与不走插件的调用方，生产路径只剩插件一条。
- **测试**：`shell_plugin_test`（headless，23 相位：单实例/多实例/未知 id/公共频道/频道 new-get-隔离-filter-close/应答失败/传播/length-prefix/闸门/声明解析/运行中销毁/establish 指定地址与复用 params/close 等 ack 带 params/等待期间进程退出/channel.state/findChannel/mintAddress/STEER_STATE_DIR 注入/event 事件（活频道校验、appId 取声明、畸形丢弃））+ `sheet_bridge_base_runner`（qmltestrunner，`tst_SheetBridge` 与 `tst_SidecarChannelWebChannel`）。

### 5.8 宿主事件/事实面（EventBus，issues-1208 issue_7，2026-12-16）

**定位**：子应用向宿主广播「框架级事实」的单向口——宿主与进程内子应用可订阅；**不是跨子应用消息总线**（无 sidecar 订阅、无寻址投递、无重放/持久化）。补的是此前缺的一轴「边沿事实」（不绑定存活 sheet/页面）：

- `channel.state`（§5.2）= 电平快照：SheetHandle busy/waiting/unread/failed → 容器行/页签/终止询问；
- 事件总线 = 边沿：注意力消费者（toast、badge、系统通知）。宿主**不从** `channel.state` 派生事件，注意力消费者不再读 `handle.waiting`。

**信封（`@steer/protocol` `events.ts`）**：`{ name, appId, sheetId?, address?, summary?, time, data? }`。`name` 是框架封闭词汇（`steer.` 为保留前缀，未登记 `steer.*` 被总线丢弃）或应用自定义事件（照发，宿主忽略）；`appId` = manifest id（宿主断言）；来源分域：`sheetId`（进程内）/ `address`（sidecar 频道地址），至多一个在场；`summary` 可选人话；`time` 宿主入口盖戳；`data` 不透明。**两类事实**：`steer.attention` / `steer.attentionCleared` 是可对账边沿（对应持久电平的进入/离开，成对）；`steer.workCompleted` / `steer.workFailed` 是一次性发生事实（无电平可重建，at-most-once；`workFailed.summary` = 失败人话）。

**EventBus**（`src/backend/host/EventBus.{h,cpp}`，QML 单例）：`publish(appId, name, { sheetId?, address?, summary?, data? })` + 信号 `published(event)`。仅 GUI 线程；不排队、不持久化、不重放。

**两个入口**：

- 进程内：QML 子应用用 sheet 级 facade `SheetHandle.publishEvent(name, { summary?, data? })`（宿主按 kind 反查 manifest 填 `appId`、自动填 `sheetId`——子应用不自报身份）；C++/框架/测试直接 `EventBus.publish`。
- sidecar：`/host` 的 `event` op（sidecar-sdk `emitEvent(name, opts?)`）：插件补 `appId`（manifest 声明）、校验 `address` 属于本进程活频道（`hasChannel`；省略为进程级事件）、过 `permit("event")` 闸门后交 EventBus；`event` op 不进 `hostReceived`。

**宿主注意力投影 `AttentionRegistry`**（`src/backend/host/AttentionRegistry.{h,cpp}` 单例）：事实（EventBus）→ 宿主投影（AttentionRegistry）→ 呈现（toast / badge / 系统通知）。ShellStore 是唯一写入方（它持来源解析：`channelSourceMap` 频道地址→sheetId 与存活对账）；消费者只读 `AttentionRegistry` 的 entries/raised/cleared，不各自维护映射与对账。句柄销毁 / failed / 真关闭 → `dropSheet` 兜底（`updateStatusCounts` 的 reconcile）。

**Pi 发射（pi-harness）**：attention 边沿来自 mux 折叠状态机（`waiting` 上升沿，含首份快照即 waiting——恢复的 parked ask；回落发 cleared）；`workCompleted` / `workFailed` 来自 runtime 领域事实（`agent_settled`：aborted 不发；`lastTurnFailed` → failed 带 `lastErrorMessage` 人话；落定时仍在等用户则不发完成）。同一观察窗顺序：先 `channel.state` 快照、后事件（`waiting→error` 时先 `attentionCleared` 后 `workFailed`）。只读镜像不发事件。

**纪律**：事件是边沿事实不是第二份状态；消费端不得用事件重建容器行/终止询问；`attentionCleared` 不撤销 `work*`；`work*` 不隐含注意清除；框架词必须任意子应用成立，不为单个应用加词。

### 5.9 系统通知（issues-1208 issue_6，2026-12-16）

**分层**：事实（EventBus 事件 / AttentionRegistry）→ 策略（`Steer/HostNotifier.qml` 单例）→ 平台落地（`steer::host::SystemNotifier`，`src/backend/host/SystemNotifier.{h,cpp}`）。宿主仍不理解应用词汇：文案只用事件 `summary` / 来源标题（`SheetHandle.title` → manifest surface 标题 → Steer）/ 事件种类生成，`data` 不解释。

**呈现策略（2026-12-16 定）**：

- `steer.attention`：主窗口活跃（前台）走 host toast（`AttentionRegistry` → ShellStore toast）；后台发系统通知（`attention:<sheetId>`，带回复动作）——同一事实不双弹。`steer.attentionCleared` / 来源关闭 → 撤下对应通知；前台发起注意、随后切后台 → 转后台时对仍活跃的注意力补发系统通知；回前台对仍活跃的注意补弹 toast。
- `steer.workCompleted` / `steer.workFailed`：仅后台发系统通知（`work:<sheetId>`；`workFailed` 文案取事件 `summary`，`workCompleted` 生成「工作完成」）。
- 终端 OSC 9 / OSC 777：显式通知语义，**总是**发系统通知（含前台）；`TerminalSheet.onNotificationReceived` → `HostNotifier.notifyTerminal(sheetId, title, body)`；同 sheet 1s 限流；无回复动作。非 macOS（`SystemNotifier.supported == false`）降级保留既有 tray 气泡（`ShellStore.requestTrayMessage` → `Main.qml` tray）；macOS 路径退场。
- 点击通知 → `focusSheet(sheetId)`（attention 类再 `requestAskJump`，与 toast 点击同路）。**内联回复**（macOS `UNTextInputNotificationAction`，仅 attention / work* 通知带）→ 聚焦来源 sheet + 经框架级宿主→页面通知 **`steer.notificationReply`**（`data: { text }`）把文本递回来源页面（页面自决语义——pi-app：当作用户消息 `send(text)`，待答 ask 按既有「用户敲下一条消息」语义 supersede，readOnly / 空白忽略；终端通知不带回复动作）。
- 同一来源固定 identifier（`attention:` / `work:` / `terminal:` + sheetId）→ 同 id 替换已投递通知；来源 sheet 真关闭 / 句柄消失 → `HostNotifier.dropSheet` 撤下该 sheet 的全部通知（attention 另经 `AttentionRegistry.cleared` 对账撤下）。

**平台落地 `SystemNotifier`**（QML 单例，macOS 走 `UNUserNotificationCenter`；本 .cpp 在 APPLE 下以 `-x objective-c++` 编译、链接 `-framework UserNotifications`，照 `NativeFolderPicker` 先例）：`notify(identifier, title, body, withReply)` / `cancel(identifier)` + 信号 `activated(identifier)` / `replied(identifier, text)`；授权懒请求（首次 notify）；`UNTextInputNotificationAction` category `steer.reply`；`willPresent` 前台也显示横幅（终端 OSC 含前台语义）。非 macOS `supported=false`。

**自检探针**：`STEER_SELFTEST=1` 下不触碰真实通知中心（不弹授权框、不投递），改记录 `records()`（notify / cancel）并以 `simulateActivate` / `simulateReply` 驱动同一条回调路径；SelfTest `STEER_SELFTEST_NOTIFY=1` 组（`src/selftest_notify.cpp`）覆盖上述策略路径（前台/后台分流、同事实不双弹、cleared 撤下、切后台补发（沿用 summary）、work* 仅后台、点击定位、内联回复递回并消费 active、终端 OSC 总是发 + 限流 + 点击、来源关闭撤 attention/work/terminal 全部通知、回前台补弹 toast 一次且手动关闭后窗口切换不重弹）。真机验收（真横幅 / 回复 / 授权弹窗 / 点击激活窗口时序）不走探针。

### 5.10 dock 未读 badge（issues-1207 issue_2，2026-12-16）

**定位**：badge 是宿主对「需要用户注意」类事件的呈现方式（计数），不是需要子应用配合的接口；子应用只广播 `steer.attention` / `steer.attentionCleared`，不知道 badge。**不新增状态**：badge 数是对宿主唯一注意力投影 `AttentionRegistry` 的纯派生投影。

**计数口径**：`badge = AttentionRegistry 中「当前对用户不可见」的条目数`，即 `!sheetAttentionVisibleActive(sheetId)`（`= windowActive && sheetShownInActiveCanvas`）的条目计数；无 sheetId 的条目不计。于是：应用在后台 → 全部计入；应用在前台且来源页可见 → 不计入（回到应用看着该会话 badge 消失）；应用在前台但来源页在别的页签 / 容器 → 仍计入。0 清除；>99 显示「99+」。清除沿用 `AttentionRegistry`（`attentionCleared` / 来源关闭 / 对账 `dropSheet`），不另立「已读」状态；与 toast（前台不可见页）/ 系统通知（后台）并存——badge 是计数不是弹窗。

**平台落地 `DockBadge`**（`src/backend/host/DockBadge.{h,cpp}`，QML 单例，macOS ObjC++ `NSApp.dockTile.badgeLabel`；`-x objective-c++`，AppKit 已链接；`setCount(int)`：<=0 清除 / >99「99+」/ 其余数字，同值去重；非 macOS `supported=false` → 空操作，显示到对应平台再议）。**自检探针**：`STEER_SELFTEST=1` 下不写真实 `NSDockTile`，改记录 `records()`（`{action:"setCount", count, label}`）；SelfTest `STEER_SELFTEST_BADGE=1` 组（`src/selftest_badge.cpp`）覆盖上述口径（后台计入、前台+隐藏计入、前台+可见不计、cleared、多来源累加、窗口活跃切换重算、页签激活 activateTab、缩放切换 toggleZoom、来源关闭不残留、99/100 边界与同值去重、0 清除）。真机验收（Dock 图标徽标，Cmd-Tab 随系统约定）不走探针。

**重算触发点**（`Steer/ShellStore.qml`）：`updateAttentionBadge()` 在 `AttentionRegistry.changed`、`windowActive` 变化、`activeMap` / `zoomedNid` 变化（页签激活 `activateTab`/`setActive`、缩放切换 `toggleZoom` 与 TabGroup 对 `zoomedNid` 的直接写入——这两条路径不经过 `updateCounts`）、`updateStatusCounts()` 末尾（布局 / 切页 / 对账）调用。

## 6. QML 框架面

### 6.1 不变的部分与一处扩展

SheetLifecycle（终止契约）、ContainerDrain（两相编排）、Workspaces（布局持久化）**原样不动**——它们已经 kind-blind，是框架的成熟部分。

**SheetHandle 有一处框架级扩展**（监视器集成需要，PR-M1 交付）：新增 `renderProcessPid`（**qint64**，`WebEngineView.renderProcessPid` 直报，无渲染进程时 0【文档】）与 `rendererState`（string）两个上报属性，web / web-app 承载的 body 统一义务——进程清单按 PID 反查 sheet（监视器方案 §3.4 的杀手锏）依赖它。状态词汇必须对现状诚实：当前隐藏即卸载视图、renderer 进程随之退出【实测】（评审 spike B：卸载那一刻进程仍在，250ms 内退出，重显拿新 PID；视图卸载本身【源码】`Steer/WebAppSheet.qml` Loader.active: shown），词汇是 `active / discarded`；`frozen` 为 webview 四态生命周期机（webview 标签页架构.md，**未落地**，全仓零 lifecycleState 使用【源码】grep 实证）预留，不提前画假态。落地时 sheet-handle-protocol.md 同步修订。

### 6.2 SheetHost 分派：保留类型化适配器，元数据单源到 manifest

**主方案 = 显式 kind→Component 表保留**（评审 P1-1 裁决，v1 的 Loader.source + parent 绑定方案撤销）。非 web-app 的 kind 各有一个内联 Component，是手写的**类型化适配器**：`required property` 契约（全仓 Steer/ 下 191 处在用的 Qt 6 推荐范式，项目 Skills qt-qml-review DEL-1）、`pragma ComponentBehavior: Bound` 编译期隔离、自检探针（`objectName: "thinkingBody"`【源码】`SheetHost.qml` thinkingC）全部保留。web-app 类 kind 例外——它们共用一个按 manifest 工作的通用 `WebAppSheet`，应用的差异全在 manifest（见本节末）。manifest 单源的是**元数据**（hosting/restore/termination/graceMs/title/glyph/readOnly、webApp.entry），不是分派代码。

评审 spike 实测（附录 A/B，Qt 6.12.1 + 项目 .qmllint.ini）撤销 parent 绑定方案的依据：

| 问题 | 实测 |
|---|---|
| qmllint 门禁 | `property …: parent.xxx` 原样写法报 3 条 `[missing-property]`，rc=255（MaxWarnings=0）；要过门须每条注入加 `as` 转型到带声明属性的宿主类型 |
| required 契约 | `required` + `source` 绑定直接失败（Required property not initialized，Loader Error、item null）；7 个 body 的 required 全拆 |
| 夹具兼容 | 「显式赋值保护夹具」不成立：夹具式父项下 shown 从默认 true 翻 false + `Unable to assign [undefined] to bool`；ThinkingSheet 4 处直接实例化（tst_Wave3H / FixaShots / ThinkingBench / ComposerShots）都没显式写 shown |
| 自检探针 | objectName 探针没有通道送进 URL 加载的 body |
| 作用域 | URL body 裸名可见宿主文件 id 与根属性（动态作用域回流），只剩 qmllint `[unqualified]` 兜 |

换来的只是删掉 6 行三元链（PR1 已改显式分派表）——不值。`Loader.setSource(url, {props})` 也测了：保住 required、支持异步，但初值一次性，送不了活的 shown，同样否。

**分派表显式化 + 漂移守卫**（二轮 P2）：现三元链按 hosting 分支 + kind 特判，session/subsession/wasm 没有字面量（前两个走 web-app 默认支、wasm 走 hosting 分支），守卫无从枚举。PR1 把三元链改成显式 **kind→Component 表**（行为保持的小重构：每 kind 一个条目），守卫读这张表断言「manifest kinds ≡ 分派表 keys」。新增子应用 = manifest + body 文件 + 表里一个条目 + 守卫绿。manifest 不设 body / seedMap 字段（失去消费者，评审建议删除）；seed 注入仍是适配器里的手写绑定（现状逐字保持，含 `initialUrl: frame.seed.url || ""` 的空串回退【源码】`SheetHost.qml` webC）。

**web-app 类 kind 一律 WebAppSheet**（2026-12-15，Pi 原生对接 qink-plugin-shell）：分派表里 `hosting === "web-app"` 的 kind 不再各有内联 Component，全部指向通用的 `Steer/WebAppSheet.qml`——它按 manifest 工作（入口 `webApp.entry`、runtime 声明、surface 策略），宿主 QML 里没有任何应用的专属 sheet。【源码】`SheetHost.qml` bodyByKind：`session` / `subsession` → `webAppC`（裸 WebAppSheet）；`codespace` → `webAppCodespaceC`（同一个 WebAppSheet，只多 `extraBridges: [CodespaceBridge { WebChannel.id: "codespace" }]`——QML 不能在三元式里声明对象，带扩展槽的形态单独一个 Component）。表的其余条目（web / wasm / terminal / thinking）不变（未知 kind 仍落 placeholderC 兜底），守卫照样「manifest kinds ≡ 表 keys」双向。

WebAppSheet 注册进页面 WebChannel 的对象按声明来（`registeredObjects`，【源码】`WebAppSheet.qml`）：`channel`（`SidecarChannel`，**sidecar 类 runtime 才有**：codespace 是 native，没有频道）、`sheet`（`SheetBridge`，恒有）、`shell`（`ShellBridge`，**只给 manifest `capabilities` 声明了 `shell.*` 的应用**——「声明 == 接线」纪律（§8.2）不因通用 sheet 而破：codespace 只声明 `fs.read`，它的页面里就没有外壳动作）、其后是 `extraBridges`。自检探针 `registeredChannelIds()` 给 CAPABILITIES 组核对。

### 6.3 注册表 facade 与 kindSpecs

- `SheetRegistry.qml` 变薄 facade：`function spec(kind) { return AppRegistry.surfaceSpec(kind) }`；QML 迁移 Phase 1 已把全部调用方直连 `AppRegistry.surfaceSpec` 并删除该 facade。
- `ShellStore.kindSpecs`（静态标题字形表【源码】`Steer/ShellStore.qml` kindSpecs）改读注册表；title/glyph 各自可选、按字段独立兜底（base 缺省回落 kind、glyph 缺省 "file"；两项都未声明的 wasm 不入表 → 调用方 id 前缀 base + "file" glyph 兜底）。
- 未登记 kind 兜底语义不变（qml / manual / immediate）。

### 6.4 新增宿主 surface

- **SettingsWindow.qml**（PR2）：独立窗口，AboutWindow 同款先例。按 AppRegistry.settingsSections() 渲染分区，通用 schema 渲染器（§10.2）。入口：侧栏底部齿轮 / 应用菜单。
- **MonitorSheet.qml**（活动监视器，首个纯消费方，PR-M1）：kind `monitor`，qml / never / immediate。入口按固定 id `monitor:app` 走 ensureSheet 幂等（单例是固定 id 的自然结果，不设 manifest 字段）。看板读 SystemMonitor 快照与 ProcessInventory，无私有后端；实现归其自身文档。

## 7. 传输与 SDK

### 7.1 包布局（bun workspaces 新增 `framework/*`）

```mermaid
flowchart TB
    subgraph FW["framework/（新 workspace 组）"]
        P["@steer/protocol 根入口：纯类型纯函数<br/>分帧（自 contracts/frame.ts 迁入）<br/>框架控制类型（hello / host metrics）"]
        PM["@steer/protocol/manifest 子路径<br/>TypeBox schema + 校验器（钉 1.3.27）<br/>仅构建脚本消费"]
        SC["@steer/sidecar-sdk：Bun 运行时<br/>行读写 / 握手客户端 / 控制分发<br/>shutdown（pushMetric 随 PR-M1）"]
        WS["@steer/web-sdk：DOM 运行时<br/>QWebChannel 连接 / 桥类型面<br/>shell host API / sheet 桥客户端 / dev 假桥（策略参数化）"]
        PS["@steer/plugin-shell：DOM 运行时<br/>qink-plugin-shell 页面侧绑定<br/>SidecarChannel 客户端（封装 WebChannel）"]
    end
    C["@steer/pi-contracts（现 contracts/）<br/>Pi rpc / zu / userselect / pi 控制面<br/>frame 改 re-export 兼容垫片"]
    PH["pi-harness"] --> SC
    PH --> C
    PA["pi-app"] --> PS
    PS --> WS
    PA --> WS
    PA --> C
    CA["codespace-app"] --> WS
    GEN["script/gen-app-registry.ts（configure 期）"] --> PM
    SC --> P
    WS --> P
    C --> P
```

- **子路径拆分**（评审 P2）：「零运行时依赖」只对根入口成立；TypeBox 校验隔离在 `/manifest` 子路径，页面与 sidecar 的运行时包不背 TypeBox。
- **单实例对齐**：bun 当前是 **isolated 布局**（`node_modules/.bun` 内容寻址库【源码】，非 hoist——v1 措辞纠正）；同版本单实例结论仍成立。全部 `workspace:*`，typebox 钉 1.3.27 全工作区对齐；bump 须同 PR（CM6 教训）。
- contracts 的 `frame.ts` 迁往 protocol 根入口后原位置留 re-export，现有导入零改动；frame 测试随迁。
- **根 package.json 的 test / typecheck 是逐包手写链**（评审 P3）：新增包必须同步进链，PR 验收含此项。
- **plugin-shell 的测试在根链同进程跑**（2026-12-15，§7.4）：它只摸 `window.qt` / `window.QWebChannel`，用例自备一个 `window`（即 globalThis）而不预载 happy-dom——同进程还有 pty / pi-harness 的测试，整套 DOM 全局会替换掉它们赖以运行的 fetch / Event / EventTarget。所以它进根 `bun test` 的位置参数链（sidecar-sdk 之后），不像 web-sdk 另起进程。
- **web-sdk 的旧 `SheetBridgeClient { dark; title }` 已删**：那是收窄后的 SheetBridgeBase 页面侧形状，无人消费；SheetBridge 转为可创建并补 attached / notice 后，页面侧形状是 `connectSheetBridge` 返回的同名客户端（§7.3）。

### 7.2 sidecar-sdk（Bun 侧，PR3）

服务对象是 **sidecar 后端进程**，不是页面。把 pi-harness 入口里与 pi 无关的机制（LineWriter 序列化写 + drain 背压、stdin 分帧 + 超限丢弃 + EOF 尾、hello 握手编排、shutdown、信号接线）抽成 SDK【源码】`framework/sidecar-sdk/src/{index,line-writer,stdin}.ts`（机制原在 `pi-harness/src/run.ts`，PR3 迁入 SDK；hello 应答内容字段由应用供，pi 的 piVersion 归 pi 语义）。

```ts
export interface SidecarHostOptions {
  appId: string;
  protocolVersion: number;            // hello 应答的框架字段，SDK 盖戳
  controlRoute?: string;              // 缺省 "/process"；驱动入站识别 + hello 出站信封（对齐 C++ SidecarSpec）
  hello?: () => Record<string, unknown>;  // hello 应答的应用内容字段（如 {piVersion}），SDK 拼键序
  log?: (line: string) => void;       // 缺省 console.error 带 [appId]；日志走 stderr 是约定不是 op
  stdin?: AsyncIterable<Uint8Array>;  // 缺省 Bun.stdin.stream()；测试注入
  stdout?: LineWriterOutput;          // 缺省 process.stdout；测试注入
  exit?: (code: number) => void;      // 缺省 process.exit；测试注入
  onCleanup?: () => void | Promise<void>;  // shutdown 时应用清理（flush 前 await）
  maxFrameBytes?: number;             // 缺省 32 MiB
}
export function createSidecarHost(opts: SidecarHostOptions): SidecarHost;
export interface SidecarHost {
  start(): void;                      // stdin 分帧循环 + 信号接线
  handleLine(line: string): void;     // \r 修剪 + 跳空行 + 按 controlRoute 识别 + hello 编排 + 应用回调
  onAppControl(cb: (letter: string) => void): void;   // 非 hello 控制信纸原样交应用（SDK 不解释词汇）
  onSessionLine(cb: (sessionId: string, letter: string) => void): void;
  write(route: string, letter: string): Promise<void>;   // 序列化 + 背压，本行写完 resolve
  writeLine(framedLine: string): void;                   // 已带信封的行（应用 emit 接缝，只串行写）
  emitEvent(name: string, opts?: { address?: string; summary?: string; data?: Record<string, unknown> }): Promise<void>;   // /host event（§5.8）
  shutdown(code: number): Promise<void>;                 // 幂等：清理 → flush → exit
}
```

pi-harness 迁移后：`run.ts` 剩「createSidecarHost + Mux 装配」，mux.ts（会话路由/控制面/镜像/活动快照/业务计数）整体留应用侧。`script/stub-pi-harness.mjs` 与 scripted 桩**不改**——线协议逐字保持是 PR3 的验收前提。`getSettings()` 不入 SDK（op 已移出 v1，§5.2）。**pushMetric（/host metrics）不在本 SDK 面**：宿主 /host 拦截与 MetricsBus 随 PR-M1 落地，API 未经消费验证不先发（§11.4，评审 th_4RHEHP）。

### 7.3 web-sdk（页面侧，PR3）

统一 pi-app `src/bridge/qwebchannel.ts` 与 codespace-app `src/bridge/*` 的重复连接代码（评审 diff 确认两份 `loadQWebChannelScript` 与 `connectChannel` 函数体完全相同）：

```ts
// adapt 接缝：真桥原始对象 → 应用专有桥面（dev 夹具产物同形）
export async function connectBridge<T extends object>(channelId: string, adapt?: (raw: unknown) => T): Promise<T>;
export function subscribe(signal: QtSignal, ...args: unknown[]): () => void;  // 全参派发，涵盖首参包装与双参
export function isQtSignal(value: unknown): value is QtSignal;   // 形状判据用（sheet / plugin-shell 共用）
export function connectShellApi(): Promise<ShellApiClient>;
// 信纸桥客户端（SheetBridge 转为可创建并补 attached / notice；一个 sheet 一座桥，注册为 "sheet"）
export interface SheetBridgeClient {
  readonly dark: boolean;          // 宿主同步，变化经 onDarkChanged
  title: string;                   // 页面写回宿主（QWebChannel 可写属性），宿主转写 sheet handle
  readonly attached: boolean;      // attach() 置 true；视图卸载时宿主写回 false
  pageState: string;               // 页面状态备忘（宿主 SheetBridge.pageState）：读现值 / 赋值写回
  attach(): void;                  // 页面每次加载成功、连上通道后调一次
  onNotice(cb: (name: string, data: Record<string, unknown>) => void): () => void;
  onDarkChanged(cb: (dark: boolean) => void): () => void;
}
export function connectSheetBridge(channelId = "sheet"): Promise<SheetBridgeClient>;
// dev 假桥：策略参数化，不统一行为（评审 P2）；dev 可空（null=生产无夹具）
// 真桥两种来源：连接器函数（整条连接与适配包在闭包里，如 pi-app 的 connectHostBridge）
// 或 channelId + adapt（取裸对象包成专有面，codespace-app 仍用）
export type DevFallbackPolicy = "transport-missing" | "dev-connect-failure";
export type BridgeConnector<T extends object> = string | (() => Promise<T>);
export function connectWithDevFallback<T extends object>(
  connect: BridgeConnector<T>, dev: (() => Promise<T>) | null, policy: DevFallbackPolicy,
  adapt?: (raw: unknown) => T): Promise<T>;
```

**dev 降级语义是行为决策，两应用各保现状**：pi-app 只在 transport 缺失时降级（`window.qt?.webChannelTransport` 分支【源码】`pi-app/src/store/sessions.ts` doBindBridgeFromHost），codespace 在 DEV 下连接失败也降级（`codespace-app/src/bridge/connect.ts`）。统一成后者会让 pi-app 的真实连接失败被假桥吞掉——SDK 提供两种策略，应用自选，PR3 行为保持。生产无夹具时 transport-missing 维持连接器异步 reject 原路径（错误时序保持）。

pi-app 的 SessionBridge 专有面不再直接取裸对象：经 `@steer/plugin-shell` 的频道客户端与 `@steer/web-sdk` 的信纸桥客户端适配（`pi-app/src/bridge/host.ts`，连接器函数形态接入）；codespace 的 request/response 面留在应用侧，经 `adapt` 接缝接入。页面 SDK 不含 sidecar 协议、零运行时依赖（只吃 DOM，评审 th_ENC4M0）——桥即地址的纪律不变。

### 7.4 plugin-shell（页面侧，Pi 迁移 2026-12-15）

`@steer/plugin-shell`（`framework/plugin-shell`）是 qink-plugin-shell 的**页面侧绑定**：页面以 npm 包的形式消费宿主的频道对象，**不感知 WebChannel**——Tauri `@tauri-apps/plugin-*` 的分法（宿主能力封装成插件包，页面只认有类型的客户端）。宿主侧每个 web sheet（`Steer/WebAppSheet.qml`）声明一个 `SidecarChannel` 并以 `WebChannel.id "channel"` 注册进本 sheet 的 QWebChannel；本包经 web-sdk 的 `connectChannel()` / `subscribe()` 取对象、包成客户端：

```ts
export type ChannelEvent = "message" | "opened" | "openFailed" | "closed" | "exited" | "startFailed" | "pendingDropped" | "state";
export interface SidecarChannelClient {
  readonly address: string;                     // 页面从这知道自己是谁，不再靠路由
  readonly established: boolean;
  readonly state: string;                       // loading / ready / running / waiting / error，未报过 ""
  readonly stateData: Record<string, unknown>; // 对宿主不透明，页面自解（装载清单、页脚）
  readonly lastActiveAt: number;                // epoch ms，未报过 0
  readonly stateSummary: string;
  send(text: string): void;                     // 空串不发
  establish(params?: Record<string, unknown>): void;   // 页面每次加载后调一次；省略 = 复用上次 open 的参数（宿主侧语义）
  close(params?: Record<string, unknown>): void;       // 宿主等 sidecar ack 才 closed()
  on(event: ChannelEvent, cb: (...args: any[]) => void): () => void;   // state 回调无参，读属性现值
}
export async function connectSidecarChannel(channelId = "channel"): Promise<SidecarChannelClient>;
```

- **属性用 getter 读裸对象现值**：QWebChannel 连接后属性已同步，页面晚连（重载后 attach 回原频道）也读到现值；类型兜底（String / Number / !!，stateData 非对象则 {}）。
- **establish / close 显式传 `{}`**：不给 QWebChannel 少参的调用形态留隐患（`QVariantMap` 缺省参数是 C++ 侧语义，过桥不保证）；宿主收到空对象同样复用上次的 open 参数。
- **不从 `@steer/protocol` 导入**：状态词汇与 lastActiveAt / summary 的含义见 `host.ts` 的 `ChannelStateOp`，这里只在注释里指向——页面侧包零运行时依赖，与 web-sdk 同款纪律。
- **形状判据**：缺 send / establish / close 方法或缺 messageReceived 信号 reject（文案照 shell 的口吻）；其余信号在 `on()` 订阅时点名抛错，不静默。宿主侧的 process / filter / attach / sendBytes / bytesReceived / stateReceived 是 QML 或字节面的成员，页面不用，不在客户端面。
- **消费方**：pi-app（§5.7 的 Pi 迁移）；`SheetBridgeClient`（dark / title / attached / pageState / notice）不在这——它跟 sidecar 无关，归 web-sdk（§7.3）。

### 7.5 QuickJS 面（thinking / mermaid）：不发 Bun SDK

thinking 业务 JS 跑在 QuickJS worker 里，没有 Bun API；它的「SDK」是 harness 既有的 `engine:*` 原语 + plugin-sdk，host capability 经 C++ seam 接入（SteerExecutionWorld 是范例）。mermaid 同款（独立 quickjs-ng 实例，边界守卫不变）。**框架对这一 archetype 的供给是 C++ 侧的**：Registry / MetricsBus / SettingsStore 单例 + ExecutionWorld provider 模式，不造第三套 TS SDK。

## 8. Capability 模型

### 8.1 词汇表（v1）

| capability id | 供给面 | 现状执法点（不变） |
|---|---|---|
| shell.openExternal / openFile / openFileInBrowser / openBrowserSheet / closeSheet / openSubagentSheet | ShellBridge（web-app channel 并列注册） | scheme 白名单、路径解析校验、id 段纪律、桥只发信号不碰画布【源码】`ShellBridge.h` |
| fs.read | CodespaceBridge request/watch | root 沙箱 canonicalize + 前缀包含，越界即拒 |
| exec.world | SteerExecutionWorld（thinking seam provider） | workspace 围栏 + writable_roots fail-closed + 线程/cwd 路由 |
| metrics.report / metrics.read | Registry / MetricsBus | 声明校验 + 标签基数纪律（§9.1） |
| inventory.read | ProcessInventory | 只读本 app 进程树；角色未分类不猜 |
| settings.read / settings.write | SettingsStore（QML / 设置窗） | 分区 schema 校验 + 未知键保留 |

### 8.2 声明 + 注入 + 「声明 == 接线」断言

v1 不新增执法机器（当前全部子应用是自家受信代码，执法点已在白名单/沙箱/围栏就位）。但评审 P2 指出：**capabilities 是会失真的审计面**——ShellBridge 当时只在 PiSessionSheet 实例化，能力由 body 接线决定，没有东西从 manifest 推导接线。裁决：保留声明（用户认可的四概念之一），**同 PR 加断言**——selftest 探针核对每个 web-app surface 的 channel 注册面（registeredObjects）与其 manifest 的 shell.* 声明一致，漂移即红。第三方子应用引入时（非目标），声明面即是执法接口落点，零迁移。2026-12-15 通用 WebAppSheet 落地后这条纪律从「断言兜底」变成「结构保证」：sheet 按 manifest `capabilities` 里有无 `shell.*` 决定注册不注册 shell 桥（`hasShell`），没声明的应用页面里根本没有这个对象；断言照旧，钉的是这道闸本身。

### 8.3 capabilities ≠ features（平台特性面）

manifest 的 `capabilities` 是**权限声明**（子应用能用哪些 host API）；监视器方案的 `caps.gpu` 是**平台特性**（本机能不能采 GPU）——两个概念，不得混用同一字段。平台特性归 runtime 侧探测面（SystemMonitorBackend.caps()），宿主统一供给，surface 按特性条件渲染：GPU 卡仅 Windows，macOS/Linux 直接不出现、不做灰态占位（User 拍板）。这是三端一致性红线的**批准例外**：一致性指行为与品质，不是假装有同一硬件。v1 特性面只有 `gpu` 一个键。

## 9. 指标与活动监控

> 本节定框架侧的数据模型、写入点归属与宿主供给面。活动监视器是首个消费方，其自身设计见 [活动监视器方案](../.agents/artifacts/活动监视器方案.md)（已入库，顶部带失效声明；优先级见 §3.3）。

### 9.1 数据模型：Prometheus 形，无传输层；指标面与清单面分家

采纳 Prometheus 的**数据模型与命名/类型纪律**（User 拍板），不采纳传输与重量级部分（无 HTTP、无 /metrics endpoint、无 histogram/summary、不引 prometheus-cpp）：

- 命名：`steer_` 前缀 + snake_case + 单位后缀，counter 以 `_total` 结尾；gauge/counter 二型；HELP 文本；标签维度在 MetricDef 声明。
- **标签基数纪律**：标签值必须可枚举（kind/role/tool/state）；**禁止 sessionId、路径、URL、sheet 标题作标签**；系列软上限 256，超限拒新 + 告警。
- **指标面 ≠ 清单面**：高基数瞬态明细（逐进程行、renderer↔sheet 关联、将来的逐会话明细）归 **ProcessInventory**（§5.6），PID/实例键控、随采样全量重建、不进指标系列。例：进程树指标只带 `kind` 标签做角色聚合，逐进程明细（含 sheet 标题徽章）是清单行——把 sheet 标题塞进标签会违反基数纪律。
- 指标声明出处（二轮 P2）：宿主公共品指标（steer_proc_* / steer_gpu_* / steer_renderers / steer_sheets_open / steer_ptys 等）声明在 **`subapps/_host.ts`**（宿主内置表也走 TS），应用指标在各 subapps manifest——**同一个 gen 脚本做跨出处全局唯一校验**（重名 configure 失败，Registry Define 重名行为由此不存在）。flat 目录 + 声明出处，不强制 app 前缀。应用指标的写入方可以是应用后端（mux）或应用的宿主侧适配器（Pi 原是 PiSessionLink，已随 Pi 迁移到 qink-plugin-shell 改为 `SidecarProcess`，见 §9.2 表）——声明归属应用，写入点按 §9.2 分层。
- **开放词汇标签**（二轮 P2）：值域声明则强制——工具名含 MCP 不可穷举，写入方把名册外值归入声明的 `other` 桶（tool 标签 values 必含 other），保基数有界且「值域外拒绝」可执行；系列帽 256 是最后防线。
- rate 归查询侧；OpenMetrics 逃生舱 `STEER_METRICS_DUMP`（§5.4）。

### 9.2 写入点归属规则（宪法推论）：谁解释语义，谁拥有计数器

盲透传宪法（§3.2）的直接推论——**宿主核心与 Link 只计它不解协议就能看见的事实**：

| 事实层 | 合法写入方 | 例 |
|---|---|---|
| 信封 / 控制面 / 传输 | 宿主（qink-plugin-shell 的 `SidecarProcess` / `SidecarRuntime`；PR1 时代是 PiSessionLink） | steer_sessions_active（channel.open/close 控制面事实）、steer_harness_restarts_total、steer_protocol_errors_total（分帧/路由错误） |
| 外壳 / 生命周期 | ShellStore / 宿主 | steer_sheets_open{kind}、steer_renderer_discards_total、steer_sheets_discarded_views（sheet 级计数：已打开但视图已卸载的 web/web-app sheet 数——discarded 的 renderer 进程已退出，按进程数恒 0【实测】二轮 P3）、steer_ptys |
| 进程 / OS | SystemMonitor（宿主采样器，1Hz） | steer_proc_cpu_seconds_total{kind}（**PID 差分累加的单调 counter**，§5.4）、steer_proc_memory_bytes{kind}、steer_processes、steer_proc_threads、steer_renderers（active 进程数）、steer_gpu_*（Win） |
| **信纸语义** | **应用后端**（宿主不得代计） | pi：steer_messages_total{role}、steer_tokens_total{kind}、steer_tool_calls_total{tool}、steer_turns_total → **pi-harness mux 计**（出站路径计数 + 1s activityTicker 经 `/host` metrics 推送）；thinking / terminal：应用侧 C++ 直调（worker 经 queued 信号，§5.4） |

**典型误判（碰撞实例）**：让宿主 Link 计 messages/tokens/tools 必须解析信纸——`message_update.usage`、`toolcall_start.toolName` 是**信纸**不是信封（信封只有路由 id，[pi-harness-protocol.md](pi-harness-protocol.md) §2），违反宪法；此类计数归 mux。页面一律不发累计值；sidecar 进程退出重启重置其 counter（会话休眠/回收不重置），消费方按 rate 重置检测处理，宿主另计 restarts_total 供对账。

负载面采集分工（push / pull 混合）：

| 来源 | 机制 |
|---|---|
| OS 进程树（含 renderer、sidecar、PTY 子进程、瞬时 bash） | SystemMonitor 1Hz pull（平台 API），随 monitor surface 可见性启停 |
| sidecar 业务计数 | mux 出站计数 + 1s activityTicker push（`/host` metrics），不随 monitor 关闭而停（搭既有 ticker 无新计时器，成本一行/秒；「零常驻成本」口径仅指采样器——二轮 P3） |
| native / in-process 业务计数 | 应用侧直调 Registry（thinking dropped 计数已有出处【源码】`ThinkingChannel.h` FrameBuffer::dropped） |
| renderer 内存 / CPU | `renderProcessPid`（QML 天然给出）+ OS 按 PID 采样，经 SheetHandle 扩展（§6.1）关联到 sheet——「Qt 无公开 API」只是 Qt 面盲区，不是采集盲区 |

### 9.3 首个消费方：活动监视器

monitor 是第一个**纯 host API 消费方**（无 runtime、无特权）——它跑通即证明注册/指标/清单/能力四面 API 完备。框架供给：Registry + MetricsBus（§5.4）、SystemMonitor 宿主接线 + ProcessInventory（§5.6）、SheetHandle renderer 扩展（§6.1）、平台特性面（§8.3）、surface 声明（kind `monitor`：qml / never / immediate，入口固定 id `monitor:app` 走 ensureSheet 幂等）。**这些供给面随监视器首纵切片同 PR 交付（PR-M1，§11.4），不先于消费方合并。**

**生命周期切分**（框架级模式）：Registry 常驻（业务写入随时发生，页面重载不清零）；采样服务随消费 surface 可见性启停（零常驻成本）；看板历史自管（环形缓冲归消费方，总线保持薄）。

监视器自身的 UI / 曲线 / GPU / 平台 backend / 排期归其方案文档，实施前按本框架复审适配——写入点（§9.2）、宿主服务归属（§5.6）、清单面（§9.1）是框架级约束，其余是它自己的设计自由。

## 10. 配置页

### 10.1 声明式 schema

manifest `settings` 字段是 sections/fields 自定义形状（TypeBox 校验 + 静态类型**两用**；JSON Schema 导出移出 v1——QML 渲染器直接读这个形状，仓库没有 TypeBox 转 JSON Schema 的消费方，评审 P2）：

```ts
const SettingsSchema = Type.Object({
  sections: Type.Array(Type.Object({
    id: Type.String(),                    // 顶层键（appId）；pi 分区写历史键 disabledExtensions
    title: Type.String(),
    fields: Type.Array(Type.Object({
      key: Type.String(),
      topLevel: Type.Optional(Type.Boolean()),  // true → 提升到 settings.json 根键（§5.5）
      type: Type.Union([Type.Literal("boolean"), Type.Literal("enum"),
                        Type.Literal("number"), Type.Literal("string"),
                        Type.Literal("string-set")]),   // 多-select：真实消费方 disabledExtensions
      label: Type.String(),
      description: Type.Optional(Type.String()),
      default: Type.Unknown(),
      enumValues: Type.Optional(Type.Array(Type.Object({
        value: Type.String(), label: Type.String() }))),   // enum / string-set 必填
      min: Type.Optional(Type.Number()),
      max: Type.Optional(Type.Number()),
    })),
  })),
})
```

渲染器五种控件：boolean→Switch、enum→ComboBox、number→SpinBox（min/max）、string→TextField、string-set→复选组（值 = 字符串数组，写 `disabledExtensions` 原位）。**宿主统一渲染，子应用不自画配置页**。

### 10.2 渲染与读写

SettingsWindow 按 AppRegistry.settingsSections() 列分区；字段变更 → SettingsStore.set(appId, patch)（schema 校验 + 未知键保留 + 原子落盘）→ settingsChanged → 消费方（pi-harness 下次建会话直读文件；QML 绑定直读）。首批分区：

- **pi 扩展开关**（`disabledExtensions`，string-set）：真实消费方已在——装配层每次建会话读它【源码】`pi-harness/src/settings.ts:42-55`。扩展名册与 pi-harness 扩展目录同步（manifest enumValues 维护纪律）。
- **browser 主页 / 搜索引擎**：验证性消费方（现 Omnibox.homeUrl 硬编码候选改声明式，评审认可）。
- **不做 terminal 外观**：TerminalFont 已定案「无配置入口」（#8）【源码】`src/backend/terminal/TerminalFont.h:13`。
- **瞬态 UI 态不进宿主设置**（如看板刷新间隔、暂停态）：restore never 的视图状态归应用自管，宿主设置只存跨启动偏好。

### 10.3 权威边界

| 存储 | 权威归属 | 说明 |
|---|---|---|
| `~/.steer/settings.json` | **共享契约：SettingsStore 唯一写者（本框架补位），pi-harness 装配层只读** | 未知键宽容是既有契约【源码】settings.ts 头注；不另立第二权威 |
| `~/.pi` 会话文件 / Pi 模型配置 | pi-harness（Pi SDK） | 文件是事实，宿主设置不碰模型语义 |
| session loadout（六面 pending 编辑） | pi 协议 `_zu/loadout/*` | 会话级、首条消息定稿，不是应用偏好 |
| thinking JSONL v3 | thinking 业务层 | 会话权威，围栏内自管 |
| 布局 / registry / projects | Workspaces | 已是宿主公共品，不变 |

## 11. 迁移序列（框架三 PR + 监视器首纵切片）

按 AGENTS.md 纪律：每个 PR 独立 worktree、完整交付、squash 进 main、CI 绿才合并；不留 follow-up。本节是三个 PR 当时的交付清单（历史记录）：其中 PiSessionLink / PiSessionBridge / SheetBridgeBase 的条目已随 2026-12-15 的 Pi 迁移改变（§13），读时对照 §5.2 / §5.3 的现状。

### 11.1 PR1「宿主底座抽取 + manifest 注册」（纯重构，行为保持）

新增：

- `framework/protocol/`（根入口纯类型纯函数 + `/manifest` TypeBox 子路径，钉 1.3.27）；frame.ts 自 contracts 迁入（re-export 垫片，测试随迁）。
- `subapps/{pi,codespace,terminal,thinking,browser,mermaid}.ts`：逐字转录现 AppRegistry.surfaceSpec + kindSpecs，**决策理由注释随迁**。
- `script/gen-app-registry.ts` + CMake configure 期 execute_process + qt_add_resources（二进制目录产物，不入库）。
- `src/backend/host/{AppRegistry,SidecarRuntime,SheetBridgeBase}.{h,cpp}`（基类收窄 dark/title，QML_UNCREATABLE）。

改造：

- PiSessionLink 组合 SidecarRuntime（QML API 冻结；路由/控制面语义留原类）。
- PiSessionBridge / CodespaceBridge 继承 SheetBridgeBase（仅 dark/title 上移，其余原样）。
- SheetRegistry 薄 facade（QML 迁移 Phase 1 已并入 AppRegistry.surfaceSpec）；ShellStore.kindSpecs 改读注册表（兜底语义逐字保持）。
- **各 body 零改动；SheetHost 三元链改显式 kind→Component 表**（行为保持小重构，§6.2）+「manifest kinds ≡ 分派表 keys」守卫。
- 根 package.json test/typecheck 链加新包。

验收：`make selftest-all` 全组（P/W/R/T/X/Y/TERMINAL/SUBSESSION）**不改断言**全绿——桩后端与线协议零改动是行为保持的直接证据；`make lint`（qmllint MaxWarnings=0）+ `bun test && bun run typecheck` 全绿；新增 host 单测（§11.5）。**断言例外（如实回写）**：SC16e 探针随 f6c819b agent-plan 双形态迁移修复（33708d7，预存漂移非重构引入，基线同签名失败实证）；SUBSESSION 组增 kindSpecs 裸直取守卫断言（评审 th_PVERGC）。

### 11.2 PR2「设置写者 + capabilities 断言」（收窄，二轮 P1-3）

- `src/backend/host/SettingsStore.{h,cpp}`（settings.json 缺失写者，topLevel 提升规则 + golden 双向锁定）+ SettingsWindow.qml + 通用 schema 渲染器（五控件）。
- 首批分区 pi 扩展开关（`topLevel: true` 写根键 disabledExtensions）+ browser 主页；扩展名册同步 bun 测试（subapps/pi.ts enumValues 覆盖 pi-harness 名册）。
- capabilities「声明 == 接线」selftest 断言（§8.2）。
- **指标库 / 清单 / 采样服务 / SheetHandle 扩展不在本 PR**——随监视器首纵切片交付（§11.4），供给面与消费方同 PR 验证，不先合并未经使用的 API。

验收：新增 selftest SETTINGS 组（offscreen）+ settings golden 双向测试（C++ 写侧 / pi-harness 读侧同一份夹具）+ 声明==接线断言 + 名册同步测试；现有全组回归绿；bundle 管线不受影响（`script/bundle-mac -i -o`）。目视验收：`make dev` 后打开设置窗关闭一个 pi 扩展 → 新会话装配少了该扩展（settings.json 根键 disabledExtensions 落盘）；改 browser 主页 → 新 web sheet 起航地址跟随。

### 11.3 PR3「SDK 固化」（重构 + 收口）

- `framework/sidecar-sdk/` + `framework/web-sdk/`；workspaces 加 `framework/*`；根链同步。
- pi-harness run.ts 换用 sidecar-sdk（mux 留应用侧）；pi-app / codespace-app 桥连接换用 web-sdk（**dev 降级策略参数化，两应用语义各保现状**）。
- 验收：stub/scripted 桩零改动下 selftest-all 全绿；`bun test && bun run typecheck`（含三段前端 typecheck）全绿；`bun run smoke:dist` 绿。

### 11.4 PR-M1「监视器首纵切片」（指标面随消费方同 PR 交付，二轮 P1-3）

一个完整 issue：宿主供给面 + 首个消费方同 PR，API 未经消费验证不合并（代码所有权归宿主核心，交付顺序归切片——两件事）。

- 宿主核心代码：`src/backend/metrics/`（Registry + MetricsBus）、`src/backend/host/ProcessInventory`、SystemMonitor 采样服务（平台 backend）、SheetHandle renderer 扩展、`subapps/_host.ts` + gen 脚本跨出处指标名唯一校验、`/host` metrics op 接线、mux 出站计数 + activityTicker 推送。
- 消费方：subapps/monitor.ts + MonitorSheet 看板骨架（摘要卡 + 进程树；曲线 / GPU 按其方案后续切片）。
- 监视器方案先按顶部失效声明适配复审（写入点 / 归属 / 清单面 / CPU 单调性 / 映像名 zu）。
- 排期：框架 PR1 → PR2 → PR-M1；PR3（SDK）与 PR-M1 无强依赖可并行，pushMetric 助手若先于 PR3 可先在 pi-harness 落地（协议类型已在 @steer/protocol）。

验收：registry golden OpenMetrics + CPU 单调性假时钟测试 + selftest MONITOR 组（offscreen）；现有全组回归绿。目视验收：开 monitor sheet 看进程树与负载摘要随用随变；关 sheet 采样停（ps 核实 helper 不增不减）；重开曲线从零累积。

### 11.5 测试与守卫清单

| 项 | 内容 |
|---|---|
| sidecar_runtime_test（新，C++） | 脚本桩驱动：握手 ok/版本不匹配拉黑、就绪前排队、崩溃 exitCode=信号号、超长行丢弃不失步、stderr 尾部、退出宽限杀进程组、登录环境叠加规则（LoginShellEnv 既有测试不动） |
| app_registry_test（新，C++） | 运行时兜底、未知 kind fallback、重复 kind 拒绝、坏 manifest 禁用不崩 |
| sheet_bridge_base_qmltest（qmltestrunner，`tests/bridge/`） | `tst_SheetBridge`：SheetBridge 直接创建、dark / title / attached / pageState NOTIFY、`notice()` → `noticed`、页面客户端经 WebChannel `setProperty`（type 9）写 `pageState` 到宿主属性 + 重连初始化应答读到现值、子类 CodespaceBridge 继承后发布面含基类成员；`tst_SidecarChannelWebChannel`：FakeTransport 捕获初始化应答，钉住 `SidecarChannel` / `SidecarProcess` 的 WebChannel 发布面（属性 / 方法 / 信号名单；filter 是 QJSValue、process 是 QObject* 的形态）——Pi 迁移的「网页前端 × sidecar」首次实测面，`@steer/plugin-shell` 的形状判据靠它 |
| settings_store_test（新，C++） | settings.json 原子写、浅合并、**未知键保留**、**topLevel 提升规则**、分区 schema 校验、stateRoot 隔离；**golden 双向锁定**：与 pi-harness settings.test.ts 共用同一份夹具（写侧产物 / 读侧解释） |
| shell_plugin_test（新，C++，§5.7） | 脚本桩驱动插件，21 相位：instance 幂等 / spawn 拒 singleton / 公共频道 text+bytes 往返 / 频道 new-get-隔离-filter-close / open 应答失败 / startFailed·pendingDropped·exited 传播到频道 / length-prefix 分帧含 `\n` 负载 / 权限闸门恒放行 / 声明解析正反例 / 运行中销毁不发信号不重启（析构次序）/ **15–21（Pi 迁移补）**：establish 指定地址与复用 params、close 等 ack 带 params、等待期间进程退出（exited 先 closed 后）、channel.state → 频道属性（summary / lastActiveAt 可缺省）、findChannel 不建句柄、mintAddress uuid 去括号、STEER_STATE_DIR 随 STEER_STATE_ROOT 每次冷启前重算 |
| sidecar_runtime_test（扩相位，§5.2） | 分帧器纯逻辑（逐字节/整块喂入、reset）、length-prefix 握手与双向帧（含非 UTF-8 字节、超长帧丢弃不失步）、`/host` 行 → hostLine、newline 下 frameReceived 与 lineReceived 同切分、未起跑 stop（探针在途取消拉起 + 排队帧作废，下一条帧再拉起） |
| host 边界守卫（扩面，§3.2） | `src/backend/plugins/` 视同 host：不得 include 应用头 |
| 分派守卫（扩面，§6.2） | session / subsession / codespace 断言 body 为 `WebAppSheet`（hosting `web-app`，前者裸、后者带 extraBridges）——`script/check-surface-dispatch.ts` 读 7 个 kind 双向相等 |
| registry_test（新，C++ headless） | 假时钟采样断言、OpenMetrics golden 文本对比、系列上限拒新、未声明名/标签键/值域外拒绝（other 桶映射）、rate 重置检测、**CPU 聚合单调性**（进程生灭/PID 复用差分不掉拍） |
| protocol / SDK（bun） | 校验器正反例、分帧测试随迁（v3：地址即频道地址、无空格整帧 = 公共频道）、sidecar 握手/频道 op 编排（open/close 回调 resolve → ok:true、抛错 → ok:false + 原话；无 channels 回 ok:false）、`@steer/plugin-shell` 客户端（getter 读现值、establish/close 显式传 `{}`、形状判据 reject）、web-sdk 信纸桥客户端与 dev 降级两策略、pi-app `bridge/host.test.ts`（attach → establish 次序、starting 由页面合成、readOnly/cwd 读 get_state）、**指标名跨出处唯一**（_host.ts 与应用 manifest 重名拒）、**typebox 单实例 realpath 断言**（各工作区解析同一份，「同 PR」从约定变门禁）、**扩展名册同步**（pi.ts enumValues 覆盖 pi-harness 名册） |
| 声明==接线断言（selftest CAPABILITIES 组） | 逐 web-app surface 核对 manifest `shell.*` 声明与 body WebChannel 注册面一致：声明必登记 shell（ShellBridge），未声明必不含（§8.2）——WebAppSheet 的 `hasShell` 就是按这条纪律写的，本组钉住它 |
| 漂移守卫 | manifest kinds ≡ SheetHost 分派表 kinds（双向）；configure 期校验失败即构建失败 |
| Pi 自检组（`src/selftest_pi.cpp`） | 已按频道与进程句柄重写（TERMINATE 含 T5「崩溃仍问」、SUBSESSION、P / W / R / T / WAITFOCUS、脚本化后端 SC；sheet-termination-protocol.md §9、pi-harness-transport.md §7）；SC 组真窗用例须 `exposed=true`（后台抢不到前台时整片失效，环境行如实打印） |
| check-host-boundary.sh（已交付） | host/ 与 metrics/ 不得 include 应用头（LoginShellEnv.h 共享白名单）；接 make lint + CI；check-thinking-boundary.sh 原样保留 |

## 12. 风险与对策

| # | 风险 | 对策 |
|---|---|---|
| 1 | PiSessionLink 是全仓测试最重的代码，抽取回归面大（历史：PR1 立项时；该类已随 Pi 迁移到 qink-plugin-shell 删除，机制归 `SidecarRuntime` + `SidecarProcess`） | API 冻结 + 行为逐条迁移表（§5.2）+ 自检桩零改动全绿作验收；抽取只移动代码不改语义 |
| 2 | settings.json 共享契约写坏（未知键丢失 / 半截文件 / **topLevel 错位静默失效**） | read-modify-write 保留未知键 + QSaveFile 原子 + 读取方宽容是既有契约；宿主唯一写者无竞争；topLevel 显式标记 + golden 双向锁定（§5.5） |
| 3 | 指标 schema 漂移 | 上报名/标签按声明校验，未声明拒绝 + 告警 |
| 4 | 依赖双实例（CM6 教训） | workspace:* 对齐，isolated 布局同版本单实例；typebox 钉 1.3.27，bump 全工作区同 PR |
| 5 | thinking / 宿主边界被穿透 | check-host-boundary.sh + check-thinking-boundary.sh 双守卫；ThinkingLink 留应用侧 |
| 6 | renderer 状态词汇超前于生命周期机（frozen 假态） | §6.1 词汇对现状诚实：active/discarded，frozen 预留；UI 不画假态 |
| 7 | 标签基数爆炸（sessionId/标题混进指标） | §9.1 纪律 + Registry 系列上限拒新；逐实例明细归清单面 |
| 8 | sidecar 进程退出重启重置业务 counter，曲线误读 | rate 重置检测；restarts_total 宿主另计供对账；CPU 聚合 counter 由采样器 PID 差分保单调（§5.4） |
| 9 | capability 声明与实际接线漂移 | 「声明 == 接线」selftest 断言（§8.2），漂移即红 |
| 10 | configure 期生成失败阻塞构建 | fail-fast 是设计意图：错误信息定位到 subapps 文件与字段；不入库产物无漂移面 |

## 13. 决策记录（定 / 否）

### 定（v1 原有，评审与碰撞后仍成立）

- 四概念正交（Surface / Runtime / Capability / Manifest），多对多绑定；mermaid（无 surface 的 runtime）与 monitor（无 runtime 的 surface）是模型完备性两个锚点。
- 编译期注册，运行时不扫描、不动态加载。
- 数据面不统一：sidecar 行协议 / 进程内事件 / GPU 直渲各保持；统一生命周期、注册、指标模型、设置契约、能力声明。
- 宿主核心只认声明、地址、框架控制 op、契约信号；应用负载永不进宿主（盲透传升宪法）。
- SidecarRuntime 与 SheetBridgeBase 是 C++ 底座首批抽取件；路由表 / 合帧 / 沙箱留各 archetype（路由表后来归插件的频道表，SheetBridgeBase 转为可创建的 SheetBridge——见 2026-12-15 的定）。
- SDK 两套（sidecar / web）共享 @steer/protocol；QuickJS 面走 C++ seam，不发第三套 TS SDK。
- 设置窗独立窗口（AboutWindow 先例），宿主统一渲染；monitor 是纯消费方，无特权。
- capability v1 只声明不执法，执法点维持现有白名单/沙箱/围栏。

### 定（架构评审修订，2026-12-08）

- **分派主方案 = 内联 Component 类型化适配器保留**，manifest 单源元数据 + kinds ≡ 分派表守卫；Loader.source + parent 绑定与 setSource 均实测否掉（§6.2）；manifest 不设 body/seedMap 字段。
- **SettingsStore = 既有 `~/.steer/settings.json` 缺失的写者**，顶层键分区、disabledExtensions 原位、未知键保留；不另立第二权威。首批分区 pi 扩展开关（真实消费方）+ browser 主页（验证性）；不做 terminal 外观（#8 定案）与 monitor 刷新间隔。
- **框架 op v1 只有 hello + metrics**；新 op 走专用路由 `/host`，hello 历史例外留 `/process`；settings.get / log 无消费方移出。（2026-12-15 起频道 op 也走 `/host`，仍遵守「新 op 走专用路由」。）
- **SheetBridgeBase 收窄到 dark/title**，QML_UNCREATABLE；uiState / page 钩子留各桥（不新增 API）；继承链 + WebChannel 实测成立，spike 与组合退路删除。（**已推翻**，见 2026-12-15 的定。）
- **manifest 用 TS（satisfies）+ 集中式 `subapps/`**；决策理由注释随文件；configure 期生成、产物落二进制目录不入库（无 stamp 无漂移）。
- **无翻译管线 → title 单份表示**，SurfaceTitlesGen 撤销。
- **protocol 拆子路径**（根纯类型纯函数 / manifest 子路径 TypeBox），钉 1.3.27；bun isolated 措辞纠正；根 test/typecheck 链同步新包。
- **MetricsBus GUI 线程归属**，worker 经 queued 信号。
- **dev 假桥策略参数化**，pi-app / codespace 降级语义各保现状（统一是行为变更，否）。
- **capabilities 加「声明 == 接线」断言**（否则审计面失真）。
- JSON Schema 导出移出 v1（渲染器读自定义形状，两用不是三用）。
- 指标采集节奏：进程内存归宿主 OS 1Hz 采样；sidecar 业务计数挂 mux 出站 + 1s activityTicker（回收分支 ~11s 且仅空闲读 rss，撑不起验收——评审 P1-3）。

### 定（应用形态碰撞沉淀，以监视器为例）

- 指标面采纳 Prometheus 数据模型、无传输层（User 拍板吸纳）：二型/标签/HELP/单位后缀/_total、rate 查询侧、基数纪律 + 系列上限、OpenMetrics 逃生舱；Registry 纯 C++ 核心 + Qt 面。
- 指标面与清单面分家：高基数瞬态明细归 ProcessInventory，不进指标系列。
- 写入点归属规则：谁解释语义谁拥有计数器；pi 信纸语义计数归 mux sidecar 推送。
- 采样类宿主服务（SystemMonitor）与 ProcessInventory 归宿主公共品；服务随消费 surface 可见性启停是**宿主接线**，消费应用不声明 runtime。
- SheetHandle 框架级扩展 renderProcessPid + rendererState，词汇对现状诚实（frozen 预留）。
- capabilities（权限）与 features（平台特性）分面；GPU 仅 Win 是批准的平台不对称例外。
- 框架是宿主-子应用关系的权威抽象；先于框架的应用设计实施前按框架复审适配，其 User 拍板项吸纳为框架决策（§3.3）。

### 定（二轮复审修订，2026-12-08）

- **设置磁盘布局是可执行规则**：默认 `<appId>.<key>`，字段 `topLevel: true` 提升到根键；golden 夹具 C++ 写侧与 pi-harness 读侧双向锁定（错位静默失效是实测风险）。
- **CPU 聚合 counter 单调性**：采样器按 PID 差分累加，不是活进程累计求和（进程生灭掉拍【实测】）；逐进程累计留清单行。
- **指标面随消费方同 PR 交付**：框架 PR2 收窄为设置写者 + capabilities 断言；Registry/清单/采样服务/SheetHandle 扩展随监视器首纵切片（PR-M1）交付，代码仍归宿主核心——供给面不先于消费验证取得权威地位。
- **SheetHost 三元链改显式 kind→Component 表**（行为保持），守卫读表枚举（session/subsession/wasm 在三元链无字面量）。
- **宿主内置指标表也走 TS**（subapps/_host.ts），gen 脚本跨出处全局唯一校验。
- **tool 标签 other 桶**：开放词汇名册外值归 other，值域强制可执行。
- **singleton manifest 字段删除**：ensureSheet 按 id 幂等，固定 id 即单例，无消费方的声明位不造。
- MetricsBus.changed() 不绑采样器生命周期（任何写入合帧广播）；renderProcessPid 是 qint64；discarded renderer 计数是 sheet 级（进程已退出）；counter 重置发生在进程退出重启而非会话回收。
- 评审证据入库 docs/reviews/（含 spike 源码与日志）；监视器方案入库并带失效声明。
- typebox bump 跟 pi-coding-agent 传递钉版走；单实例从约定变门禁（realpath 断言测试）。

### 定（插件系统与 qink-plugin-shell，2026-12-14，issues-1210 issue_2）

- **插件 = 编译期注册的宿主能力包**：入口单例 + 句柄对象 + 操作词汇 + 一处权限闸门；源码在 `src/backend/plugins/<name>/`，进 Steer QML 模块，受边界守卫约束（§5.7）。不拆独立 QML 模块（qrc 打包模型下代价大于收益）。
- **权限不建机制、留口子**（User 2026-12-14）：不引入「操作/范围」两层校验，`permit()` 恒放行（等同允许所有操作与范围）；全部可执行操作经此一处，将来按 capabilities 加判定只改这里。
- **通信句柄与 sidecar 生命周期分离**：单实例（宿主监管）/ 多实例（前端 spawn）由 manifest `runtime.singleton` 声明；**两级句柄**（进程级 = 公共频道，频道级 = 不透明地址，new 一步建立、get 找回不重建），频道隔离是结构保证而非页面端过滤；`filter` 仅为接收端过滤。
- **不绑定序列化**：接口按字节收发，文本面是字节面的 UTF-8 视图；分帧方式由 sidecar 声明（`newline` 缺省 / `length-prefix`），握手帧同此分帧；控制与数据分开，持续大量数据不走消息通道（终端字节流由宿主消费是例外）。
- **线协议三层**：通道（SidecarRuntime）/ 分帧（SidecarFraming）/ 信封（帧体 = `address + ' ' + payload`，空地址 = 公共频道）；框架 op 走 `/host`（channel.open / channel.close），应用控制 op 仍走 `controlRoute`。
- **插件只服务后端是独立进程的形态**；原生后端用 Qt 自带方式。不照搬 Tauri「每进程一管道、消息不带地址」的通信方式（本项目一进程服务多会话）。
- **演示不加网页前端**（User 2026-12-14）：calc 演示只验证「原生前端 × sidecar」；「网页前端 × sidecar」随 Pi 迁移（issue_8）首次实测，`@steer/web-sdk` 绑定与 sidecar-sdk 的 `/host` 回调随消费方交付。（calc 演示已随 Pi 接线完成于同日移除——演示使命完成，插件通路的现网消费者只剩 pi。）
- **仅开发态的 sidecar 走声明**：manifest `devOnly` → 打包跳过；随包 sidecar 与旁件按声明拷贝（`distDir` / `bundle{files,dirs}`），打包脚本对 pi-harness 零特判；`devOnly` 应用的 surface 进 `STEER_DEV_MENU=1` 的「开发」菜单。
- **传输层原地泛化而非另起一套**：`SidecarRuntime` 字节面 + 可声明分帧 + 宿主路由，Pi 的文本面逐字保持（五处偏移全在违规输入下可见），`sidecar_runtime_test` 全绿；Pi 迁移到插件是 issue_8。（issue_8 已于 2026-12-15 落地，见下。）

### 定（Pi 原生对接 qink-plugin-shell，2026-12-15）

- **宿主里没有 Pi 的文件**：Pi 的通信走插件（`SidecarProcess` / `SidecarChannel`），Pi 的页面走通用 `WebAppSheet`，Pi 的差异全在 `subapps/pi.ts`（入口 `webApp.entry`、runtime、两 surface）。删 `PiSessionLink` / `PiSessionBridge`（C++）、`PiSessionSheet` / `CodespaceSheet` / 两份 Profile（QML）、`STEER_PI_HARNESS_DEV_PATH`（开发树产物改按 `STEER_SOURCE_DIR` + manifest `distDir/binary` 拼）。
- **线协议 2 → 3**：信封地址即频道地址（`/sessions/` 前缀删；无空格整帧 = 公共频道）；开/关频道是 `/host` 的 `channel.open` / `channel.close`（sidecar-sdk 原生编排应答，应用只给回调）；装载与运行态合并为 `channel.state`（`summary` / `lastActiveAt` 框架级字段，`data` 对宿主不透明）；`/process` 只剩 hello；`status` 删。
- **终止裁决改读状态快照**：`running` / `waiting` → `askUser(stateSummary)`，不再问后端；快照最多晚 1s，与容器行同源；崩溃路径同结果（最后快照仍是 running 照旧问）。残余时滞如实记（开跑不到 1s 关闭按 ready 走 needsTime，close 仍带宽限）。
- **SheetBridgeBase 推翻为可创建的 `SheetBridge`**：web sheet 的宿主集成面（`dark` / `title` / `attached` / `notice`）跟 sidecar 无关，是框架级面，归核心不归插件；补 `attached` / `attach()` 与 `notice()` / `noticed`，跨 sheet 提醒与 ask 跳转经 `SheetHandle.pageAttached` / `noticeRequested` 通用化，`ShellStore` 不认 Pi。2026-12-08「收窄到 dark/title、不新增 API」的决定作废——当时只有两座应用桥且页面钩子像新增 API；通用 sheet 出现后它成了唯一能放这些面的地方。
- **页面不感知 WebChannel**：`@steer/plugin-shell`（频道客户端，npm 包，零运行时依赖）+ `@steer/web-sdk` 的 `connectSheetBridge`；pi-app 删 `bridge/qwebchannel.ts` 与 `piSession` 绑定，`readOnly` / `cwd` 改读自己的 `get_state`，「正在启动」由页面合成。
- **地址由 sheet 带进来**：sheet id 去 kind 前缀 = 频道地址（`session:<uuid>` → `<uuid>`；`subsession:<captain>/<run>` → `<captain>/<run>`）；uuid 由插件 `mintAddress` 铸（建 sheet 前 id 就要有，QML 没有 uuid 函数）；`establish` 地址已写则不铸、params 省略复用上次；`findChannel` 只读不建；close 等 sidecar ack 才 `closed()`。
- **镜像地址硬闸换判据**：含 `/` 的地址绝不递到 runtime 工厂（uuid 不含 `/`），恰好两段才认镜像，否则 `invalid session id`；镜像的 `get_state` 恒带 `readOnly: true`，页面据此走只读形态。
- **`hostEnv` 经 `steer::host::stateRoot()`**：宿主对全部 sidecar 注入 `STEER_STATE_DIR`（每次冷启前重算，自检 `STEER_STATE_ROOT` 隔离到临时目录）；`PI_CODING_AGENT_DIR` 与 run 的工作目录不再由宿主算，归 pi-harness 自己（`pi-env.ts`）；`channel.open` 不带 cwd 时 `__chat__` 回退也归 pi-harness。
- **「声明 == 接线」不因通用 sheet 而破**：shell 桥只给 manifest 声明了 `shell.*` 的应用注册；频道只给 sidecar 类 runtime。
- **一个 MR 交付**：插件能力、线协议、通用 sheet、SDK、pi-app / pi-harness 改线、桩与夹具同 PR；C++ 自检只做机械改写保证编译链接，探针面迁移归单独任务（如实记在 §11.5）。

### 定（页面状态跨重载：SheetBridge.pageState，2026-12-15）

- **页面状态备忘住宿主 `SheetBridge.pageState`**：per-sheet 的不透明文本槽——桥随 WebAppSheet 存活（隐藏即卸载只拆 WebEngineView），所以跨页面重载仍在；sheet 关闭随桥销毁；**只在内存**，应用重启清空（「临时内容」语义，不落盘，不另立状态目录）。
- **pi-app 存什么**（`pi-app/src/store/page-state.ts`）：composer 未完成的输入（草稿、就绪附件、对话批注作用域、计划节追加草稿、派发面板草稿）+ 失败的消息行（`pending:` 乐观行含图片与批注 + 错误文案）；纯 UI 态（openSection / planInline / pendingSubmit）与 staging 队列不存（随桥撤下，docs/composer-dock.md §5）。
- **失败行的「重试」= 重发**：`retrySession` 见到失败行时按原文（文本 / 图片 / 批注尾块）重发并撤下失败行与错误；没有失败行时仍是「重取快照」的既有语义。重载还原后失败行与错误行与失败当时同形（会话态 interrupted）。
- **写时机**：composer / 批注变即写（不等去抖——页面随时可能被卸载，去抖窗口里的字会丢）；视图侧（失败行 / 错误文案）随流式 token 动，去抖 200ms；带图片附件 / 失败行图片的大文档（>64 KiB）同样走 200ms 去抖（每键数 MB 过 IPC 太贵）；快照文本相同不重复写；清空后写空串（清掉的草稿不复活）。

### 定（宿主事件/事实面 EventBus，2026-12-16，issues-1208 issue_7）

- **概念称「宿主事件/事实面」，实现名 `EventBus`；不是跨子应用消息总线**（无 sidecar 订阅/寻址/重放/持久化）——不补齐成 broker（无消费者，供给面不先于消费验证）。
- **电平/边沿分工**：`channel.state` 独占状态型 UI（SheetHandle → 容器行/页签/终止询问）；事件独占注意力消费者（toast、badge、系统通知）。宿主不从电平派生事件；事件是边沿事实不是第二份状态。
- **信封来源分域**：`sheetId`（进程内，宿主 facade 自动填）/ `address`（sidecar，须为本进程活频道）；`appId` 由宿主断言（manifest）；`summary` 人话、`data` 不透明、`time` 入口盖戳。
- **框架词汇四词封闭集**：`steer.attention` / `steer.attentionCleared`（可对账边沿）+ `steer.workCompleted` / `steer.workFailed`（一次性发生事实）；`steer.` 保留前缀强制；不为单个应用加框架词；权限口只在插件 `permit("event")`。
- **Pi 发射两类来源**：attention 边沿来自 mux 折叠状态机（含首份快照 waiting）；`work*` 来自 runtime `agent_settled` 领域事实（aborted 不发、失败带 `lastErrorMessage`、落定时仍在等用户不发完成）。
- **宿主唯一注意力投影 `AttentionRegistry`**：ShellStore 写入（来源解析 + 存活对账），toast / 系统通知 / dock badge 的呈现策略只读它，不各维护一份。
- **撤销「否框架层统一 pi/thinking 事件词汇」**：按 P1 判据（是否依赖具体子应用，而非实例数）该理由不成立；「否现在就抽 EngineLink 基类」按同一判据重看：issue_8 后宿主已无 Pi 文件，无第三实例且策略各异，结论维持。

### 定（系统通知，2026-12-16，issues-1208 issue_6）

- **分层**：事件事实 → `HostNotifier`（策略）→ `SystemNotifier`（平台落地，macOS `UNUserNotificationCenter`；非 macOS `supported=false` 降级保留 tray 气泡）。
- **前台 / 后台分流（同一事实不双弹）**：attention 前台走 host toast、后台发系统通知；`attentionCleared` 撤下；转后台对仍活跃注意补发、回前台补弹 toast。`work*` 仅后台发系统通知。终端 OSC 9/777 显式通知总是发系统通知（含前台），同 sheet 1s 限流、无回复动作。
- **点击定位**：`focusSheet(sheetId)`（attention 类再 `requestAskJump`）。
- **内联回复**：仅 attention / work* 通知带回复动作；回复文本经框架级宿主→页面通知 `steer.notificationReply`（`{ text }`）递回来源页面（页面自决：pi-app 当作用户消息 `send(text)`，ask 按既有语义 supersede）；宿主不理解应用词汇。
- **文案**：只用事件 `summary`（`workFailed` = `lastErrorMessage`）/ 来源标题 / 事件种类生成，不解释 `data`。
- **可测性**：`SystemNotifier` 探针模式（`STEER_SELFTEST`：records + simulate*），SelfTest NOTIFY 组覆盖策略；真通知中心只做真机目视验收。

### 定（dock 未读 badge，2026-12-16，issues-1207 issue_2）

- **计数口径**：`AttentionRegistry` 中「当前对用户不可见」的条目数（`!sheetAttentionVisibleActive` = 非「窗口活跃 && 来源页在活动画布可见」）；后台全部计入、前台+来源页可见不计入、前台+来源页隐藏计入；0 清除、>99「99+」。
- **不新增状态**：纯派生投影；清除沿用 AttentionRegistry（attentionCleared / 来源关闭 / 对账 dropSheet），不另立已读状态；与 toast / 系统通知并存（计数不是弹窗）。
- **平台层 `DockBadge`**：macOS `NSApp.dockTile.badgeLabel`（ObjC++，同值去重）；非 macOS `supported=false` 空操作；`STEER_SELFTEST` 探针 records，自检 BADGE 组覆盖口径。
- **重算点**：AttentionRegistry.changed / windowActive 变化 / activeMap·zoomedNid 变化（页签激活与缩放切换不经过 updateCounts） / updateStatusCounts 末尾。

### 否

- 否「一个子应用一个 sheet」的捆版模型（pi 双 kind、mermaid 无 sheet 反例）。
- 否三种 runtime 统一数据面接口（terminal 过 JSON 行协议是性能自杀，thinking 假装 sidecar 是无谓序列化）。
- 否现在就抽 EngineLink 基类（仅两个实例且策略各异，第三个出现再提炼）。（2026-12-16 按 P1 判据重看：issue_8 后宿主已无 Pi 文件，无第三实例且策略各异，结论维持）
- 否运行时动态加载 / 第三方分发（qrc 打包模型不支持，License 合规未审）。
- 否生成 QML 分派代码 / Loader.source + parent 绑定 / setSource 一次性注入（评审实测：门禁、required、夹具、探针、作用域五处代价，换 6 行三元链不值）。
- 否 manifest co-locate 各实现目录（pi 横跨三目录无唯一归属）。
- ~~否框架层统一 pi/thinking 事件词汇（同构是应用层契约）~~ **已撤销**（见 2026-12-16「宿主事件/事实面 EventBus」的定：按 P1 判据，框架级事件词汇归框架；宿主只认封闭通用词汇，不认应用词汇）。
- 否配置页由子应用自画再嵌入。
- 否 instanceId（sheetId/sessionId）作指标维度（无界基数；明细归清单面）。
- 否宿主 Link 解析信纸计业务数（宪法；监视器方案「信封层可见」是事实错误）。
- 否「renderer 内存采不到」原判（renderProcessPid + OS 采样补齐 Qt API 盲区）。
- 否 settings.get / log op、JSON Schema 导出、capability 执法机器进 v1（无消费方）。
- 否 dev 假桥语义统一（吞掉 pi-app 真实连接失败）。
- 否先于框架写就的应用设计原样实施（冲突处应用适配框架，§3.3）。
- 否 v1 实现「操作/范围」权限校验机制（留口子，等同全部允许；§5.7）。
- 否把插件拆成独立 QML 模块 / 运行时动态加载的插件容器（编译期注册已够；第三方分发仍是 §13 非目标）。
- 否现在发 web-sdk 插件绑定与 sidecar-sdk `/host` 回调（无消费方；Pi 迁移时随消费方交付）。（已随 Pi 迁移交付：`@steer/plugin-shell` 与 sidecar-sdk 的 `channels` / `channelState`。）
- 否页面端过滤替代频道隔离（回到「每个 sheet 收到全部消息」）；否 Tauri 式「每进程一管道」通信照搬。

## 14. 开放问题（复审时拍板）

1. **清单面 v1 范围**：进程树 + renderer↔sheet 关联（二轮复审同意）；逐会话明细（会话名册级）二期再议——代价是逐会话 token 数 v1 哪里都看不到，已接受。
2. **typebox bump 时机**：跟 pi-coding-agent 的传递钉版走，它升才升（现钉 1.3.27）；单实例门禁已立（realpath 断言测试，§11.5），「同 PR」从约定变门禁。

（v1 的开放问题均已决，见 §13；具体应用的 UI 范围与排期归其自身文档，不在本文开放问题之列。）
