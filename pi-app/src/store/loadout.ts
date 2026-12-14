/**
 * session 初始化 loadout 投影（issue_21 阶段 B）：六面（Context/Skills/Tools/
 * MCPs/Extensions/Subagents）的会话级编辑状态（contracts 的 SessionLoadout）。
 *
 * - 拉取（`_zu/loadout/get`）：boot resources 到达（sessions.ts 的 boot 专线）
 *   与 open（loadSnapshot）时各拉一次；旧后端/只读镜像没有这条命令，拉不到
 *   就不建投影——没有面板就是诚实的结果。
 * - 编辑（`_zu/loadout/set`）：移除/加回与 subagent override 都送后端权威，
 *   应答（成功同形返回更新后的投影）落投影即时画——不做乐观补丁（照
 *   writeTodo 的纪律）；boot 不重放（harness 侧 pending loadout，编辑不重跑
 *   resources 阶段）。editable=false（首条消息已定稿）时后端整条拒绝，页面
 *   的编辑入口本就不渲染，这里只兜住竞态。
 *
 * 应答是后端送来的不可信输入：先验形状（loadoutStateOf），宁缺毋错——不让
 * 组件对缺字段抛异常。RPC 语义见 contracts/src/zu.ts 的 loadout 一节。
 */
import { signal } from "@preact/signals-core";
import type {
  LoadoutFace,
  LoadoutFaceEdit,
  LoadoutFaceId,
  LoadoutMcpsFace,
  LoadoutOrigin,
  LoadoutSetCommand,
  SessionLoadout,
  SubagentLoadoutOverride,
} from "@steer/pi-contracts";
import { boundId, clientOf, sessionReadOnly } from "./sessions";
import { clearSectionStates } from "./loadout-view";

/** 六个面，顺序即面板的分区次序（contracts 的 faces 键序） */
export const LOADOUT_FACE_IDS: readonly LoadoutFaceId[] = [
  "context",
  "skills",
  "tools",
  "mcps",
  "extensions",
  "subagents",
];

/** 一个会话的 loadout 投影：editable 驱动编辑/锁定态，faces 是六面 */
export interface SessionLoadoutState {
  editable: boolean;
  faces: SessionLoadout["faces"];
}

/** 每个会话的 loadout 投影，按 pi 会话 id */
export const sessionLoadouts = signal<Record<string, SessionLoadoutState>>({});

/** 一个会话的 loadout 投影；还没有任何应答时 undefined（面板不画） */
export function loadoutFor(id: string | null | undefined): SessionLoadoutState | undefined {
  return id ? sessionLoadouts.value[id] : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** 字符串数组或 null（形状不对就丢） */
function stringListOf(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? (value as string[]) : null;
}

/** 名字 → 字符串的映射或 null（形状不对就丢）；缺席合法（undefined 直通） */
function stringMapOf(value: unknown): Record<string, string> | null | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  const map: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") return null;
    map[key] = entry;
  }
  return map;
}

/** 名字 → 字符串数组的映射或 null（形状不对就丢）；缺席合法 */
function stringListMapOf(value: unknown): Record<string, string[]> | null | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  const map: Record<string, string[]> = {};
  for (const [key, entry] of Object.entries(value)) {
    const list = stringListOf(entry);
    if (!list) return null;
    map[key] = list;
  }
  return map;
}

/** 一条来源的最小形状（contracts 的 LoadoutOrigin）：scope/kind/id 必给且取值
 *  合法，label/detail/via 可选字符串；形状不对返回 null */
function originOf(raw: unknown): LoadoutOrigin | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string" || raw.id === "") return null;
  if (raw.scope !== "project" && raw.scope !== "user" && raw.scope !== "builtin") return null;
  if (raw.kind !== "ecosystem" && raw.kind !== "package" && raw.kind !== "extension" && raw.kind !== "builtin") return null;
  if (raw.label !== undefined && typeof raw.label !== "string") return null;
  if (raw.detail !== undefined && typeof raw.detail !== "string") return null;
  if (raw.via !== undefined && raw.via !== "npm" && raw.via !== "git" && raw.via !== "local") return null;
  const origin: LoadoutOrigin = { scope: raw.scope, kind: raw.kind, id: raw.id };
  if (raw.label !== undefined) origin.label = raw.label;
  if (raw.detail !== undefined) origin.detail = raw.detail;
  if (raw.via !== undefined) origin.via = raw.via;
  return origin;
}

/**
 * 名字 → 来源的映射（作用域 → 提供方分组用）：缺席合法（旧后端，页面平铺
 * 兜底）；在场则**任一条**形状不对整张丢（平铺兜底），与「富化在场则形状
 * 须对」的纪律一致。只保留 available 里的名字——投影外的名字画不到，不收。
 */
