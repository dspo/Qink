/**
 * session 初始化 loadout 的状态与目录捕捉（issue_21 阶段 A + issue_24 双粒度）
 * 的纯单元测试：MCP 两粒度编辑（server / `server/tool`）、excludeTools 的
 * server 通配与工具精确名、两段式原子性、isEmpty 短路把工具粒度算进去、
 * 投影的 tools 目录与 removedTools、paths 随面带出（skills/subagents）；
 * captureLoadoutCatalog 的 skills path（SDK Skill.filePath）、subagents 定义
 * path（builtin 给 `builtin:<name>`）、getAllTools 的 mcp__ 名按消毒 server
 * 段分组。夹具全在临时目录，绝不写真实 ~/.pi。
 * 真 SDK 全链路（prompt 定稿/重建/override）在 runtime-loadout.test.ts。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession, AgentSessionServices } from "@earendil-works/pi-coding-agent";
import type { SessionLoadout } from "@steer/pi-contracts";
import {
  captureLoadoutCatalog,
  groupMcpToolsByServer,
  mcpToolShortName,
  SessionLoadoutState,
  type LoadoutCatalog,
  supportedThinkingLevelsOf,
  modelLevelsOf,
} from "./loadout";

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

/** 双 server 的目录：web-search 带两工具，docs 带一工具（消毒段同名还原） */
function catalogWithTools(): LoadoutCatalog {
  return {
    context: [],
    skills: ["alpha"],
    tools: ["read"],
    mcps: ["web-search", "docs"],
    extensions: ["<inline:zu:ask>", "/x/echo.ts"],
    subagents: ["scout"],
    mcpTools: {
      "web-search": ["mcp__web_search__search", "mcp__web_search__fetch"],
      docs: ["mcp__docs__read"],
    },
  };
}

