# thinkingjs 接入 OpenCode 方案（provider 扩展：登录 / 凭证 / 模型目录 / 用量）

> 状态：已实施（feat/pr_opencode_go）。事实基线：opencode.ai 公开端点实测 + anomalyco/opencode 公开源码（协议/device flow/凭证 schema/请求头契约）+ pi 公开 catalog 数据。下文「实施对照」列落地差异；协议面事实不变。
> 关联：[thinkingjs 接线方案.md](thinkingjs%20接线方案.md)（harness 运行时）、[thinking sheet UI 方案.md](thinking%20sheet%20UI%20方案.md)（UI 需求消费方）。

## 0. 结论速览

- OpenCode 平台 = **Zen**（provider id `opencode`，按量计费 + 少量免费模型）与 **Go**（provider id `opencode-go`，订阅制开放模型）两条产品线，共享 console（`console.opencode.ai`）。
- **thinking.js 不需要动 C++**：`engine:llm` 已有三种 wire（`anthropic-messages` / `openai-completions` / `openai-responses`，llm_module.cpp:337-344），恰好覆盖 opencode 全部文本模型协议（仅 Gemini `generate-content` 与 SystemOne 分类器无 wire，本方案明确不接）；`engine:net.fetch`（含 headers/signal/响应头）足以承载 console 客户端与用量查询。
- 登录 = console **device OAuth**（`client_id: "opencode-cli"`，共 4 个端点，流程见 §1.2）；凭证（OAuth access token 或 API key）**直接作为 LLM 请求的 Bearer**；模型目录 = 公开 `GET /zen/v1/models`、`GET /inference/go/v1/models`；用量 = `GET /inference/go/v1/usage`（Go 订阅；Zen 无公开用量端点）。
- 交付形态：**一个 issue 全量交付**（console 客户端 + 目录映射 + agent 接线 + Steer 登录/模型/配额 UI），不拆阶段。

## 1. 上游事实基线（已核实）

### 1.1 产品线

| | Zen（`opencode`） | Go（`opencode-go`） |
|---|---|---|
| 计费 | 按量（余额 + auto-reload），少量免费模型 | 订阅（Go / Go Plus / Go Teams），月度配额 |
| 凭证 | Zen API key 或 console OAuth access token，二选一填同一个 Bearer 槽 | 个人 API key / service account key / Teams 成员 key |
| 无凭证 | 免费模型可用：请求体 `apiKey: "public"`（源码 `OpencodePlugin`：无 key 时注入 `body.apiKey = "public"`，付费模型 disabled） | 不可用（403 EntitlementError） |
| 模型 | 闭源+开源精选（GPT/Claude/Gemini/DeepSeek/GLM/Kimi/Qwen…） | 开放模型（DeepSeek/GLM/Kimi/Qwen/MiniMax…） |

### 1.2 登录：console device OAuth（源码 `plugin/provider/opencode.ts`）

```
1) POST https://console.opencode.ai/auth/device/code
   body: {"client_id": "opencode-cli"}
   → {"device_code", "user_code", "verification_uri_complete", "expires_in", "interval"}

2) 用户浏览器打开 console 验证页（verification_uri_complete 或手动输入 user_code）并授权

3) 轮询 POST https://console.opencode.ai/auth/device/token
   body: {"grant_type": "urn:ietf:params:oauth:grant-type:device_code",
          "device_code": ..., "client_id": "opencode-cli"}
   ← {"error": "authorization_pending"}  → 等 interval 重试
   ← {"error": "slow_down"}              → interval += 5s 重试
   ← {"access_token", "refresh_token", "expires_in"}

4) GET https://console.opencode.ai/api/user   (Authorization: Bearer <access>)
   → {"id", "email"}
   GET https://console.opencode.ai/api/orgs    (同上)
   → [{"id", "name"}, ...]（opencode CLI 默认取名字排序第一的组织）
   存 metadata: {server, accountID, email, orgID, orgName}
```

