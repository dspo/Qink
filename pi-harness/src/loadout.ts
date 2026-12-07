/**
 * session 初始化 loadout（issue_21 阶段 A）：六面（Context/Skills/Tools/
 * MCPs/Extensions/Subagents）的会话级编辑状态、目录捕捉与生效机制。
 *
 * 语义（User 定稿）：默认 loadout = 全量目录（发现即入目录），编辑 = 移除/
 * 加回；核心 zu 扩展（visualize/ask/todos/queue/context）与宿主门禁锁定不可
 * 移除。编辑持 pending，首条 prompt 受理时一次性注入会话创建（此前 Pi 不落
 * 盘，重建无损）；此后只读。
 *
 * 生效机制（全部是 SDK 公开面，Clean Room 纪律）：
 * - Skills/Context/Extensions：重建期走 SDK 装载选项的原生过滤 seam
 *   （skillsOverride/agentsFilesOverride/extensionsOverride，见 runtime 的
 *   assembleRebuiltServices）。过滤必须配**全新 services**：旧 loader 的共享
 *   扩展 runtime 会被旧会话 dispose 染成 stale，浅拷贝换 loader 救不了。
 *   Skills 只动**索引**：formatSkillsForPrompt 注入 name/description/path +
 *   read 引导句，SKILL.md 全文由模型按需 read——增删即增删索引，无全文预载。
 * - Tools/MCPs：createAgentSessionFromServices 的 excludeTools（名字或 `*`
 *   模式）；MCP server 级开关映射为其 `mcp__<server>__*` 工具集排除（名字
 *   消毒与 SDK mcp 工具命名同式）。
 * - Subagents：override map 存 SubagentManager，spawn 期消费（优先级
 *   本对话 override > 定义 frontmatter > captain 默认，见 subagents.ts）。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentSession, AgentSessionServices } from "@earendil-works/pi-coding-agent";
import type {
  LoadoutFace,
  LoadoutFaceEdit,
  LoadoutFaceId,
  LoadoutMcpsFace,
  SessionLoadout,
  SubagentLoadoutOverride,
} from "@steer/pi-contracts";
import { discoverAgents } from "./subagents";

/** 六个面，顺序即投影的键序 */
export const LOADOUT_FACES = ["context", "skills", "tools", "mcps", "extensions", "subagents"] as const;

/** 一个面的全量目录（发现即入目录；可添加池的上限） */
export interface LoadoutCatalog {
  context: string[];
  skills: string[];
  tools: string[];
  mcps: string[];
  extensions: string[];
  subagents: string[];
  /**
   * 发现路径（issue_24 树分组用）：skills 是 SKILL.md 全路径、subagents 是
   * 定义文件全路径（builtin 给 `builtin:<name>`）。可选：缺省时名字即路径
   *（context/extensions 的名字本就是路径）。
   */
  paths?: { skills?: Record<string, string>; subagents?: Record<string, string> };
  /**
   * 每个 MCP server 的工具名目录（issue_24 双粒度）：会话 getAllTools 里
   * `mcp__<server>__<tool>` 全名按消毒 server 段分组（server 原名 → 全名
   * 数组）。可选：缺省时 mcps 面没有工具粒度（server 叶子行）。
   */
  mcpTools?: Record<string, string[]>;
}

/** SDK 未从根入口导出的 MCP 资源工具名（core/mcp-servers.js 的字面量镜像） */
const MCP_RESOURCE_TOOLS: ReadonlySet<string> = new Set([
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
]);

/** 工具是否来自 MCP（server 工具 `mcp__<server>__<tool>` 或资源工具） */
export function isMcpToolName(name: string): boolean {
  return name.startsWith("mcp__") || MCP_RESOURCE_TOOLS.has(name);
}

/**
 * MCP server 名 → 工具名里的那段：SDK 对 `mcp__<server>__<tool>` 做同名消毒
 * （非字母数字下划线一律替成 `_`），排除模式必须用消毒后的名字才能命中。
 */
export function sanitizeMcpServerSegment(server: string): string {
  return server.replace(/[^A-Za-z0-9_]/g, "_");
}

/**
 * `mcp__<server>__<tool>` 全名的工具短名（消毒 server 段后的余段，可能自带
 * `__`）；非 mcp 工具名或段缺失返回 undefined。
 */
export function mcpToolShortName(fullName: string): string | undefined {
  if (!fullName.startsWith("mcp__")) return undefined;
  const rest = fullName.slice("mcp__".length);
  const index = rest.indexOf("__");
  return index > 0 ? rest.slice(index + 2) : undefined;
}

