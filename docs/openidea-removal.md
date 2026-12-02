# OpenIDEA 集成移除决策记录

状态：**已全量移除**（feat/pr_remove_openidea）。本文归档决策依据与实测知识，
代码不留，知识留下。上游：https://github.com/l0ng-ai/openidea（Apache-2.0），
最后验证 tag：v0.1.55（远程开发协议 v4）。

## 1. 决策链

1. **窗口形态移除**：P0 以「独立顶层窗口承载上游 React workbench + sidecar 薄中继」
   集成。多轮迭代后确认：这是在 Steer 里塞进第二个完整 IDE，与 Steer 自身的
   sheet/画布/窗口体系重复。最贵的胶水（macOS Overlay chrome、合成拖拽会话、
   原生菜单栏合成、僵尸窗回收、locale 对齐、伪 save 静默、815 行 internals shim）
   全部只为整窗形态服务，没有一行服务于「看代码」本身。
2. **人看的代码界面改自建**：workspace sheet（新 kind）走纯原生后端
   （Qt fs + QFileSystemWatcher + git CLI）+ 客户端 CM6/shiki 前端。
   参照系  的文件浏览器后端实测就是 `node:fs/promises` 薄封装——
   薄原生层足以覆盖浏览/预览/编辑/高亮。IDEA 式 Git 视图以 clean-room 方式
   重新实现（交互模型参考，代码原创），不 vendor 上游 `src/features/vcs`
   （1.8 MB、深度耦合其 workbench）。
3. **sidecar 对 GUI 无显著优势**：免项目档实测（见 §3），sidecar 的增量
   （gitignore 感知列目录、编码探测、压缩包浏览）可数天内原生复刻或降级；
   代价是 156 MB release 二进制 + Rust 工具链进构建关键路径 + 上游 tag 漂移门禁。
   为 ~15 条 fs 命令背这个账不成立。
4. **MCP 线不内置**：上游确有产品级无头 MCP（见 §4），对 coding agent 有真实
   价值（LSP 语义导航、免构建诊断、索引搜索、安全重构）。但内置门槛是
   「价值大到必须随应用交付」——未到。pi 本身支持 MCP，用户想要 IDE 级工具，
   在自己环境装 OpenIDEA（或 Serena 等）并给 pi 加一个 MCP server 条目即可，
   Steer 零代码、零体积、零维护。配方见 §5。

## 2. 移除清单

- QML：`Steer/OpenIdea{Profile,Window,Windows}.qml`；Main/ShellStore/Sidebar 的入口与引用。
- C++：`src/backend/openidea/`（OpenIdeaLink、OpenIdeaBridge、link_test）。
- 前端胶水：`openidea/glue/`（steerBridge.ts internals shim、preamble、vite overlay、
  ambient 声明、独立 tsc 门禁）。
- 构建/打包：`script/{fetch,build}-openidea.sh`、CMake dist 嵌入与 sidecar 路径注入、
  `bundle-mac` 的 sidecar fetch/build/cp/签名、Makefile openidea-* 与 link-test 目标。
- 门禁/回归：`script/openidea-{smoke,conformance,surface}.mjs`、
  `script/stub-openidea-server.mjs`、`docs/openidea-compat-surface.md`（916 行生成矩阵）、
  CI 的 link_test 与 OpenIDEA 兼容面步骤。
- 文档：README 集成节、docs/README 索引行、pi-harness-decisions §4（改写为移除决策）。

## 2.1 本机残留清理（跑过该集成的机器）

代码不留，盘上的状态要自己清。以下均为集成/上游写入的外部状态，移除后无人读取：

| 路径 | 来源 | 性质 |
|---|---|---|
| `~/Library/Application Support/Steer/QtWebEngine/openidea` | 已删的 `OpenIdeaProfile`（唯一设 `storageName` 的持久 profile） | 持久 localStorage/History/Favicons，含最近项目路径 |
| `~/.steer/openidea` | `OpenIdeaLink` 注入的 `OPENIDEA_SERVER_HOME` | 上游配置/索引/LSP 状态 + `.steer-aligned` 首启标记 |
| 各被打开项目根的 `.openidea/` | 上游 workbench 写在项目根（非用户目录） | `changelists.json` + `shelf/`；其自带 .gitignore 盖不住自身，成 `git status` 噪声 |
| `build/openidea-src` | `fetch-openidea.sh` 的 tag 检出 + `.cargo-out` | 可达数 GB；`make clean`（`rm -rf build`）一并回收 |

