/**
 * 对话批注的编排层（挂在一个会话的转录面上）：
 * - 选区门禁（批注道）：起止同一条消息行、非空、单条 ≤8000 字符；超限工具条显示
 *   警告条 + 拷贝。门禁通过时在选区上方居中弹 [批注 | 拷贝] 工具条（portal、滚动
 *   重定位、pointerdown preventDefault 保选区）。拷贝无批注门禁：选区落在转录内、
 *   文本非空即可拷（通知行 / 跨行只给拷贝）；拷贝后工具条保留、不进编辑卡。
 * - 编辑卡：编号气泡 + 标题 + textarea（见 editor-card）；保存进 composer
 *   作用域（store/selection-comments）。
 * - 正文标记（P2）：锚点还原出 Range 才画；画不出的条目安静跳过（隐藏而非
 *   错位）。气泡点击回编辑；与 chip 行悬停互相同步（两边都订阅 store 的
 *   hoveredId，这里不居中转发）。
 * - 已发送灰标（P3）：sent 表下传正文标记层；编辑卡删除走 6s 撤销窗。
 *
 * 工具条跟随滚动重算位置：转录自动跟流时每一帧 scroll 都重查一次选区——
 * 选区还在就重新定位，没了就关。编辑卡（P3）同样跟随：打开时有跟随源
 * （正文锚点），每帧 scroll 从锚点重解位置；解不出（行被卸载、锚点失效）
 * 就钉在上一次的位置——隐藏而非跳飞。selectionchange 高频（编辑器每次选区
 * 同步都发），检查结果按值比对，无变化绝不 setState——连 bail-out 的空渲染
 * 都不给 React（act 外的空渲染会扰动 CM6 的更新簿记，生产里也是白做的功）。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { Entry } from "../../store/transcript";
import {
  appendSelectionComment,
  sentSelectionCommentsFor,
  selectionCommentsFor,
  subscribeSelectionCommentEdit,
  updateSelectionComment,
  type SelectionTextAnchor,
} from "../../store/selection-comments";
import { copyText } from "../../ui/clipboard";
import { Glyph } from "../../ui/glyphs";
import { Text, View } from "../../ui/nsh";
import { K, t } from "../../ui/i18n";
import { token } from "../../ui/tokens";
import { useReactive } from "../../ui/reactive";
import { captureTextAnchor, lineRectsOf, resolveTextAnchor } from "./anchor";
import { gateSelection, isAnnotatableRow } from "./gating";
import { anchoredPosition, type AnchoredPoint } from "./position";
import { SelectionCommentEditorCard } from "./editor-card";
import { SelectionAnnotationMarks } from "./marks";
import { annotationVariantOf } from "./number-badge";
import { deleteSelectionCommentWithUndo } from "./undo";

/** 门禁通过后的待保存批注（还没有 id；保存进作用域时才铸） */
interface PendingSelection {
  messageId: string;
  text: string;
  anchor?: SelectionTextAnchor;
}

interface SelectionMenu {
  point: AnchoredPoint;
  /** 选区纯文本（未 trim、含换行保真）——拷贝写进剪贴板的原文 */
  text: string;
  /** "single"＝超限警告态：警告条 + 拷贝，无批注 */
  limit?: "single";
  /** 批注门禁通过才有；缺省（警告 / 仅拷贝态）不渲染批注按钮 */
  item?: PendingSelection;
}

/**
 * 编辑卡的跟随源：正文文字锚点（有锚点才跟随——chip 退回位置的打开没有正文
 * 落点，滚动时钉在原位）。
 */
interface DraftFollow {
  messageId: string;
  anchor: SelectionTextAnchor;
}

type CommentDraft =
  | { mode: "add"; point: AnchoredPoint; follow?: DraftFollow; item: PendingSelection }
  | { mode: "edit"; id: string; point: AnchoredPoint; follow?: DraftFollow; showQuote: boolean };

const TOOLBAR_MAX_WIDTH = 360;

