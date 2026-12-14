/**
 * 暂存行：逐行堆放、恒可见（设计规格 §9.4，W5 定稿）。v1 的
 * session/composer/bars/queue.tsx 是动作语义的出处。
 *
 * 不折叠、没有摘要行开关：对暂存的操作是高频的，没有一行藏在展开体里。
 * 结构是「一行安静小标题 + 每条一行」：小标题给条数、手动停止后的「已暂停」
 * 徽标与清空；每行给道别圆点（队首高亮）、单行文本（点击编辑移回）、图片
 * 缩略、冻结批注的只读摘要，行尾四个动作钮恒可见（窄视口也不收）。
 *
 * 入列回执照 v1 的「自动展开队列」意图换成两条不打扰的反馈：新行滚入可视
 * 盒（只在脱离就近滚动父容器时滚）并闪光一拍。动作语义全在 store/sessions
 * 的暂存层，这里只接线：编辑移回 = takeEntryForEdit + appendComposerDraft
 * （store→store，冻结批注随取走整表回作用域）；立即发送 = sendEntryNow
 * （统一走打断接管）；引导⇄排队 = toggleEntrySteer；暂停徽标读 stagingFor。
 *
 * 闪光位与已见条目都在模块级/信号里，不在行组件的 useState——行会随整块
 * 重渲染重挂，UI 态不能跟着丢（inventory §10 第 2 条的纪律）。
 */
import { useRef, type ReactNode } from "react";
import { signal, useSignalEffect } from "@preact/signals-react";
import { CornerUpRight, Pencil, X, Zap } from "lucide-react";
import { Button } from "@/components/ui/button";
import { K, t } from "@/ui/i18n";
import { useReactive } from "@/ui/reactive";
import {
  clearStaging,
  removeEntry,
  sendEntryNow,
  stagingFor,
  takeEntryForEdit,
  toggleEntrySteer,
  type StagingEntry,
} from "@/store/sessions";
import { appendComposerDraft } from "@/store/composer";
import { imageDataUri } from "@/session/attachments";
import { cn } from "cn";

/** 停靠区内容列：与 composer-dock 同列同内边距（820px 居中、随容器收放） */
const STAGING_COLUMN = "mx-auto flex w-full max-w-[820px] flex-col gap-0.5 px-4 pb-1 pt-3 @lg:px-6 @2xl:px-8";

/** 入列闪光的一拍时长（ms）：一瞬可察、不喧宾 */
const FLASH_MS = 600;

/** 入列闪光位：entry id → 截止时刻。模块级 signal——计时器到点清位触发重渲染 */
const flashUntil = signal<Record<string, number>>({});

function expireFlash(entryId: string): void {
  const current = flashUntil.value;
  if (!(entryId in current)) return;
  const next = { ...current };
  delete next[entryId];
  flashUntil.value = next;
}

/** 元素的就近滚动父容器（overflowY 可滚的最近祖先）；没有则 null */
function nearestScrollParent(node: Element): Element | null {
  let current: Element | null = node.parentElement;
  while (current) {
    if (/(auto|scroll)/.test(window.getComputedStyle(current).overflowY)) return current;
    current = current.parentElement;
  }
  return null;
}

/** 新行滚入可视盒：只在脱离就近滚动父容器的可视盒时滚，且 block:nearest 不抢滚动位置 */
function bringIntoView(entries: readonly StagingEntry[]): void {
  const newest = entries[entries.length - 1];
  if (!newest) return;
  const row = document.querySelector(`[data-testid="session-staging-entry-${newest.id}"]`);
  if (!row || typeof row.scrollIntoView !== "function") return;
  const scroller = nearestScrollParent(row);
  if (!scroller) return;
  const box = scroller.getBoundingClientRect();
  const rect = row.getBoundingClientRect();
  if (rect.top >= box.top && rect.bottom <= box.bottom) return;
  row.scrollIntoView({ block: "nearest" });
}

/** 一行的一个图标动作（ghost icon-xs，恒可见；引导开启时 accent 高亮） */
function RowAction(props: {
  testId: string;
  icon: ReactNode;
  label: string;
  danger?: boolean;
  accent?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      data-testid={props.testId}
      aria-label={props.label}
      title={props.label}
      disabled={props.disabled ?? false}
      onClick={props.onPress}
      className={cn(
        props.danger ? "text-muted-foreground hover:text-destructive" : "text-muted-foreground",
        props.accent && "bg-accent text-primary hover:bg-accent hover:text-primary",
      )}
    >
      {props.icon}
    </Button>
  );
}