/**
 * 会话 getAllTools 的 mcp__ 全名按消毒 server 段分组，映射回 server 原名
 * （issue_24 双粒度的目录来源）。消毒段撞车时同段的每个 server 都拿同一份
 * 工具表（正常配置不可达：SDK 装载期按 namespace 拒绝 `a-b`/`a_b` 撞名，只有
 * readMcpServerNames 不做该校验才可能同时进目录）；没有工具的 server 缺名
 * （投影里该 server 是叶子行）。
 */
export function groupMcpToolsByServer(
  servers: readonly string[],
  toolNames: readonly string[],
): Record<string, string[]> {
  const bySegment = new Map<string, string[]>();
  for (const name of toolNames) {
    if (!name.startsWith("mcp__")) continue;
    const rest = name.slice("mcp__".length);
    const index = rest.indexOf("__");
    if (index <= 0) continue;
    const segment = rest.slice(0, index);
    const bucket = bySegment.get(segment);
    if (bucket) bucket.push(name);
    else bySegment.set(segment, [name]);
  }
  const grouped: Record<string, string[]> = {};
  for (const server of servers) {
    const tools = bySegment.get(sanitizeMcpServerSegment(server));
    if (tools) grouped[server] = tools;
  }
  return grouped;
}

/**
 * 扩展路径是否锁定：宿主 inline（`<inline:…>`）一律锁定——`zu:` 五个核心扩展
 * （visualize/ask/todos/queue/context）移除即 sheet 功能破，匿名门禁（派发、
 * artifacts 守卫、abort 收口、提示节）是 harness 契约的一部分；唯一例外
 * `zu:title`：标题可关，改名有原生回落（registry 的「关掉 = 功能不在」契约）。
 * 文件扩展（`~/.pi` 用户包、项目包）可移除。
 */
export function isLockedExtensionPath(path: string): boolean {
  if (!path.startsWith("<inline:")) return false;
  return path !== "<inline:zu:title>";
}

/**
 * 读 MCP server 名目录：全局 `<agentDir>/mcp.json` + 受信项目的
 * `.pi/mcp.json`（与 SDK mcp 扩展的同名发现口径一致：项目同名条目覆盖全局）。
 * 只取 `mcpServers` 下的名字（值为对象的才认）；`enabled:false` 的 server 也
 * 入目录——它是配置停用而非发现缺席，UI 的开关对它同样成立。SDK 的
 * loadMcpConfig 不在包根导出，这里按其文档化的发现口径自读（Clean Room）。
 *
 * 刻意只读名字、不复刻 SDK 的 config 校验（缺 command/url 的条目、`-`/`_`
 * 撞名）：那些条目 SDK 装载期报错并跳过，这里会留一行「幽灵 server」——对它
 * 开关只是多一条排除模式，无实际效果。取舍是避免把校验逻辑抄成第二份真相
 * （要精判就在 SDK 侧暴露诊断，而不是在这里猜）。
 */
export function readMcpServerNames(agentDir: string, cwd: string, projectTrusted: boolean): string[] {
  const order: string[] = [];
  const seen = new Set<string>();
  const collect = (path: string, replace: boolean): void => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      return;
    }
    const servers = (parsed as { mcpServers?: unknown }).mcpServers;
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) return;
    for (const [name, value] of Object.entries(servers)) {
      if (typeof value !== "object" || value === null) continue;
      if (replace && seen.has(name)) continue; // 项目只覆盖全局同名，不新增重复
      if (!seen.has(name)) {
        seen.add(name);
        order.push(name);
      }
    }
  };
  collect(join(agentDir, "mcp.json"), false);
  if (projectTrusted) collect(join(cwd, ".pi", "mcp.json"), true);
  return order;
}

/** override thinking 档位的合法值（SDK ThinkingLevel 联合的字面量镜像） */
const THINKING_LEVELS: ReadonlySet<string> = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

/** 校验失败的原因：错误应答的 error 原话（稳定可断言） */
export type LoadoutEditResult = { ok: true } | { ok: false; error: string };

/**
 * 会话级 loadout 状态：目录（attach 时捕捉一次）+ 六面 pending 移除集 +
 * MCP 工具粒度移除集 + subagent override。方法抛错式校验留给 runtime 转
 * error 应答，这里返回结构化结果，方便单测。
 */