刷新：`POST /auth/device/token`，`{"grant_type": "refresh_token", "refresh_token": ..., "client_id": "opencode-cli"}` → 新 `access_token` / `refresh_token` / `expires_in`。`expires = Date.now() + expires_in * 1000`，到期前用 refresh 换新。

API key 路线（不走 OAuth）：console 网页复制 Zen key / service account key；环境变量 `OPENCODE_API_KEY` 直接可用；`OPENCODE_AUTH_CONTENT`（JSON 字符串）整体替代 auth.json 内容。企业自建 server 通过 `metadata.server` 覆盖缺省 `https://console.opencode.ai`。

### 1.3 凭证存储（源码 `auth/index.ts` + `global.ts`）

- 落盘：`$XDG_DATA_HOME/opencode/auth.json`（缺省 `~/.local/share/opencode/auth.json`，macOS 上 xdg-basedir 亦解析到 `~/.local/share`），权限 `0600`，键为 providerID（`opencode`、`opencode-go`）。
- 值为三型联合：
  - `{type: "oauth", refresh, access, expires, accountId?, enterpriseUrl?}`
  - `{type: "api", key, metadata?}`
  - `{type: "wellknown", key, token}`
- **互通价值**：thinking.js 沿用同一文件同一 schema，即可复用用户已登录的 opencode CLI 凭证（免重复登录），反之亦然。

### 1.4 请求 LLM：凭证 → wire

凭证映射（源码 `session/runner/model.ts:82-85`）：`type: "key"` → `apiKey = key`；`type: "oauth"` → `apiKey = access`。**console 下发的 access token 直接当作 LLM 网关的 Bearer**，无二次交换。

鉴权头：opencode 统一 auth 层只有 `Authorization: Bearer <secret>`（`packages/llm/src/route/auth.ts`）；而 pi 经 Anthropic SDK 默认 `x-api-key` 也能工作（pi 的 opencode provider 即如此），说明网关的 Anthropic 协议端点两种头都收。thinking.js 既有 `llmHeaders` 发 `x-api-key`，对 opencode route 需切换为 Bearer（实现为 per-route header 风格，见 §3.2；Anthropic 端点双发亦可作兼容起步，实测后收敛）。

**per-model 协议与 base_url 一律以 models API 为权威**（不要硬编码文档表格）：每个模型的 `api.<protocol>.base_url` 给出真实 wire 根。实测（2026-02）：

| 协议（models API 键） | thinking.js wire | Zen base_url | Go base_url |
|---|---|---|---|
| `messages` | `anthropic-messages` | `https://opencode.ai/inference/anthropic/v1` | `https://opencode.ai/inference/go/anthropic/v1` |
| `chat-completions` | `openai-completions` | `https://opencode.ai/inference/openai/v1` | `https://opencode.ai/inference/go/openai/v1` |
| `responses` | `openai-responses` | 同上 openai 根 | 同上 go/openai 根 |
| `generate-content` / `interactions` | ❌ 不接（无 wire） | `…/google/v1beta` | `…/go/google/v1beta` |
| `systemone`（Jev 决策模型） | ❌ 不接 | `…/systemone/v1` | `…/go/systemone/v1` |
| `embeddings` / `images` / `live` / `videos` / `transcriptions` / `speech` | ❌ 不接（非 agent 文本面） | — | — |

Anthropic SDK 约定：baseUrl 去尾 `/v1`，SDK 自拼 `/v1/messages`（pi catalog 即如此处理）。

**必带请求头**（Go 条款，docs/console/go「Your client should」）：
- `x-opencode-session: <每会话稳定 id>`（会话内恒定；决策/嵌入请求可免）
- `User-Agent: thinkingjs/<version>`（自报家门，勿用通用 SDK UA）
- opencode CLI 另发 `x-opencode-project` / `x-opencode-request` / `x-opencode-client`——可选，首版不模仿

### 1.5 模型目录 API（公开，无需鉴权）

