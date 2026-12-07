/**
 * 初始化 loadout 的六面树/列表（issue_24，批准原型 loadout-tree-mockup.html
 * v2.1）：长在会话横幅（SessionBanner）的明细区里——架构不变（List header
 * 同宽随转录滚动、无独立面板/无 banner chrome），宽度/滚动/字排全继承。
 *
 * 六面统一行式树/列表（替 issue_21 的 chips 版）：
 * - Context/Skills/Extensions/Subagents 按发现路径建树（loadout-tree.ts 纯
 *   函数：多根、中间目录、单链压缩、插件 cache 版本段折进包名）；MCPs 按
 *   server→工具建树（双粒度）；Tools 平铺列表行。
 * - 行：单行 nowrap+ellipsis+tooltip 全 path；目录 bold + tri-state 点
 *   （全生效 info / 部分移除 warn / 全移除 faint）+ n/m 计数；caret 折叠
 *   （默认根展开一级）；已移除叶子 faint+删除线可见可恢复（⟲ 替代 + 菜单）。
 * - 编辑态（editable=true）hover 控件绝对定位右缘（issue_22 契约：不占布局
 *   槽、visibility/opacity 切换、不透明底+描边+shadow）：目录 ×=一次 set
 *   remove 全部生效后代、⟲=一次 set add 全部已移除后代（一次往返）；叶子同
 *   语义单键；MCP server ×=server 粒度（工具集排除映射）、工具叶子=单工具
 *   粒度（"server/tool"）；锁定项带锁无 ×，目录整棵砍跳过锁定并 tooltip。
 * - Subagents 叶子 ⚙=配置 popover（模型 select+effort 七档+保存/恢复默认，
 *   issue_21 阶段 B 组件原样复用），徽标 model·effort。
 * - 无搜索框、无 + 菜单（User 否决/退役）：规模靠树折叠消化。
 * - 分区头可折叠（横幅明细内独立一层，目录级折叠之上）：整行 role=button
 *   + hover/focus 高亮（同 banner 摘要行）+ 行尾 caret，折叠只留头行。开合
 *   位每会话每分区一份（内存态不持久化，同 banner 摘要行口径），缺省随
 *   editable——编辑态默认全展开、定稿态（含历史会话）默认全折叠；editable
 *   true→false 定稿一刻清显式记录回到默认（清除监听在 SessionBanner）。
 * - 定稿态（editable=false）同套 UI：仅编辑控件消失、折叠保留、分区头加
 *   「已定稿·只读」锁标、已移除项从视图剪除（生效面只读）、tri-state 恒
 *   info。数据源是 store/loadout 的会话投影；编辑走 `_zu/loadout/set`，应答
 *   回投影即时画（不做乐观补丁，boot 不重放）。
 */
import { useSignal, useSignalEffect } from "@preact/signals-react";
import { signal } from "@preact/signals-core";
import type { Signal } from "@preact/signals-core";
import type {
  LoadoutFace,
  LoadoutFaceId,
  LoadoutMcpsFace,
  LoadoutSubagentsFace,
  SessionLoadout,
  SubagentLoadoutOverride,
} from "@steer/pi-contracts";
import type { MouseEvent as ReactMouseEvent } from "react";
import { useEffect } from "react";
import { editLoadoutFace, LOADOUT_FACE_IDS, loadoutFor, setSubagentOverride } from "../store/loadout";
import { sessionModels } from "../store/sessions";
import {
  activeLeafKeys,
  buildMcpTree,
  buildPathTree,
  flatEntriesOf,
  hasLockedLeaf,
  pathEntriesOf,
  pruneRemoved,
  removedLeafKeys,
  subtreeStats,
  type LoadoutTreeNode,
} from "./loadout-tree";
import { SHEET_FONT } from "../ui/fonts";
import { Glyph } from "../ui/glyphs";
import { K, t } from "../ui/i18n";
import { If, Text, View } from "../ui/nsh";
import { useReactive } from "../ui/reactive";
import { token } from "../ui/tokens";

