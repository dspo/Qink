/**
 * 思考泳道：助手回复文本之前折叠起来的思考，Pi TUI 的形状——首行是触发条，
 * 展开露出其余行。流式默认展开并随增量补全半开语法；settled 默认折叠。
 * 开合状态按条目 id 存在模块 signal 里（窗口化会回收行，状态不活在行里）。
 *
 * v1 的 session/thinking-block.tsx 是行为规格，照抄的约定：
 * - 正文走 Markdown 管线（breaks：单换行即换行——思考是一行一行的，软换行
 *   按空格会糊成一段），streaming 时 remend 补全半开语法；
 * - 首行被摘出去当触发条，正文渲染的是「其余行」——首行恰是围栏/列表开头
 *   这类跨行语法时正文的解析会差一点，已知取舍；正文本体也可以点击开合
 *   （拖选文本不触发）；
 * - 收拢时首行截断，展开后首行完整留在触发条里（长行折行，与工具行展开后
 *   的命令同一做法）——否则首行的后半段无处可读；思考只有一行时没有其余行，
 *   内容面板也就收成零高（原先留一条空的竖线）；
 * - 首行为空（思考以空白开头）时触发条落「思考…」占位。
 *
 * 观感按 v2 设计规格 §3 的换档：Markdown 根上的字号由 --md-size /
 * --md-leading / --md-mono-size 推导，思考泳道整体小一档（13/20、mono 12），
 * 墨色次级。v1 的斜体与 light 字重在 v2 不再保留——§3 定稿字重只有
 * 400/500/600，gallery 底稿的思考面也是正体次级墨。
 */
import { signal } from "@preact/signals-core";
import { useRef, type CSSProperties, type ReactNode } from "react";
import { SparklesIcon } from "lucide-react";
import { K, t } from "@/ui/i18n";
import { useReactive } from "@/ui/reactive";
import { cn } from "cn";
import { Markdown } from "@/components/markdown";
import { TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceIcon, TraceTitle } from "@/components/ui/trace";
import type { AssistantEntry } from "@/store/transcript";

const expanded = signal<Record<string, boolean>>({});

function isOpen(id: string): boolean {
  return expanded.value[id] ?? false;
}

function toggle(id: string): void {
  expanded.value = { ...expanded.value, [id]: !isOpen(id) };
}

/** 思考泳道的小一档：正文 13/20，围栏 mono 12（默认 13）。颜色与换档变量
 * 都落内联样式——markdown.css 未分层，utilities 压不过它的根级基调 */
const TONE: CSSProperties = {
  "--md-size": "13px",
  "--md-leading": "20px",
  "--md-mono-size": "12px",
  color: "var(--muted-foreground)",
} as CSSProperties;

export function ThinkingBlock(props: { entry: () => AssistantEntry; streaming: () => boolean }): ReactNode {
  useReactive();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const entry = () => props.entry();
  const thoughts = () => entry().thoughts ?? "";
  const running = () => props.streaming() && !entry().pi?.settled;
  const open = () => running() || isOpen(entry().id);
  const lines = () => thoughts().split("\n");
  const firstIndex = () => {
    const index = lines().findIndex((line) => line.trim().length > 0);
    return index < 0 ? 0 : index;
  };
  const firstLine = () => lines()[firstIndex()]?.trim() ?? "";
  const rest = () =>
    lines()
      .slice(firstIndex() + 1)
      .join("\n")
      .replace(/\s+$/, "");
  if (!thoughts()) return null;
  // 拖选文本不触发开合：选区落在本泳道内时点击不算（v1 同款交互，按块作用域）
  const toggleUnlessSelecting = () => {
    const selection = document.getSelection();
    if (selection && !selection.isCollapsed && rootRef.current?.contains(selection.anchorNode)) return;
    toggle(entry().id);
  };
  return (
    <div ref={rootRef} data-testid="thinking" className="select-text">
      <TraceCollapsible open={open()} onOpenChange={toggleUnlessSelecting}>
        <TraceCollapsibleTrigger
          data-testid={`thinking-toggle-${entry().id}`}
          title={t(K.session.thinking)}
          aria-label={t(K.session.thinking)}
          className="w-full rounded-md px-1 py-1"
        >
          <TraceIcon>
            <SparklesIcon className="size-3.5" />
          </TraceIcon>
          {/* 标题不吃显式墨色：随触发条次要色起、hover / 聚焦提亮（折叠暗示） */}
          {/* 展开后首行折行显示完整：收拢时的截断不能让首行的后半段无处可读 */}
          <TraceTitle className={cn("font-sans text-[13px] leading-5", open() && "whitespace-normal wrap-break-word")}>
            {firstLine() || t(K.session.thinkingCollapsed)}
          </TraceTitle>
        </TraceCollapsibleTrigger>
        {/* 没有其余行：面板留着（触发条的 aria-controls 指向它），但收成零高、不画竖线 */}
        <TraceCollapsibleContent className={rest() ? "border-line" : "mt-0 mb-0 border-transparent"}>
          {rest() ? (
            <div
              data-testid="thinking-body"
              role="button"
              aria-label={t(K.session.thinking)}
              className="cursor-pointer py-1 select-text"
              onClick={toggleUnlessSelecting}
            >
              <Markdown markdown={rest()} options={{ streaming: running(), breaks: true }} selectable style={TONE} />
            </div>
          ) : null}
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </div>
  );
}
