/**
 * 装载块的六面树/列表（设计规格 §9.5）：转录开头那块内容里的六个分区，按
 * contracts 的面键序**堆叠**（不是 tab：切一次 tab 换一次高度，在对话里没有
 * 意义；六面同屏、各自可折叠，高度变化与展开一条工具行同性质）。v1 的
 * session/init-loadout.tsx 是行为规格，两态同 UI——editable=true 编辑态
 * （hover 控件 ×/⟲/⚙、已移除 faint+删除线可见可恢复、tri-state 随移除比例）/
 * editable=false 定稿只读（控件消失、折叠保留、「已定稿·只读」锁标、已移除项
 * 剪除、tri-state 恒 info、计数只给生效数）。
 *
 * 六面次序 = contracts 的 faces 键序（LOADOUT_FACE_IDS）；除上下文外的五面按
 * 「面 → 作用域 → 提供方 → 条目」三级分组（contracts 的 LoadoutOrigin：作用域
 * = 项目/用户/内置，提供方 = 约定目录/Pi 包/扩展文件/内置；单提供方作用域省略
 * 提供方行，条目直接挂作用域行下；旧后端没有 origins 时平铺兜底）、MCPs 按
 * server→工具双粒度再套来源分组、上下文多行平铺绝对路径——分组/计数的纯函数
 * 都在 session/loadout-tree.ts（保留模块，不搬）。编辑一律走 store/loadout 的
 * editLoadoutFace / setSubagentOverride（`_zu/loadout/set`，应答即投影）。
 *
 * 开合位（分区与行两级）per-session per-face 存 store/loadout-view，缺省
 * 随 editable（编辑态全展开、定稿态全折叠）；行级缺省展开——后代叶子不超过
 * LOADOUT_COLLAPSE_ABOVE 的分组行，打开一个面就看得到全部条目；超过的缺省
 * 收起，长清单靠折叠消化。子代理配置弹层的开位只存本组件的局部 state，换
 * sessionId 复位（v1 的 openPop 同款纪律，评审 nit 17）。
 */
import { useEffect, useState } from "react";
import type {
  LoadoutFaceId,
  LoadoutMcpsFace,
  LoadoutOrigin,
  LoadoutSubagentsFace,
  SessionLoadout,
  SubagentLoadoutOverride,
} from "@steer/pi-contracts";
import { useRef, type MouseEvent as ReactMouseEvent } from "react";
import { editLoadoutFace, LOADOUT_FACE_IDS } from "@/store/loadout";
import { rowCollapsed, sectionOpen, toggleRowCollapsed, toggleSection } from "@/store/loadout-view";
import { K, t } from "@/ui/i18n";
import { useReactive } from "@/ui/reactive";
import { Badge } from "@/components/ui/badge";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "cn";
import { extensionLabel } from "@/session/extension-names";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { ChevronRightIcon, LockIcon, Settings2Icon } from "lucide-react";
import { SubagentConfigContent } from "./loadout-subagent-config";
import {
  activeLeafKeys,
  activeServerKeys,
  buildMcpTree,
  flatEntriesOf,
  flatNodesOf,
  groupByOrigin,
  hasLockedLeaf,
  leafNodesOf,
  pathEntriesOf,
  pruneRemoved,
  removedLeafKeys,
  removedServerKeys,
  subtreeStats,
  type LoadoutGroupScope,
  type LoadoutTreeNode,
} from "@/session/loadout-tree";

/** 六个面的分区标签键（contracts 的 faces 键序即分区次序） */
export const FACE_LABEL_KEYS: Record<LoadoutFaceId, string> = {
  context: K.session.loadout.faceContext,
  skills: K.session.loadout.faceSkills,
  tools: K.session.loadout.faceTools,
  mcps: K.session.loadout.faceMcps,
  extensions: K.session.loadout.faceExtensions,
  subagents: K.session.loadout.faceSubagents,
};

