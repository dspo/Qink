/**
 * 初始化 loadout 六面的树/列表分组（issue_24）：把一面的目录投影（名字 +
 * 发现路径）做成行式树——路径面（Context/Skills/Extensions/Subagents）按
 * 发现路径建树（多根、中间目录、同名叶子不同根互不混淆），MCPs 按
 * server→工具建树，Tools 平铺（无分隔符的名字 = 顶层叶子行）。tri-state 与
 * 计数（全生效 info 点 / 部分移除 warn 点 / 全移除 faint 点 + n/m）也是
 * 纯函数，组件只画。
 *
 * 建树规则（对齐批准原型 loadout-tree-mockup.html v2.1）：
 * - 路径按两种分隔符切段，叶子挂在最后一段；目录节点在「单链」上压缩
 *   （每个中途目录只有一条子链时并入父标签，遇到分叉或叶子停）——发现根
 *   （如 `~/.agents/skills`）自然成为一个根，与原型同构；
 * - 插件 cache 的版本段（`0.2.10` 一类）在压缩链上折进父标签（`x@0.2.10`）；
 * - 无分隔符的方案路径（`<inline:…>`、`builtin:…`）按前缀归入各自的合成组根；
 * - 叶与目录都保持目录发现序（投影数组的顺序），不重排。
 *
 * 纯函数（不读 store、不碰 DOM）：组件侧 init-loadout.tsx 消费；
 * 分组/计数语义的测试在 loadout-tree.test.ts。
 */
import type { LoadoutFace, LoadoutMcpsFace } from "@steer/pi-contracts";
import { extensionLabel } from "./extension-names";

/** 一条待分组条目：key 是编辑载荷的原始名字，treePath 决定挂在哪，tooltip 是全路径 */
export interface LoadoutTreeEntry {
  key: string;
  treePath: string;
  tooltip: string;
  label: string;
}

/** 一个树节点：children 非空 = 目录行（bold + tri-state 点 + n/m 计数） */
export interface LoadoutTreeNode {
  /** 稳定 key：叶子 = 条目 key（编辑载荷）；目录 = 代表的路径前缀 */
  id: string;
  label: string;
  /** tooltip：叶子 = 发现全路径；目录 = 其代表的前缀 */
  path: string;
  children: LoadoutTreeNode[];
}

/** 两种分隔符都认（Linux 上也可能收到 Windows 路径，与 extension-names 同口径） */
function splitSegments(path: string): Array<{ name: string; prefix: string }> {
  const parts: Array<{ name: string; prefix: string }> = [];
  let start = 0;
  for (let index = 0; index < path.length; index++) {
    const ch = path[index];
    if (ch === "/" || ch === "\\") {
      if (index > start) parts.push({ name: path.slice(start, index), prefix: path.slice(0, index) });
      start = index + 1;
    }
  }
  if (start < path.length) parts.push({ name: path.slice(start), prefix: path });
  return parts;
}

/** 路径的目录部分（最后一段之前）；没有目录段返回空串 */
export function dirnameOf(path: string): string {
  const parts = splitSegments(path);
  return parts.length >= 2 ? parts[parts.length - 2]!.prefix : "";
}

/** 路径的基名（最后一段；两种分隔符都认） */
function basenameOf(path: string): string {
  const parts = splitSegments(path);
  return parts[parts.length - 1]?.name ?? path;
}

/** 插件 cache 的版本段：压缩链上折进父标签（开放问题定稿「折进包名」） */
const VERSION_SEGMENT = /^[vV]?\d+(\.\d+){1,3}$/;

/** 建树的中间态：段名 → 子节点，叶子挂在本段 */
interface DraftNode {
  segment: string;
  prefix: string;
  /** 显示标签：首段 = 前缀（绝对路径带头斜杠）；合并链拼段；版本段折成 @ */
  label: string;
  /** 合成组根的固定标签（<inline: / builtin:），不参与压缩拼段 */
  labelOverride?: string;
  children: Map<string, DraftNode>;
  leaves: LoadoutTreeEntry[];
}

function draftOf(map: Map<string, DraftNode>, segment: string, prefix: string): DraftNode {
  const existing = map.get(segment);
  if (existing) return existing;
  const node: DraftNode = { segment, prefix, label: prefix, children: new Map(), leaves: [] };
  map.set(segment, node);
  return node;
}

/** 子段与父标签拼接用的分隔符：取子段前缀里紧邻子段的那一个字符（`/` 或
 * `\`），让 Windows 路径的压缩链标签保持 `C:\Users\x` 而不是 `C:/Users/x` */
function separatorBefore(node: DraftNode): string {
  const index = node.prefix.length - node.segment.length - 1;
  const separator = index >= 0 ? node.prefix[index] : undefined;
  return separator === "\\" ? "\\" : "/";
}

/** 压缩单链：目录没有叶子且只有一条目录子链时并入标签（版本段折成 @x.y.z） */
function compressDraft(node: DraftNode): void {
  while (node.leaves.length === 0 && node.children.size === 1) {
    const child = [...node.children.values()][0]!;
    if (child.leaves.length === 0 && child.children.size >= 1) {
      // 子是纯目录：并入标签与子树后继续看能不能再并（遇到分叉或叶子停）
      node.label = VERSION_SEGMENT.test(child.segment)
        ? `${node.label}@${child.segment}`
        : `${node.label}${separatorBefore(child)}${child.segment}`;
      node.prefix = child.prefix;
      node.children = child.children;
      continue;
    }
    break;
  }
}

/**
 * 段节点 → 树行。首段（isRoot）永远包成目录行（原型的「发现根」语义，单
 * 叶也包——位置信息不丢）；深层纯叶子段直接出叶行（叶子不套同名目录），
 * 多叶/有子段/方案组根出目录行。
 */