/** 六个面的分区标签键（contracts 的 faces 键序即分区次序） */
const FACE_LABEL_KEYS: Record<LoadoutFaceId, string> = {
  context: K.session.loadout.faceContext,
  skills: K.session.loadout.faceSkills,
  tools: K.session.loadout.faceTools,
  mcps: K.session.loadout.faceMcps,
  extensions: K.session.loadout.faceExtensions,
  subagents: K.session.loadout.faceSubagents,
};

/** reasoning effort 梯（contracts SubagentLoadoutOverride.thinking 的词汇） */
const EFFORT_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** 徽标的 model 段：override 存的是 "provider/model-id"，徽标只留 model-id（评审稿口径） */
function shortModel(model: string): string {
  return model.includes("/") ? model.slice(model.indexOf("/") + 1) : model;
}

/** 徽标文本 "model·effort"（缺段自然收缩） */
function badgeOf(override: SubagentLoadoutOverride | undefined): string | undefined {
  if (!override) return undefined;
  const parts = [override.model ? shortModel(override.model) : "", override.thinking ?? ""].filter(Boolean);
  return parts.length > 0 ? parts.join("·") : undefined;
}

/**
 * caret 折叠位：每会话每面每节点一个（List 的 header 会被窗口化，状态不放
 * 行里）。缺省从深度推导——根（depth 0）展开一级，更深收起；值是对默认的
 * 覆写（true=收起，false=展开）。
 */
const collapsedRows = signal<Record<string, boolean>>({});

function collapsedKey(sessionId: string, face: LoadoutFaceId, nodeId: string): string {
  return `${sessionId}|${face}|${nodeId}`;
}

// --- 分区开合位（分区头折叠） ---------------------------------------------------

/**
 * 分区开合位：每会话每分区一个（List 的 header 会被窗口化，状态不放行里；
 * 内存态不持久化，与会话横幅摘要行的 open 同口径）。sectionKey 用 face id
 * 与 "warnings"（横幅明细的警告段共用这一仓）。缺省从 editable 推导——
 * 编辑态（editable=true）默认全展开；定稿态（editable=false，首条 prompt
 * 受理后及一切历史会话）默认全折叠，每个分区只占一行（User 定案）。
 */
const sectionOpenStates = signal<Record<string, Record<string, boolean>>>({});

/** 分区的生效开合：显式记录优先，缺省随 editable */
export function sectionOpen(sessionId: string, sectionKey: string, editable: boolean): boolean {
  return sectionOpenStates.value[sessionId]?.[sectionKey] ?? editable;
}

/** 翻转分区开合：对「生效状态」取反落显式记录（对 undefined 取反会原地踏步，同 banner 的 toggle 教训） */
export function toggleSection(sessionId: string, sectionKey: string, editable: boolean): void {
  const current = sectionOpenStates.value[sessionId]?.[sectionKey] ?? editable;
  const forSession = { ...(sectionOpenStates.value[sessionId] ?? {}), [sectionKey]: !current };
  sectionOpenStates.value = { ...sectionOpenStates.value, [sessionId]: forSession };
}

/** 清一个会话的全部分区开合记录（定稿转换 editable true→false 时调，回到默认全折叠） */
export function clearSectionStates(sessionId: string): void {
  if (!(sessionId in sectionOpenStates.value)) return;
  const next = { ...sectionOpenStates.value };
  delete next[sessionId];
  sectionOpenStates.value = next;
}

/** tri-state 点的三色（原型口径）：全生效 info / 部分移除 warn / 全移除 faint */
type DotState = "info" | "warn" | "faint";

/**
 * 六面的分区（SessionBanner 明细区调用；无独立外壳、无聚合 head、无自建
 * 列宽——都继承 banner 现状）。editable 驱动编辑态/定稿态：同一棵树，只差
 * 编辑控件、剪除与锁标（两态同 UI，issue_24）。
 */
