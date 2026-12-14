/**
 * 转录活得比它久的状态的一行安静话：通知、分支摘要、压缩摘要（§4.6）。
 * 压缩摘要（source: "compaction"）在 note 泳道内带来源标识（issue_10）：
 * archive 图标 + 「压缩摘要」标签，与通知一眼可分；普通通知的 branch 图标
 * 现状不变，不新造泳道。
 */
import type { ReactNode } from "react";
import { Archive, GitBranch } from "lucide-react";
import { K, t } from "@/ui/i18n";
import { useReactive } from "@/ui/reactive";
import type { NoteEntry } from "@/store/transcript";

export function NoteRow(props: { entry: () => NoteEntry }): ReactNode {
  useReactive();
  const compaction = () => props.entry().source === "compaction";
  return (
    <div data-testid="session-note" className="flex items-start gap-1.5 self-start px-0.5 select-text">
      {compaction() ? <Archive className="mt-[5px] size-2.5 shrink-0 text-faint" /> : <GitBranch className="mt-[5px] size-2.5 shrink-0 text-faint" />}
      {/* 标签不折行也不让位：窄 sheet 里正文再长，标签也是一行（不让它竖排成一字一行） */}
      {compaction() ? (
        <span data-testid="note-compaction-label" className="shrink-0 whitespace-nowrap text-2xs font-medium leading-4 text-muted-foreground">
          {t(K.session.compactionLabel)}
        </span>
      ) : null}
      <span className="min-w-0 text-2xs leading-4 text-faint">{props.entry().text}</span>
    </div>
  );
}