export class SessionLoadoutState {
  private readonly removedFaces: Record<LoadoutFaceId, Set<string>>;
  /** MCP 工具粒度的 pending 移除（`"server/tool"` 编码，issue_24） */
  private readonly removedMcpTools = new Set<string>();
  private readonly overrides = new Map<string, SubagentLoadoutOverride>();

  constructor(private catalog: LoadoutCatalog) {
    this.removedFaces = {
      context: new Set(),
      skills: new Set(),
      tools: new Set(),
      mcps: new Set(),
      extensions: new Set(),
      subagents: new Set(),
    };
  }

  /** 一面的 pending 移除集（读侧给 loader wrapper 与投影） */
  removedOf(face: LoadoutFaceId): ReadonlySet<string> {
    return this.removedFaces[face];
  }

  /** spawn 期消费的 override map（名字 → 配置） */
  getOverrides(): ReadonlyMap<string, SubagentLoadoutOverride> {
    return this.overrides;
  }

  /**
   * MCP 工具目录活读（review 修复）：attach 捕捉目录早于 bindExtensions，
   * 当时 session.getAllTools() 还没有 mcp__ 工具——底稿的 mcpTools 恒空。
   * 投影与 set 校验（planMcpName）前用当前会话的活工具表重算 per-server
   * 分组整体覆盖；server 名单仍取捕捉值（mcp.json 发现口径，运行期不变），
   * 晚注册的 mcp__ 工具由此进入目录、双粒度校验与投影。
   */
  refreshMcpTools(toolNames: readonly string[]): void {
    this.catalog = { ...this.catalog, mcpTools: groupMcpToolsByServer(this.catalog.mcps, toolNames) };
  }

  /** 是否没有任何 pending 编辑（首条 prompt 走此短路，不重建会话） */
  isEmpty(): boolean {
    if (this.overrides.size > 0) return false;
    if (this.removedMcpTools.size > 0) return false;
    return LOADOUT_FACES.every((face) => this.removedFaces[face].size === 0);
  }

  /** 一面生效的 items = available − removed */
  effectiveOf(face: LoadoutFaceId): string[] {
    const removed = this.removedFaces[face];
    return this.catalog[face].filter((name) => !removed.has(name));
  }

  /**
   * mcps 面一个名字的两粒度解析（issue_24）：精确命中 server 名 = server
   * 粒度；`server/tool`（server 原名 + 工具短名，工具在目录里）= 工具粒度。
   * 拒绝时返回 { ok: false } 携带原话。
   */
  private planMcpName(name: string): { ok: false; error: string } | { ok: true; server: string; tool?: string } {
    if (this.catalog.mcps.includes(name)) return { ok: true, server: name };
    const slash = name.indexOf("/");
    if (slash > 0) {
      const server = name.slice(0, slash);
      const tool = name.slice(slash + 1);
      if (this.catalog.mcps.includes(server)) {
        const known = this.catalog.mcpTools?.[server] ?? [];
        if (tool && known.some((full) => mcpToolShortName(full) === tool)) {
          return { ok: true, server, tool };
        }
        return { ok: false, error: `MCP server "${server}" 没有工具 "${tool}"` };
      }
    }
    return { ok: false, error: `未知的 mcps 名字 "${name}"` };
  }

