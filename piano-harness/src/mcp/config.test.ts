/**
 * mcp.json 装载测试（pi schema 对齐）：enabled 保留、exposure 四值与别名、
 * toolExposure 精确/模式、timeout 秒、覆盖条目合并、-/_ 冲突、项目级 auth
 * 拒绝、oauth 跳过、信任门控、坏文件报告不抛。
 * 配置值（headers/env）模板解析在连接时做（config-value.ts / manager），这里不测。
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { getMcpToolExposure, loadMcpConfig, projectMcpConfigPath, userMcpConfigPath } from "./config";

const dirs: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify(value), "utf8");
}

/** 把项目路径写进 <agentDir>/trust.json 设为受信任（pi 约定；键是 realpath）。 */
async function trustProject(agentDir: string, projectDir: string): Promise<void> {
  await writeJson(join(agentDir, "trust.json"), { [realpathSync.native(projectDir)]: true });
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("loadMcpConfig：形状与合并", () => {
  test("用户级 + 项目级合并：同名项目级覆盖用户级，位次保持用户级首现位；timeout 单位是秒", async () => {
    const agentDir = await tempDir("mcp-cfg-agent-");
    const cwd = await tempDir("mcp-cwd-");
    await trustProject(agentDir, cwd);
    await writeJson(userMcpConfigPath(agentDir), {
      mcpServers: {
        alpha: { command: "user-alpha", args: ["--u"], env: { A: "1" } },
        beta: { url: "https://beta.example/mcp", headers: { Authorization: "Bearer u" } },
      },
    });
    await writeJson(projectMcpConfigPath(cwd), {
      mcpServers: {
        alpha: { command: "proj-alpha", cwd: "/tmp" },
        gamma: { url: "https://gamma.example/mcp", type: "http", timeout: 5 },
      },
    });
    const result = loadMcpConfig(agentDir, cwd);
    expect(result.reports).toEqual([]);
    expect(result.servers.map((entry) => entry.name)).toEqual(["alpha", "beta", "gamma"]); // 位次：用户级首现 + 项目级新增殿后
    const alpha = result.servers[0]!;
    expect(alpha.scope).toBe("project"); // 同名项目级覆盖
    expect(alpha.config).toEqual({ command: "proj-alpha", cwd: "/tmp" }); // 整体替换
    expect(alpha.enabled).toBe(true);
    expect(alpha.exposure).toBe("codemode"); // 缺省 exposure
    expect(result.servers[1]!.config).toEqual({
      url: "https://beta.example/mcp",
      headers: { Authorization: "Bearer u" },
    });
    const gamma = result.servers[2]!;
    expect(gamma.config).toEqual({ url: "https://gamma.example/mcp", type: "http", timeout: 5 });
    expect(gamma.config.timeout).toBe(5); // 秒原样保留（连接时换算毫秒）
  });

  test("enabled: false 的条目保留（enabled=false），不算错误", async () => {
    const agentDir = await tempDir("mcp-cfg-en-");
    const cwd = await tempDir("mcp-cwd-en-");
    await writeJson(userMcpConfigPath(agentDir), {
      mcpServers: {
        off: { command: "off", enabled: false, description: "暂时关闭" },
        on: { command: "on" },
      },
    });
    const result = loadMcpConfig(agentDir, cwd);
    expect(result.reports).toEqual([]);
    expect(result.servers.map((entry) => [entry.name, entry.enabled])).toEqual([["off", false], ["on", true]]);
  });

  test("两处都没有 mcp.json：空结果、无 report", () => {
    const result = loadMcpConfig("/nonexistent/agent", "/nonexistent/cwd");
    expect(result.servers).toEqual([]);
    expect(result.reports).toEqual([]);
  });
});

describe("loadMcpConfig：exposure", () => {
  test("exposure 四值生效；别名 codemode-deferred 解析为 codemode；非法值报错跳过", async () => {
    const agentDir = await tempDir("mcp-cfg-exp-");
    const cwd = await tempDir("mcp-cwd-exp-");
    await writeJson(userMcpConfigPath(agentDir), {
      mcpServers: {
        direct: { command: "d", exposure: "direct" },
        deferred: { command: "f", exposure: "deferred" },
        hidden: { command: "h", exposure: "hidden" },
        alias: { command: "a", exposure: "codemode-deferred" },
        bad: { command: "b", exposure: "broadcast" },
      },
    });
    const result = loadMcpConfig(agentDir, cwd);
    const byName = new Map(result.servers.map((entry) => [entry.name, entry]));
    expect(byName.get("direct")?.exposure).toBe("direct");
    expect(byName.get("deferred")?.exposure).toBe("deferred");
    expect(byName.get("hidden")?.exposure).toBe("hidden");
    expect(byName.get("alias")?.exposure).toBe("codemode"); // 别名
    expect(byName.has("bad")).toBe(false);
    expect(result.reports.join("\n")).toContain("bad");
    expect(result.reports.join("\n")).toContain("exposure");
  });

  test("getMcpToolExposure：精确名优先，其次首个含 * 的模式命中，否则服务器 exposure", async () => {
    const agentDir = await tempDir("mcp-cfg-te-");
    const cwd = await tempDir("mcp-cwd-te-");
    await writeJson(userMcpConfigPath(agentDir), {
      mcpServers: {
        srv: {
          command: "srv",
          exposure: "codemode",
          toolExposure: {
            "admin_*": "hidden",
            "read_*": "direct",
            special_tool: "deferred",
          },
        },
      },
    });
    const entry = loadMcpConfig(agentDir, cwd).servers[0]!;
    expect(getMcpToolExposure(entry, "special_tool")).toBe("deferred"); // 精确名优先于模式
    expect(getMcpToolExposure(entry, "admin_delete")).toBe("hidden");
    expect(getMcpToolExposure(entry, "read_file")).toBe("direct");
    expect(getMcpToolExposure(entry, "other")).toBe("codemode"); // 服务器缺省
  });

  test("toolExposure 非法值 / 非映射报错跳过", async () => {
    const agentDir = await tempDir("mcp-cfg-teb-");
    const cwd = await tempDir("mcp-cwd-teb-");
    await writeJson(userMcpConfigPath(agentDir), {
      mcpServers: {
        badvalue: { command: "a", toolExposure: { t: "sometimes" } },
        badshape: { command: "b", toolExposure: "all" },
      },
    });
    const result = loadMcpConfig(agentDir, cwd);
    expect(result.servers).toEqual([]);
    expect(result.reports.length).toBe(2);
    expect(result.reports.join("\n")).toContain("badvalue");
    expect(result.reports.join("\n")).toContain("badshape");
  });
});

describe("loadMcpConfig：覆盖条目", () => {
  test("项目级覆盖条目只改 enabled/exposure/toolExposure，其余字段保留", async () => {
    const agentDir = await tempDir("mcp-cfg-ovr-");
    const cwd = await tempDir("mcp-cwd-ovr-");
    await trustProject(agentDir, cwd);
    await writeJson(userMcpConfigPath(agentDir), {
      mcpServers: {
        internal: { url: "https://internal.example/mcp", headers: { Authorization: "Bearer cred" }, exposure: "direct" },
      },
    });
    await writeJson(projectMcpConfigPath(cwd), {
      mcpServers: {
        internal: { enabled: false, exposure: "codemode", toolExposure: { "*_secret": "hidden" } },
      },
    });
    const result = loadMcpConfig(agentDir, cwd);
    expect(result.reports).toEqual([]);
    const entry = result.servers[0]!;
    expect(entry.name).toBe("internal");
    expect(entry.enabled).toBe(false); // 覆盖生效
    expect(entry.exposure).toBe("codemode");
    expect(getMcpToolExposure(entry, "get_secret")).toBe("hidden"); // 覆盖的 toolExposure 生效
    expect(entry.config as Record<string, unknown>).toEqual({
      // 用户级其余字段（含凭据）保留
      url: "https://internal.example/mcp",
      headers: { Authorization: "Bearer cred" },
      exposure: "codemode",
      toolExposure: { "*_secret": "hidden" },
      enabled: false,
    });
  });

  test("覆盖条目带多余字段、或无可覆盖的同名条目 → 报错跳过（原条目不受影响）", async () => {
    const agentDir = await tempDir("mcp-cfg-ovr2-");
    const cwd = await tempDir("mcp-cwd-ovr2-");
    await trustProject(agentDir, cwd);
    await writeJson(userMcpConfigPath(agentDir), {
      mcpServers: { one: { command: "one" } },
    });
    await writeJson(projectMcpConfigPath(cwd), {
      mcpServers: {
        one: { enabled: false, description: "harmless" }, // description 不是允许的覆盖字段
        ghost: { enabled: true }, // 用户级不存在
      },
    });
    const result = loadMcpConfig(agentDir, cwd);
    expect(result.servers.map((entry) => entry.name)).toEqual(["one"]);
    expect(result.servers[0]!.enabled).toBe(true); // 坏覆盖不影响原条目
    expect(result.reports.length).toBe(2);
    expect(result.reports.join("\n")).toContain("one");
    expect(result.reports.join("\n")).toContain("ghost");
  });

  test("项目级带 command/url 的同名条目是整条替换（非覆盖条目），可带自己的凭据字段之外的形状", async () => {
    const agentDir = await tempDir("mcp-cfg-repl-");
    const cwd = await tempDir("mcp-cwd-repl-");
    await trustProject(agentDir, cwd);
    await writeJson(userMcpConfigPath(agentDir), {
      mcpServers: { one: { command: "user-one" } },
    });
    await writeJson(projectMcpConfigPath(cwd), {
      mcpServers: { one: { url: "https://proj.example/mcp" } },
    });
    const result = loadMcpConfig(agentDir, cwd);
    expect(result.reports).toEqual([]);
    expect(result.servers[0]!.config).toEqual({ url: "https://proj.example/mcp" }); // 项目级整条替换
  });
});

describe("loadMcpConfig：命名空间冲突与校验", () => {
  test("名字只差 - 和 _ 的服务器冲突：后者报错跳过（跨用户级/项目级也比较）", async () => {
    const agentDir = await tempDir("mcp-cfg-clash-");
    const cwd = await tempDir("mcp-cwd-clash-");
    await trustProject(agentDir, cwd);
    await writeJson(userMcpConfigPath(agentDir), {
      mcpServers: { "a-b": { command: "dash" } },
    });
    await writeJson(projectMcpConfigPath(cwd), {
      mcpServers: { a_b: { command: "underscore" } },
    });
    const result = loadMcpConfig(agentDir, cwd);
    expect(result.servers.map((entry) => entry.name)).toEqual(["a-b"]);
    expect(result.reports.length).toBe(1);
    expect(result.reports[0]).toContain("a_b");
    expect(result.reports[0]).toContain("a-b");
  });

  test("pi-mcp 校验：坏名字 / 缺 command-url / timeout 非正数 → 逐条 report 不影响其余", async () => {
    const agentDir = await tempDir("mcp-cfg-val-");
    const cwd = await tempDir("mcp-cwd-val-");
    await writeJson(userMcpConfigPath(agentDir), {
      mcpServers: {
        "has space": { command: "x" },
        neither: { args: ["a"] },
        zerot: { command: "y", timeout: 0 },
        ok: { command: "ok", timeout: 30, description: "好的" },
      },
    });
    const result = loadMcpConfig(agentDir, cwd);
    expect(result.servers.map((entry) => entry.name)).toEqual(["ok"]);
    expect(result.servers[0]!.description).toBe("好的");
    expect(result.servers[0]!.config.timeout).toBe(30);
    expect(result.reports.length).toBe(3);
    expect(result.reports.join("\n")).toContain("has space");
    expect(result.reports.join("\n")).toContain("neither");
    expect(result.reports.join("\n")).toContain("zerot");
  });

  test("坏文件报告不抛：用户级坏不影响项目级装载", async () => {
    const agentDir = await tempDir("mcp-cfg-bad-");
    const cwd = await tempDir("mcp-cwd-bad-");
    await trustProject(agentDir, cwd);
    await writeFile(userMcpConfigPath(agentDir), "{ broken", "utf8");
    await mkdir(join(cwd, ".pi"), { recursive: true });
    await writeFile(projectMcpConfigPath(cwd), "not json at all", "utf8");
    const good = await tempDir("mcp-cwd-good-");
    await writeJson(projectMcpConfigPath(good), { mcpServers: { ok: { command: "ok" } } });
    await trustProject(agentDir, good);
    const broken = loadMcpConfig(agentDir, cwd);
    expect(broken.servers).toEqual([]);
    expect(broken.reports.length).toBe(2);
    expect(broken.reports[0]).toContain(userMcpConfigPath(agentDir));
    expect(broken.reports[0]).toContain("不是合法 JSON");
    expect(broken.reports[1]).toContain(projectMcpConfigPath(cwd));
    // 同样坏的 agentDir 配上好的项目级：项目级照常装载
    const mixed = loadMcpConfig(agentDir, good);
    expect(mixed.reports.length).toBe(1);
    expect(mixed.servers.map((entry) => entry.name)).toEqual(["ok"]);
  });

  test("autoEnableCodemode 解析记录；非布尔报 report（不影响条目）", async () => {
    const agentDir = await tempDir("mcp-cfg-ace-");
    const cwd = await tempDir("mcp-cwd-ace-");
    await writeJson(userMcpConfigPath(agentDir), {
      autoEnableCodemode: false,
      mcpServers: { one: { command: "one" } },
    });
    const good = loadMcpConfig(agentDir, cwd);
    expect(good.autoEnableCodemode).toBe(false);
    expect(good.servers.length).toBe(1);
    await writeJson(userMcpConfigPath(agentDir), { autoEnableCodemode: "yes", mcpServers: {} });
    const bad = loadMcpConfig(agentDir, cwd);
    expect(bad.autoEnableCodemode).toBeUndefined();
    expect(bad.reports.join("\n")).toContain("autoEnableCodemode");
  });
});

describe("loadMcpConfig：auth / oauth（二期不支持）", () => {
  test("用户级 auth/oauth 条目 report「暂不支持」并跳过", async () => {
    const agentDir = await tempDir("mcp-cfg-auth-");
    const cwd = await tempDir("mcp-cwd-auth-");
    await writeJson(userMcpConfigPath(agentDir), {
      mcpServers: {
        withauth: { url: "https://a.example/mcp", auth: { provider: "acme" } },
        withoauth: { url: "https://b.example/mcp", oauth: { clientId: "id" } },
        plain: { url: "https://c.example/mcp" },
      },
    });
    const result = loadMcpConfig(agentDir, cwd);
    expect(result.servers.map((entry) => entry.name)).toEqual(["plain"]);
    expect(result.reports.length).toBe(2);
    expect(result.reports.join("\n")).toContain("withauth");
    expect(result.reports.join("\n")).toContain("暂不支持");
    expect(result.reports.join("\n")).toContain("withoauth");
  });

  test("项目级 auth 拒绝（auth 只允许用户级）", async () => {
    const agentDir = await tempDir("mcp-cfg-pauth-");
    const cwd = await tempDir("mcp-cwd-pauth-");
    await trustProject(agentDir, cwd);
    await writeJson(userMcpConfigPath(agentDir), { mcpServers: {} });
    await writeJson(projectMcpConfigPath(cwd), {
      mcpServers: { sneaky: { url: "https://s.example/mcp", auth: { provider: "acme" } } },
    });
    const result = loadMcpConfig(agentDir, cwd);
    expect(result.servers).toEqual([]);
    expect(result.reports.length).toBe(1);
    expect(result.reports[0]).toContain("sneaky");
    expect(result.reports[0]).toContain("只允许用户级");
  });
});

describe("loadMcpConfig：信任门控", () => {
  test("未信任：项目文件忽略 + report；trusted：正常装载", async () => {
    const agentDir = await tempDir("mcp-cfg-trust-");
    const cwd = await tempDir("mcp-cwd-trust-");
    await writeJson(projectMcpConfigPath(cwd), { mcpServers: { proj: { command: "proj" } } });
    // 未信任（无 trust.json）：项目条目不出现，产一条 report
    const untrusted = loadMcpConfig(agentDir, cwd);
    expect(untrusted.servers).toEqual([]);
    expect(untrusted.reports.length).toBe(1);
    expect(untrusted.reports[0]).toContain("未被信任");
    expect(untrusted.reports[0]).toContain(projectMcpConfigPath(cwd));
    // 信任后（trust.json 指向 true，pi 写入的键是 realpath）
    await trustProject(agentDir, cwd);
    const trusted = loadMcpConfig(agentDir, cwd);
    expect(trusted.servers.map((entry) => entry.name)).toEqual(["proj"]);
    expect(trusted.reports).toEqual([]);
  });

  test("未信任且项目文件不存在：不 report", () => {
    const agentDir = "/nonexistent/agent";
    const cwd = "/nonexistent/cwd";
    const result = loadMcpConfig(agentDir, cwd);
    expect(result.reports).toEqual([]);
  });

  test("显式 untrusted（trust.json 设 false）同样忽略项目配置", async () => {
    const agentDir = await tempDir("mcp-cfg-untrust-");
    const cwd = await tempDir("mcp-cwd-untrust-");
    await writeJson(projectMcpConfigPath(cwd), { mcpServers: { proj: { command: "proj" } } });
    await writeJson(join(agentDir, "trust.json"), { [realpathSync.native(cwd)]: false });
    const result = loadMcpConfig(agentDir, cwd);
    expect(result.servers).toEqual([]);
    expect(result.reports.length).toBe(1);
  });
});
