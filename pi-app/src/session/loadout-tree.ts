/**
 * 初始化 loadout 六面的树/列表分组（issue_24 + 来源三级分组）：把一面的目录
 * 投影做成行式树——除上下文外的五面按「面 → 作用域 → 提供方 → 条目」三级分组
 * （作用域回答「谁带来的」：项目/用户/内置；提供方回答「最外层的安装单元是
 * 什么」：约定目录、Pi 包、注册出条目的扩展文件、程序内置），上下文多行平铺
 * 绝对路径（flatNodesOf，不分组）。tri-state 与计数（全生效 info 点 / 部分移除
 * warn 点 / 全移除 faint 点 + n/m）也是纯函数，组件只画。
 *
 * 分组规则（contracts 的 LoadoutOrigin；后端口径见 pi-harness loadout.ts 的
 * captureLoadoutCatalog 注释）：
 * - 作用域按 项目 → 用户 → 内置 → 其他 排，只画非空的；「其他」装 origins 里
 *   缺条或形状不对的条目（诚实归组，不猜来源）；
 * - 提供方在作用域内按条目目录序首次出现的次序；条目保持目录序；
 * - 一个作用域只有一个提供方时不单列提供方行——条目直接挂作用域行下，作用域
 *   行带 origin（渲染成该行的说明文字）；
 * - origins 缺席（旧后端）→ 条目原样平铺，与无来源时代一致。
 *
 * 纯函数（不读 store、不碰 DOM）：组件侧 session/loadout/loadout-faces.tsx
 * 消费；分组/计数语义的测试在 loadout-tree.test.ts。
 */
import type { LoadoutFace, LoadoutOrigin, LoadoutScope } from "@steer/pi-contracts";
import { extensionLabel } from "./extension-names";

/** 一条待分组条目：key 是编辑载荷的原始名字，tooltip 是发现全路径，label 是显示名 */
export interface LoadoutTreeEntry {
  key: string;
  tooltip: string;
  label: string;
}

/** 作用域行的取值：契约的三个作用域 + 「其他」（来源缺席/形状不对的诚实归组） */
export type LoadoutGroupScope = LoadoutScope | "other";

/** 一个树节点：children 非空 = 目录行（bold + tri-state 点 + n/m 计数） */
export interface LoadoutTreeNode {
  /** 稳定 key：叶子 = 条目 key（编辑载荷）；作用域行 = `scope:<scope>`；提供方行 = `provider:<scope>:<origin.id>` */
  id: string;
  /** 显示名：作用域行与 builtin/匿名扩展提供方行留空，由组件走 i18n 本地化 */
  label: string;
  /** tooltip：叶子 = 发现全路径；提供方行 = 完整位置（detail ?? id）；作用域行 = 空串（不出 tooltip） */
  path: string;
  children: LoadoutTreeNode[];
  /** 作用域行才有：本行代表的作用域（渲染走 i18n，纯函数不落文案） */
  scope?: LoadoutGroupScope;
  /** 提供方行带来源；作用域行只有一个提供方而被省略时也带（渲染那一行的说明文字） */
  origin?: LoadoutOrigin;
}

/** 作用域的输出次序：项目 → 用户 → 内置 → 其他（其他永远殿后） */
const GROUP_SCOPES: readonly LoadoutGroupScope[] = ["project", "user", "builtin", "other"];

const ORIGIN_SCOPES: readonly string[] = ["project", "user", "builtin"];
const ORIGIN_KINDS: readonly string[] = ["ecosystem", "package", "extension", "builtin"];

/** 来源形状守卫：store 已验过一遍，这里对不可信输入再兜一道（不对就归「其他」） */
function originOf(item: LoadoutTreeNode, origins: Record<string, LoadoutOrigin>): LoadoutOrigin | undefined {
  const origin = origins[item.id];
  if (!origin || typeof origin !== "object") return undefined;
  if (typeof origin.id !== "string" || origin.id === "") return undefined;
  if (!(ORIGIN_SCOPES as readonly string[]).includes(origin.scope)) return undefined;
  if (!(ORIGIN_KINDS as readonly string[]).includes(origin.kind)) return undefined;
  return origin;
}

/** 提供方行：显示名按种类（ecosystem/package 用 label、缺省回 id；extension 匿名
 * 与 builtin 留空由组件本地化兜底），tooltip = 完整位置（detail ?? id） */
function providerRow(scope: LoadoutGroupScope, origin: LoadoutOrigin, items: LoadoutTreeNode[]): LoadoutTreeNode {
  let label = "";
  if (origin.kind === "extension") label = extensionLabel(origin.id) ?? "";
  else if (origin.kind !== "builtin") label = origin.label ?? origin.id;
  return {
    id: `provider:${scope}:${origin.id}`,
    label,
    path: origin.detail ?? origin.id,
    origin,
    children: items,
  };
}