export function LoadoutEditorFaces(props: {
  sessionId: string;
  faces: SessionLoadout["faces"];
  editable: boolean;
}) {
  useReactive();
  const openPop = useSignal<string | null>(null);
  // 切会话复位 popover 开位（review nit）：组件实例随对话页复用，sessionId
  // 换人时 A 会话打开的 popover 不得泄漏进 B——按 sessionId 复位的 effect，
  // 挂载（null→null 无害）与换会话各收起一次。
  useEffect(() => {
    openPop.value = null;
  }, [props.sessionId]);
  // 面外点击即收起 popover（评审稿的 document click 语义）：
  // ⚙ 的 onPress stopPropagation，只有面外的 click 到得了这里
  useSignalEffect(() => {
    if (openPop.value === null) return;
    const close = () => {
      openPop.value = null;
    };
    document.addEventListener("click", close);
    return () => document.removeEventListener("click", close);
  });
  return (
    <>
      {LOADOUT_FACE_IDS.map((face) => (
        <FaceSection
          key={face}
          sessionId={props.sessionId}
          face={face}
          data={props.faces[face]}
          editable={props.editable}
          openPop={openPop}
        />
      ))}
    </>
  );
}

// --- 一个面的分区 ---------------------------------------------------------------

interface FaceSectionProps {
  sessionId: string;
  face: LoadoutFaceId;
  data: LoadoutFace;
  editable: boolean;
  openPop: Signal<string | null>;
}

function FaceSection(props: FaceSectionProps) {
  useReactive();
  const label = t(FACE_LABEL_KEYS[props.face]);
  const isMcps = props.face === "mcps";
  const mcpsData = isMcps ? (props.data as LoadoutMcpsFace) : undefined;
  // 一面的树/列表（纯函数）：路径面按发现路径，MCPs 按 server→工具，Tools 平铺
  const removed = new Set(props.data.removed);
  const locked = new Set(props.data.locked);
  const removedTools = new Set(mcpsData?.removedTools ?? []);
  const removedLike = removedLikeOf(props.face, removed, removedTools);
  let fullTree: LoadoutTreeNode[];
  if (props.face === "mcps") {
    fullTree = buildMcpTree(props.data.available, mcpsData?.tools);
  } else if (props.face === "tools") {
    fullTree = buildPathTree(flatEntriesOf(props.data));
  } else {
    const pathFace: "context" | "skills" | "extensions" | "subagents" = props.face;
    fullTree = buildPathTree(pathEntriesOf(pathFace, props.data));
  }
  // 定稿态剪除已移除项（生效面只读）；编辑态已移除项 faint+删除线可见可恢复
  const tree = props.editable ? fullTree : pruneRemoved(fullTree, removedLike);
  // 分区头计数：editable「生效 / 全量」；定稿态只给生效数（原型口径）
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
  return (
    <View testID={`init-loadout-face-${props.face}`} style={{ gap: 6 }}>
      {/* 分区头 = 可折叠整行（role=button，hover/focus 高亮与 banner 摘要行同款）：
          label+计数+锁标，行尾 caret（Glyph 自带 aria-hidden）；折叠只留头行 */}
      <View
        testID={`init-loadout-face-head-${props.face}`}
        role="button"
        accessibilityLabel={`${label}，${open ? t(K.session.loadout.sectionExpanded) : t(K.session.loadout.sectionCollapsed)}`}
        accessibilityState={{ expanded: open }}
        class="flex-row items-center gap-2 rounded-md px-0.5 py-1 hover:bg-hover focus-visible:bg-hover"
        onPress={toggleOpen}
      >
        <Text testID={`init-loadout-face-title-${props.face}`} class="text-[13px] leading-[18px] text-muted-foreground" style={{ fontFamily: SHEET_FONT }}>
          {props.editable ? `${label} ${effective} / ${totals.total}` : `${label} ${effective}`}
        </Text>
        <If when={!props.editable}>
          <Text testID={`init-loadout-readonly-${props.face}`} class="text-[11px] leading-[18px] text-faint" style={{ fontFamily: SHEET_FONT }}>
            {t(K.session.loadout.finalizedReadOnly)}
          </Text>
        </If>
        <View style={{ flex: 1 }} />
        <Glyph name={open ? "caret-down" : "caret-right"} size={9} tint={token("faint")} />
      </View>
      {/* 折叠时不渲染树/列表（只留分区头一行）；目录级折叠语义不变 */}
      <If when={open}>
        <View class="loadout-tree" testID={`init-loadout-tree-${props.face}`}>
          {tree.map((node) => (
            <LoadoutRow
              key={node.id}
              sessionId={props.sessionId}
              face={props.face}
              node={node}
              depth={0}
              editable={props.editable}
              removed={removed}
              removedTools={removedTools}
              locked={locked}
              overrides={props.face === "subagents" ? (props.data as LoadoutSubagentsFace).overrides : undefined}
              openPop={props.openPop}
            />
          ))}
        </View>
      </If>
    </View>
  );
}