describe("MCP 双粒度（issue_24）", () => {
  test("工具粒度：`server/tool` 编码进 removedTools，server 移除集不动；isEmpty 把工具粒度算进去", () => {
    const state = new SessionLoadoutState(catalogWithTools());
    expect(state.apply({ mcps: { remove: ["web-search/fetch"] } })).toEqual({ ok: true });
    expect(state.removedOf("mcps").size).toBe(0);
    // isEmpty 短路必须看到工具粒度（否则首条 prompt 会漏掉重建）
    expect(state.isEmpty()).toBe(false);
    const projection = state.projection(true);
    expect(projection.faces.mcps.removedTools).toEqual(["web-search/fetch"]);
    expect(projection.faces.mcps.removed).toEqual([]);
    // 加回：编码原样出集，isEmpty 回真
    expect(state.apply({ mcps: { add: ["web-search/fetch"] } })).toEqual({ ok: true });
    expect(state.isEmpty()).toBe(true);
  });

  test("server 粒度：精确命中 server 名 = 整体移除；excludeTools 通配 + 已移除工具的精确名并存", () => {
    const state = new SessionLoadoutState(catalogWithTools());
    expect(state.apply({ mcps: { remove: ["web-search/fetch", "docs"] } })).toEqual({ ok: true });
    const exclude = state.excludeTools();
    // server → 消毒通配；工具 → 目录里的全名精确匹配
    expect(exclude).toContain("mcp__docs__*");
    expect(exclude).toContain("mcp__web_search__fetch");
    expect(exclude).not.toContain("mcp__web_search__*");
  });

  test("excludeTools 的工具精确名：目录缺席时按 SDK 命名规则重建（消毒段）", () => {
    const state = new SessionLoadoutState({
      context: [],
      skills: [],
      tools: [],
      mcps: ["weird name.x"],
      extensions: [],
      subagents: [],
      // 无 mcpTools 目录：编码仍受理（server 命中 + 工具段非空即成编码），
      // 但工具在目录里查不到 → 排除名按命名规则重建
      mcpTools: { "weird name.x": ["mcp__weird_name_x__search"] },
    });
    expect(state.apply({ mcps: { remove: ["weird name.x/search"] } })).toEqual({ ok: true });
    expect(state.excludeTools()).toEqual(["mcp__weird_name_x__search"]);
  });

  test("拒绝与原子性：未知 server、未知工具、两段式失败不留半截", () => {
    const state = new SessionLoadoutState(catalogWithTools());
    expect(state.apply({ mcps: { remove: ["ghost/any"] } })).toEqual({
      ok: false,
      error: '未知的 mcps 名字 "ghost/any"',
    });
    expect(state.apply({ mcps: { remove: ["web-search/nope"] } })).toEqual({
      ok: false,
      error: 'MCP server "web-search" 没有工具 "nope"',
    });
    // 半截不留：前面的合法工具移除不落盘
    const failed = state.apply({ mcps: { remove: ["web-search/search", "docs/ghost"] } });
    expect(failed.ok).toBe(false);
    expect(state.isEmpty()).toBe(true);
    expect(state.projection(true).faces.mcps.removedTools).toEqual([]);
  });

  test("server 名含 / 时精确命中优先（不做工具拆分）", () => {
    const state = new SessionLoadoutState({
      context: [],
      skills: [],
      tools: [],
      mcps: ["a/b"],
      extensions: [],
      subagents: [],
    });
    expect(state.apply({ mcps: { remove: ["a/b"] } })).toEqual({ ok: true });
    expect(state.removedOf("mcps")).toEqual(new Set(["a/b"]));
    expect(state.excludeTools()).toEqual(["mcp__a_b__*"]);
  });

  test("投影带 tools 目录与 paths（skills/subagents 随面带出）", () => {
    const state = new SessionLoadoutState({
      ...catalogWithTools(),
      paths: {
        skills: { alpha: "/h/.agents/skills/alpha/SKILL.md" },
        subagents: { scout: "builtin:scout" },
      },
    });
    const projection: SessionLoadout = state.projection(true);
    expect(projection.faces.mcps.tools).toEqual(catalogWithTools().mcpTools);
    expect(projection.faces.skills.paths).toEqual({ alpha: "/h/.agents/skills/alpha/SKILL.md" });
    expect(projection.faces.subagents.paths).toEqual({ scout: "builtin:scout" });
    // 无 paths/mcpTools 的目录：投影不带（可选字段诚实缺席）
    const bare = new SessionLoadoutState({
      context: [],
      skills: [],
      tools: [],
      mcps: ["docs"],
      extensions: [],
      subagents: [],
    }).projection(true);
    expect(bare.faces.mcps.tools).toBeUndefined();
    expect(bare.faces.skills.paths).toBeUndefined();
  });
});

describe("mcp 工具名分组（groupMcpToolsByServer）", () => {
  test("消毒段分组映射回 server 原名；无工具 server 缺名；非 mcp__ 名不入组", () => {
    const grouped = groupMcpToolsByServer(
      ["web-search", "docs", "empty"],
      ["read", "mcp__web_search__search", "mcp__web_search__fetch", "mcp__docs__read", "mcp__broken"],
    );
    expect(grouped).toEqual({
      "web-search": ["mcp__web_search__search", "mcp__web_search__fetch"],
      docs: ["mcp__docs__read"],
    });
    expect(grouped.empty).toBeUndefined();
    expect(mcpToolShortName("mcp__docs__read")).toBe("read");
  });
});