/**
 * 来源三级分组：条目节点 → 作用域行 → 提供方行 → 条目。origins 缺席（旧后端）
 * 原样返回（平铺）；条目 id 是 origins 的键（路径面 = 编辑载荷原始名字，mcps =
 * server 名），绝不改写——testID 与编辑载荷都靠它。
 */
export function groupByOrigin(
  items: readonly LoadoutTreeNode[],
  origins: Record<string, LoadoutOrigin> | undefined,
): LoadoutTreeNode[] {
  if (!origins) return [...items];
  // 作用域桶：按条目目录序填（提供方 = 首次出现序；Map 保序）
  const buckets = new Map<LoadoutGroupScope, { providers: Map<string, { origin: LoadoutOrigin; items: LoadoutTreeNode[] }>; loose: LoadoutTreeNode[] }>();
  const bucketOf = (scope: LoadoutGroupScope) => {
    const existing = buckets.get(scope);
    if (existing) return existing;
    const bucket = {
      providers: new Map<string, { origin: LoadoutOrigin; items: LoadoutTreeNode[] }>(),
      loose: [] as LoadoutTreeNode[],
    };
    buckets.set(scope, bucket);
    return bucket;
  };
  for (const item of items) {
    const origin = originOf(item, origins);
    if (!origin) {
      bucketOf("other").loose.push(item);
      continue;
    }
    const bucket = bucketOf(origin.scope);
    const provider = bucket.providers.get(origin.id);
    if (provider) provider.items.push(item);
    else bucket.providers.set(origin.id, { origin, items: [item] });
  }
  const tree: LoadoutTreeNode[] = [];
  for (const scope of GROUP_SCOPES) {
    const bucket = buckets.get(scope);
    if (!bucket) continue; // 只画非空作用域
    // 省略规则：单提供方（且没有归「其他」的散条）不单列提供方行，条目直接挂
    // 作用域行下，origin 带上供渲染说明文字
    const single = bucket.providers.size === 1 && bucket.loose.length === 0
      ? [...bucket.providers.values()][0]
      : undefined;
    const children = single
      ? single.items
      : [
          ...[...bucket.providers.values()].map((provider) => providerRow(scope, provider.origin, provider.items)),
          ...bucket.loose,
        ];
    tree.push({
      id: `scope:${scope}`,
      label: "",
      path: "",
      scope,
      ...(single ? { origin: single.origin } : {}),
      children,
    });
  }
  return tree;
}

/** MCP 树：server → 工具（server 无工具目录 = 叶子行）；保持 server 目录序 */
export function buildMcpTree(
  servers: readonly string[],
  tools: Record<string, string[]> | undefined,
): LoadoutTreeNode[] {
  return servers.map((server) => {
    const fullNames = tools?.[server] ?? [];
    if (fullNames.length === 0) {
      return { id: server, label: server, path: server, children: [] };
    }
    return {
      id: server,
      label: server,
      path: server,
      children: fullNames.map((full) => {
        const short = shortMcpToolName(full);
        return { id: `${server}/${short}`, label: short, path: full, children: [] };
      }),
    };
  });
}

/** `mcp__<server>__<tool>` 全名的短名（与 harness 的 mcpToolShortName 同式） */
export function shortMcpToolName(fullName: string): string {
  if (!fullName.startsWith("mcp__")) return fullName;
  const rest = fullName.slice("mcp__".length);
  const index = rest.indexOf("__");
  return index > 0 ? rest.slice(index + 2) : fullName;
}

// ── 六面的条目源（名字 → 条目 → 叶子节点） ─────────────────────────────

/**
 * 路径面（skills/extensions/subagents）的条目源。扩展面走 extension-names
 * 归一（匿名 `<inline:N>` 滤掉不画不计入计数，issue #12）；编辑仍送原始
 * path。skills 的 tooltip = SKILL.md 全路径、subagents = 定义文件全路径
 * （builtin 无文件由 harness 给 `builtin:<name>` 前缀；旧投影缺 paths 时名字
 * 即路径）。
 */
export function pathEntriesOf(face: "skills" | "extensions" | "subagents", data: LoadoutFace): LoadoutTreeEntry[] {
  const paths = data.paths ?? {};
  const entries: LoadoutTreeEntry[] = [];
  for (const name of data.available) {
    if (face === "extensions") {
      const label = extensionLabel(name);
      if (!label) continue; // 匿名 inline：不画不计
      entries.push({ key: name, tooltip: name, label });
      continue;
    }
    const discovered = paths[name] ?? name;
    entries.push({ key: name, tooltip: discovered, label: name });
  }
  return entries;
}

/** 平铺面（Tools）的条目源：名字即行 */
export function flatEntriesOf(data: LoadoutFace): LoadoutTreeEntry[] {
  return data.available.map((name) => ({ key: name, tooltip: name, label: name }));
}

/** 条目压成叶子节点：id = 编辑载荷的原始名字、label = 显示名、path = tooltip 全路径 */
export function leafNodesOf(entries: readonly LoadoutTreeEntry[]): LoadoutTreeNode[] {
  return entries.map((entry) => ({ id: entry.key, label: entry.label, path: entry.tooltip, children: [] }));
}

