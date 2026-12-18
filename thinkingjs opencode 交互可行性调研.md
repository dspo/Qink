# thinkingjs × OpenCode Go 交互可行性调研（/login · 模型来源切换 · 用量气泡）

> 状态：已实施（feat/pr_opencode_go）。技术可行性结论与协议面不变；实施对照见 §6。协议面见 [thinkingjs opencode 接入方案.md](thinkingjs%20opencode%20接入方案.md)。
> 证据基线：Steer.app 现源（`src/thinking/business`、`src/backend/ThinkingLink.*`、`src/backend/execworld/*`、`Steer/thinking/*.qml`）逐文件核实，标注 file:line。

## 0. 结论速览

| 交互 | 可行性 | 净新增量 | 关键依据 |
|---|---|---|---|
| `/login` → provider 表单 → 浏览器引导 → 持久化 | ✅ 可行 | 业务侧大头；C++ 一个 fs 授能面；UI 一张卡 delegate | 广告命令面、事件驱动行模型、ShellBridge.openUrl 均现成 |
| ModelPicker 增加来源切换 Thinking/Pi | ✅ 可行 | UI 分段控件 + 业务目录事件；C++ 近零 | ModelPicker 冻结 API 本就按清单装填；Pi 源链路已通 |
| 用量气泡（上下文 + 5h/周/月限额） | ✅ 可行 | UI 净新气泡 + 业务 usage 轮询；C++ 近零 | usage 数据双源均有现成通道（事件词汇 + engine:net.fetch） |

**三组交互都不需要动 harness 引擎（engine:* 与 QuickJS 层零改动）**；C++ 侧唯一实质新增是凭证持久化的宿主通道（§1.4）。

---

## 1. 交互一：`/login` 登录引导

### 1.1 命令发现（suggest `/` 源）——✅ 机制现成

`/` 补全清单 = 宿主本地内建（`ThinkingLink.cpp:237-241` 五条：compact/model/fork/rename/export）∪ 业务广告命令（`agent.ts:1588` `advertisedCommands` → `getCommands()` → `emit("commands",{items})` → dispatch `get_commands` → ThinkingLink 与本地合并去重 → `commandsReady`）。

`/login` 只需加入 `advertisedCommands`（业务声明「有模块支撑」），suggest 即出。现状广告三条（compact/model/fork），扩一条零结构改动。

### 1.2 命令执行路径——⚠️ 需补一段命令化接线（现状缺口，非阻塞）

现状 slash 文本仍走 `user_message` 文本进 agent 轮次（`dispatch.ts:609` 注释自认：「执行命令化接线归后续 PR」）。`/login` 不该进 agent 轮（不是模型请求，不该耗 token/进上下文）。两条路：

- **推荐：本地命令化**——宿主把 `/login` 纳入本地内建（第 6 条），Composer 提交时宿主拦截 → `PostCommand{cmd:"login"}` → 业务 dispatch 新 case `login` → emit 登录卡事件。与 `set_model` 同构（`ThinkingLink.cpp:868-875`）。
- 备选：业务在 `user_message` 入口解析 `/login` 前缀转命令。少动宿主，但文本先落了 user 行、回放语义别扭。

### 1.3 对话区表单（provider 选择卡）——✅ 与审批卡同构

转录行模型是事件驱动的归约器，审批卡（P3a：`control_request` 事件 → 卡 → `approve` 命令回流）就是完整先例。登录卡同构：

```
业务 emit {type:"login", state:"form", providers:[{id:"opencode-go", label, authed, email?}]}
  → UI 新行种类 LoginCard（provider 单选钮，现仅一家；BigModel 等后续进数组）
  → 点击 → PostCommand{cmd:"login_select", provider:"opencode-go"}
  → 业务 device flow（engine:net.fetch + sleep 轮询，AbortSignal 随 sheet 关闭取消）
  → emit {type:"login", state:"code", userCode, url, expiresAt}   // 卡片翻到引导态
  → emit {type:"login", state:"success", email, orgName}          // 卡片收敛 + 徽标
```