type FaceData = SessionLoadout["faces"][LoadoutFaceId];

/** 作用域行的标签键（渲染走 i18n；纯函数不落文案） */
const SCOPE_LABEL_KEYS: Record<LoadoutGroupScope, string> = {
  project: K.session.loadout.scopeProject,
  user: K.session.loadout.scopeUser,
  builtin: K.session.loadout.scopeBuiltin,
  other: K.session.loadout.scopeOther,
};

/** 提供方的显示名（提供方行标签与被省略时作用域行的说明同源）：ecosystem/
 *  package 用 origins 给的显示名（缺省回 id），extension 取可读名（匿名兜底
 *  本地化「宿主」），builtin 本地化「内置」 */
function providerNameOf(origin: LoadoutOrigin): string {
  if (origin.kind === "builtin") return t(K.session.loadout.providerBuiltin);
  if (origin.kind === "extension") return extensionLabel(origin.id) ?? t(K.session.loadout.providerHost);
  return origin.label ?? origin.id;
}

/** 一面的树/列表（纯函数，FaceSection 与标签计数共用同一份口径） */
function buildFaceTree(face: LoadoutFaceId, data: FaceData): LoadoutTreeNode[] {
  // 上下文：多行平铺的绝对路径（名字即路径），不分组
  if (face === "context") {
    return flatNodesOf(data.available);
  }
  const origins = data.origins;
  if (face === "mcps") {
    return groupByOrigin(buildMcpTree(data.available, (data as LoadoutMcpsFace).tools), origins);
  }
  if (face === "tools") {
    return groupByOrigin(leafNodesOf(flatEntriesOf(data)), origins);
  }
  return groupByOrigin(leafNodesOf(pathEntriesOf(face, data)), origins);
}

/** 一面的叶子移除判据：常规面 = removed 集合本身；MCPs = 工具粒度（"server/tool"）或其 server 整体移除 */
function removedLikeOf(
  face: LoadoutFaceId,
  removed: ReadonlySet<string>,
  removedTools: ReadonlySet<string>,
): { has(key: string): boolean } {
  if (face !== "mcps") return removed;
  return { has: (key: string) => removedTools.has(key) || removed.has(serverOf(key)) };
}

/** mcps 工具叶子 key（"server/tool"）的 server 段；无斜杠（无工具 server 的叶子 key）原样返回，不砍尾 */
function serverOf(toolKey: string): string {
  const index = toolKey.indexOf("/");
  return index >= 0 ? toolKey.slice(0, index) : toolKey;
}

/** 一面的计数（分区头/摘要行用）：total = 树的叶子总数，effective = 生效数 */
export function faceCounts(
  face: LoadoutFaceId,
  data: FaceData | undefined,
): { total: number; effective: number } {
  if (!data) return { total: 0, effective: 0 };
  const removed = new Set(data.removed);
  const removedTools = new Set(face === "mcps" ? ((data as LoadoutMcpsFace).removedTools ?? []) : []);
  const removedLike = removedLikeOf(face, removed, removedTools);
  const totals = buildFaceTree(face, data).reduce(
    (sum, node) => {
      const stats = subtreeStats(node, removedLike);
      return { total: sum.total + stats.total, off: sum.off + stats.off };
    },
    { total: 0, off: 0 },
  );
  return { total: totals.total, effective: totals.total - totals.off };
}

// ── 六面堆叠 ────────────────────────────────────────────────────────────

/**
 * 六个面按 contracts 键序堆叠成一列分区（装载块展开后的主体）。openPop 是
 * 子代理配置弹层的全局面级开位（一次只开一个），换 sessionId 复位。
 */
