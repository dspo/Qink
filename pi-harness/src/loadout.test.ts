/**
 * session 初始化 loadout 的状态与目录捕捉（issue_21 阶段 A + issue_24 双粒度）
 * 的纯单元测试：MCP 两粒度编辑（server / `server/tool`）、excludeTools 的
 * server 通配与工具精确名、两段式原子性、isEmpty 短路把工具粒度算进去、
 * 投影的 tools 目录与 removedTools、paths 随面带出（skills/subagents）；
 * captureLoadoutCatalog 的 skills path（SDK Skill.filePath）、subagents 定义
 * path（builtin 给 `builtin:<name>`）、getAllTools 的 mcp__ 名按消毒 server
 * 段分组；来源归类（作用域 → 提供方）：Pi 包 source 串、路径缩写、五面 origins
 * （技能/扩展按 sourceInfo、工具归注册它的扩展、MCP 归 mcp.json 或注册它的
 * 扩展、子代理归定义目录）与投影随面带出。夹具全在临时目录，绝不写真实 ~/.pi。
 * 真 SDK 全链路（prompt 定稿/重建/override）在 runtime-loadout.test.ts。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import type { AgentSession, AgentSessionServices } from "@earendil-works/pi-coding-agent";
import type { SessionLoadout } from "@steer/pi-contracts";
import {
  abbreviatePath,
  captureLoadoutCatalog,
  groupMcpToolsByServer,
  mcpToolShortName,
  packageSourceOf,
  readMcpServerFiles,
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

describe("来源归类（作用域 → 提供方，契约 LoadoutOrigin）", () => {
  test("packageSourceOf：npm 去版本留包名（scoped 包的 @ 不误切）、git 取末段去 .git 与 ref、本地取目录名", () => {
    expect(packageSourceOf("npm:pi-foo@1.2.3")).toEqual({ label: "pi-foo", via: "npm" });
    expect(packageSourceOf("npm:@acme/pi-tools@^2.0.0")).toEqual({ label: "@acme/pi-tools", via: "npm" });
    expect(packageSourceOf("git:https://github.com/acme/pi-pack.git#v1")).toEqual({ label: "pi-pack", via: "git" });
    expect(packageSourceOf("git:acme/pi-pack")).toEqual({ label: "pi-pack", via: "git" });
    expect(packageSourceOf("https://github.com/acme/pi-pack")).toEqual({ label: "pi-pack", via: "git" });
    expect(packageSourceOf("git@github.com:acme/pi-pack.git")).toEqual({ label: "pi-pack", via: "git" });
    expect(packageSourceOf("/Users/x/packs/pi-pack")).toEqual({ label: "pi-pack", via: "local" });
    expect(packageSourceOf("C:\\packs\\pi-pack")).toEqual({ label: "pi-pack", via: "local" });
  });

  test("abbreviatePath：项目内给相对路径、家目录起 ~、其余原样；前缀同名不算在内", () => {
    const cwd = "/Users/x/proj";
    const home = "/Users/x";
    expect(abbreviatePath("/Users/x/proj/.agents/skills", cwd, home)).toBe(`.agents${sep}skills`);
    expect(abbreviatePath("/Users/x/proj", cwd, home)).toBe(".");
    expect(abbreviatePath("/Users/x/.pi/agent/skills", cwd, home)).toBe(`~${sep}.pi${sep}agent${sep}skills`);
    expect(abbreviatePath(home, cwd, home)).toBe("~");
    expect(abbreviatePath("/opt/skills", cwd, home)).toBe("/opt/skills");
    // `/Users/x/proj-other/…` 是 cwd 的前缀邻居，不在项目内
    expect(abbreviatePath("/Users/x/proj-other/.agents", cwd, home)).toBe(`~${sep}proj-other${sep}.agents`);
  });

  test("五面 origins：技能/扩展按 sourceInfo（包、约定目录、内置），工具归注册它的扩展，MCP 归 mcp.json 或扩展，子代理归定义目录", () => {
    const root = tempDir("zu-loadout-origin-");
    const home = join(root, "home");
    const agentDir = join(home, ".pi", "agent");
    const cwd = join(root, "proj");
    mkdirSync(join(agentDir, "agents"), { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { "web-search": { command: "x" }, fetch: { command: "y" } } }));
    writeFileSync(
      join(agentDir, "agents", "loader.md"),
      "---\nname: loader\ndescription: fixture loader\n---\n\nLoad.\n",
    );
    const user = { scope: "user", origin: "top-level", source: "auto" };
    const project = { scope: "project", origin: "top-level", source: "auto" };
    const pkgUser = { scope: "user", origin: "package", source: "npm:pi-foo@1.2.3" };
    const synthetic = { scope: "temporary", origin: "top-level", source: "inline" };
    const echoPath = join(agentDir, "extensions", "echo.ts");
    const projPath = join(cwd, ".pi", "extensions", "proj.ts");
    const pkgIndexPath = join(agentDir, "npm", "node_modules", "pi-foo", "index.ts");
    const extensions = [
      { path: "<inline:zu:todos>", hidden: false, sourceInfo: synthetic, tools: new Map([["todo_add", {}]]) },
      { path: "builtin:codemode", hidden: true, sourceInfo: synthetic, tools: new Map([["codemode", {}]]) },
      { path: echoPath, hidden: false, sourceInfo: user, tools: new Map([["echo", {}]]) },
      // 同名冲突：后装载的扩展也注册 echo——先装载者赢
      { path: projPath, hidden: false, sourceInfo: project, tools: new Map([["echo", {}], ["proj_tool", {}]]) },
      { path: pkgIndexPath, hidden: false, sourceInfo: pkgUser, tools: new Map([["foo_tool", {}]]) },
    ];
    const services = {
      resourceLoader: {
        getExtensions: () => ({
          extensions,
          // 扩展注册的 MCP：jira 是新的；web-search 与 mcp.json 同名（以 mcp.json 为准）；坏条目滤掉
          runtime: {
            mcpServers: {
              list: () => [
                { name: "jira", extensionPath: pkgIndexPath },
                { name: "web-search", extensionPath: projPath },
                { name: 42 },
              ],
            },
          },
        }),
        getSkills: () => ({
          skills: [
            { name: "alpha", filePath: join(home, ".agents", "skills", "alpha", "SKILL.md"), sourceInfo: user },
            { name: "beta", filePath: join(cwd, ".agents", "skills", "beta", "SKILL.md"), sourceInfo: project },
            { name: "gamma", filePath: join(agentDir, "npm", "node_modules", "pi-foo", "skills", "gamma", "SKILL.md"), sourceInfo: pkgUser },
            // settings 直填的任意路径：没有约定根，落在它实际的目录上
            { name: "adhoc", filePath: join(root, "opt", "skills", "adhoc", "SKILL.md"), sourceInfo: { scope: "user", origin: "top-level", source: "local" } },
            // 宿主随包带来的技能：temporary 作用域，没有安装位置 → 内置
            { name: "bundled", filePath: join(root, "app", "skills", "bundled", "SKILL.md"), sourceInfo: { scope: "temporary", origin: "top-level", source: "cli" } },
            // 没有 sourceInfo：来源不明，不给
            { name: "mystery", filePath: join(agentDir, "skills", "mystery", "SKILL.md") },
          ],
          diagnostics: [],
        }),
        getAgentsFiles: () => ({ agentsFiles: [] }),
      },
    } as unknown as AgentSessionServices;
    const session = {
      getAllTools: () => [
        { name: "read" },
        { name: "bash" },
        { name: "todo_add" },
        { name: "codemode" },
        { name: "echo" },
        { name: "proj_tool" },
        { name: "foo_tool" },
        { name: "mcp__web_search__search" },
      ],
    } as Pick<AgentSession, "getAllTools">;
    const catalog = captureLoadoutCatalog({ services, session, cwd, agentDir, projectTrusted: false, home });
    const origins = catalog.origins!;

    // 技能：约定目录（缩写标签）、包、任意目录；来源不明的不在表里
    expect(origins.skills).toEqual({
      alpha: { scope: "user", kind: "ecosystem", id: join(home, ".agents", "skills"), label: `~${sep}.agents${sep}skills`, detail: join(home, ".agents", "skills") },
      beta: { scope: "project", kind: "ecosystem", id: join(cwd, ".agents", "skills"), label: `.agents${sep}skills`, detail: join(cwd, ".agents", "skills") },
      gamma: { scope: "user", kind: "package", id: "npm:pi-foo@1.2.3", label: "pi-foo", via: "npm" },
      adhoc: { scope: "user", kind: "ecosystem", id: join(root, "opt", "skills"), label: join(root, "opt", "skills"), detail: join(root, "opt", "skills") },
      bundled: { scope: "builtin", kind: "builtin", id: "builtin" },
    });
    // 工具：没有扩展注册的是内置；其余归注册它的扩展（包里的扩展归包，detail 指出文件；同名先装载者赢）
    expect(catalog.tools).toEqual(["read", "bash", "todo_add", "codemode", "echo", "proj_tool", "foo_tool"]);
    expect(origins.tools).toEqual({
      read: { scope: "builtin", kind: "builtin", id: "builtin" },
      bash: { scope: "builtin", kind: "builtin", id: "builtin" },
      todo_add: { scope: "builtin", kind: "extension", id: "<inline:zu:todos>" },
      codemode: { scope: "builtin", kind: "extension", id: "builtin:codemode" },
      echo: { scope: "user", kind: "extension", id: echoPath },
      proj_tool: { scope: "project", kind: "extension", id: projPath },
      foo_tool: { scope: "user", kind: "package", id: "npm:pi-foo@1.2.3", label: "pi-foo", via: "npm", detail: pkgIndexPath },
    });
    // MCP：mcp.json 的在前（归那份文件），扩展注册的新名字追加在后（归注册它的扩展/包）；同名以 mcp.json 为准
    expect(catalog.mcps).toEqual(["web-search", "fetch", "jira"]);
    expect(origins.mcps).toEqual({
      "web-search": { scope: "user", kind: "ecosystem", id: join(agentDir, "mcp.json"), label: `~${sep}.pi${sep}agent${sep}mcp.json`, detail: join(agentDir, "mcp.json") },
      fetch: { scope: "user", kind: "ecosystem", id: join(agentDir, "mcp.json"), label: `~${sep}.pi${sep}agent${sep}mcp.json`, detail: join(agentDir, "mcp.json") },
      jira: { scope: "user", kind: "package", id: "npm:pi-foo@1.2.3", label: "pi-foo", via: "npm", detail: pkgIndexPath },
    });
    // 扩展面：hidden 不进；inline 归内置，文件扩展按包或所在目录
    expect(catalog.extensions).toEqual(["<inline:zu:todos>", echoPath, projPath, pkgIndexPath]);
    expect(origins.extensions).toEqual({
      "<inline:zu:todos>": { scope: "builtin", kind: "builtin", id: "builtin" },
      [echoPath]: { scope: "user", kind: "ecosystem", id: join(agentDir, "extensions"), label: `~${sep}.pi${sep}agent${sep}extensions`, detail: join(agentDir, "extensions") },
      [projPath]: { scope: "project", kind: "ecosystem", id: join(cwd, ".pi", "extensions"), label: `.pi${sep}extensions`, detail: join(cwd, ".pi", "extensions") },
      [pkgIndexPath]: { scope: "user", kind: "package", id: "npm:pi-foo@1.2.3", label: "pi-foo", via: "npm" },
    });
    // 子代理：内置定义归内置，文件定义归定义目录
    expect(origins.subagents).toEqual({
      worker: { scope: "builtin", kind: "builtin", id: "builtin" },
      scout: { scope: "builtin", kind: "builtin", id: "builtin" },
      planner: { scope: "builtin", kind: "builtin", id: "builtin" },
      reviewer: { scope: "builtin", kind: "builtin", id: "builtin" },
      loader: { scope: "user", kind: "ecosystem", id: join(agentDir, "agents"), label: `~${sep}.pi${sep}agent${sep}agents`, detail: join(agentDir, "agents") },
    });
    // 上下文面不带来源（路径本身就是位置）
    expect("context" in origins).toBe(false);
  });

  test("两份 mcp.json：项目的同名条目决定来源；未受信时不读项目文件", () => {
    const root = tempDir("zu-loadout-mcpfiles-");
    const agentDir = join(root, "agent");
    const cwd = join(root, "project");
    mkdirSync(join(agentDir), { recursive: true });
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { shared: { command: "a" }, globalOnly: { command: "b" } } }));
    writeFileSync(join(cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { shared: { command: "c" }, projectOnly: { command: "d" } } }));
    const files = readMcpServerFiles(agentDir, cwd, true);
    expect(files.map((file) => [file.scope, file.servers])).toEqual([
      ["user", ["shared", "globalOnly"]],
      ["project", ["shared", "projectOnly"]],
    ]);
    expect(readMcpServerFiles(agentDir, cwd, false).map((file) => file.scope)).toEqual(["user"]);

    const services = {
      resourceLoader: {
        getExtensions: () => ({ extensions: [] }),
        getSkills: () => ({ skills: [], diagnostics: [] }),
        getAgentsFiles: () => ({ agentsFiles: [] }),
      },
    } as unknown as AgentSessionServices;
    const session = { getAllTools: () => [] } as Pick<AgentSession, "getAllTools">;
    const catalog = captureLoadoutCatalog({ services, session, cwd, agentDir, projectTrusted: true, home: root });
    expect(catalog.mcps).toEqual(["shared", "globalOnly", "projectOnly"]);
    expect(catalog.origins?.mcps).toEqual({
      shared: { scope: "project", kind: "ecosystem", id: join(cwd, ".pi", "mcp.json"), label: `.pi${sep}mcp.json`, detail: join(cwd, ".pi", "mcp.json") },
      projectOnly: { scope: "project", kind: "ecosystem", id: join(cwd, ".pi", "mcp.json"), label: `.pi${sep}mcp.json`, detail: join(cwd, ".pi", "mcp.json") },
      globalOnly: { scope: "user", kind: "ecosystem", id: join(agentDir, "mcp.json"), label: `~${sep}agent${sep}mcp.json`, detail: join(agentDir, "mcp.json") },
    });
  });

  test("投影各面带 origins（拷贝）；目录没有 origins 的面不带", () => {
    const root = tempDir("zu-loadout-origin-proj-");
    const agentDir = join(root, "agent");
    const cwd = join(root, "project");
    const echoPath = join(cwd, ".pi", "extensions", "echo.ts");
    const services = {
      resourceLoader: {
        getExtensions: () => ({
          extensions: [{ path: echoPath, hidden: false, sourceInfo: { scope: "project", origin: "top-level", source: "auto" }, tools: new Map([["echo", {}]]) }],
        }),
        getSkills: () => ({ skills: [], diagnostics: [] }),
        getAgentsFiles: () => ({ agentsFiles: [{ path: join(cwd, "AGENTS.md"), content: "# x" }] }),
      },
    } as unknown as AgentSessionServices;
    const session = { getAllTools: () => [{ name: "echo" }, { name: "read" }] } as Pick<AgentSession, "getAllTools">;
    const catalog = captureLoadoutCatalog({ services, session, cwd, agentDir, projectTrusted: true, home: root });
    const projection: SessionLoadout = new SessionLoadoutState(catalog).projection(true);
    expect(projection.faces.extensions.origins).toEqual({
      [echoPath]: { scope: "project", kind: "ecosystem", id: join(cwd, ".pi", "extensions"), label: `.pi${sep}extensions`, detail: join(cwd, ".pi", "extensions") },
    });
    expect(projection.faces.tools.origins).toEqual({
      echo: { scope: "project", kind: "extension", id: echoPath },
      read: { scope: "builtin", kind: "builtin", id: "builtin" },
    });
    // 带出来的是拷贝：改投影不回写目录
    projection.faces.tools.origins!.read.scope = "user";
    expect(catalog.origins?.tools?.read?.scope).toBe("builtin");
    expect(projection.faces.context.origins).toBeUndefined();
    // 空目录（测试直构 runtime）没有 origins：各面不带
    const bare = new SessionLoadoutState({ context: [], skills: [], tools: [], mcps: [], extensions: [], subagents: [] }).projection(true);
    expect(bare.faces.skills.origins).toBeUndefined();
    expect(bare.faces.mcps.origins).toBeUndefined();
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