回放语义：login 事件落 JSONL（同 note 行先例），归约器取末态——重开会话卡片显示最终态（已登录徽标），不重放中间态。**（实施取舍）登录卡为会话内活态卡**（TranscriptStore 单行 upsert），不落 JSONL 回放；mock 模式在 ThinkingPort 内部模拟登录流程。

### 1.4 浏览器打开 + 凭证持久化——✅ 各有一处要点

**打开浏览器：现成。** `ShellBridge.cpp:103` 已包 `QDesktopServices::openUrl`。UI 按钮调 `ShellBridge.openUrl(url)` 即可；建议加一层 https + 域名白名单校验（url 来自业务 payload，防注入路径），属加固非阻塞。

**持久化：本轮唯一的结构性决策点。** 围栏是 fail-closed 的——`SteerExecutionWorld.h:15-19`：`ExecOptions::writable_roots` 逐项必须在围栏内，越界拒绝；写族不经只读根（读族 = Confine ∪ 只读根，h:97）。所以业务 JS **今天不能直写** `~/.local/share/opencode/auth.json`。四个选项：

| 选项 | 判定 |
|---|---|
| **d) 宿主授能 + JS 直写（推荐）** | C++ 提供机制、JS 保留策略：`StartSession` 增 `granted_files`（**精确文件路径**清单，非目录树）→ ExecutionWorld 读/写族判定放宽为「workspace ∪ granted_files」，未授予 = 现状逐位不变（fail-closed 不变式保持）；`engine:fs` API 保持通用，写什么/何时写/什么格式全由 JS 决策（auth.json 即 `JSON.stringify`；YAML/TOML 助手 YAGNI 不建）。0600 + temp+rename 原子替换落 world 实现一处，各 provider 复用。**两条边界写死**：① 授予只作用于业务 JS 的 `engine:fs` 面，绝不并入 `ExecOptions::writable_roots`（工具进程授权）——沙盒 bash 永远读不到 auth.json；② 围栏 toggle（accessMode）不得隐式放大/缩小授予清单 |
| a) 宿主通道（事件驱动） | 业务 emit 凭证 → ThinkingLink 落盘。可行但**凭证 JSON 要过 FrameBuffer → QML event 信号**（凭证进 UI 可见面，卫生缺陷），且写策略被挪进 C++、随 provider 增长——被 d) 全面取代，仅当未来出现「宿主必须经手凭证」的合规场景再启用 |
| b) 围栏加单文件可写例外（目录树级） | 放宽粒度到目录即破坏 fail-closed 语义；精确路径授予（d）已覆盖此需求且更窄 |
| c) 写 workspace 内 | 凭证进工作区（git/同步盘泄漏面），不可接受 |

凭证文件**复用 opencode 的 auth.json**（同 schema，互通 CLI 已有登录态，见接入方案 §3.3）；读路径建议与写同面放开（同一 granted_files 判定读+写，单一心智模型），不再走 config 注入。

---

## 2. 交互二：ModelPicker 来源切换（config source: Thinking / Pi）

### 2.1 现状链路——✅ Pi 源已全通

Composer 工具条 model 钮 → ModelPicker（冻结 API：`models` / `current` / `select`，`ModelPicker.qml:15-21`）→ 数据来自 `ThinkingLink.requestModels()`（宿主围栏直读 `~/.pi/agent/{models.json,settings.json}`，QtConcurrent + 代际取消，`ThinkingLink.cpp:845-866`）→ `modelsReady([{provider,id,name,contextWindow,reasoning,hasKey,current}])` → `Composer.qml:308` 装填 → `select` → `setModel` → `PostCommand set_model` → 业务 pi-config 路由表校验。

术语澄清一处：**Pi 侧模型清单今天是宿主直读 Pi 配置文件获得的，不经 pi-harness sidecar 调用**（sidecar 的 `get_available_models` 是 Pi 会话面的另一条命令，docs/pi-harness-protocol.md）。交互目标「Pi 源给出模型清单」现有链路已满足，不必为 picker 新增 sidecar 依赖。