export function LoadoutFaceStack(props: {
  sessionId: string;
  faces?: SessionLoadout["faces"];
  editable: boolean;
}) {
  const [openPop, setOpenPop] = useState<string | null>(null);
  // 换会话复位配置弹层开位（v1 review nit）：同一实例换 sessionId 时 A 会话
  // 打开的配置弹层不得泄漏进 B——挂载（null→null 无害）与换会话各收起一次
  useEffect(() => {
    setOpenPop(null);
  }, [props.sessionId]);
  return (
    <div data-testid="loadout-faces" className="flex flex-col gap-0.5">
      {LOADOUT_FACE_IDS.map((face) => (
        <FaceSection
          key={face}
          sessionId={props.sessionId}
          face={face}
          data={props.faces?.[face]}
          editable={props.editable}
          openPop={openPop}
          setOpenPop={setOpenPop}
        />
      ))}
    </div>
  );
}

// ── 一个面的分区 ---------------------------------------------------------

interface FaceSectionProps {
  sessionId: string;
  face: LoadoutFaceId;
  data: FaceData | undefined;
  editable: boolean;
  openPop: string | null;
  setOpenPop: (value: string | null) => void;
}

function FaceSection(props: FaceSectionProps) {
  useReactive();
  const label = t(FACE_LABEL_KEYS[props.face]);
  const isMcps = props.face === "mcps";
  const data = props.data;
  const mcpsData = isMcps ? (data as LoadoutMcpsFace | undefined) : undefined;
  const removed = new Set(data?.removed ?? []);
  const locked = new Set(data?.locked ?? []);
  const removedTools = new Set(mcpsData?.removedTools ?? []);
  const removedLike = removedLikeOf(props.face, removed, removedTools);
  const fullTree = data ? buildFaceTree(props.face, data) : [];
  // 定稿态剪除已移除项（生效面只读）；编辑态已移除项 faint+删除线可见可恢复
  const tree = props.editable ? fullTree : pruneRemoved(fullTree, removedLike);
  // 分区头计数：编辑态「生效 / 全量」；定稿态只给生效数（v1 口径）
  const totals = tree.reduce(
    (sum, node) => {
      const stats = subtreeStats(node, removedLike);
      return { total: sum.total + stats.total, off: sum.off + stats.off };
    },
    { total: 0, off: 0 },
  );
  const effective = totals.total - totals.off;
  // 分区开合位：显式记录优先，缺省随 editable（编辑态全展开 / 定稿态全折叠）
  const open = sectionOpen(props.sessionId, props.face, props.editable);
  const toggleOpen = () => toggleSection(props.sessionId, props.face, props.editable);
  const headLabel = props.editable ? `${label} ${effective} / ${totals.total}` : `${label} ${effective}`;
  return (
    <div data-testid={`init-loadout-face-${props.face}`} className="flex flex-col gap-1 pb-1">
      <FaceHead
        face={props.face}
        label={headLabel}
        open={open}
        editable={props.editable}
        hasData={data !== undefined}
        onToggle={toggleOpen}
      />
      {open ? (
        tree.length > 0 ? (
          // 一行一条、任何宽度都不分栏（v2 定案：按宽度自动分栏让人看不出一行有
          // 几条，行尾控件还会飘到行的中间）
          <div data-testid={`init-loadout-tree-${props.face}`} className="flex flex-col">
            {tree.map((node) => (
              <LoadoutRow
                key={node.id}
                sessionId={props.sessionId}
                face={props.face}
                node={node}
                editable={props.editable}
                removed={removed}
                removedTools={removedTools}
                locked={locked}
                overrides={props.face === "subagents" ? (data as LoadoutSubagentsFace | undefined)?.overrides : undefined}
                openPop={props.openPop}
                setOpenPop={props.setOpenPop}
              />
            ))}
          </div>
        ) : (
          // 诚实空态：面里没有可画的条目（目录为空/定稿后全移除）
          <div className="px-2 py-1 text-xs text-muted-foreground">
            {t(K.session.loadoutEmptyFace)}
          </div>
        )
      ) : null}
    </div>
  );
}