/**
 * 一面的叶子移除判据（loadout-tree 的 RemovedLike）：常规面 = removed 集合
 * 本身；MCPs = 工具粒度（"server/tool"）或其 server 整体移除。
 */
function removedLikeOf(face: LoadoutFaceId, removed: ReadonlySet<string>, removedTools: ReadonlySet<string>) {
  if (face !== "mcps") return removed;
  return { has: (key: string) => removedTools.has(key) || removed.has(serverOf(key)) };
}

/** mcps 工具叶子 key（"server/tool"）的 server 段；无斜杠（无工具 server 的叶子 key）原样返回，不砍尾 */
function serverOf(toolKey: string): string {
  const index = toolKey.indexOf("/");
  return index >= 0 ? toolKey.slice(0, index) : toolKey;
}

// --- 一行（目录或叶子，递归画子树） ---------------------------------------------

interface RowProps {
  sessionId: string;
  face: LoadoutFaceId;
  node: LoadoutTreeNode;
  depth: number;
  editable: boolean;
  removed: ReadonlySet<string>;
  removedTools: ReadonlySet<string>;
  locked: ReadonlySet<string>;
  /** subagents 面才有：本对话 override（只含已设置者） */
  overrides?: Record<string, SubagentLoadoutOverride>;
  openPop: Signal<string | null>;
}

