/**
 * 转录页脚的安静话：中断的一轮、失败的请求（带重试）、压缩进行中。没有横幅、
 * 没有表面——一个小图标和淡墨文案。等下一句话的光标（Caret）归转录行
 * （transcript/entry-row），助手行的流式态与这里共用同一个。
 */
import { AlertCircle, Archive, Square } from "lucide-react";
import { K, t } from "@/ui/i18n";
import { Button } from "@/components/ui/button";

export function QuietLine(props: { testID: string; glyph: "stop" | "alert"; text: string; onRetry?: () => void }) {
  const Icon = props.glyph === "stop" ? Square : AlertCircle;
  return (
    <div data-testid={props.testID} className="flex items-start gap-1.5 self-start">
      <Icon className="mt-0.5 size-3 shrink-0 text-faint" />
      <span className="min-w-0 flex-1 text-xs leading-4 text-faint">{props.text}</span>
      {props.onRetry ? (
        <Button variant="outline" size="xs" className="-my-0.5 shrink-0" data-testid="session-retry" onClick={props.onRetry}>
          {t(K.session.startRetry)}
        </Button>
      ) : null}
    </div>
  );
}

/** 压缩进行中（issue_10）：一次 LLM 调用、耗时数秒起，页脚一行进行中态 */
export function CompactingLine() {
  return (
    <div data-testid="session-compacting" className="flex items-center gap-1.5 self-start">
      <Archive className="size-3 shrink-0 animate-pulse text-faint motion-reduce:animate-none" />
      <span className="text-xs leading-4 text-faint">{t(K.session.compacting)}</span>
    </div>
  );
}