/** 分区头：整行 role=button + aria-expanded + aria-label 模板（v1 共用件
 *  collapsible-section-head 的 a11y 契约原样），标题后挂「已定稿·只读」锁标
 * （只在有投影时挂——旧后端没投影不是「已定稿」，锁标会撒谎）。定稿态的可见
 *  锁标只在装载块摘要行画一把，六个面头各画一遍是噪音；这里留给读屏 */
function FaceHead(props: { face: LoadoutFaceId; label: string; open: boolean; editable: boolean; hasData: boolean; onToggle: () => void }) {
  const state = t(props.open ? K.session.loadout.sectionExpanded : K.session.loadout.sectionCollapsed);
  return (
    <div
      role="button"
      tabIndex={0}
      data-testid={`init-loadout-face-head-${props.face}`}
      aria-label={t(K.session.loadout.sectionState, { label: props.label, state })}
      aria-expanded={props.open}
      onClick={props.onToggle}
      onKeyDown={(event) => {
        const native = event.nativeEvent as KeyboardEvent;
        if (native.isComposing || native.keyCode === 229) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          props.onToggle();
        }
      }}
      className="flex cursor-default select-none items-center gap-1.5 rounded-md px-1.5 py-1 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:text-foreground focus-visible:outline-none motion-reduce:transition-none"
    >
      <span data-testid={`init-loadout-face-title-${props.face}`}>{props.label}</span>
      {props.editable || !props.hasData ? null : (
        <span data-testid={`init-loadout-readonly-${props.face}`} className="sr-only">
          {t(K.session.loadout.finalizedReadOnly)}
        </span>
      )}
    </div>
  );
}

// ── 一行（目录或叶子，递归画子树） ---------------------------------------

interface RowProps {
  sessionId: string;
  face: LoadoutFaceId;
  node: LoadoutTreeNode;
  editable: boolean;
  removed: ReadonlySet<string>;
  removedTools: ReadonlySet<string>;
  locked: ReadonlySet<string>;
  /** subagents 面才有：本对话 override（只含已设置者） */
  overrides?: Record<string, SubagentLoadoutOverride>;
  openPop: string | null;
  setOpenPop: (value: string | null) => void;
}

/**
 * 分组行（作用域 / 提供方 / MCP server）的后代叶子超过这个数时缺省收起：单列
 * 清单在技能很多时会把装载块拉到几千像素，长清单先收着，点行展开。用户点过的
 * 开合位照旧优先。
 */
export const LOADOUT_COLLAPSE_ABOVE = 12;

/** 徽标的 model 段：override 存的是 "provider/model-id"，徽标只留 model-id（v1 口径） */
function shortModel(model: string): string {
  return model.includes("/") ? model.slice(model.indexOf("/") + 1) : model;
}

/** 徽标文本 "model·effort"（缺段自然收缩） */
function badgeOf(override: SubagentLoadoutOverride | undefined): string | undefined {
  if (!override) return undefined;
  const parts = [override.model ? shortModel(override.model) : "", override.thinking ?? ""].filter(Boolean);
  return parts.length > 0 ? parts.join("·") : undefined;
}