- Zen：`GET https://opencode.ai/zen/v1/models`
- Go：`GET https://opencode.ai/inference/go/v1/models`
- 形状：`{"object":"list","data":[…OpenAI 风格 model 对象…]}`，每项关键字段：
  - `id`、`name`、`description`、`family`、`canonical_id`、`release_date`
  - `modalities.{input,output}`、`capabilities.{tools,reasoning{effort},structured_output,…}`
  - `limit.{context,output}`（Go 另有 `input`）
  - `cost.text.{input,output}.price`、`cache.{read,write}`、`multipliers`（Go 时段折扣）
  - `api.<protocol>.{base_url, sdk, compatibility}`、`recommended_api`
  - `go.monthly_usage.{go,go-plus,go-teams}`（该模型单用的月度额度）、`go.training` / `zdr` / `limited_regions`

登录态下的**远端目录**（登录后）：`GET https://console.opencode.ai/api/config`（Bearer access，可带 `x-org-id`）→ `{config: {provider: {…}}}`——console 直接下发各 provider 的模型/端点/变体/成本（含 deprecated 状态）。**实施状态：未接入**（上游该接口的模型字段语义未公开核实，`buildCatalog` 不消费；`refreshCatalog` 也不发起该请求——不做无效鉴权网络调用），公开 models 端点单路即可。

### 1.6 用量

- **Go 配额**：`GET https://opencode.ai/inference/go/v1/usage`（Bearer = LLM 请求同款 key）：
  ```json
  {"usage": {
    "rolling": {"status": "ok|rate-limited", "percent": 30, "resetsAt": "…Z"},
    "weekly":  {"status": "…", "percent": 100, "resetsAt": "…Z"},
    "monthly": {"status": "…", "percent": 50,  "resetsAt": "…Z"}
  }}
  ```
  `rolling` = 5 小时窗（月配额的 20%），`weekly` 周一 00:00 UTC 重置（50%），`monthly` 按账期。401 = key 无效；403 `{type:"error",error:{type:"EntitlementError"}}` = 无有效订阅。
- **每请求计数**：Go 文档称响应以 `opencode.allowance` 报告本请求消耗——载体为响应头，`engine:llm.chat()` 目前**不回传响应头**（错误仅 `HTTP <code>: <body512>`）。P1 用 `/v1/usage` 轮询即可，响应头透出列为可选增强。
- **Zen**：无公开用量端点（余额/用量在 console 网页）；token 级用量 thinking.js `usage.ts` 已覆盖，余额展示不做（P1 不含）。

## 2. thinking.js 现状对照

| 能力 | 现状 | 缺口 |
|---|---|---|
| wire 适配 | `engine:llm`：`anthropic-messages` / `openai-completions` / `openai-responses` 三 adapter（C++，llm_module.cpp:337） | 无（覆盖本文本协议全集） |
| 通用 HTTP | `engine:net.fetch({url,method,headers,body,signal}) → {status,headers,body}`（net_module.cpp:5-8；mcp.ts 已在用） | 无（console 客户端可纯 JS） |
| 路由 | `router.ts` per-route `{model, baseUrl, wire, apiKey}` + fallback 链，route 字段已预留 `wire` | wire 分派未接通（agent 现只走 buildAnthropicBody） |
| 方言构造 | `providers/anthropic.ts`（缓存三段布局 + toolDeltas）、`providers/openai.ts` | 无（opencode 逐模型复用既有方言） |
| 鉴权头 | `llmHeaders` 写死 `x-api-key: <cfg.apiKey>`（agent.ts:142） | per-route Bearer + 附加头（`x-opencode-session`、UA） |
| 会话头 id | 无 | 会话级稳定 `x-opencode-session`（生成一次、落 session、回放沿用） |
| 凭证存储 | 无 | host 级数据目录存 auth.json（**不得进 workspace 围栏**） |
| 用量 | `usage.ts` token 级核算 + `engine:llm` StreamEvent | 远端配额拉取与展示 |
| 定时/轮询 | `engine:runtime` setTimeout/sleep | 无（配额轮询用之） |

## 3. 设计

### 3.1 业务模块（business/src/providers/opencode/，纯 JS、无引擎外依赖）