function toTreeNodes(node: DraftNode, isRoot = false): LoadoutTreeNode[] {
  compressDraft(node);
  const leafRows = () =>
    node.leaves.map((leaf) => ({ id: leaf.key, label: leaf.label, path: leaf.tooltip, children: [] }) as LoadoutTreeNode);
  if (!isRoot && !node.labelOverride && node.children.size === 0 && node.leaves.length <= 1) {
    return leafRows();
  }
  const children: LoadoutTreeNode[] = [...leafRows()];
  for (const child of node.children.values()) {
    children.push(...toTreeNodes(child));
  }
  return [
    {
      // 目录 id = 代表的路径前缀（同前缀只出现一次；折叠后 prefix 已是链尾）
      id: node.prefix || node.segment,
      label: node.labelOverride ?? node.label,
      path: node.prefix || node.segment,
      children,
    },
  ];
}

/** 无分隔符的方案路径归组：宿主 inline 与内置各一个合成组根，其余顶层散叶 */
const SCHEME_GROUPS: Array<{ test: (path: string) => boolean; groupKey: string }> = [
  { test: (path) => path.startsWith("<inline:"), groupKey: "<inline:" },
  { test: (path) => path.startsWith("builtin:"), groupKey: "builtin:" },
];

/**
 * 路径面建树：多根（发现根各自成树）、中间目录保留（分叉处停住压缩）、
 * 同名叶子不同根互不混淆（各自路径前缀为身份）。条目顺序 = 目录发现序。
 */
export function buildPathTree(entries: readonly LoadoutTreeEntry[]): LoadoutTreeNode[] {
  const roots = new Map<string, DraftNode>();
  const schemeRoots = new Map<string, DraftNode>();
  const loose: LoadoutTreeEntry[] = [];
  for (const entry of entries) {
    if (!entry.treePath) continue;
    const parts = splitSegments(entry.treePath);
    if (parts.length <= 1) {
      // 无分隔符：方案前缀归组，其余（纯名字，如 Tools 面）顶层散叶
      const scheme = SCHEME_GROUPS.find((candidate) => candidate.test(entry.treePath));
      if (scheme) {
        const root = draftOf(schemeRoots, scheme.groupKey, scheme.groupKey);
        root.labelOverride = scheme.groupKey;
        root.leaves.push(entry);
      } else {
        loose.push(entry);
      }
      continue;
    }
    let map = roots;
    let node: DraftNode | undefined;
    for (let index = 0; index < parts.length; index++) {
      const part = parts[index]!;
      const last = index === parts.length - 1;
      if (last) {
        // 叶挂在本段节点上（标签用条目自己的显示名）
        node = draftOf(map, part.name, part.prefix);
        node.leaves.push(entry);
      } else {
        node = draftOf(map, part.name, part.prefix);
        map = node.children;
      }
    }
  }
  const tree: LoadoutTreeNode[] = loose.map((entry) => ({
    id: entry.key,
    label: entry.label,
    path: entry.tooltip,
    children: [],
  }));
  for (const root of schemeRoots.values()) tree.push(...toTreeNodes(root));
  for (const root of roots.values()) tree.push(...toTreeNodes(root));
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

// ── 六面的条目源（名字 → 发现路径 → 条目） ─────────────────────────────

/**
 * 路径面（context/skills/extensions/subagents）的条目源。扩展面走
 * extension-names 归一（匿名 `<inline:N>` 滤掉不画不计入计数，issue #12）；
 * 编辑仍送原始 path。skills 的分组路径 = SKILL.md 的目录（叶子 = 技能名，
 * 不画一层同名目录）；tooltip 保持文件全路径。
 */
export function pathEntriesOf(face: "context" | "skills" | "extensions" | "subagents", data: LoadoutFace): LoadoutTreeEntry[] {
  const paths = data.paths ?? {};
  const entries: LoadoutTreeEntry[] = [];
  for (const name of data.available) {
    if (face === "extensions") {
      const label = extensionLabel(name);
      if (!label) continue; // 匿名 inline：不画不计
      entries.push({ key: name, treePath: name, tooltip: name, label });
      continue;
    }
    if (face === "skills") {
      const discovered = paths[name] ?? name;
      entries.push({ key: name, treePath: dirnameOf(discovered) || name, tooltip: discovered, label: name });
      continue;
    }
    if (face === "context") {
      entries.push({ key: name, treePath: name, tooltip: name, label: basenameOf(name) });
      continue;
    }
    // subagents：paths 缺名（builtin 无文件由 harness 给 builtin: 前缀；旧
    // 投影缺 paths 时）名字即路径
    const discovered = paths[name] ?? name;
    entries.push({ key: name, treePath: discovered, tooltip: discovered, label: name });
  }
  return entries;
}

/** 平铺面（Tools）的条目源：名字即行（无树） */
export function flatEntriesOf(data: LoadoutFace): LoadoutTreeEntry[] {
  return data.available.map((name) => ({ key: name, treePath: name, tooltip: name, label: name }));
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

/** 子树里生效（未移除）叶子的 key 集合（目录 × 的批量 remove 载荷） */
export function activeLeafKeys(node: LoadoutTreeNode, removed: RemovedLike, locked: ReadonlySet<string>): string[] {
  if (node.children.length === 0) {
    return !removed.has(node.id) && !locked.has(node.id) ? [node.id] : [];
  }
  return node.children.flatMap((child) => activeLeafKeys(child, removed, locked));
}

/** 子树里已移除叶子的 key 集合（目录 ⟲ 的批量 add 载荷） */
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
 * 从只读树里拿掉（生效面只读，非灰显留痕）。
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