function originsOf(
  value: unknown,
  available: readonly string[],
): Record<string, LoadoutOrigin> | null | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  const origins: Record<string, LoadoutOrigin> = {};
  for (const [name, entry] of Object.entries(value)) {
    const origin = originOf(entry);
    if (!origin) return null;
    if (available.includes(name)) origins[name] = origin;
  }
  return origins;
}

/** 一面的最小形状：四件套全是字符串数组；paths/origins 可选富化（分组用，issue_24）。
 *  origins 在场但形状不对时丢整张（平铺兜底），面本身照收——分组只是富化，不能
 *  因它把整条投影拒掉 */
function faceOf(raw: unknown): LoadoutFace | null {
  if (!isRecord(raw)) return null;
  const available = stringListOf(raw.available);
  const items = stringListOf(raw.items);
  const removed = stringListOf(raw.removed);
  const locked = stringListOf(raw.locked);
  if (!available || !items || !removed || !locked) return null;
  const paths = stringMapOf(raw.paths);
  if (paths === null) return null;
  const origins = originsOf(raw.origins, available);
  return {
    available,
    items,
    removed,
    locked,
    ...(paths ? { paths } : {}),
    ...(origins ? { origins } : {}),
  };
}

/** mcps 面在四件套之外另有 tools 目录与 removedTools（双粒度，issue_24） */
function mcpsFaceOf(raw: unknown): LoadoutMcpsFace | null {
  const base = faceOf(raw);
  if (!base || !isRecord(raw)) return null;
  const tools = stringListMapOf(raw.tools);
  if (tools === null) return null;
  const removedTools = raw.removedTools === undefined ? undefined : stringListOf(raw.removedTools);
  if (removedTools === null) return null;
  return { ...base, ...(tools ? { tools } : {}), ...(removedTools ? { removedTools } : {}) };
}

/** subagent override：{ model?, thinking? }，值须是字符串；其余形状丢 null 条目 */
function overridesOf(raw: unknown): Record<string, SubagentLoadoutOverride> | null {
  if (!isRecord(raw)) return null;
  const overrides: Record<string, SubagentLoadoutOverride> = {};
  for (const [name, entry] of Object.entries(raw)) {
    if (entry === null || entry === undefined) continue; // 只含已设置者；null 条目不收
    if (!isRecord(entry)) return null;
    const override: SubagentLoadoutOverride = {};
    if (entry.model !== undefined) {
      if (typeof entry.model !== "string") return null;
      override.model = entry.model;
    }
    if (entry.thinking !== undefined) {
      if (typeof entry.thinking !== "string") return null;
      override.thinking = entry.thinking;
    }
    overrides[name] = override;
  }
  return overrides;
}

/**
 * 线上的 loadout 是不可信输入：editable 布尔 + 六面全过最小形状（subagents
 * 另带 overrides 记录）。任何一面形状不对整体判 null——投影要么完整、要么没有。
 */
export function loadoutStateOf(raw: unknown): SessionLoadoutState | null {
  if (!isRecord(raw) || typeof raw.editable !== "boolean" || !isRecord(raw.faces)) return null;
  const context = faceOf(raw.faces.context);
  const skills = faceOf(raw.faces.skills);
  const tools = faceOf(raw.faces.tools);
  const mcps = mcpsFaceOf(raw.faces.mcps);
  const extensions = faceOf(raw.faces.extensions);
  const subagents = faceOf(raw.faces.subagents);
  if (!context || !skills || !tools || !mcps || !extensions || !subagents) return null;
  const overrides = overridesOf((raw.faces.subagents as Record<string, unknown> | undefined)?.overrides);
  if (!overrides) return null;
  // levels 可选富化（旧后端缺省）；在场则形状须对（record of string[]），不对整体 null
  const levelsRaw = (raw.faces.subagents as Record<string, unknown> | undefined)?.levels;
  let levels: Record<string, string[]> | undefined;
  if (levelsRaw !== undefined) {
    if (!isRecord(levelsRaw)) return null;
    levels = {};
    for (const [key, value] of Object.entries(levelsRaw)) {
      if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) return null;
      levels[key] = value as string[];
    }
  }
  return {
    editable: raw.editable,
    faces: { context, skills, tools, mcps, extensions, subagents: { ...subagents, overrides, ...(levels ? { levels } : {}) } },
  };
}

/**
 * 投影落库的唯一入口：定稿转换（editable true→false，首条 prompt 受理后的
 * 应答）在这里清该会话的分区显式开合记录——定稿一刻全部分区回到默认全折叠
 * （User 定案）。放在 store 而不是横幅组件：横幅会被 List 窗口化卸载，卸载
 * 期间到达的定稿应答就没观察者了，回到会话时分区还停在展开（评审 M2）；
 * false→true 不会发生，不处理；历史会话 editable=false 起步、记录为空，天然
 * 全折叠。
 */
