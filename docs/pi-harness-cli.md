# zu CLI 契约

`zu`（pi-harness 二进制，纪念祖冲之；沿仓库既有 `_zu` 命名空间）在协议
sidecar 之上长出的 CLI 门户。本文写它的对外契约：子命令、退出码、注入词
汇、机器可消费面。实现见 `pi-harness/src/launcher/`，分发表在
`launcher/dispatch.ts`；PTY 能力层是独立包 `pty/`（@steer/pty），launcher
只依赖其导出面。

## 入口与分发

| 调用 | 行为 |
|---|---|
| `zu`（无参数） | 等同 `zu run`；stdin 是 TTY 时先打一行 stderr 提示。宿主拉起路径零改动 |
| `zu run` | 协议 sidecar（pi-harness-protocol.md §5 的行协议）；多余参数 exit 2 |
| `zu launch` | 启动 claude / codex / copilot，注入凭据与模型配置（见下） |
| `zu models` | `--agent <a>`、`--json`：协议过滤后的 provider×model 清单 + 凭据徽标 |
| `zu send` | 向运行中的 `launch --pty` 会话注入文本（见下） |
| `zu dispatch` | headless 一次性派遣 Pi agent/subagent（见下） |
| `zu help` / `--version` | usage / `zu <版本> (pi-coding-agent <pin>)` |

未知子命令 exit 2，附合法清单与编辑距离最近项（≤2）的「是不是想要 …?」
建议。版本是构建期注入（scripts/build.mjs，与 script/bundle 同用 git-tag
单一事实源）；dev 直跑回落 `dev`。

## zu launch

```
zu launch [--agent claude|codex|copilot] [--provider <p>] [--model <id>]
          [--cwd <dir>] [--pty] [--socket/-S <path>] [-- <agent> [args…]]
```

- `--` 之后全是被启 agent 的 argv；首元素必须是 agent 名（或与 `--agent`
  一致），其余原样透传。
- 选择三态：`--provider`+`--model` 全显式 = 直通（agent 仍须显式）；真
  双端 TTY 且未全显式 = pi-tui 三级菜单（Agents → Providers → Models，
  顶部面包屑：已完成段显示所选值、当前步加粗、未到步置灰；Esc 静默取消
  exit 0）；非 TTY 沿 settings.json 的
  `defaultProvider`/`defaultModel` 兜底，缺省不可用 → 结构化错误 exit 2。
  引导里显式旗标跳对应步并校验（`-- claude` 只跳 agent 步，仍出
  provider/model 两步；`--provider` 不在可注入清单或 `--model` 不在选中
  provider 下 → 结构化错误 exit 2）；settings 缺省只作预选，不再静默直通。
- 模型来源：models.json（`$ENV`/`!command` 插值同 Pi 语义）；**models 为
  空的 provider 从 Pi 内置目录富化**（如 `github-copilot` 的
  anthropic-messages 模型，自带端点与请求头）；**凭据仓库里有而
  models.json 缺席的 provider 也合成补入**（内置/动态目录型，如经 pi
  登录的 `opencode-go`——目录动态刷新在 models-store.json，models.json
  没有键），无目录模型的凭据条目不合成。
- 凭据：auth.json（api_key / oauth）优先，models.json 静态 key 兜底；
  OAuth 距过期不足 5 分钟先借 SDK 刷新（锁内刷新并回写 auth.json）。
- 资格按 wire 协议过滤：claude ← anthropic-messages；codex ←
  openai-responses / openai-completions；copilot ← 三协议通吃。引导
  picker 的模型步展示 provider 全部模型（与 pi `/model` 清单对齐），协议
  不匹配的置灰禁用并标注实际 api；三级菜单均支持输入即滤（value 前缀、
  不区分大小写，Backspace 回删），与 pi `/model` 体验一致。
- 失败一律 stderr 一行 JSON `{type:"error",code,message}` + exit 2。

注入词汇（凭据不进配置文件/日志）：

| agent | 词汇 |
|---|---|
| claude | `ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY`（或目录形态 OAuth 走 `ANTHROPIC_AUTH_TOKEN`，仅 github-copilot）/ `ANTHROPIC_MODEL` / `ANTHROPIC_CUSTOM_HEADERS` / `CLAUDE_CODE_MAX_CONTEXT_TOKENS` + `--model`；启动前先清 ANTHROPIC_* 四键防继承污染 |
| codex | 假 `CODEX_HOME`（真实 `~/.codex` 除 config.toml 外 symlink）：注入 config 合并保留用户设置（被接管的段与键让位）；`model_providers.<key>{name,base_url,env_key,wire_api}`、`trust_level` 落 `[projects."<cwd>"]`；key 经 `env_key` 命名的 `ZU_*_API_KEY` 注入 |
| copilot | `COPILOT_PROVIDER_BASE_URL/MODEL/TYPE/WIRE_API/MAX_PROMPT_TOKENS` + `COPILOT_PROVIDER_API_KEY`（静态）或 `COPILOT_PROVIDER_BEARER_TOKEN`（OAuth） |

spawn 两态：直连（stdio inherit、SIGINT/SIGTERM 转发、退出码透传、信号死
128+sig）；`--pty` 走 PTY 中继（Bun FFI + C shim，零 native 依赖）：raw
态与恢复矩阵、winsize 轮询权威、水位反压（死读端零丢包；信号转发后的逃生窗口除外——窗口内不设反压，输出超过 8 MiB 硬上限时丢最旧）、退出码同上。

## zu send

```
zu send [--session <id|latest|<agent>>] [--clear-buffer] <text…>
```

`--pty` 会话在 `<状态根>/sessions/<agent>-<id>.sock`（0600）bind 注入口；
客户端一行 JSON `{text, clearBuffer}`，`clearBuffer` 先送 Ctrl+U(0x15) 清
输入区再注入 `text + "\r"`；回执 `{"ok":true}`。目标三态：id 精确 /
latest（mtime 最新）/ agent 前缀最新；`.sock` 结尾的显式路径直连。

## zu dispatch（机器契约）

```
zu dispatch [--cwd dir] [--subagent <name>] [--model provider/model]
            [--max-turns n] [--json] [--continue <sessionId>] ["<prompt>"]
```

headless 一次性派遣：无主会话（去 captain 化）——没有交付/名册/队列，
结果直出 stdout；会话落盘共享 sessions 目录（Steer 可见可续聊）。

- **stdout 只放协议**：`--json` 沿 Pi `--mode json` 事件词汇一行一帧，
  末帧 `{"type":"done","sessionId":…,"exitReason":…}`（sessionId 是 GUI
  续聊钩子）；无 `--json` 输出最终 assistant 文本。
- **stderr 只放日志与结构化错误行**；**永不交互**（prompt 缺省读 stdin，
  两者都空 exit 2）。
- `--subagent`：agent 定义（frontmatter tools/max_turns/model/thinking）
  直接以子代理规格跑；定义发现同 subagents.ts（项目层过信任门）。
- `--continue <sessionId>`：续聊；本轮判据只看 prompt 后增量。
- exit：完成 0 / 失败 1 / 顶 max_turns 3 / 用法错误 2。

## 已知边界

- OAuth 型凭据仅 copilot 与 github-copilot→claude 目录形态可注；其余组合
  结构化报 `oauth-not-injectable`。
- PTY 的 Linux 分支编译级就绪、运行未验机；Windows 待 ConPTY 另立 issue。