function closestRow(node: Node | null): HTMLElement | null {
  const element = node instanceof Element ? node : node?.parentElement;
  return element?.closest<HTMLElement>("[data-list-key]") ?? null;
}

/** 选区包围盒的锚点（视口坐标，与工具条同一形状） */
function rangePointOf(range: Range): AnchoredPoint {
  const rect = range.getBoundingClientRect();
  return { center: rect.left + rect.width / 2, top: rect.top, bottom: rect.bottom };
}

/**
 * 从正文文字锚点重解编辑卡的跟随点；行未挂载或锚点失效（流式重渲染、行被
 * rewind 删掉）时 null——调用方钉住上一次的位置。
 */
export function followPointOf(
  root: HTMLElement,
  follow: DraftFollow,
): AnchoredPoint | null {
  const row = root.querySelector<HTMLElement>(`[data-list-key="${CSS.escape(follow.messageId)}"]`);
  if (!row) return null;
  const range = resolveTextAnchor(row, follow.anchor);
  if (!range) return null;
  const lines = lineRectsOf(range);
  const first = lines[0];
  const last = lines[lines.length - 1];
  if (!first || !last) return null;
  return {
    center: (first.left + last.right) / 2,
    top: first.top,
    bottom: last.bottom,
  };
}

/** 工具条态的等值比较：selectionchange 高频，无变化不 setState（见组件注） */
function sameMenu(a: SelectionMenu | null, b: SelectionMenu | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.limit !== b.limit) return false;
  if (a.text !== b.text) return false;
  if (JSON.stringify(a.point) !== JSON.stringify(b.point)) return false;
  if (!a.item !== !b.item) return false;
  // 警告 / 仅拷贝态（无 item）：limit + text + point 上面已比过，相等即 bail-out
  if (!a.item || !b.item) return true;
  return (
    a.item.messageId === b.item.messageId &&
    a.item.text === b.item.text &&
    a.item.anchor?.start === b.item.anchor?.start &&
    a.item.anchor?.end === b.item.anchor?.end
  );
}

/**
 * 选区工具条：[批注 | 拷贝] 并列；超限是警告条 + 拷贝；批注门禁拦下时仅拷贝。
 * 拷贝照 copy-button 惯例闪反馈（图标 copy→check、tooltip/无障碍名换「已复制」，
 * 900ms 回落），写选区纯文本（含换行保真、无长度门禁）；拷贝后工具条保留、不进
 * 编辑卡——用户可能接着批注。flash 计时器随卸载清掉，不泄漏 setState。
 */