```
console.ts    console 客户端：deviceAuthorize() / devicePoll(signal) / refresh() /
              fetchUserOrgs() / fetchRemoteConfig()；server 可覆盖（企业自建）
catalog.ts    模型目录：listPublicModels(flavor: "zen"|"go") + mapToRoutes(catalog, credential)
              → ModelRoute[]（protocol→wire 映射、不支持协议跳过、quirk 修正表 §4）
auth_store.ts 凭证存取：读 ~/.local/share/opencode/auth.json（经 **engine:granted** 独立能力面）/
              cfg.opencodeAuthContent（env OPENCODE_AUTH_CONTENT）/ cfg.opencodeApiKey（env OPENCODE_API_KEY）；写入同 schema 同权限；
              token 生命周期（expires 前刷新，401 触发立即刷新重试一次）
routes.ts     虚拟模型注册：opencode/<model-id> 与 opencode-go/<model-id> → route
```

约定：凭证与 token 不进任何 event payload / span attribute / 日志；`auth_store` 只暴露 `getCredential(providerId)` 与 `login()/logout()`，DTO 不携带 refresh。

### 3.2 agent.ts 接线

- **wire 分派**：`route.wire` → `anthropic-messages: buildAnthropicBody`（现状，逐位不变）｜`openai-completions: buildOpenAIBody`｜`openai-responses`：首版不启用（Go 上 responses 模型暂以 chat-completions 同根端点验证可行性后再开，避免新方言首版即上生产）。
- **headers**：`llmHeaders(route)` 改造——route 增加 `headers?: string[]`（有序 K: V）与 auth 风格派生：`route.apiKeyHeader === "bearer"` → `Authorization: Bearer …`，缺省维持 `x-api-key`。opencode route 由 catalog 统一附 `Authorization` + `x-opencode-session` + `User-Agent: thinkingjs/<ver>`。
- **会话头**：session 创建时生成 `crypto.randomUUID()`（engine:crypto）存 session meta；resume 回放沿用（保证 prompt-cache 亲和跨恢复稳定）。
- **降级衔接**：403 EntitlementError / allowance 429 归入 `classifyError` 可降级类（resilience.ts），沿 fallback 链切换——与 §20.3 sanctioned 缓存重置语义一致。

### 3.3 凭证存储决策

推荐 **A：复用 opencode 的 auth.json**（`$XDG_DATA_HOME/opencode/auth.json`，schema 见 §1.3）：
- 用户在 opencode CLI /connect 登录过，thinking.js 直接可用（免登录引导）；反向 thinking.js 登录后 opencode 亦可用——生态互通是 opencode 作为「公共 provider 面」的本意。
- 实现（**评审后定型**）：harness 新增**宿主授予文件独立能力面** —— `GrantedFile` + `ExecutionWorld::{SetGrantedFiles, ReadGrantedFile, WriteGrantedFile}`，经**独立 JS 模块 `engine:granted`**（`read(path)` / `write(path, content)`）暴露给业务凭证模块。**`engine:fs` 围栏不放行授予**（模型工具无法借 engine:fs 读 auth.json/token —— 评审 blocking th_RPV46W 的修法）；授予也不是 `ExecOptions::writable_roots`（工具进程不受影响）。rw 写走原子替换 0600；ro 写恒拒；`LocalExecutionWorld` 无授予表时直通（无围栏世界语义，CLI/测试可用）、`SteerExecutionWorld` 恒 fail-closed。schema 校验后按三型联合解析，未知字段保留原样写回（不做有损改写）。
- 环境变量优先序与 opencode 一致：`OPENCODE_AUTH_CONTENT` > auth.json > `OPENCODE_API_KEY`（后两者合并视图）。
- 兜底 **B**：Steer 未授权读用户目录时（沙盒策略收紧），退化为纯 env key 模式并在 UI 明示。

### 3.4 Steer UI 面（消费方见 UI 方案篇）