### 2.2 Thinking 源——✅ 同构扩展

- **数据源**：登录后业务经 `engine:net.fetch` 拉 console `/api/config` 建目录（未登录时公开 `/zen/v1/models` 兜底，免费模型 `apiKey:"public"` 可选），映射成 ModelPicker 冻结 API 同形状 items（`opencode-go/<model-id>` 路由键）。
- **回流通道**：镜像 `requestCommands→commands` 惯例——`PostCommand{cmd:"get_models", source:"thinking"}` → 业务 emit `{type:"models", source, items}` → ThinkingLink 转信号（新增运维面信号 `thinkingModelsReady`，或 `modelsReady` 加 source 参数，运维面自由）。items 带 `authed`/`requiresPlan` 标注，未订阅模型灰显（对齐 `hasKey` 惯例：key 材料绝不进清单）。
- **选择**：`setModel(provider, modelId)` 不变；业务侧 RouterConfig 需并入 thinking 目录路由（接入方案 §3.2 的 catalog 映射），`set_model` 校验表 = pi-config 路由 ∪ opencode 目录。
- **切换控件**：ModelPicker 顶部分段（Thinking | Pi），`models` 属性按源换装；两源 current 各自记忆。源偏好属 UI 偏好 → 宿主 SettingsStore 持久化（跨会话），会话内实际生效模型仍以 `set_model` + router-state 为准。

---

### 2.3 推广：Pi 模型列表迁 `zu models` + 配置读取落 JS（用户已定方向）

Pi 侧模型清单改由 pi-harness 自带 CLI **`zu models --json`** 给出（docs/pi-harness-cli.md；实现 pi-harness/src/launcher/models.ts），不再由 C++ 重复解析 models.json。已核实的帧契约：

- NDJSON 一行一帧：`{type:"model", provider, providerName?, model, modelName?, api?, badge}`
- `api` = effectiveApi wire 词表（anthropic-messages / openai-completions / openai-responses）；不带 `--agent` 时列全部，thinking.js 按**自己支持的 wire 客户端过滤**（三 agent 过滤集合与我们的支持面都不重合，双重调用去反而不净）
- `badge` ∈ `api-key | ready | needs-refresh | not-logged-in`（✓/●/↻/○）→ picker 的 hasKey 徽标映射（needs-refresh 可选+刷新提示）
- **不含** contextWindow / baseUrl / key 材料 / default current —— 这四样仍从 granted ro 读的 models.json / auth.json / settings.json 补全（见下）

**保真度收益**（这是迁 zu 的核心理由）：`$ENV`/`!command` 插值、内置目录富化、凭据仓库合成补入、动态目录（models-store.json）全部继承 pi 自己的解析——C++ `ReadPiModels` 只是降级子集。二进制路径由宿主解析（bundleCandidates `../Helpers/zu` + env 覆盖惯例）进 session config（路径决定权留宿主），业务 JS 经 engine:process 执行并解析（使用策略留 JS）。

| 现状 C++（Pi 专用） | 迁移后 |
|---|---|
| `injectPiConfig`：围栏读 `~/.pi/agent/{models,auth,settings}.json` 原文 → `startSession config[piModelsJson/piAuthJson/piSettingsJson]` 注入 | 授予三路径（**只读**，保「Pi 配置永不写」不变式，`SteerExecutionWorld.h:19`）；业务 JS 经 `engine:fs` 自读：models.json 供 contextWindow 元数据与请求路由材料（baseUrl/wire）、auth.json 供请求时 key、settings.json 供 default current——解析/建表本来就在 JS（pi-config.ts），C++ 净删 |
| `ReadPiModels` + `requestModels`：C++ 解析建 QVariantList → `modelsReady` 信号（含 open 前临时世界路径） | `zu models --json` 经业务 → models 事件（与 §2.2 Thinking 源同一 `get_models(source) → models` 通道） |