```sh
rm -rf ~/Library/Application\ Support/Steer/QtWebEngine/openidea ~/.steer/openidea
rm -rf ./.openidea          # 在项目根执行；多个项目各自清
make clean                  # 回收 build/openidea-src 与 conformance scratch
```

刻意不在产品代码里做一次性自动删除：这些落在用户目录与用户项目里，静默 `rm` 的
爆炸半径不由我们承担。清理归清理文档，不写进产品路径。

## 3. 实测知识归档（pin v0.1.55，源码级核对）

### 3.1 命令门控（决定「免项目能做什么」）

- 全部 `fs_*` 命令标注 `#[command(trust = always)]`——`ide-command` 宏语义：
  `always` 含 Restricted Mode，**免信任弹窗、免项目**。
- 软门控（`host.project(window).ok()`，无项目回落裸 VFS）：
  `fs_read_dir`（gitignore 判定在 VFS 层 `GitignoreStack::cached`，不依赖项目；
  zip/jar 等压缩包直接当目录展开 `read_archive_dir`）、
  `fs_read_text`（BOM/UTF-16/编码探测在 `encoding::load_text`）、
  `fs_create_file{,_bytes}`、`fs_rename`、`fs_copy`、`fs_delete`（系统回收站）、
  `fs_set_writable`。
- 无状态：`fs_probe`（`{size, binary, tooLarge}`）、`fs_read_range`（base64 字节段）、
  `fs_read_image`（base64）。
- 硬门控（`host.project(window)?`）：`doc_*` 全族、`syntax_*`（DocId 绑定）、
  `search_start`、`vcs_status`、`lsp_*`（另加 `require_trust`）。
- `Host::open_light`（LightEdit：文档+高亮+保存+Local History+目录 watcher，
  无索引/LSP/仓库）**未注册进 ide-host RPC**——唯一调用点在
  `src-tauri/src/commands/app.rs`，仅桌面 adapter 可达。
- `FsChanged` 事件由项目 watcher 产生；免项目无文件变更推送。
- `open_project` 同 window 同 root 复用热索引/热 LSP/未保存文档
  （`project.rs`：`current.root == root && !current.light` 早返回）；
  不同 window 开同 root 会各自索引——多窗共享必须复用 window label。

### 3.2 transport 坑（重新引入任何 stdio sidecar 时仍适用）

- Content-Length 帧 JSON-RPC 2.0；`initialize` 握手带协议版本（v0.1.55 = 4），
  版本不匹配应关停且本次运行不自动重启。
- Qt 6 `qwebchannel.js` **带返回值的 Q_INVOKABLE 返回 Promise**——原生调用一律
  await；QVariantMap 返回值改 JSON 字符串更稳。
- macOS 无父窗模态对话框 = 不可见面板 + 模态循环吞事件 = 整应用假死；
  对话框一律非模态异步（`open()` + `finished` 信号结算）。
- QML 动态 Window 的 `close()` 只隐藏不销毁：`Component.onDestruction` 不跑，
  须 `root.destroy()`，否则隐藏僵尸窗被去重命中「关了再开打不开」。
- `settings_set` 的 value 是 **JSON 编码值**：string 用 `JSON.stringify("…")`，
  bool 用 `JSON.stringify(true)`；裸字符串报 invalidInput。
- offscreen QPA 不读 `-AppleLocale`（仅 cocoa 生效）：系统 locale 测试须设
  LANG/LC_ALL 环境变量。
- zustand `setState` 传对象字面量即使同值也换新 state 并通知订阅者：
  subscribe 里无条件 setState 会无限递归——先比较再 set。
- 上游 CI 用 pnpm 11（`allowBuilds` 语法）；Vite 8/rolldown 不处理
  transformIndexHtml 注入的脚本，前置代码须走模块图 transform 钩子。