- **登录卡**（thinking sheet 配置区）：状态机 `未登录 → 设备码展示（user_code + 打开验证页按钮，Qt.openUrlExternally）→ 轮询中 → 已登录（email/orgName 徽标）`；轮询在业务 JS（devicePoll + sleep），UI 只收状态事件。API key 输入框为平行入口（粘贴 → 存 auth.json `type:"api"`）。
- **模型选择**：登录后 `fetchRemoteConfig()` + 未登录 `listPublicModels()` 合并成 picker 数据（分组 `opencode/*`、`opencode-go/*`，标注 free/订阅/价格、context 上限）；选择写 `cfg.virtualModels` 路由表，与 router 持久化机制（router-state custom entry）自然衔接。
- **配额卡**（Go）：轮询 `/v1/usage`（登录后每 60s + 每次 agent_end 触发刷新），三条 meter（5h/weekly/monthly）percent + resetsAt 倒计时；`rate-limited` 状态显式标红并提示可切 fallback。

### 3.5 错误语义

| 上游 | 语义 | 动作 |
|---|---|---|
| 401 | 凭证失效 | refresh 一次后重试；仍 401 → 登录态置 expired，UI 亮登录卡（不自动登出） |
| 403 EntitlementError | 无订阅/额度外模型 | 提示订阅；模型从可用列表降权；可降级类，走 fallback 链 |
| 5xx/429 | 瞬时 | 既有 resilience 重试策略；Go rate-limited 先查 `/v1/usage` 再决定降级 |
| 免费模型 + 无凭证 | `apiKey: "public"` 仍 403 | 该模型 disabled（对齐 opencode 行为） |

## 4. 兼容性 quirk 表（pi catalog 沉淀，首版随 catalog.ts 落数据）

pi 在真实流量中修正过的上游怪癖，映射层必须带，否则请求被网关拒绝：

| 模型 | quirk | 处理 |
|---|---|---|
| claude-sonnet-4 / 4.5 | 目录标 1M context，实际 200K | `limit.context = 200000` |
| claude-opus/sonnet-4.6 | 实为 1M | `contextWindow = 1000000` |
| gpt-5.4 | 272K context / 128K output | 显式覆盖 |
| kimi-k2.6 (zen) | 只收 Anthropic 式 thinking 对象；字符串 thinking / reasoning_effort 均拒 | thinkingFormat = deepseek，禁 effort |
| qwen3.5-plus / qwen3.6-plus (go) | 目录标 anthropic，实际走 `/openai/v1` chat-completions | 协议改写 + `enable_thinking`（qwen 风格） |
| grok-build-0.1 (zen) | 默认推理，拒显式 reasoningEffort | 禁 effort |
| deepseek-v4-flash(-pro)/v4.1-flash、kimi-k2.5/2.6、minimax-m2.7 (部分) | OpenAI 兼容端点拒 long cache retention 参数 | 不发该参数 |
| glm-5.2 / kimi-k2.6 (go) | thinking 档位缺 minimal/low/medium | 档位表裁剪 |
| qwen3.8-flash | thinking block 允许空签名 | 放行 empty signature |

另：协议优先序沿用 pi（`responses > messages > generate-content > chat-completions` 中取第一个 thinking.js 支持的）；`gpt-5.3-codex-spark` 不可经 opencode 用，跳过。quirk 数据以 **catalog.ts 内数据表**承载并注明来源（models API 实测 + pi catalog），上游变动时只改表。

## 5. 交付与验收（已实施）

