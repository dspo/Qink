/**
 * MCP 扩展（二期 #1）：pi 约定的 mcp.json（用户级 + 项目级，项目级需信任），
 * pi-mcp 客户端，durable 扩展机制的 deferred 工具发布。
 *
 * 契约（harness.ts 注册缝依赖，勿改签名）：
 *   - 配置：<agentDir>/mcp.json（用户级）+ <cwd>/.pi/mcp.json（项目级，仅在
 *     projectTrust === "trusted" 时读；装载与校验见 src/mcp/config.ts）。
 *   - 每个 MCP 服务器一个 codemode 命名空间（工具名 `mcp__<server>__<tool>`）：
 *     codemode/deferred exposure 标 deferred: true，模型经 tool_search 按需加载，
 *     codemode 脚本可直接调用；direct exposure 像内置工具一样声明给模型；
 *     hidden 不发布。连接建立后经 registry.install 同名扩展就地替换发布工具
 *     （见 src/mcp/manager.ts）。
 *   - 连接按会话 cwd 惰性建立（mcp_servers section 每次请求渲染时触发，
 *     并发去重）；close() 收尾全部连接。
 *   - MCP 整体关闭（disabled === true）时返回空扩展（无工具无 section）；
 *     report 缺省 console.error 带前缀 [mcp]。
 */
import { defineExtension, section, type Extension, type Registry } from "@earendil-works/pi-durable";
import { McpManager, type McpServerView } from "../mcp/manager";

export interface McpExtensionOptions {
  /** pi 配置目录（用户级 mcp.json 所在）。 */
  readonly agentDir: string;
  /** 运行时注册表（服务器连上后发布工具）。 */
  readonly registry: Registry;
  /** 非致命汇报（连接失败、配置错误）。 */
  readonly report?: (message: string) => void;
  /** 关闭 MCP（测试/自检避免连真实服务器）。 */
  readonly disabled?: boolean;
}

export interface McpExtension {
  readonly extension: Extension;
  close(): Promise<void>;
}

/** 首次渲染的连接宽限：给首批连接一个机会让工具进本次请求，但不无限等。 */
const CONNECT_GRACE_MS = 3_000;

const SECTION_HEADER =
  "MCP servers available in this session. Their tools are named `mcp__<server>__<tool>`: `codemode` " +
  "tools stay deferred until loaded with tool_search (codemode scripts can also call them directly as " +
  'tools["mcp__<server>__<tool>"]), and `direct` tools are declared to you like built-in tools.';

/** 缺省汇报：console.error 带 [mcp] 前缀。 */
function defaultReport(message: string): void {
  console.error(`[mcp] ${message}`);
}

/** 服务器状态行（模型可读文本统一英文）。 */
function renderServerLine(view: McpServerView): string {
  const withDescription = (body: string): string =>
    `- ${view.name} (${body}${view.description !== undefined ? `: ${view.description}` : ""})`;
  switch (view.state) {
    case "connected": {
      const count = view.toolCount ?? 0;
      const plural = count === 1 ? "tool" : "tools";
      return withDescription(`connected, ${count} ${plural}`);
    }
    case "connecting":
      return withDescription("connecting…; tools for it appear in a later request");
    case "failed":
      return `- ${view.name} (failed: ${view.reason ?? "unknown error"})`;
    case "disabled":
      return withDescription("disabled");
  }
}

export function createMcpExtension(options: McpExtensionOptions): McpExtension {
  if (options.disabled === true) {
    return { extension: defineExtension({ name: "mcp" }), close: async () => undefined };
  }
  const report = options.report ?? defaultReport;
  const manager = new McpManager({
    agentDir: options.agentDir,
    registry: options.registry,
    report,
    sections: [
      section("mcp_servers", async (input, _context) => {
        const cwd = input.env?.cwd;
        if (cwd === undefined) return undefined;
        // 惰性连接（并发去重）+ 短宽限：首批工具尽量赶上本次请求，未连上的
        // 下一轮请求可见；manager 每次状态变化会就地替换同名扩展
        await Promise.race([manager.ensure(cwd), new Promise<void>((resolve) => setTimeout(resolve, CONNECT_GRACE_MS))]);
        const views = manager.viewFor(cwd);
        if (views.length === 0) return undefined;
        return [SECTION_HEADER, ...views.map(renderServerLine)].join("\n");
      }),
    ],
  });
  return {
    extension: manager.currentExtension(),
    close: () => manager.close(),
  };
}