/** 暂存区的一行：~28px，圆点 + 文本/图片/批注 + 行尾四动作 */
function StagingRow(props: { sessionId: string; entry: StagingEntry; head: boolean; flashing: boolean }) {
  const entry = props.entry;
  const edit = () => {
    // 编辑移回：取走条目、追加草稿（文本空两行接后、图片回挂、请求聚焦）；
    // 冻结批注在 takeEntryForEdit 里整表送回 composer 作用域（chips 复现）
    const taken = takeEntryForEdit(entry.id);
    if (taken) appendComposerDraft(props.sessionId, taken.text, taken.images);
  };
  const quotesText = (entry.quotes ?? []).map((quote) => `「${quote.text}」${quote.comment ? ` ${quote.comment}` : ""}`).join(" ");
  return (
    <div
      data-testid={`session-staging-entry-${entry.id}`}
      data-flashing={props.flashing ? "true" : undefined}
      className={cn("flex h-7 items-center gap-2 rounded-md px-1 hover:bg-muted", props.flashing && "animate-staging-flash motion-reduce:animate-none")}
    >
      {/* 道别圆点：队首高亮（下一安全点注入/下一轮投递的就是它） */}
      <span
        role="img"
        aria-label={props.head ? t(K.session.stagingNext) : t(K.session.stagingQueued)}
        title={props.head ? t(K.session.stagingNext) : t(K.session.stagingQueued)}
        className={cn("size-1.5 shrink-0 rounded-full", props.head ? "bg-primary" : "bg-faint")}
      />
      {/* 单行文本：点击编辑移回，全文挂 title；无文本时占位/批注摘要撑住行 */}
      {entry.text ? (
        <button
          type="button"
          data-testid={`session-staging-text-${entry.id}`}
          title={entry.text}
          aria-label={t(K.session.stagingEdit)}
          onClick={edit}
          className="min-w-0 flex-1 truncate text-left text-xs text-foreground"
        >
          {entry.text}
        </button>
      ) : !entry.quotes?.length ? (
        // 纯图片条目：占位把行尾动作推到右边（批注摘要在场时由它撑）
        <span className="min-w-0 flex-1" />
      ) : null}
      {/* 图片缩略：行内一串小方图（发的时候原样带回） */}
      {entry.images.length > 0 ? (
        <span data-testid={`session-staging-images-${entry.id}`} className="flex shrink-0 items-center gap-1">
          {entry.images.map((image, imageIndex) => (
            <img
              key={imageIndex}
              src={imageDataUri(image)}
              alt={t(K.session.imageAttachment)}
              title={t(K.session.imageAttachment)}
              className="size-5 rounded-[4px] border border-line object-cover"
            />
          ))}
        </span>
      ) : null}
      {/* 冻结批注的只读摘要：随条目入列时定格，编辑移回才回作用域 */}
      {entry.quotes?.length ? (
        <span
          data-testid={`session-staging-quotes-${entry.id}`}
          title={quotesText}
          className={cn("truncate text-2xs text-muted-foreground", entry.text ? "max-w-[40%] shrink" : "min-w-0 flex-1")}
        >
          {quotesText}
        </span>
      ) : null}
      {/* 行尾四动作恒可见（窄视口也不收，操作高频） */}
      <span className="ms-auto flex shrink-0 items-center gap-0.5">
        <RowAction
          testId={`session-staging-steer-${entry.id}`}
          icon={<CornerUpRight />}
          label={t(K.session.steer)}
          accent={entry.steer}
          // 引导要求可认领的线上文本（v1 规则）：纯图片且无批注时禁用——
          // 空文本注入后端按文本认领会成永不退休的幽灵条目
          disabled={!entry.text.trim() && !(entry.quotes?.length ?? 0)}
          onPress={() => toggleEntrySteer(entry.id)}
        />
        <RowAction testId={`session-staging-edit-${entry.id}`} icon={<Pencil />} label={t(K.session.stagingEdit)} onPress={edit} />
        <RowAction testId={`session-staging-now-${entry.id}`} icon={<Zap />} label={t(K.session.stagingSendNow)} onPress={() => sendEntryNow(entry.id)} />
        <RowAction testId={`session-staging-remove-${entry.id}`} icon={<X />} label={t(K.session.stagingRemove)} danger onPress={() => removeEntry(entry.id)} />
      </span>
    </div>
  );
}

export function StagingRows(props: { sessionId: string }) {
  useReactive();
  const state = stagingFor(props.sessionId);
  // 已见条目：挂载时对既有条目静默登记（不闪光），之后只对新增条目回执
  const seen = useRef<Set<string> | null>(null);
  const seenFor = useRef<string | null>(null);
  useSignalEffect(() => {
    const entries = stagingFor(props.sessionId).entries;
    if (seen.current === null || seenFor.current !== props.sessionId) {
      seen.current = new Set(entries.map((entry) => entry.id));
      seenFor.current = props.sessionId;
      return;
    }
    const fresh = entries.filter((entry) => !seen.current!.has(entry.id));
    if (fresh.length === 0) return;
    for (const entry of fresh) seen.current!.add(entry.id);
    const next = { ...flashUntil.value };
    for (const entry of fresh) next[entry.id] = Date.now() + FLASH_MS;
    flashUntil.value = next;
    for (const entry of fresh) window.setTimeout(() => expireFlash(entry.id), FLASH_MS);
    // 回执要等行真的挂出来再滚：安排到下一帧
    window.setTimeout(() => bringIntoView(fresh), 0);
  });
  if (state.entries.length === 0) return null;
  return (
    <div data-testid="session-staging" className={STAGING_COLUMN}>
      {/* 安静小标题：条数 + 暂停徽标 + 清空（点击不牵动行） */}
      <div data-testid="session-staging-head" className="flex h-6 items-center gap-2 text-2xs text-faint">
        <span>{t(K.session.staging, { count: state.entries.length })}</span>
        {state.paused ? (
          <span
            data-testid="session-staging-paused"
            title={t(K.session.stagingPausedHint)}
            className="rounded-full border border-warning/40 px-1.5 leading-4 text-warning"
          >
            {t(K.session.stagingPaused)}
          </span>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid="session-staging-clear"
          aria-label={t(K.session.stagingClear)}
          title={t(K.session.stagingClear)}
          onClick={() => clearStaging()}
          className="ms-auto h-5 px-1.5 text-2xs text-faint hover:text-foreground"
        >
          {t(K.session.stagingClear)}
        </Button>
      </div>
      {state.entries.map((entry, index) => (
        <StagingRow
          key={entry.id}
          sessionId={props.sessionId}
          entry={entry}
          head={index === 0}
          flashing={(flashUntil.value[entry.id] ?? 0) > Date.now()}
        />
      ))}
    </div>
  );
}