function patchLoadout(id: string, state: SessionLoadoutState): void {
  const before = sessionLoadouts.value[id];
  sessionLoadouts.value = { ...sessionLoadouts.value, [id]: state };
  if (before?.editable === true && state.editable === false) clearSectionStates(id);
}

/**
 * 应答里的 data 是后端送来的不可信输入（同 sessions.ts 的 dataOf 纪律）：
 * 先取出再交给 loadoutStateOf 验形状，不让组件对缺字段抛异常。
 */
function dataOf(response: unknown): unknown {
  const data = (response as { data?: unknown }).data;
  return typeof data === "object" && data !== null ? data : null;
}

/**
 * `_zu/loadout/get` 的拉取代次（每会话一个）：同一会话只认**最后发出**的那次
 * 应答。三处触发（boot resources、open 快照、prompt ACK 定稿）可以叠在一起，
 * 旧的 `editable:true` 应答若比新的 `editable:false` 晚到，投影会被翻回编辑
 * 态、把刚清掉的分区开合又画成全展开——「定稿即全折叠」的不变量靠代次闸守。
 * 换桥（unbind）时一并作废：旧桥的应答再也不能落投影。
 */
const loadoutPulls = new Map<string, number>();

/** 作废全部在途拉取（unbind / resetStore 调） */
export function resetLoadoutRequests(): void {
  loadoutPulls.clear();
}

/**
 * 拉一次 loadout 投影（照 loadPlan 的纪律：client.request → 验形状 → patch）。
 * 只读镜像（子代理页签）没有 loadout 面，预取闸先拦下；拉不到（旧后端、
 * 进程刚死）就不建投影。可重复调用：幂等投影，晚到应答按后到覆盖——但只限
 * **最后一次发出的拉取**（代次闸，见 loadoutPulls）。
 */
export async function loadSessionLoadout(id: string): Promise<void> {
  const client = clientOf();
  // 只读镜像没有 loadout 面（`_zu/loadout/get` 会被逐条回绝），同 loadSubagents 拦下
  if (!client || sessionReadOnly.value) return;
  const pull = (loadoutPulls.get(id) ?? 0) + 1;
  loadoutPulls.set(id, pull);
  try {
    const response = await client.request({ type: "_zu/loadout/get" });
    // 已发出更新的拉取（或在途）：本次应答作废，不让旧投影盖回新投影
    if (loadoutPulls.get(id) !== pull) return;
    const state = loadoutStateOf(dataOf(response));
    if (!state) return;
    patchLoadout(id, state);
  } catch {
    // 未决命令被作废/旧后端：没有面板就是诚实的结果，下一次装载再拉
  }
}

/**
 * 一面的移除/加回编辑（`_zu/loadout/set`）。成功以应答的投影更新投影
 * （后端是权威，应答即最新投影）；失败（锁定项/未知名字/已定稿）与传输失败
 * 返回 false——投影不动，UI 不变。
 */
export async function editLoadoutFace(id: string, face: LoadoutFaceId, edit: LoadoutFaceEdit): Promise<boolean> {
  return sendLoadoutSet(id, { [face]: edit });
}

/**
 * 一个子代理的本对话 override（`_zu/loadout/set` 的 subagents.overrides）：
 * override 为 null 表示清除该名的 override（恢复默认：定义 frontmatter >
 * captain 默认）。成功以应答的投影更新投影；失败返回 false。
 */
export async function setSubagentOverride(
  id: string,
  name: string,
  override: SubagentLoadoutOverride | null,
): Promise<boolean> {
  return sendLoadoutSet(id, { subagents: { overrides: { [name]: override } } });
}

/** `_zu/loadout/set` 的载荷：只带要改的面（contracts 的 LoadoutSetCommand 去掉 type/id） */
type LoadoutSetPayload = Partial<
  Pick<LoadoutSetCommand, "context" | "skills" | "tools" | "mcps" | "extensions" | "subagents">
>;

/** set 的公共道：boundId 守卫 + 应答投影回填；应答形状不对按失败处理 */
async function sendLoadoutSet(id: string, payload: LoadoutSetPayload): Promise<boolean> {
  const client = clientOf();
  if (!client || boundId.value !== id || sessionReadOnly.value) return false;
  try {
    const reply = await client.request({ type: "_zu/loadout/set", ...payload });
    const state = loadoutStateOf(dataOf(reply));
    if (!state) return false;
    patchLoadout(id, state);
    return true;
  } catch {
    // 后端拒受理（锁定/未知名字/已定稿）或传输失败：投影不动
    return false;
  }
}