  /**
   * 应用一次 set 的增量编辑。目录里不存在的名字（remove/add 同）拒绝；
   * 锁定扩展拒绝；override 的目标子代理与取值校验同此。两段式：先对整条
   * 命令全量校验，再一次性提交——失败绝不留半截状态。add 一个未移除的
   * 活跃 item 是幂等 no-op（页面的可添加池本就只列 removed）。
   */
  apply(edit: {
    context?: LoadoutFaceEdit;
    skills?: LoadoutFaceEdit;
    tools?: LoadoutFaceEdit;
    mcps?: LoadoutFaceEdit;
    extensions?: LoadoutFaceEdit;
    subagents?: LoadoutFaceEdit & { overrides?: Record<string, SubagentLoadoutOverride | null> };
  }): LoadoutEditResult {
    // ── 校验段（只读） ──
    // planned.tool = 工具粒度的短名（"server/tool" 的 tool 段）；缺省 = server/名字粒度
    const planned: Array<{ face: LoadoutFaceId; name: string; remove: boolean; tool?: string }> = [];
    for (const face of LOADOUT_FACES) {
      const faceEdit = edit[face] as LoadoutFaceEdit | undefined;
      if (!faceEdit) continue;
      const catalog = new Set(this.catalog[face]);
      for (const name of faceEdit.remove ?? []) {
        if (face === "mcps") {
          const parsed = this.planMcpName(name);
          if (!parsed.ok) return parsed;
          planned.push({ face, name: parsed.server, remove: true, ...(parsed.tool ? { tool: parsed.tool } : {}) });
          continue;
        }
        if (!catalog.has(name)) return { ok: false, error: `未知的 ${face} 名字 "${name}"` };
        if (face === "extensions" && isLockedExtensionPath(name)) {
          return { ok: false, error: `"${name}" 是锁定项，不可移除` };
        }
        planned.push({ face, name, remove: true });
      }
      for (const name of faceEdit.add ?? []) {
        if (face === "mcps") {
          const parsed = this.planMcpName(name);
          if (!parsed.ok) return parsed;
          planned.push({ face, name: parsed.server, remove: false, ...(parsed.tool ? { tool: parsed.tool } : {}) });
          continue;
        }
        if (!catalog.has(name)) return { ok: false, error: `未知的 ${face} 名字 "${name}"` };
        planned.push({ face, name, remove: false });
      }
    }
    const subagentOverrides = edit.subagents?.overrides;
    const plannedOverrides: Array<[string, SubagentLoadoutOverride | null]> = [];
    if (subagentOverrides) {
      const catalog = new Set(this.catalog.subagents);
      for (const [name, value] of Object.entries(subagentOverrides)) {
        if (!catalog.has(name)) return { ok: false, error: `override 未知的子代理 "${name}"` };
        if (value !== null) {
          if (value.model !== undefined && !value.model.includes("/")) {
            return { ok: false, error: `override 模型必须是 "provider/model-id" 形式，收到 "${value.model}"` };
          }
          if (value.thinking !== undefined && !THINKING_LEVELS.has(value.thinking)) {
            return {
              ok: false,
              error: `override thinking 档位 "${value.thinking}" 无效（可选 off/minimal/low/medium/high/xhigh/max）`,
            };
          }
        }
        plannedOverrides.push([name, value]);
      }
    }
    // ── 提交段 ──
    for (const { face, name, remove, tool } of planned) {
      if (tool) {
        // 工具粒度落在自己的集合：编码里带着 server，不进 server 的移除集
        const encoded = `${name}/${tool}`;
        if (remove) this.removedMcpTools.add(encoded);
        else this.removedMcpTools.delete(encoded);
        continue;
      }
      if (remove) this.removedFaces[face].add(name);
      else this.removedFaces[face].delete(name);
    }
    for (const [name, value] of plannedOverrides) {
      if (value === null) {
        this.overrides.delete(name);
        continue;
      }
      const merged = { ...this.overrides.get(name), ...value };
      // 两个字段都省略/清空等于没有 override：直接删，isEmpty 短路才准
      if (merged.model === undefined && merged.thinking === undefined) this.overrides.delete(name);
      else this.overrides.set(name, merged);
    }
    return { ok: true };
  }

  /**
   * 首条 prompt 时注入 createAgentSessionFromServices 的 excludeTools：
   * 被移除的工具名 + 被移除 MCP server 的工具集模式 + 工具粒度移除的
   * 精确名（issue_24；全名优先取目录，缺席时按 SDK 命名规则重建）。
   */
  excludeTools(): string[] {
    const entries = [...this.removedFaces.tools];
    for (const server of this.removedFaces.mcps) {
      entries.push(`mcp__${sanitizeMcpServerSegment(server)}__*`);
    }
    for (const encoded of this.removedMcpTools) {
      const slash = encoded.indexOf("/");
      const server = encoded.slice(0, slash);
      const tool = encoded.slice(slash + 1);
      const full = (this.catalog.mcpTools?.[server] ?? []).find((candidate) => mcpToolShortName(candidate) === tool);
      entries.push(full ?? `mcp__${sanitizeMcpServerSegment(server)}__${tool}`);
    }
    return entries;
  }