**迁移的额外收益**：Composer/ModelPicker 的数据流只改一次——Pi/Thinking 两源统一走同一 `get_models → models 事件`通道（source 参数区分），避免双轨返工。

**错误语义**：zu 非零退出/解析失败 → models 事件携 error 说明，UI 按「没有事实就不画」降级（不假装有清单）。

**两个语义差异要有意识接受**（不变）：快照语义移到 JS（业务入口首读后缓存）；会话前临时世界路径消失（picker 只存在于已 open 的 sheet，可接受，bench 补 mock）。

**观察（不扩 scope）**：pi 自身已支持 opencode-go 登录（凭据仓库动态目录，docs/pi-harness-cli.md zu launch 节）——经 pi 登录的 opencode-go 模型会出现在 Pi 源清单（badge=ready）；thinking 源的登录是独立存储（~/.local/share/opencode/auth.json），两者不混用、互不依赖。

授予面设计随之定型：`granted_files` 每项带 **mode（ro/rw）**——Pi 三路径 ro，opencode auth.json rw；另加 cfg 传 zu 二进制绝对路径。路径决定权留宿主、使用策略留 JS。

## 3. 交互三：用量气泡（上下文 + OpenCode Go 限额）

### 3.1 现状——气泡为净新增

Composer 底部今天没有「上下文」钮/气泡（`PerfMeter.qml` 是调试面，挂 ThinkingSheet:408）。净新增：底栏一钮 + Popup 气泡，数据双源：

| 数据 | 来源 | 通道 |
|---|---|---|
| 当前对话上下文占用 | 业务 `usage.ts`/`tokenmeter.ts` 已核算 turn/session tokens；上限取当前模型 `limit.context` | 既有 usage/stateChanged 事件词汇扩展 payload（非契约，加字段） |
| Go 5h / 周 / 月限额 | `GET /inference/go/v1/usage`（Bearer）→ `{rolling, weekly, monthly} × {status, percent, resetsAt}` | 业务轮询：每次 `agent_end` + 60s 定时（`engine:runtime` setTimeout）→ emit `{type:"opencode_usage", usage}` → 气泡渲染三条 meter + resetsAt 倒计时 |

显示条件（source=Thinking 且 provider=opencode-go）由 UI 按当前模型路由键判定；未登录/非 Go 模型时该区段隐藏（「没有事实就不画」惯例）。401/403（EntitlementError）在气泡内亮凭证态并引导 `/login`。轮询随会话 close 取消（AbortSignal），不后台空转。

---

## 4. 决策点与风险清单（开工前需拍板）

1. **凭证持久化通道**：推荐宿主授能 + JS 经通用 `engine:fs` 直写（§1.4-d）——C++ 只加一个 `granted_files` 判定面（唯一动 C++ 的点），写策略全在 JS；凭证不过事件/QML 通道。残留子决策：读路径同面放开（推荐）vs 维持 config 注入先例。
2. **`/login` 执行路径**：推荐本地命令化（不进 agent 轮、不落 user 行）。
3. **未登录时 Thinking 源目录**：公开 models 端点兜底（仅免费模型可选）vs 要求先登录。建议前者——引导态更顺。
4. **refresh 轮转回写频率**：每次刷新都 emit 回写 vs 仅成功轮次后。建议每次（auth.json 写是 0600 原子小文件，代价可忽略；丢失 refresh token 才是灾难）。
5. **登录卡回放形态**：✅ 已定——纯会话内活态（不落 JSONL）。
6. **mock/bench**：三交互各补一条 MockAgent 时间线（mockMode 短路惯例已确立）。
7. **Pi 配置读取迁移范围**：✅ 已定（用户指定）——随本 issue 迁移；模型清单走 `zu models --json`（§2.3），配置文件 granted ro 自读，`injectPiConfig`/`ReadPiModels` 退役，两源统一 `get_models` 通道一次到位。

## 5. 工作量分布（可行性视角，非排期）