function LoadoutRow(props: RowProps) {
  useReactive();
  const { node, face } = props;
  const isMcps = face === "mcps";
  const isDir = node.children.length > 0;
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
  // tri-state 点：定稿态恒 info（生效面只读）；编辑态按移除比例
  const dot: DotState = !props.editable
    ? "info"
    : isDir
      ? dirStats!.off === 0
        ? "info"
        : dirStats!.off === dirStats!.total
          ? "faint"
          : "warn"
      : leafOff
        ? "faint"
        : "info";
  // 折叠位：默认根展开一级（depth 0），更深收起；用户点过就覆写
  const key = collapsedKey(props.sessionId, face, node.id);
  const collapsed = isDir && (collapsedRows.value[key] ?? props.depth >= 1);
  const toggleCollapsed = (event?: ReactMouseEvent<HTMLElement>) => {
    event?.stopPropagation();
    collapsedRows.value = { ...collapsedRows.value, [key]: !collapsed };
  };
  const lockedLeaf = !isDir && props.locked.has(node.id);
  // 目录批量语义（issue_24）：× 一次 set 移除全部生效后代（跳过锁定），
  // ⟲ 一次 set 加回全部已移除后代；mcps server × = server 粒度
  const removableKeys = isDir ? activeLeafKeys(node, removedLike, props.locked) : [];
  const restorableKeys = isDir ? removedLeafKeys(node, removedLike) : [];
  const removeCurrent = () => {
    void editLoadoutFace(props.sessionId, face, { remove: [node.id] });
  };
  const removeBatch = () => {
    if (isMcps && isDir) {
      void editLoadoutFace(props.sessionId, face, { remove: [node.id] });
      return;
    }
    void editLoadoutFace(props.sessionId, face, { remove: removableKeys });
  };
  const restoreBatch = () => {
    if (isMcps && isDir) {
      // server 移除态 ⟲ 恢复 server 本体；部分工具移除态 ⟲ 批量加回那些工具
      void editLoadoutFace(props.sessionId, face, serverRemoved ? { add: [node.id] } : { add: restorableKeys });
      return;
    }
    // 叶子：恢复自己；目录：批量加回全部已移除后代
    void editLoadoutFace(props.sessionId, face, { add: isDir ? restorableKeys : [node.id] });
  };
  // 各控件的出现条件（编辑态限定；定稿态整块不画）
  const showLeafX = props.editable && !isDir && !lockedLeaf && !off;
  // mcps 叶子的 ⟲：工具叶子被 server 整体移除时不给（server 行的 ⟲ 负责）；
  // 无工具 server 的叶子本身就是 server 行（key 无斜杠），⟲ 恢复 server 本体
  const isServerLeaf = isMcps && !node.id.includes("/");
  const showLeafRestore =
    props.editable && !isDir && off && (!isMcps || !serverRemoved || isServerLeaf);
  const showDirX =
    props.editable && isDir && !off && (isMcps ? true : removableKeys.length > 0);
  const showDirRestore =
    props.editable && isDir && (isMcps ? serverRemoved || restorableKeys.length > 0 : dirStats!.off > 0);
  const showCfg = props.editable && face === "subagents" && !isDir;
  // 目录 × 的 tooltip：含锁定后代时说明跳过（整棵砍跳过锁定并 tooltip）
  const dirXTooltip = isDir && hasLockedLeaf(node, props.locked)
    ? t(K.session.loadout.removeSubtreeLocked)
    : t(K.session.loadout.removeSubtree);
  const label =
    isDir && node.label === "<inline:"
      ? t(K.session.loadout.groupInline)
      : isDir && node.label === "builtin:"
        ? t(K.session.loadout.groupBuiltin)
        : node.label;
  const openPopover = (event?: ReactMouseEvent<HTMLElement>) => {
    // 挡掉冒泡：⚙ 的点击不该触发 document 级的「点外收起」
    event?.stopPropagation();
    props.openPop.value = props.openPop.value === node.id ? null : node.id;
  };
  const popName = face === "subagents" && props.editable ? props.openPop.value : null;
  return (
    <View>
      <View
        testID={`init-loadout-row-${face}-${node.id}`}
        class={`loadout-row${isDir ? " loadout-row-dir" : ""}${off ? " loadout-row-off" : ""}`}
        tooltip={node.path}
      >
        {/* caret：目录可折叠；叶子占位对齐（不占 hover 控件槽） */}
        <View
          testID={`init-loadout-caret-${face}-${node.id}`}
          class={`loadout-caret${isDir ? "" : " loadout-caret-leaf"}`}
          role={isDir ? "button" : undefined}
          accessibilityState={isDir ? { expanded: !collapsed } : undefined}
          accessibilityLabel={label}
          onPress={isDir ? toggleCollapsed : undefined}
        >
          {isDir ? <Glyph name={collapsed ? "caret-right" : "caret-down"} size={9} tint={token("faint")} /> : null}
        </View>
        {/* tri-state 点 */}
        <View testID={`init-loadout-dot-${face}-${node.id}`} class="loadout-dot" style={{ background: token(dot) }} />
        {/* 单行契约：nowrap + ellipsis，tooltip 兜全 path（整行 tooltip） */}
        <Text testID={`init-loadout-name-${face}-${node.id}`} class="loadout-row-name">
          {label}
        </Text>
        {/* 子代理徽标 model·effort（issue_21 口径原样） */}
        <If when={!!badgeOf(props.overrides?.[node.id])}>
          <Text testID={`init-loadout-badge-${face}-${node.id}`} class="loadout-badge">
            {badgeOf(props.overrides?.[node.id])}
          </Text>
        </If>
        {/* 锁标：持久状态标识，inline 常显（issue_22：非 hover 揭示） */}
        <If when={lockedLeaf}>
          <View testID={`init-loadout-lock-${face}-${node.id}`} class="loadout-locki" tooltip={t(K.session.loadout.locked, { name: label })}>
            <Glyph name="lock" size={9} tint={token("faint")} />
          </View>
        </If>
        {/* 目录 n/m 计数（定稿态只给生效数，原型口径） */}
        {isDir ? (
          <Text testID={`init-loadout-cnt-${face}-${node.id}`} class="loadout-cnt">
            {props.editable
              ? `${dirStats!.total - dirStats!.off}/${dirStats!.total}`
              : `${dirStats!.total - dirStats!.off}`}
          </Text>
        ) : null}
        {/* hover 控件：绝对定位右缘（issue_22 契约），定稿态整块不画 */}
        {props.editable && (showLeafX || showLeafRestore || showDirX || showDirRestore || showCfg) ? (
          <View class="loadout-ops">
            {showLeafX ? (
              <OpButton
                testID={`init-loadout-x-${face}-${node.id}`}
                tooltip={t(K.session.loadout.remove, { name: label })}
                onPress={removeCurrent}
                glyph="close"
              />
            ) : null}
            {showDirX ? (
              <OpButton
                testID={`init-loadout-x-${face}-${node.id}`}
                tooltip={isMcps ? t(K.session.loadout.remove, { name: label }) : dirXTooltip}
                onPress={removeBatch}
                glyph="close"
              />
            ) : null}
            {showLeafRestore || showDirRestore ? (
              <OpButton
                testID={`init-loadout-restore-${face}-${node.id}`}
                tooltip={isDir ? t(K.session.loadout.restoreSubtree) : t(K.session.loadout.restore, { name: label })}
                onPress={restoreBatch}
                glyph="reload"
              />
            ) : null}
            {showCfg ? (
              <OpButton
                testID={`init-loadout-cfg-${face}-${node.id}`}
                tooltip={t(K.session.loadout.configure)}
                onPress={openPopover}
                glyph="gear"
              />
            ) : null}
          </View>
        ) : null}
        {/* 子代理配置 popover：锚在行上（loadout-pop 绝对定位）；key 保证换名重置 */}
        {popName === node.id ? (
          <SubagentPopover
            key={node.id}
            sessionId={props.sessionId}
            name={node.id}
            override={props.overrides?.[node.id]}
            onClose={() => {
              props.openPop.value = null;
            }}
          />
        ) : null}
      </View>
      {/* 子树：折叠时不渲染（87+ skills 规模靠折叠消化，无搜索框） */}
      {isDir && !collapsed ? (
        <View class="loadout-kids">
          {node.children.map((child) => (
            <LoadoutRow
              key={child.id}
              sessionId={props.sessionId}
              face={face}
              node={child}
              depth={props.depth + 1}
              editable={props.editable}
              removed={props.removed}
              removedTools={props.removedTools}
              locked={props.locked}
              overrides={props.overrides}
              openPop={props.openPop}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
}

// --- hover 小圆钮 ---------------------------------------------------------------

/**
 * ×/⟲/⚙ 共用控件槽（.loadout-ops 绝对定位右缘排开）：不透明底+描边+轻
 * shadow（theme.css 的 .loadout-op）保证压字可读。onPress 透传合成事件给
 * stopPropagation（冒泡道语义同 issue_21 的 ×）。
 */
function OpButton(props: { testID: string; tooltip: string; glyph: "close" | "reload" | "gear"; onPress: (event?: ReactMouseEvent<HTMLElement>) => void }) {
  return (
    <View
      testID={props.testID}
      class="loadout-op"
      role="button"
      accessibilityLabel={props.tooltip}
      tooltip={props.tooltip}
      onPress={(event) => {
        event?.stopPropagation();
        props.onPress(event);
      }}
    >
      <Glyph name={props.glyph} size={9} tint={token("muted-foreground")} />
    </View>
  );
}

// --- 子代理配置 popover（issue_21 阶段 B 组件原样复用） ------------------------

/** 模型二级目录：provider → models（value=provider/id 与 composer 全名同形，label=模型 id） */
function modelGroups(sessionId: string): Array<{ provider: string; models: Array<{ value: string; label: string }> }> {
  const providers = sessionModels.value[sessionId]?.data?.providers ?? [];
  return providers.map((provider) => ({
    provider: provider.id,
    models: provider.models.map((model) => ({
      value: `${model.provider}/${model.id}`,
      label: model.id,
    })),
  }));
}

function SubagentPopover(props: { sessionId: string; name: string; override?: SubagentLoadoutOverride; onClose: () => void }) {
  useReactive();
  const groups = modelGroups(props.sessionId);
  const first = groups[0]?.models[0]?.value ?? "";
  // 档位选项随所选模型走 SDK 实际支持档（loadout subagents 面 levels 投影，
  // User 定稿：不硬编码七档）；旧后端无 levels 时回落扩展梯
  const levels = loadoutFor(props.sessionId)?.faces.subagents.levels;
  const levelsOf = (value: string): string[] => levels?.[value] ?? [...EFFORT_LEVELS];
  const clampEffort = (value: string, opts: string[]): string =>
    opts.includes(value) ? value : opts.includes("medium") ? "medium" : (opts[opts.length - 1] ?? "off");
  // 初值：已有 override 用它；否则模型取目录第一项、档位 medium（评审稿口径），clamp 到该模型支持档
  const model = useSignal(props.override?.model ?? first);
  const effort = useSignal(clampEffort(props.override?.thinking ?? "medium", levelsOf(props.override?.model ?? first)));
  const pickModel = (value: string) => {
    model.value = value;
    effort.value = clampEffort(effort.value, levelsOf(value));
  };
  // 模型 filter（User 目视定稿：扁平长 select 不可用 → filter + provider 二级列表）
  const query = useSignal("");
  const q = query.value.trim().toLowerCase();
  const visible = groups
    .map((group) => ({
      ...group,
      models: group.models.filter((m) => !q || m.value.toLowerCase().includes(q)),
    }))
    .filter((group) => group.models.length > 0);
  const save = () => {
    const override: SubagentLoadoutOverride = {
      ...(model.value ? { model: model.value } : {}),
      ...(effort.value ? { thinking: effort.value } : {}),
    };
    void setSubagentOverride(props.sessionId, props.name, override);
    props.onClose();
  };
  return (
    <View
      testID={`init-loadout-pop-${props.name}`}
      class="loadout-pop"
      onPress={(event) => event?.stopPropagation()}
    >
      <Text class="text-[12px] font-semibold text-foreground" style={{ fontFamily: SHEET_FONT }}>
        {t(K.session.loadout.popoverTitle, { name: props.name })}
      </Text>
      <Text class="mt-1.5 mb-0.5 text-[10.5px] text-faint" style={{ fontFamily: SHEET_FONT }}>
        {t(K.session.loadout.model)}
      </Text>
      <input
        data-testid={`init-loadout-model-filter-${props.name}`}
        className="loadout-pop-filter"
        aria-label={t(K.session.loadout.modelFilter)}
        placeholder={t(K.session.loadout.modelFilter)}
        value={query.value}
        onInput={(event) => (query.value = event.currentTarget.value)}
        onKeyDown={(event) => {
          // Enter 选首个命中（键盘道）；Escape 收起 popover
          if (event.key === "Enter") {
            const hit = visible[0]?.models[0];
            if (hit) pickModel(hit.value);
          } else if (event.key === "Escape") {
            props.onClose();
          }
        }}
      />
      {/* 原生 listbox：nsh View 不透传 aria-selected/role=option，a11y 语义须原生件 */}
      <div
        data-testid={`init-loadout-model-${props.name}`}
        className="loadout-pop-list"
        role="listbox"
        aria-label={t(K.session.loadout.model)}
      >
        {visible.map((group) => (
          <div key={group.provider}>
            <div className="loadout-pop-group" style={{ fontFamily: SHEET_FONT }}>
              {group.provider}
            </div>
            {group.models.map((option) => (
              <div
                key={option.value}
                data-testid={`init-loadout-model-opt-${props.name}-${option.value}`}
                role="option"
                aria-selected={model.value === option.value}
                className="loadout-pop-opt"
                onClick={() => pickModel(option.value)}
              >
                <span
                  className="min-w-0 flex-1"
                  style={{ fontFamily: SHEET_FONT, fontSize: 11.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                >
                  {option.label}
                </span>
                {model.value === option.value ? (
                  <span className="text-[10px] text-brand">✓</span>
                ) : null}
              </div>
            ))}
          </div>
        ))}
        {visible.length === 0 ? (
          <div className="loadout-pop-empty" style={{ fontFamily: SHEET_FONT }}>
            {t(K.session.loadout.noMatch)}
          </div>
        ) : null}
      </div>
      <Text class="mt-1.5 mb-0.5 text-[10.5px] text-faint" style={{ fontFamily: SHEET_FONT }}>
        {t(K.session.loadout.effort)}
      </Text>
      <select
        data-testid={`init-loadout-effort-${props.name}`}
        className="loadout-select"
        aria-label={t(K.session.loadout.effort)}
        value={effort.value}
        onChange={(event) => (effort.value = event.currentTarget.value)}
      >
        {levelsOf(model.value).map((level) => (
          <option key={level} value={level}>
            {level}
          </option>
        ))}
      </select>
      <View class="mt-2.5 flex-row items-center justify-end" style={{ gap: 6 }}>
        {/* null 清除入口：仅已设置者给「恢复默认」 */}
        <If when={!!props.override}>
          <View
            testID={`init-loadout-reset-${props.name}`}
            role="button"
            class="rounded-md border border-line bg-inset px-2.5 py-1 hover:bg-hover"
            accessibilityLabel={t(K.session.loadout.resetDefault)}
            onPress={() => {
              void setSubagentOverride(props.sessionId, props.name, null);
              props.onClose();
            }}
          >
            <Text class="text-[11px] text-muted-foreground" style={{ fontFamily: SHEET_FONT }}>
              {t(K.session.loadout.resetDefault)}
            </Text>
          </View>
        </If>
        <View
          testID={`init-loadout-cancel-${props.name}`}
          role="button"
          class="rounded-md border border-line bg-inset px-2.5 py-1 hover:bg-hover"
          accessibilityLabel={t(K.session.loadout.cancel)}
          onPress={props.onClose}
        >
          <Text class="text-[11px] text-foreground" style={{ fontFamily: SHEET_FONT }}>
            {t(K.session.loadout.cancel)}
          </Text>
        </View>
        <View
          testID={`init-loadout-save-${props.name}`}
          role="button"
          class="rounded-md px-2.5 py-1"
          style={{ background: token("primary") }}
          accessibilityLabel={t(K.session.loadout.save)}
          onPress={save}
        >
          <Text class="text-[11px]" style={{ fontFamily: SHEET_FONT, color: token("primary-foreground") }}>
            {t(K.session.loadout.save)}
          </Text>
        </View>
      </View>
    </View>
  );
}
