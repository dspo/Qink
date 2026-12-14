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
 * 标记它是最终回复（复制钮的唯一去处，见 finalReplyId）。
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
 * 最终回复：转录里最后一条有字的助手文字。复制钮只给它——一轮里夹在工具
 * 调用之间的中间文字不设复制钮，要拷贝就直接选中。按行数组记结果：
 * transcriptRows 对同一份转录状态返回同一个数组，不必每行重扫。
 */
const finalReplyCache = new WeakMap<Entry[], string | null>();

export function finalReplyId(entries: Entry[]): string | undefined {
  const cached = finalReplyCache.get(entries);
  if (cached !== undefined) return cached ?? undefined;
  let found: string | null = null;
  for (let index = entries.length - 1; index >= 0 && found === null; index -= 1) {
    const entry = entries[index]!;
    if (entry.kind === "assistant" && entry.text) found = entry.id;
  }
  finalReplyCache.set(entries, found);
  return found ?? undefined;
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
  /** 这一行是不是最终回复：是才给复制钮 */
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