- **thinking.js 业务（大头）**：console 客户端（device flow 状态机 + refresh + /api/config）、目录映射、usage 轮询、dispatch 新命令（login/login_select/get_models）、provider 注册表（opencode-go 首个实现，BigModel 留位）。
- **Steer C++（小，且净收敛）**：harness「宿主授予文件」能力面（`granted_files` + ro/rw mode 判定，engine:fs 读/写族接入，0600+原子写）+ `startSession` 传参（含 zu 二进制路径）；Pi 迁移一并做则 `injectPiConfig`/`ReadPiModels` 删除、C++ 不再随 provider 增长；（可选）openUrl 白名单加固。
- **QML UI（中）**：LoginCard delegate、ModelPicker 分段控件、用量气泡、Composer 底栏钮。

## 6. 实施对照（已落地，含 rv_K35405 评审修复）

- **/login 链路**：宿主 ThinkingLink 在 `sendUser/sendWithMode` 拦截 `text.trim()==\"/login\"` → `PostCommand{cmd:\"login\"}`；业务 emit `login`（form/code/success/error/cancelled）；C++ `TranscriptStore`（main 迁移后）新增 `login` 行种类（单行 upsert，字段入 TranscriptRowModel keys）；TranscriptView 增 `login` DelegateChoice → `LoginCard.qml`（typed props，无 property var）；开浏览器前 URL 校验（https + host 白名单 console.opencode.ai / opencode.ai / localhost）后 `Qt.openUrlExternally`。API key 登录入口在 LoginCard form 态（→ `ThinkingPort.loginApiKey` → `login_api_key` 命令）。
- **模型源切换**：`ModelPicker.qml` 顶部 Thinking | Pi 分段（`source` + `sourceSelect`）；Composer 维护 `thinkingModels/piModels/modelSource`（`list<var>`），监听 `models` / `model_switched` / `model_source`；`get_models`（source=thinking|pi）；旧 `requestModels`/`modelsReady` 已删除。Pi 源清单走 `zu models --json`；路由材料经 `engine:granted` 读 models.json + models-store.json + auth.json + settings.json。**源隔离**：Pi 源跳过 `opencode-go`/`opencode`（Thinking 专属）。
- **用量气泡**：Composer 底部上下文钮 → `UsageBubble.qml`（C++ ThinkingPort/ThinkingSheet 传标量 + JSON 串，无 property var）；上下文 used/window/model + 仅 provider==opencode-go 时 Go 三限额 meter（rolling/weekly/monthly + percent + status + resetsAt）；事件 `context_usage` / `opencode_usage`；打开即 `requestUsage`；agent_end 自动推。
- **凭证能力面**：`engine:granted`（ro/rw 精确路径、0600 原子写、read-modify-write 保未知字段）；宿主 ThinkingLink 授予 opencode auth/cache rw + pi 四文件 ro；env OPENCODE_API_KEY / OPENCODE_AUTH_CONTENT 经 cfg 注入。
- **mock 夹具**：C++ `ThinkingPort`（main 已迁）新增 mock requestModelsFor/requestLogin/loginSelect/loginCancel/loginApiKey/requestUsage + open 后 context_usage + `/login` 分流；`TranscriptStore` C++ login 归约。
- **测试**：业务 selftest/e2e（opencode_selftest / opencode_login_e2e）、thinking_link（fixture 驱动：granted 探针 / models fixture / login 拦截）、harness granted_files_test + execworld_test、thinking_port_test / transcript_store_test、QML tst_OpenCodeUi.qml。
- **评审 rv_K35405 修复**：安全（engine:granted 独立面）、路由串源（源隔离）、鉴权完整（env + API key + Zen 注册）、QML 卫生门禁（零新增 property var / 长函数）、401 refresh 重试、per-route contextWindow 阈值、quirk 请求层消费、部分失败保缓存、删 remoteConfig 死请求、登录后 models 事件、providerName、close 全量跟踪/abort、LoginCard URL 校验。
