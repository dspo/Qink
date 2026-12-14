/**
 * 一条助手回复：折叠起来的思考（ThinkingBlock，trace 任务）、Markdown 正文、
 * 超长截断的展开、错误行、轮末回复 settle 后的复制钮。
 *
 * 本线的增补（坑清单 docs/pi-harness-pitfalls.md §2「超大会话内容」，Pi 上游
 * #12416 的先例）：单条助手文本超过上限时只渲染开头、给「显示全部」的展开。
 * 开合位按条目 id 活在模块表里——虚拟化列表会卸载行，行组件的 state 活不过
 * 窗口化回收（开合状态的同款约定）。
 *
 * 复制钮只给轮末回复（每一轮最后一条有字的回复、其后没有工具调用；由装配
 * 面经 `copyable` 标记，判定见 turnFinalReplyIds）：一轮里夹在工具调用之间的
 * 中间文字不设，要拷贝就直接选中。它常在 DOM 并占着位置（设计规格 §9.8），
 * hover / focus-within 才上墨。
 */
import type { ReactNode } from "react";
import { signal } from "@preact/signals-core";
import { AlertCircle } from "lucide-react";
import { K, t } from "@/ui/i18n";
import { useReactive } from "@/ui/reactive";
import { Markdown } from "@/components/markdown";
import { entryText, type AssistantEntry } from "@/store/transcript";
import { ThinkingBlock } from "@/session/trace/thinking";
import { Caret } from "./entry-row";
import { CopyButton } from "./copy-button";

/** 单条助手文本的渲染上限（字符数）。Pi 上游 #12416：一个超大段落把终端界面
 * 的内存吃到 2.4 GB——Markdown 管线再快也扛不住单条百万字的解析与布局，
 * 超限只渲染开头，「显示全部」按条目 id 展开。 */
const ASSISTANT_TEXT_CAP = 100_000;

/** 「显示全部」的开合位，按条目 id（状态活在模块表里，不活在会被窗口化回收的行里） */
const expanded = signal<Record<string, boolean>>({});

function showAll(id: string): void {
  expanded.value = { ...expanded.value, [id]: true };
}

export function AssistantRow(props: { entry: () => AssistantEntry; streaming: () => boolean; copyable: () => boolean }): ReactNode {
  useReactive();
  const entry = () => props.entry();
  const settled = () => !!entry().pi?.settled;
  const full = () => entryText(entry());
  const capped = () => !expanded.value[entry().id] && full().length > ASSISTANT_TEXT_CAP;
  const text = () => (capped() ? full().slice(0, ASSISTANT_TEXT_CAP) : full());
  const writing = () => props.streaming() && !settled();
  return (
    <div data-testid="assistant-markdown" className="group/message flex flex-col gap-1 select-text">
      <ThinkingBlock entry={entry} streaming={props.streaming} />
      {!!text() ? (
        <Markdown markdown={text()} options={{ streaming: writing() }} selectable streamingCaret={writing() ? <Caret /> : undefined} />
      ) : null}
      {capped() ? (
        <div data-testid="entry-capped" className="flex flex-col items-start gap-2">
          <span className="text-2xs leading-4 text-faint">{t(K.session.entryClipNote, { count: full().length })}</span>
          <button
            type="button"
            data-testid="entry-show-all"
            aria-label={t(K.session.entryShowAll)}
            onClick={() => showAll(entry().id)}
            className="flex h-6 items-center justify-center rounded-md border border-line px-3 text-2xs text-foreground hover:bg-hover active:opacity-70 focus-visible:bg-hover focus-visible:outline-none"
          >
            {t(K.session.entryShowAll)}
          </button>
        </div>
      ) : null}
      {/* 错误行与正文同套刻度，只有颜色转红；图标在行盒里垂直居中 */}
      {!!entry().pi?.error ? (
        <div data-testid="entry-error" className="flex items-start gap-1.5 self-start">
          <AlertCircle className="mt-0.5 size-2.5 shrink-0 text-destructive" />
          <span className="min-w-0 flex-1 text-sm leading-5 text-destructive">{entry().pi!.error}</span>
        </div>
      ) : null}
      {settled() && !!full() && props.copyable() ? (
        <CopyButton
          testID="entry-copy"
          flashKey={() => entry().id}
          label={t(K.session.copy)}
          text={() => full()}
          className="-ml-0.5 size-5 self-start opacity-0 transition-opacity group-hover/message:opacity-100 focus-within:opacity-100 motion-reduce:transition-none"
        />
      ) : null}
    </div>
  );
}
