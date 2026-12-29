/**
 * MCP 测试服务器（进程内 + 自 spawn 子进程两种形态），只被 mcp 的测试使用：
 *   - stdio 子进程形态：`bun src/mcp/test-server.ts --serve-child`——父进程
 *     （测试 / manager）经 StdioClientTransport 以 command=process.execPath、
 *     args=[本文件, --serve-child] 拉起（与 spike 同款自 spawn；bun test 下
 *     不能用 process.argv[1]，它指向测试文件，所以这里用显式路径）。
 *   - http 形态：startHttpMcpServer() 在测试进程内 Bun.serve 上挂
 *     Streamable HTTP（stateless），并强制校验期望的自定义 headers（不符 401），
 *     用来验证配置的 headers 确实随请求发出。
 */

import { writeFileSync } from "node:fs";
import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

/** 子进程形态的命令行标记。 */
export const SERVE_CHILD_FLAG = "--serve-child";

/** 测试服务器暴露的工具（echo / env_probe / big / boom），名字经扩展发布后带 mcp__ 前缀。 */
function makeTestServer(): McpServer {
  const server = new McpServer({ name: "steer-mcp-test", version: "0.1.0" });
  server.registerTool(
    "echo",
    { description: "echo back the uppercased input", inputSchema: z.object({ text: z.string() }) },
    async ({ text }: { text: string }) => ({
      content: [{ type: "text", text: `ECHO:${text.toUpperCase()}` }],
    }),
  );
  server.registerTool(
    "env_probe",
    { description: "report two test env vars", inputSchema: z.object({}) },
    async () => ({
      content: [{
        type: "text",
        text: `EXTRA=${process.env.MCP_TEST_EXTRA ?? ""} INHERIT=${process.env.MCP_TEST_INHERIT ?? ""}`,
      }],
    }),
  );
  server.registerTool(
    "big",
    { description: "return a large text output (over the 20 KiB model-facing limit)", inputSchema: z.object({}) },
    async () => ({
      content: [{ type: "text", text: `HEAD:${"x".repeat(30 * 1024)}:TAIL` }],
    }),
  );
  server.registerTool(
    "boom",
    { description: "return an MCP error result without content", inputSchema: z.object({}) },
    async () => ({ content: [], isError: true }),
  );
  return server;
}

/**
 * 子进程形态：stdio 上起服务器，随父进程关闭 stdin 退出（外加看门狗兜底）。
 * 测试钩子（环境变量）：MCP_TEST_PID_FILE 写入本进程 pid；MCP_TEST_LIST_DELAY_MS
 * 把 tools/list 请求扣住这么久再答（复现 close 落在 listTools 在途的竞态），
 * 请求到达时 touch MCP_TEST_LIST_TOUCH——测试端据此确定性地进入 await 窗口。
 */
if (process.argv.includes(SERVE_CHILD_FLAG)) {
  const server = makeTestServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  if (process.env.MCP_TEST_PID_FILE !== undefined) {
    writeFileSync(process.env.MCP_TEST_PID_FILE, String(process.pid));
  }
  const listDelayMs = Number(process.env.MCP_TEST_LIST_DELAY_MS ?? "0");
  if (listDelayMs > 0) {
    const onMessage = transport.onmessage;
    transport.onmessage = async (message) => {
      if ("method" in message && message.method === "tools/list") {
        if (process.env.MCP_TEST_LIST_TOUCH !== undefined) {
          writeFileSync(process.env.MCP_TEST_LIST_TOUCH, "");
        }
        await new Promise((resolve) => setTimeout(resolve, listDelayMs));
      }
      await onMessage?.(message);
    };
  }
  setTimeout(() => process.exit(0), 120_000); // 看门狗：父进程异常不收尾时子进程自灭
}

export interface HttpTestServer {
  /** 服务器地址（127.0.0.1 随机端口）。 */
  readonly url: string;
  /** 收到的最后一批请求头（断言自定义头真实到达用）。 */
  lastHeaders(): Record<string, string>;
  close(): Promise<void>;
}

/** 进程内 Streamable HTTP 测试服务器：每个请求校验期望头，不匹配 401。 */
export async function startHttpMcpServer(expectedHeaders: Record<string, string>): Promise<HttpTestServer> {
  let last: Record<string, string> = {};
  const bun = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      last = Object.fromEntries(request.headers.entries());
      for (const [key, value] of Object.entries(expectedHeaders)) {
        if (request.headers.get(key) !== value) return new Response("header mismatch", { status: 401 });
      }
      // stateless：每请求一套 transport/server 实例（SDK 推荐的无会话形态）
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      const server = makeTestServer();
      await server.connect(transport);
      return transport.handleRequest(request);
    },
  });
  return {
    url: `http://127.0.0.1:${bun.port}/mcp`,
    lastHeaders: () => last,
    close: async () => {
      await bun.stop(true);
    },
  };
}