function LoadoutRow(props: RowProps) {
  useReactive();
  const { node, face } = props;
  const isMcps = face === "mcps";
  const isDir = node.children.length > 0;
  // 分组行：作用域行（scope 在场）与提供方行（origin 在场且非作用域行）；
  // mcps 的 server 行 = 目录行且非分组行（「isMcps && isDir 即 server 粒度」
  // 的旧判断收紧到这里——分组行也是目录行，批量键另算）
  const isScopeRow = node.scope !== undefined;
  const origin = node.origin;
  const isProviderRow = !isScopeRow && origin !== undefined;
  const isGroupRow = isScopeRow || isProviderRow;
  const isServerRow = isMcps && isDir && !isGroupRow;
  // mcps 工具叶子的 server 段；目录/其他面的叶子 = 自身 id
  const server = isMcps && !isDir ? serverOf(node.id) : node.id;
  const serverRemoved = isMcps && props.removed.has(server);
  const leafOff = !isDir
    ? isMcps
      ? props.removedTools.has(node.id) || serverRemoved
      : props.removed.has(node.id)
    : false;
  const removedLike = removedLikeOf(face, props.removed, props.removedTools);
  const dirStats = isDir ? subtreeStats(node, removedLike) : undefined;
  // 整行删除线：目录 = 全部后代已移除（mcps server 整体移除也算）
  const dirOff = isDir
    ? (isMcps && serverRemoved) || (dirStats!.total > 0 && dirStats!.off === dirStats!.total)
    : false;
  const off = isDir ? dirOff : leafOff;
  // 勾选框的三态：目录 = 全部生效勾 / 部分移除横线 / 全移除不勾（MCP server 行
  // 整体移除即不勾）；叶子 = 生效勾 / 已移除不勾
  const serverOff = isServerRow && serverRemoved;
  const checked = isDir ? !serverOff && dirStats!.total > 0 && dirStats!.off === 0 : !leafOff;
  const indeterminate = isDir && !serverOff && dirStats!.off > 0 && dirStats!.off < dirStats!.total;
  const rowRef = useRef<HTMLDivElement | null>(null);
  // 折叠位：分组行与 server 行缺省展开（打开一个面就看得到全部条目）；后代叶子
  // 超过 LOADOUT_COLLAPSE_ABOVE 的分组行缺省收起（长清单靠折叠消化）。点过就
  // 覆写（store/loadout-view）
  const defaultCollapsed = isDir && dirStats!.total > LOADOUT_COLLAPSE_ABOVE;
  const collapsed = isDir && rowCollapsed(props.sessionId, face, node.id, defaultCollapsed);
  // 翻转要带同一个缺省：读与写对「没点过时算开还是算关」的判断必须一致
  const toggleCollapsed = (event?: ReactMouseEvent<HTMLElement>) => {
    event?.stopPropagation();
    toggleRowCollapsed(props.sessionId, face, node.id, defaultCollapsed);
  };
  const lockedLeaf = !isDir && props.locked.has(node.id);
  // 目录批量语义（issue_24）：× 一次 set 移除全部生效后代（跳过锁定），
  // ⟲ 一次 set 加回全部已移除后代；mcps server 行 × = server 粒度单键；
  // mcps 分组行批量单位是 server——× 送还有生效工具的 server 名，⟲ 整移送
  // server 名、部移送工具键，绝不把分组行 id 当载荷
  const removableKeys = isDir ? activeLeafKeys(node, removedLike, props.locked) : [];
  const restorableKeys = isDir ? removedLeafKeys(node, removedLike) : [];
  const mcpGroupRemove = isMcps && isGroupRow ? activeServerKeys(node.children, removedLike, props.locked) : [];
  const mcpGroupRestore = isMcps && isGroupRow ? removedServerKeys(node.children, props.removed, props.removedTools) : [];
  const removeCurrent = () => {
    void editLoadoutFace(props.sessionId, face, { remove: [node.id] });
  };
  const removeBatch = () => {
    if (isServerRow) {
      void editLoadoutFace(props.sessionId, face, { remove: [node.id] });
      return;
    }
    if (isMcps && isGroupRow) {
      void editLoadoutFace(props.sessionId, face, { remove: mcpGroupRemove });
      return;
    }
    void editLoadoutFace(props.sessionId, face, { remove: removableKeys });
  };
  const restoreBatch = () => {
    if (isServerRow) {
      // server 移除态 ⟲ 恢复 server 本体；部分工具移除态 ⟲ 批量加回那些工具
      void editLoadoutFace(props.sessionId, face, serverRemoved ? { add: [node.id] } : { add: restorableKeys });
      return;
    }
    if (isMcps && isGroupRow) {
      void editLoadoutFace(props.sessionId, face, { add: mcpGroupRestore });
      return;
    }
    // 叶子：恢复自己；目录：批量加回全部已移除后代
    void editLoadoutFace(props.sessionId, face, { add: isDir ? restorableKeys : [node.id] });
  };
  // 勾选框能不能扳（编辑态限定；定稿态整块不画）：取消的门槛沿用旧 × 的出现
  // 条件——锁定的叶子不可取消、没有可移除后代的目录不可取消；勾上的门槛沿用旧
  // ⟲——被 server 整体移除的 MCP 工具叶子不可单独加回（server 行的勾选框负责），
  // 无工具 server 的叶子本身就是 server 行（key 无斜杠）
  const isServerLeaf = isMcps && !node.id.includes("/");
  const canUncheck = !isDir
    ? !lockedLeaf
    : isServerRow
      ? true
      : isMcps
        ? mcpGroupRemove.length > 0
        : removableKeys.length > 0;
  const canCheck = !isDir
    ? !isMcps || !serverRemoved || isServerLeaf
    : isServerRow
      ? serverRemoved || restorableKeys.length > 0
      : isMcps
        ? mcpGroupRestore.length > 0
        : dirStats!.off > 0;
  const checkEnabled = indeterminate ? canCheck || canUncheck : checked ? canUncheck : canCheck;
  const showCfg = props.editable && face === "subagents" && !isDir;
  const onCheckedChange = (next: boolean) => {
    if (next) restoreBatch();
    else if (isDir) removeBatch();
    else removeCurrent();
  };
  // 容器行（作用域 / 提供方 / MCP server）整行可点开合：勾选框与行尾控件各自
  // 处理，不算；拖选文本也不触发（选区落在本行内时点击不算）
  const onRowClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!isDir) return;
    if ((event.target as HTMLElement).closest("[data-slot=checkbox], [data-slot=popover-trigger], [data-slot=popover-content]")) return;
    const selection = document.getSelection();
    if (selection && !selection.isCollapsed && rowRef.current?.contains(selection.anchorNode)) return;
    toggleCollapsed();
  };
  // 行标签：作用域行走 i18n（纯函数不落文案）；提供方行按种类本地化兜底
  // （工具面的内置提供方是 SDK 核心工具，标「内置工具」——它只在与宿主扩展
  // 并列时才成行，否则「内置 → 内置」两级同文）；叶子与 server 行 = 目录给的显示名
  const label = isScopeRow
    ? t(SCOPE_LABEL_KEYS[node.scope ?? "other"])
    : isProviderRow && origin
      ? face === "tools" && origin.kind === "builtin"
        ? t(K.session.loadout.providerBuiltinTools)
        : providerNameOf(origin)
      : node.label;
  // 勾选框的提示：点了会发生什么（锁定叶子说明不可取消；目录含锁定后代时说明跳过）
  const checkTitle = !checkEnabled && lockedLeaf
    ? t(K.session.loadout.locked, { name: label })
    : isDir && hasLockedLeaf(node, props.locked)
      ? t(K.session.loadout.removeSubtreeLocked)
      : isDir
        ? t(checked || indeterminate ? K.session.loadout.removeSubtree : K.session.loadout.restoreSubtree)
        : t(checked ? K.session.loadout.remove : K.session.loadout.restore, { name: label });
  // 作用域行被省略的提供方作说明文字（内置作用域省略内置提供方时说明与标签
  // 同文，不画；「其他」作用域没有说明）
  const caption =
    isScopeRow && origin && !(node.scope === "builtin" && origin.kind === "builtin")
      ? providerNameOf(origin)
      : undefined;
  // 提供方行的小标签：Pi 包标来源（npm/git/本地），扩展文件标「扩展」
  const tag =
    isProviderRow && origin
      ? origin.kind === "package" && origin.via
        ? origin.via === "local"
          ? t(K.session.loadout.tagLocal)
          : origin.via
        : origin.kind === "extension"
          ? t(K.session.loadout.tagExtension)
          : undefined
      : undefined;
  const cfgOpen = props.openPop === node.id;
  const setCfgOpen = (open: boolean) => props.setOpenPop(open ? node.id : null);
  return (
    <>
      <div
        ref={rowRef}
        data-testid={`init-loadout-row-${face}-${node.id}`}
        title={node.path || undefined}
        onClick={onRowClick}
        className={cn(
          "group/row relative flex items-center gap-1.5 rounded-md py-0.5 pr-1 text-[13px] leading-5",
          isDir && "cursor-pointer",
          isDir && !isProviderRow && "font-medium",
        )}
      >
        {/* caret：目录可折叠；叶子占位对齐（不占 hover 控件槽） */}
        {isDir ? (
          <button
            type="button"
            data-testid={`init-loadout-caret-${face}-${node.id}`}
            aria-label={label}
            aria-expanded={!collapsed}
            onClick={toggleCollapsed}
            className="grid size-4 shrink-0 cursor-default place-items-center rounded-sm text-muted-foreground/70 hover:bg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <ChevronRightIcon
              aria-hidden
              className={cn("size-3 transition-transform motion-reduce:transition-none", !collapsed && "rotate-90")}
            />
          </button>
        ) : (
          <span aria-hidden className="size-4 shrink-0" />
        )}
        {/* 勾选框（编辑态）：叶子管自己，作用域 / 提供方 / MCP server 行管它下面的
            全部——勾 = 全部生效，横线 = 部分移除，不勾 = 全部移除。定稿态不画，
            是一张只读清单 */}
        {props.editable ? (
          <Checkbox
            data-testid={`init-loadout-check-${face}-${node.id}`}
            aria-label={label}
            checked={checked}
            indeterminate={indeterminate}
            disabled={!checkEnabled}
            onCheckedChange={onCheckedChange}
            title={checkTitle}
            // 清单里的勾选框要安静：勾上不填底色，只用主色的勾与描边（上百条技能
            // 排成单列时，满屏实心方块太吵）
            className="size-3.5 data-checked:border-primary data-checked:bg-transparent data-checked:text-primary data-indeterminate:border-primary data-indeterminate:bg-transparent data-indeterminate:text-primary dark:data-checked:bg-transparent dark:data-indeterminate:bg-transparent [--checkbox-icon:--spacing(2.5)]"
          />
        ) : null}
        {/* 单行契约：nowrap + ellipsis，tooltip 兜全 path（整行 title）。上下文是
            绝对路径：放不下时从左端省略，行尾的文件名不丢 */}
        {face === "context" && !isDir ? (
          <PathLabel
            testID={`init-loadout-name-${face}-${node.id}`}
            path={label}
            className={off ? "text-faint line-through" : undefined}
          />
        ) : (
          <span
            data-testid={`init-loadout-name-${face}-${node.id}`}
            className={cn(
              // 有说明文字时标签不占满，说明紧跟其后、由它吃掉余宽（截断落在它上）
              "min-w-0 truncate",
              !caption && "flex-1",
              isDir ? (isProviderRow ? "font-mono text-[12px] text-muted-foreground" : "text-[13px]") : "font-mono text-[12px]",
              off && "text-faint line-through",
            )}
          >
            {label}
          </span>
        )}
        {/* 作用域行被省略的提供方说明：紧跟作用域标签（等宽小字、单行截断），
            不挤到右缘的计数旁边 */}
        {caption ? (
          <span
            data-testid={`init-loadout-caption-${face}-${node.id}`}
            className="min-w-0 flex-1 truncate font-mono text-[12px] text-muted-foreground"
          >
            {caption}
          </span>
        ) : null}
        {/* 提供方行的小标签（Pi 包 via / 扩展文件） */}
        {tag ? (
          <Badge
            data-testid={`init-loadout-tag-${face}-${node.id}`}
            variant="secondary"
            className="h-4 shrink-0 rounded-sm px-1 text-[10px]"
          >
            {tag}
          </Badge>
        ) : null}
        {/* 子代理徽标 model·effort（issue_21 口径） */}
        {badgeOf(props.overrides?.[node.id]) ? (
          <Badge
            data-testid={`init-loadout-badge-${face}-${node.id}`}
            variant="secondary"
            className="h-4 shrink-0 rounded-sm px-1 text-[10px]"
          >
            {badgeOf(props.overrides?.[node.id])}
          </Badge>
        ) : null}
        {/* 锁标：持久状态标识，inline 常显（issue_22：非 hover 揭示） */}
        {lockedLeaf ? (
          <span
            data-testid={`init-loadout-lock-${face}-${node.id}`}
            title={t(K.session.loadout.locked, { name: label })}
            className="flex shrink-0"
          >
            <LockIcon aria-hidden className="size-3 text-muted-foreground/60" />
          </span>
        ) : null}
        {/* 目录 n/m 计数（定稿态只给生效数，v1 口径） */}
        {isDir ? (
          <span
            data-testid={`init-loadout-cnt-${face}-${node.id}`}
            className="shrink-0 text-[10px] tabular-nums text-muted-foreground/60"
          >
            {props.editable ? `${dirStats!.total - dirStats!.off}/${dirStats!.total}` : `${dirStats!.total - dirStats!.off}`}
          </span>
        ) : null}
        {/* 子代理的模型 / 档位配置：hover 时出现在行尾（单列之后位置固定）；
            定稿态整块不画。focus-within 保证键盘可达 */}
        {showCfg ? (
          <div className="pointer-events-none absolute top-1/2 right-0 flex -translate-y-1/2 opacity-0 transition-opacity group-hover/row:pointer-events-auto group-hover/row:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100 motion-reduce:transition-none">
            <Popover open={cfgOpen} onOpenChange={setCfgOpen}>
              <PopoverTrigger
                render={
                  <button
                    type="button"
                    data-testid={`init-loadout-cfg-${face}-${node.id}`}
                    aria-label={t(K.session.loadout.configure)}
                    title={t(K.session.loadout.configure)}
                    className="grid size-5 cursor-default place-items-center rounded-sm bg-background text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  />
                }
              >
                <Settings2Icon aria-hidden className="size-3" />
              </PopoverTrigger>
              <PopoverContent data-testid={`init-loadout-pop-${node.id}`} side="top" align="end" className="gap-1.5 p-2">
                <SubagentConfigContent
                  sessionId={props.sessionId}
                  name={node.id}
                  override={props.overrides?.[node.id]}
                  onDone={() => props.setOpenPop(null)}
                />
              </PopoverContent>
            </Popover>
          </div>
        ) : null}
      </div>
      {/* 子树：折叠时不渲染（87+ skills 规模靠折叠消化，无搜索框）；一行一条，
          任何宽度都不分栏 */}
      {isDir && !collapsed ? (
        <div className="ml-3 flex flex-col">
          {node.children.map((child) => (
            <LoadoutRow
              key={child.id}
              sessionId={props.sessionId}
              face={face}
              node={child}
              editable={props.editable}
              removed={props.removed}
              removedTools={props.removedTools}
              locked={props.locked}
              overrides={props.overrides}
              openPop={props.openPop}
              setOpenPop={props.setOpenPop}
            />
          ))}
        </div>
      ) : null}
    </>
  );
}

/** 绝对路径的单行呈现：放不下时从左端省略（`…/dir/file.md`）——行尾的文件名是
 *  区分项，末尾省略会把它吃掉。外层 direction:rtl 让溢出裁在左侧（省略号落在
 *  左端），内层 dir=ltr 保住路径自己的字符序（否则开头的 `/` 会被排到右端）。 */
function PathLabel(props: { testID: string; path: string; className?: string }) {
  return (
    <span dir="rtl" className={cn("min-w-0 flex-1 truncate text-left font-mono text-[12px]", props.className)}>
      <span dir="ltr" data-testid={props.testID}>
        {props.path}
      </span>
    </span>
  );
}
