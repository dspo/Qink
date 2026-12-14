/**
 * 转录行的分派（issue #20 §4）：user / subagent 交付 → UserBanner；assistant
 * → AssistantRow；tool → ToolBlock（trace 任务）；note → NoteRow；model →
 * ModelSeparator。流式回复的光标（Caret）也从这里出——AssistantRow 的行内
 * 光标与页脚「等待出词」的光标（session-page）共用同一个。
 *
 * 列表按条目 id 键控行；虚拟化的 List 会在条目间回收行组件（窗口化重挂），
 * 行的种类是每次渲染现取的响应式分支，绝不在组件体里对种类做一次性快照。
 * `streaming` 标记本轮还在写的尾行；`isLast` 标记它是转录的最后一行
 * （ask 结果卡据此默认展开、之后自动折叠——trace 任务的消费面）；`copyable`
 * 标记它是轮末回复（复制钮的唯一去处，见 turnFinalReplyIds）。
 */
import type { ReactNode } from "react";
import { useReactive } from "@/ui/reactive";
import type { AssistantEntry, Entry, ModelChangeEntry, NoteEntry, ToolEntry } from "@/store/transcript";
import { AssistantRow } from "./assistant-row";
import { ModelSeparator } from "./model-separator";
import { NoteRow } from "./note-row";
import { ToolBlock } from "@/session/trace/tool-row";
import { UserBanner } from "./user-bubble";

/**
 * 轮末回复：每一轮里最后一条有字的助手文字，且它后面到下一轮开始之前没有
 * 工具调用。复制钮只给它——一轮里夹在工具调用之间的中间文字不设复制钮，
 * 要拷贝就直接选中。一轮从 user / subagent 条目开始；note、model 不打断一轮，
 * 也不算工具调用。
 *
 * 流式中排队的用户消息（带 `queued` 的 user 条目）不算一轮的开始：本轮后续
 * 的产出仍排在它前面，它被后端认领、标记消失后才成为轮的边界。
 *
 * 已经结束的轮（后面出现了新的一轮）照此判定。转录末尾所在的这一轮还在
 * 进行时（`streaming`）不判：它最后一条有字的文字后面可能还会跟上工具调用，
 * 那它就是中间消息——等这一轮结束（`streaming` 为假）才给，保证复制钮不会
 * 先出现在中间消息上再消失。以工具调用收尾的一轮没有轮末回复，谁都不给。
 *
 * 按行数组记结果：transcriptRows 对同一份转录状态返回同一个数组，不必每行
 * 重扫；键同时看行数组身份与 `streaming`（同一份行数组在两个值下各记一份）。
 */
const turnFinalCache = new WeakMap<Entry[], [ReadonlySet<string> | undefined, ReadonlySet<string> | undefined]>();

export function turnFinalReplyIds(entries: Entry[], streaming: boolean): ReadonlySet<string> {
  const slot = streaming ? 1 : 0;
  const cached = turnFinalCache.get(entries)?.[slot];
  if (cached) return cached;
  const ids = new Set<string>();
  // 正向扫：pending 是本轮目前最后一条有字的助手行，且它之后还没有出现工具
  // 调用——工具调用一来它就成了中间消息（清空），后面再来一条有字的文字就由
  // 新的顶替（前一条也是中间消息）
  let pending: string | undefined;
  for (const entry of entries) {
    if (entry.kind === "subagent" || (entry.kind === "user" && !entry.queued)) {
      // 一轮从这里开始：上一轮到此结束，它的轮末回复定下来（排队中的用户
      // 消息不算，本轮还在它前面继续产出）
      if (pending !== undefined) ids.add(pending);
      pending = undefined;
    } else if (entry.kind === "tool") {
      pending = undefined;
    } else if (entry.kind === "assistant" && entry.text) {
      pending = entry.id;
    }
  }
  // 末尾这一轮：进行中就不判
  if (pending !== undefined && !streaming) ids.add(pending);
  const pair = turnFinalCache.get(entries) ?? [undefined, undefined];
  pair[slot] = ids;
  turnFinalCache.set(entries, pair);
  return ids;
}

/** 流式回复的光标：内联在末块之后（Markdown 的 streamingCaret）、或独立
 * 在页脚的等待行里。7×16 的圆角墨条，brand 色，900ms 脉动；reduce-motion
 * 静态（动画类带 motion-reduce 退位）。 */
export function Caret(): ReactNode {
  return (
    <span
      data-testid="streaming-caret"
      className="ml-0.5 inline-block h-4 w-[7px] rounded-xs bg-brand animate-pulse [animation-duration:900ms] motion-reduce:animate-none"
    />
  );
}

export function EntryRow(props: {
  sessionId?: string;
  entry: () => Entry;
  streaming: () => boolean;
  isLast: () => boolean;
  /** 这一行是不是轮末回复：是才给复制钮 */
  copyable?: () => boolean;
}): ReactNode {
  useReactive();
  const entry = () => props.entry();
  return (
    <>
      {entry().kind === "user" || entry().kind === "subagent" ? (
        // 一轮对话从这里开始：行距之外再垫一段（轮内行距 8、轮间 16），留白
        // 表达层级。内边距算在行高里，列表的偏移表与导航 rail 不受影响
        <div data-testid="entry-turn-start" className="pt-2">
          <UserBanner entry={entry as () => Entry & { kind: "user" | "subagent" }} />
        </div>
      ) : null}
      {entry().kind === "tool" ? (
        <ToolBlock entry={entry as () => ToolEntry} sessionId={props.sessionId} isLast={props.isLast} />
      ) : null}
      {entry().kind === "note" ? <NoteRow entry={entry as () => NoteEntry} /> : null}
      {entry().kind === "assistant" ? (
        <AssistantRow entry={entry as () => AssistantEntry} streaming={props.streaming} copyable={props.copyable ?? (() => false)} />
      ) : null}
      {entry().kind === "model" ? <ModelSeparator entry={entry as () => ModelChangeEntry} /> : null}
    </>
  );
}