**实施对照（与上文方案的落地差异）**：
- 业务模块：`src/thinking/business/src/providers/opencode/`（console / auth_store / catalog / login / usage / registry / route_auth）；路由与 wire 扩展（`router.ts` ModelRoute 新字段 auth/credential/sessionHeader/headers/contextWindow；`providers/wire.ts` headersForWire 可选 auth/headers，缺省字节不变）；命令 `login/login_select/login_cancel/get_models/get_usage`，事件 `login/models/opencode_usage/context_usage`；`x-opencode-session = sha256(sessionPath).slice(0,32)`。
- 宿主：ThinkingLink 新 Q_INVOKABLE `requestModelsFor/requestLogin/loginSelect/loginCancel/loginApiKey/requestUsage`；`/login` 在 sendUser/sendWithMode 本地拦截（不进 agent 轮）；会话授予（granted_files）opencode auth/cache rw + pi 四文件 ro；config 键 `opencodeAuthPath`/`opencodeModelsCachePath`/`piAgentDir`/`zuBinaryPath` + env 注入 `opencodeApiKey`（OPENCODE_API_KEY）/`opencodeAuthContent`（OPENCODE_AUTH_CONTENT）。
- 源隔离（评审 th_20ETP0）：`opencode-go` 与 `opencode`（Zen）为 Thinking 源专属 provider；Pi 源跳过它们（`source_owned:thinking`），两源路由键不相交。
- 登录入口（评审 th_QPZSW5）：registry 注册 `opencode-go`（OpenCode Go）与 `opencode`（OpenCode Zen）；device flow 与 `login_api_key`（API key 登录）均可用；env 三档优先级 authContent > auth.json > apiKey。
- quirk 消费（评审 th_J6N18X）：`requestQuirksFor` 在请求构造时生效（kimi-k2.6/grok-build-0.1 抑制 effort；go qwen 加 `enable_thinking`；glm-5.2/kimi-k2.6 档位裁剪；longCacheUnsupported 的 long→short）。
- 其它评审修复：401 强制 refresh 一次重试（th_SFMBRF）；压缩阈值用 per-route contextWindow（th_ZE9J2S）；单 flavor 失败保另一 flavor 缓存（th_T3VJDW）；登录后 emit models 事件（th_B8VF2G）；items 带 providerName（th_ARQBNG）；close abort/等全部在途作业（th_2JRX65）；LoginCard URL https+host 白名单校验（th_D1JVWW）。
- Pi 源：模型清单改 `zu models --json`（业务 `engine:process.exec`）；路由材料从 granted ro 直读 models.json + models-store.json + auth.json + settings.json（`buildPiCatalog`；oauth → auth:"bearer"）；旧 `injectPiConfig`/`ReadPiModels`/`requestModels`/`modelsReady` 已退役。
- UI：见《交互可行性调研》实施对照。
- 登录卡为**会话内活态卡**（`login` 事件驱动，TranscriptStore 单行 upsert），**不落 JSONL 回放**（MVP 取舍；已登录事实由 `/login` 表单的 authed 徽标与模型清单 hasKey 体现）。
- 凭证刷新：oauth 近过期（<5min）时在每轮请求前 ensureFresh 并 read-modify-write 写回（保未知字段/其它 provider 键）；失败 best-effort 沿用旧 token，由 401 如实暴露。
- 未接：Gemini generate-content / SystemOne 分类器 / embeddings 等非 agent 文本面；Zen 余额展示；Teams 多组织切换。

原验收要点（仍适用）：
- 业务侧：`bun run build && bun run typecheck` 绿；单测覆盖 device flow 轮询状态机、catalog 映射与 quirk 表、auth_store 读写与刷新、mock 端到端。
- 目视验收：/Users/chenzhongrun/projects/dspo/Steer.app 构建运行后 → thinking sheet → 输入 `/login` 出登录卡（设备码 + 打开浏览器）→ 授权后登录成功徽标；模型 picker 顶部 `Thinking | Pi` 分段切换；选 `opencode-go/*` 后 Composer 底部上下文钮气泡显示上下文 + Go 三限额 meter。

## 6. 合规与出处

- 事实来源：opencode.ai 官方文档（console/go、zen）与 anomalyco/opencode 公开源码（协议端点、device flow、凭证 schema、请求头契约）；quirk 表参考 pi（MIT）catalog 公开数据。
- **Clean room 纪律**：本方案只吸收协议事实与行为语义；thinking.js 侧实现全部为本仓原创，不搬运 opencode/pi 源码。auth.json 互通是对公开文档化文件格式的兼容，非代码吸纳。
- UA 自报家门（`thinkingjs/<version>`）与 `x-opencode-session` 为 Go 服务条款的客户端义务，落地即合规。