function SelectionToolbar(props: {
  point: AnchoredPoint;
  /** 选区纯文本（含换行保真）——拷贝写剪贴板的原文 */
  text: string;
  limit?: "single";
  /** 批注门禁通过才传；缺省不渲染批注按钮 */
  onAnnotate?: () => void;
}) {
  const barRef = useRef<HTMLDivElement | null>(null);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const place = () => {
      const position = anchoredPosition({ width: bar.offsetWidth, height: bar.offsetHeight }, props.point);
      bar.style.left = `${position.left}px`;
      bar.style.top = `${position.top}px`;
    };
    place();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    observer?.observe(bar);
    return () => observer?.disconnect();
  }, [props.point]);
  // pointerdown preventDefault：浏览器不在按下时清掉正文选区（点击后选区仍在）
  useEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const keep = (event: PointerEvent) => event.preventDefault();
    bar.addEventListener("pointerdown", keep);
    return () => bar.removeEventListener("pointerdown", keep);
  }, []);
  useEffect(
    () => () => {
      if (copyTimer.current !== null) clearTimeout(copyTimer.current);
    },
    [],
  );
  const copy = () => {
    // 写不写成功都闪（copy-button 惯例）：失败没有可展示的去处
    setCopied(true);
    void copyText(props.text).catch(() => {});
    if (copyTimer.current !== null) clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => {
      copyTimer.current = null;
      setCopied(false);
    }, 900);
  };
  return createPortal(
    <View
      ref={barRef}
      testID="selection-toolbar"
      class="fixed z-50 flex-row items-center overflow-hidden rounded-lg border bg-popover"
      style={{
        left: -9999,
        top: -9999,
        width: "max-content",
        maxWidth: Math.min(TOOLBAR_MAX_WIDTH, (typeof window === "undefined" ? TOOLBAR_MAX_WIDTH : window.innerWidth) - 24),
        borderColor: token("line"),
        boxShadow: "var(--shadow)",
      }}
    >
      {props.limit === "single" ? (
        <Text testID="selection-toolbar-warning" class="text-[11px] leading-[16px] text-warn" style={{ padding: "6px 10px" }}>
          {t(K.selections.limitSingle)}
        </Text>
      ) : null}
      {props.onAnnotate ? (
        <View
          role="button"
          testID="selection-annotate"
          accessibilityLabel={t(K.selections.annotate)}
          tooltip={t(K.selections.annotate)}
          class="flex-row items-center hover:bg-hover active:opacity-70"
          style={{ gap: 4, padding: "6px 10px" }}
          onPress={props.onAnnotate}
        >
          <Glyph name="chat" size={12} tint={token("muted-foreground")} />
          <Text class="text-[12px] text-foreground">{t(K.selections.annotate)}</Text>
        </View>
      ) : null}
      {props.onAnnotate || props.limit === "single" ? (
        <View style={{ width: 1, alignSelf: "stretch", backgroundColor: token("line") }} />
      ) : null}
      <View
        role="button"
        testID="selection-copy"
        accessibilityLabel={copied ? t(K.session.copied) : t(K.selections.copy)}
        tooltip={copied ? t(K.session.copied) : t(K.selections.copy)}
        class="flex-row items-center hover:bg-hover active:opacity-70"
        style={{ gap: 4, padding: "6px 10px" }}
        onPress={copy}
      >
        <Glyph name={copied ? "check" : "copy"} size={12} tint={copied ? token("up") : token("muted-foreground")} />
        <Text class="text-[12px] text-foreground">{t(K.selections.copy)}</Text>
      </View>
    </View>,
    document.body,
  );
}

/**
 * 编排层本体。挂载点：Conversation 的转录 View 内（见 chat-view.tsx）。
 * `entries` 用 accessor 传（行种类判定现取现值，不经 props 快照）。
 */