  /** 投影给页面（`_zu/loadout/get` 与 set 成功应答同形） */
  projection(editable: boolean): SessionLoadout {
    const face = (id: LoadoutFaceId): LoadoutFace => {
      const available = [...this.catalog[id]];
      const removed = this.removedFaces[id];
      const paths =
        id === "skills"
          ? this.catalog.paths?.skills
          : id === "subagents"
            ? this.catalog.paths?.subagents
            : undefined;
      return {
        available,
        items: available.filter((name) => !removed.has(name)),
        removed: [...removed],
        // 锁定集只在扩展面非空（其余面没有锁定语义）
        locked: id === "extensions" ? available.filter(isLockedExtensionPath) : [],
        // 发现路径随面带出（树分组用）；缺省时名字即路径
        ...(paths ? { paths: { ...paths } } : {}),
      };
    };
    const overrides: Record<string, SubagentLoadoutOverride> = {};
    for (const [name, value] of this.overrides) overrides[name] = { ...value };
    return {
      editable,
      faces: {
        context: face("context"),
        skills: face("skills"),
        tools: face("tools"),
        mcps: {
          ...face("mcps"),
          ...(this.catalog.mcpTools ? { tools: { ...this.catalog.mcpTools } } : {}),
          removedTools: [...this.removedMcpTools],
        },
        extensions: face("extensions"),
        subagents: { ...face("subagents"), overrides },
      },
    };
  }
}

/**
 * attach 时捕捉一次全量目录：上下文/技能/扩展来自装载器（过滤 hidden 扩展），
 * 工具来自会话注册表（`mcp__*` 另入 mcps 面，并按 server 分组成工具目录），
 * MCP server 名与子代理定义从各自目录读。目录是编辑的底稿也是 boot payload
 * 三新面的来源；paths/mcpTools 是 issue_24 树分组与双粒度的底稿。
 */
export function captureLoadoutCatalog(input: {
  services: AgentSessionServices;
  session: Pick<AgentSession, "getAllTools">;
  cwd: string;
  agentDir: string;
  projectTrusted: boolean;
}): LoadoutCatalog {
  const loader = input.services.resourceLoader;
  const extensionPaths = loader
    .getExtensions()
    .extensions.filter((extension) => !extension.hidden)
    .map((extension) => extension.path);
  const skills = loader.getSkills().skills;
  const agents = discoverAgents(input.cwd, input.agentDir, input.projectTrusted);
  const servers = readMcpServerNames(input.agentDir, input.cwd, input.projectTrusted);
  const allToolNames = input.session.getAllTools().map((tool) => tool.name);
  return {
    context: loader.getAgentsFiles().agentsFiles.map((file) => file.path),
    skills: skills.map((skill) => skill.name),
    // 技能的发现路径 = SKILL.md 全路径（loader 的 Skill 自带 filePath）
    paths: {
      skills: Object.fromEntries(skills.map((skill) => [skill.name, skill.filePath])),
      // builtin 定义无文件：给 `builtin:<name>`（来源分组用它），文件定义给全路径
      subagents: Object.fromEntries(agents.map((agent) => [agent.name, agent.path ?? `builtin:${agent.name}`])),
    },
    tools: allToolNames.filter((name) => !isMcpToolName(name)),
    mcps: servers,
    mcpTools: groupMcpToolsByServer(servers, allToolNames),
    extensions: extensionPaths,
    subagents: agents.map((agent) => agent.name),
  };
}

/** 空目录（测试直构 runtime、无 services 时）：六面皆空，编辑无池可动 */
export function emptyLoadoutCatalog(): LoadoutCatalog {
  return { context: [], skills: [], tools: [], mcps: [], extensions: [], subagents: [] };
}

/** SDK 扩展 thinking 梯（pi-ai EXTENDED_THINKING_LEVELS 字面量镜像） */
const EXTENDED_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * 模型实际支持的 thinking 档——镜像 SDK getSupportedThinkingLevels 语义
 * （pi-coding-agent bundle：reasoning ? 扩展梯按 thinkingLevelMap 过滤 : ["off"]；
 * mapped===null 排除；xhigh/max 须显式映射才在）。SDK 根入口未导出该 helper，
 * 按其公开语义镜像（MIT 参考，注明出处）；session.getAvailableThinkingLevels
 * 只给当前模型，override 可选任意目录模型故需 per-model 计算。
 */
export function supportedThinkingLevelsOf(model: {
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, unknown> | null;
}): string[] {
  if (!model.reasoning) return ["off"];
  return EXTENDED_THINKING_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    return level === "xhigh" || level === "max" ? mapped !== undefined : true;
  });
}

/** 目录全模型 → value（provider/id）→ 支持档；loadout subagents 面投影用 */
export function modelLevelsOf(
  models: ReadonlyArray<{ provider: string; id: string; reasoning?: boolean; thinkingLevelMap?: Record<string, unknown> | null }>,
): Record<string, string[]> {
  return Object.fromEntries(models.map((m) => [`${m.provider}/${m.id}`, supportedThinkingLevelsOf(m)]));
}