- cargo 输出目录**不要叫 target**：本机清理进程按目录名误删 target/node_modules。

### 3.3 Git 后端事实（clean-room Git 视图的依据）

- `ide-vcs` 自述「gitoxide for fast reads, git CLI for writes」——权威数据源
  就是 git 本身，gix 只是读侧性能优化。git CLI（`status --porcelain=v2 -z`、
  `log`、`diff`、`blame --porcelain`）功能零缺失。
- IDEA Git UX 的可复刻映射：changelists = 应用层分组 + `git apply --cached`；
  hunk 级部分提交 = 选中 hunk 生成 patch → `git apply --cached`；
  冲突合并 = `checkout --conflict=diff3` + 三路视图；
  shelve = 应用层 patch 存储。

## 4. MCP 调研结论（上游现成能力，供用户自配）

- `openidea-server --stdio` 启动即带 MCP 服务（`start_mcp`）；
  `--mcp-stdio [--project <path>]` 是标准 MCP stdio 桥，经 discovery 文件
  （`<app-data>/mcp/server.json`，仅用户可读，含地址+token）relay 到运行中实例。
- **Background projects**（`mcp/background.rs`）：无窗口服务项目——首次工具调用
  自动按 `mcp:<root>` 开项目，空闲自动卸载（`mcpServer.backgroundIdleMinutes`），
  上限 1–32（`backgroundProjectLimit`）。
- 36 个工具，高价值组：`get_symbol_info` / `find_references` / `get_call_hierarchy` /
  `search_symbol`（LSP 语义导航）；`get_file_problems` / `get_project_problems` /
  `check_files`（免构建诊断）；`search_text` / `search_regex` / `search_file`
  （索引搜索）；`apply_patch` / `rename_refactoring` / `reformat_file` /
  `optimize_imports`（安全编辑）。另有 run/build/http 工具（危险，trust 门控）。
- 信任模型：`allowed = trusted || tool.read_only`——只读免信任，写工具要 trust。
- 未验证项（若将来内置需先 spike）：冷启动索引延迟、无头模式 LSP 服务器安装、
  trust 决策 UI 映射、pi 侧工具 allowlist、156 MB 体积策略。

## 5. 用户自配 IDE MCP 配方（零 Steer 代码）

前提：用户自行安装 OpenIDEA（独立应用，Apache-2.0）。

1. OpenIDEA 设置里启用 **Agents › IDE MCP Server**（`mcpServer.enabled`），
   打开目标项目（或依赖 background projects 自动开）。
2. 把 MCP server 条目写进 pi 的 `mcp.json`——用户级 `~/.pi/agent/mcp.json`，
   或项目级 `.agents/mcp.json`（键名形状 `{"mcpServers": {...}}`）：

   ```json
   {
     "mcpServers": {
       "openidea": {
         "command": "/Applications/OpenIDEA.app/Contents/MacOS/openidea",
         "args": ["--mcp-stdio", "--project", "/path/to/repo"]
       }
     }
   }
   ```

   （可执行文件路径按平台调整；`--project` 缺省为 cwd。）
3. pi 原生支持 MCP：官方 `mcp` 内置扩展（`@earendil-works/pi-coding-agent` 的
   `createMcpExtension()`，`pi-harness/src/official.ts`）自行发现 `mcp.json` 并按
   项目信任门控加载（`pi-harness/src/runtime.ts`），Steer 侧无需任何接线。

替代方案：Serena 等 LSP MCP server（按语言配置，更轻），或 JetBrains MCP
插件（需 JetBrains IDE）。选型归用户，Steer 不背书不内置。

## 6. 将来若重新引入

- 代码在 git 历史（feat/pr_remove_openidea 之前的 main），图纸在本文 §3。
- 纪律不变：不 fork 不 vendor 上游源码；按 tag fetch；胶水只做 transport 层。
- 前端端口方法名对齐上游命令名，保证「换 provider」是 contained PR。
- 先 spike 实测（冷启动、trust 流、工具过滤），再谈产品化。