export function SelectionCommentLayer(props: {
  sessionId: string;
  rootRef: RefObject<HTMLElement | null>;
  entries: () => Entry[];
}) {
  useReactive();
  const entriesRef = useRef(props.entries);
  entriesRef.current = props.entries;
  const [menu, setMenu] = useState<SelectionMenu | null>(null);
  const [draft, setDraft] = useState<CommentDraft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const draftRef = useRef<CommentDraft | null>(null);
  draftRef.current = draft;
  const menuRef = useRef<SelectionMenu | null>(null);
  menuRef.current = menu;

  /** 检查当前选区并更新工具条；编辑卡打开期间不检查 */
  const inspect = useCallback(() => {
    // 编辑卡打开时不查选区（聚焦输入折叠了选区），改走跟随：从锚点重解位置
    const draft = draftRef.current;
    if (draft) {
      const follow = draft.follow;
      const root = props.rootRef.current;
      if (!follow || !root) return;
      const point = followPointOf(root, follow);
      if (!point) return;
      // 按值比对：滚动静止时的重复 scroll/resize 不给 React 空渲染
      if (point.top === draft.point.top && point.bottom === draft.point.bottom && point.center === draft.point.center) return;
      setDraft({ ...draft, point });
      return;
    }
    const root = props.rootRef.current;
    const selection = typeof window === "undefined" ? null : window.getSelection();
    if (!root || !selection || selection.isCollapsed || selection.rangeCount !== 1) {
      if (menuRef.current) setMenu(null);
      return;
    }
    const range = selection.getRangeAt(0);
    const text = selection.toString();
    // 拷贝无批注门禁：选区落在转录内、文本非空即可拷（含通知行 / 跨行）
    const copyable =
      text.trim() !== "" && root.contains(range.startContainer) && root.contains(range.endContainer);
    if (!copyable) {
      if (menuRef.current) setMenu(null);
      return;
    }
    const point = rangePointOf(range);
    const startRow = closestRow(range.startContainer);
    const endRow = closestRow(range.endContainer);
    const sameRow = !!startRow && startRow === endRow && root.contains(startRow);
    const messageId = startRow?.dataset.listKey ?? "";
    const supportedRow =
      messageId !== "" && entriesRef.current().some((entry) => isAnnotatableRow(entry.kind) && entry.id === messageId);
    const gate = gateSelection({ sameRow, supportedRow, text });
    if (gate === "single") {
      const candidate: SelectionMenu = { point, text, limit: "single" };
      if (!sameMenu(menuRef.current, candidate)) setMenu(candidate);
      return;
    }
    if (gate === "ineligible") {
      // 批注门禁拦下（通知行 / 跨行），拷贝独立价值：仅拷贝工具条
      const candidate: SelectionMenu = { point, text };
      if (!sameMenu(menuRef.current, candidate)) setMenu(candidate);
      return;
    }
    const anchor = startRow ? (captureTextAnchor(startRow, range) ?? undefined) : undefined;
    const candidate: SelectionMenu = { point, text, item: { messageId, text: text.trim(), anchor } };
    if (!sameMenu(menuRef.current, candidate)) setMenu(candidate);
  }, [props.rootRef]);

  const frameRef = useRef<number | null>(null);
  const scheduleInspect = useCallback(() => {
    if (frameRef.current !== null) return;
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = null;
      inspect();
    });
  }, [inspect]);

  useEffect(() => {
    // selectionchange 驱动开与关；scroll/resize 驱动重定位（选区仍在就重算锚点）
    document.addEventListener("selectionchange", scheduleInspect);
    document.addEventListener("scroll", scheduleInspect, { capture: true, passive: true });
    window.addEventListener("resize", scheduleInspect);
    return () => {
      document.removeEventListener("selectionchange", scheduleInspect);
      document.removeEventListener("scroll", scheduleInspect, true);
      window.removeEventListener("resize", scheduleInspect);
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
    };
  }, [scheduleInspect]);

  // 换会话：未保存的输入不能路由到新作用域。有未决输入才写——挂载时的三次
  // 「同值 setState」会换来一次 bail-out 空渲染，把信号驱动的批处理搞乱
  //（image-drop.test 的 dragleave 清屏就折在这上面）
  const errorRef = useRef<string | null>(null);
  errorRef.current = error;
  useEffect(() => {
    if (!draftRef.current && !menuRef.current && !errorRef.current) return;
    setDraft(null);
    setMenu(null);
    setError(null);
  }, [props.sessionId]);

  const scope = selectionCommentsFor(props.sessionId);
  const sent = sentSelectionCommentsFor(props.sessionId);

  const openEditor = useCallback((id: string, point: AnchoredPoint, showQuote = false) => {
    setError(null);
    setMenu(null);
    // 跟随源取条目的正文锚点（有才跟随）；没有锚点（纯 chip 引用）滚动时钉在原位
    const item = selectionCommentsFor(props.sessionId).find((candidate) => candidate.id === id);
    const follow = item?.anchor ? { messageId: item.messageId, anchor: item.anchor } : undefined;
    setDraft({ mode: "edit", id, point, ...(follow ? { follow } : {}), showQuote });
    window.getSelection()?.removeAllRanges();
  }, [props.sessionId]);

  // chip 行的编辑请求：正文编号可见就滚过去指向编号，否则退回 chip 行位置；
  // 编号现查 store 现值（不按挂载时的快照），同一会话多个转录面时第一个响应者置 handled
  useEffect(() => {
    const root = props.rootRef.current;
    return subscribeSelectionCommentEdit((request) => {
      if (request.handled || request.sessionId !== props.sessionId) return;
      request.handled = true;
      const current = selectionCommentsFor(props.sessionId);
      const number = current.findIndex((item) => item.id === request.itemId) + 1;
      const mark = number > 0 ? root?.querySelector<HTMLElement>(`[data-testid="selection-mark-${number}"]`) : null;
      if (mark) {
        mark.scrollIntoView({ block: "center", behavior: "instant" });
        const rect = mark.getBoundingClientRect();
        openEditor(request.itemId, { center: rect.left + rect.width / 2, top: rect.top, bottom: rect.bottom });
      } else {
        openEditor(request.itemId, request.fallback, true);
      }
    });
  }, [props.sessionId, props.rootRef, openEditor]);

  // 正在编辑的条目在别处被删除时关闭编辑卡，不能把保存写到不存在的条目
  const editing = draft?.mode === "edit" ? scope.find((item) => item.id === draft.id) : undefined;
  useEffect(() => {
    if (draft?.mode === "edit" && !editing) setDraft(null);
  }, [draft, editing]);

  const annotateFromMenu = () => {
    if (!menu?.item) return;
    setError(null);
    // 新增卡的跟随源 = 选区锚点（保存前条目还没有 id，锚点直接带在 draft 上）
    const { item } = menu;
    const follow = item.anchor ? { messageId: item.messageId, anchor: item.anchor } : undefined;
    setDraft({ mode: "add", point: menu.point, ...(follow ? { follow } : {}), item });
    setMenu(null);
    window.getSelection()?.removeAllRanges();
  };

  const saveAdd = (comment: string): boolean => {
    if (draft?.mode !== "add") return false;
    const { item } = draft;
    const result = appendSelectionComment(props.sessionId, {
      messageId: item.messageId,
      text: item.text,
      ...(comment ? { comment } : {}),
      ...(item.anchor ? { anchor: item.anchor } : {}),
    });
    if (!result.ok) {
      setError(
        t(
          result.reason === "single"
            ? K.selections.limitSingle
            : result.reason === "count"
              ? K.selections.limitCount
              : K.selections.limitTotal,
        ),
      );
      return false;
    }
    setDraft(null);
    setError(null);
    return true;
  };

  const numberOf = (itemId: string): number => scope.findIndex((item) => item.id === itemId) + 1;

  return (
    <>
      <SelectionAnnotationMarks
        rootRef={props.rootRef}
        items={scope}
        sentItems={sent}
        onActivate={(id, point) => openEditor(id, point)}
      />
      {menu && !draft ? (
        <SelectionToolbar
          point={menu.point}
          text={menu.text}
          limit={menu.limit}
          onAnnotate={menu.item ? annotateFromMenu : undefined}
        />
      ) : null}
      {draft?.mode === "add" ? (
        <SelectionCommentEditorCard
          mode="add"
          number={scope.length + 1}
          variant="pending"
          anchor={draft.point}
          error={error}
          onSave={saveAdd}
          onCancel={() => {
            setDraft(null);
            setError(null);
          }}
        />
      ) : null}
      {draft?.mode === "edit" && editing ? (
        <SelectionCommentEditorCard
          mode="edit"
          number={numberOf(editing.id)}
          variant={annotationVariantOf(editing.comment)}
          anchor={draft.point}
          quote={draft.showQuote ? editing.text : undefined}
          initialComment={editing.comment ?? ""}
          onSave={(comment) => {
            // 更新不做作用域限额校验：不新增条目（评论上限由 textarea maxLength 兜住）
            updateSelectionComment(props.sessionId, editing.id, comment);
            setDraft(null);
            setError(null);
            return true;
          }}
          onDelete={() => {
            // 删除走撤销窗：条目先摘掉（卡片随之关闭），toast 给 6 秒反悔道
            deleteSelectionCommentWithUndo(props.sessionId, editing.id);
            setDraft(null);
            setError(null);
          }}
          onCancel={() => {
            setDraft(null);
            setError(null);
          }}
        />
      ) : null}
    </>
  );
}