describe("captureLoadoutCatalog（issue_24 目录富化）", () => {
  test("skills path=Skill.filePath、subagents path=builtin 前缀/定义路径、mcp__ 名按 server 分组、hidden 扩展不进目录", () => {
    const root = tempDir("zu-loadout-catalog-");
    const agentDir = join(root, "agent");
    const cwd = join(root, "project");
    mkdirSync(join(agentDir, "agents"), { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { "web-search": { command: "x" } } }));
    // 项目定义文件：discoverAgents 只认受信项目；这里 projectTrusted=false，
    // plan-checker 应只来自 builtin —— 用 personal 目录喂一个文件定义
    writeFileSync(
      join(agentDir, "agents", "loader.md"),
      "---\nname: loader\ndescription: fixture loader\n---\n\nLoad.\n",
    );
    const services = {
      resourceLoader: {
        getExtensions: () => ({
          extensions: [
            { path: "<inline:zu:ask>", hidden: false },
            { path: "<inline:2>", hidden: true },
            { path: join(cwd, "exts", "echo.ts"), hidden: false },
          ],
        }),
        getSkills: () => ({
          skills: [
            { name: "alpha", filePath: join(agentDir, "skills", "alpha", "SKILL.md") },
            { name: "beta", filePath: join(cwd, ".agents", "skills", "beta", "SKILL.md") },
          ],
          diagnostics: [],
        }),
        getAgentsFiles: () => ({ agentsFiles: [{ path: join(cwd, "AGENTS.md"), content: "# x" }] }),
      },
    } as unknown as AgentSessionServices;
    const session = {
      getAllTools: () => [
        { name: "read" },
        { name: "bash" },
        { name: "mcp__web_search__search" },
        { name: "mcp__web_search__fetch" },
      ],
    } as Pick<AgentSession, "getAllTools">;
    const catalog = captureLoadoutCatalog({ services, session, cwd, agentDir, projectTrusted: false });
    // skills 面名字 + paths=SKILL.md 全路径
    expect(catalog.skills).toEqual(["alpha", "beta"]);
    expect(catalog.paths?.skills).toEqual({
      alpha: join(agentDir, "skills", "alpha", "SKILL.md"),
      beta: join(cwd, ".agents", "skills", "beta", "SKILL.md"),
    });
    // subagents：builtin 优先 + personal 文件定义；builtin 无文件给 builtin: 前缀
    expect(catalog.subagents).toEqual(expect.arrayContaining(["worker", "scout", "loader"]));
    expect(catalog.paths?.subagents?.loader).toBe(join(agentDir, "agents", "loader.md"));
    expect(catalog.paths?.subagents?.scout).toBe("builtin:scout");
    // 工具面滤 mcp__；mcps 面 server 名 + 按消毒段分组的工具目录
    expect(catalog.tools).toEqual(["read", "bash"]);
    expect(catalog.mcps).toEqual(["web-search"]);
    expect(catalog.mcpTools).toEqual({ "web-search": ["mcp__web_search__search", "mcp__web_search__fetch"] });
    // 扩展目录滤 hidden
    expect(catalog.extensions).toEqual(["<inline:zu:ask>", join(cwd, "exts", "echo.ts")]);
    // 上下文面本就路径为身份
    expect(catalog.context).toEqual([join(cwd, "AGENTS.md")]);
  });
});

describe("per-model thinking levels (SDK getSupportedThinkingLevels semantics)", () => {
  test("non-reasoning model -> [off]", () => {
    expect(supportedThinkingLevelsOf({ reasoning: false })).toEqual(["off"]);
    expect(supportedThinkingLevelsOf({})).toEqual(["off"]);
  });
  test("reasoning without map -> xhigh/max absent (need explicit mapping)", () => {
    expect(supportedThinkingLevelsOf({ reasoning: true })).toEqual(["off", "minimal", "low", "medium", "high"]);
  });
  test("map null excludes; xhigh/max need explicit mapping", () => {
    expect(supportedThinkingLevelsOf({ reasoning: true, thinkingLevelMap: { xhigh: null, max: null } }))
      .toEqual(["off", "minimal", "low", "medium", "high"]);
    expect(supportedThinkingLevelsOf({ reasoning: true, thinkingLevelMap: { low: null } }))
      .toEqual(["off", "minimal", "medium", "high"]);
    expect(supportedThinkingLevelsOf({ reasoning: true, thinkingLevelMap: { xhigh: "x", max: "m" } }))
      .toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
  });
  test("modelLevelsOf keys by provider/id", () => {
    const levels = modelLevelsOf([
      { provider: "a", id: "x", reasoning: true },
      { provider: "b", id: "y", reasoning: false },
    ]);
    expect(Object.keys(levels)).toEqual(["a/x", "b/y"]);
    expect(levels["b/y"]).toEqual(["off"]);
  });
});