/**
 * 平铺面的节点：一行一个、不建树。上下文面用它——名字就是文件的绝对路径，
 * 多行平铺直接画整条路径（两三个文件的面里按目录建树只是多一层点击，还得把
 * 目录和文件名拼起来才知道文件在哪）。
 */
export function flatNodesOf(names: readonly string[]): LoadoutTreeNode[] {
  return names.map((name) => ({ id: name, label: name, path: name, children: [] }));
}

// ── mcps 分组行的批量键（批量单位是 server，不是工具） ─────────────────

/**
 * mcps 面作用域/提供方分组行 × 的批量键：组里还有生效工具（或生效的无工具
 * server）的 server 名——× 送 server 粒度一次移除整台 server；某台 server 的
 * 生效叶子全被锁定时不收（与目录 × 跳过锁定同语义）。removed 是 server 粒度
 * 判据（removedLike：工具键或其 server 名任一命中即算移除）。
 */
export function activeServerKeys(
  servers: readonly LoadoutTreeNode[],
  removed: RemovedLike,
  locked: ReadonlySet<string>,
): string[] {
  return servers
    .filter((server) => activeLeafKeys(server, removed, locked).length > 0)
    .map((server) => server.id);
}

/**
 * mcps 面作用域/提供方分组行 ⟲ 的批量键：整体移除的 server 只送 server 名，
 * 部分移除的 server 只送已移除的工具键（`server/tool`）——绝不把分组行的 id
 * 当载荷。removed 是 server 名的移除集合（非组合判据）。
 */
export function removedServerKeys(
  servers: readonly LoadoutTreeNode[],
  removed: RemovedLike,
  removedTools: ReadonlySet<string>,
): string[] {
  const keys: string[] = [];
  for (const server of servers) {
    if (removed.has(server.id)) {
      keys.push(server.id);
      continue;
    }
    for (const tool of server.children) {
      if (removedTools.has(tool.id)) keys.push(tool.id);
    }
  }
  return keys;
}

// ── tri-state 与计数 ────────────────────────────────────────────────

/** 移除判据的最小形状（真集合或 mcps 的双粒度组合判据都满足） */
export interface RemovedLike {
  has(key: string): boolean;
}

/** 一个子树的状态：叶子总数与已移除数（目录 tri-state 与 n/m 计数的底稿） */
export interface SubtreeStats {
  total: number;
  off: number;
}

/** 子树统计：removed 是叶子 key（编辑载荷名）的移除判据 */
export function subtreeStats(node: LoadoutTreeNode, removed: RemovedLike): SubtreeStats {
  if (node.children.length === 0) {
    return { total: 1, off: removed.has(node.id) ? 1 : 0 };
  }
  return node.children.reduce(
    (sum, child) => {
      const stats = subtreeStats(child, removed);
      return { total: sum.total + stats.total, off: sum.off + stats.off };
    },
    { total: 0, off: 0 },
  );
}

/** 子树里生效（未移除）叶子的 key 集合（目录 × 的批量 remove 载荷，穿透分组行） */
export function activeLeafKeys(node: LoadoutTreeNode, removed: RemovedLike, locked: ReadonlySet<string>): string[] {
  if (node.children.length === 0) {
    return !removed.has(node.id) && !locked.has(node.id) ? [node.id] : [];
  }
  return node.children.flatMap((child) => activeLeafKeys(child, removed, locked));
}

/** 子树里已移除叶子的 key 集合（目录 ⟲ 的批量 add 载荷，穿透分组行） */
export function removedLeafKeys(node: LoadoutTreeNode, removed: RemovedLike): string[] {
  if (node.children.length === 0) return removed.has(node.id) ? [node.id] : [];
  return node.children.flatMap((child) => removedLeafKeys(child, removed));
}

/** 子树里是否有锁定叶子（目录 × 的 tooltip 是否要说明跳过锁定） */
export function hasLockedLeaf(node: LoadoutTreeNode, locked: ReadonlySet<string>): boolean {
  if (node.children.length === 0) return locked.has(node.id);
  return node.children.some((child) => hasLockedLeaf(child, locked));
}

/**
 * 定稿态视图剪除（issue_24 开放问题定稿「剪除」）：已移除叶子与全移除子树
 * 从只读树里拿掉（生效面只读，非灰显留痕）——被剪空的提供方行与作用域行
 * 随之消失。
 */
export function pruneRemoved(nodes: readonly LoadoutTreeNode[], removed: RemovedLike): LoadoutTreeNode[] {
  const kept: LoadoutTreeNode[] = [];
  for (const node of nodes) {
    if (node.children.length === 0) {
      if (!removed.has(node.id)) kept.push(node);
      continue;
    }
    const children = pruneRemoved(node.children, removed);
    if (children.length > 0) kept.push({ ...node, children });
  }
  return kept;
}
