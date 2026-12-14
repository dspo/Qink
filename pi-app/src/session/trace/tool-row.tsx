/**
 * 工具行（Trace）：一次工具调用一行——收拢时是输入的首行，展开是命令/参数、
 * 逐块 diff 与输出。有注册卡（`@/session/tool-cards` 注册表，visualize /
 * ask-result 两张卡经下方装配期 import 自注册）且结果带 details 的工具走卡，
 * 其余走这里的通用行。注册卡赢：分派只看「有没有卡 + 有没有 details」，
 * details 缺席的一律紧凑行。
 *
 * v1 的 session/tool-block.tsx 是行为规格，照抄的约定：
 * - 开合位按 toolCallId 存模块 signal——虚拟化列表会回收行，状态不活在行里；
 * - 整个触发条（头）是开合的点击目标，拖选文本不触发（点击与拖选是两种
 *   交互，选区落在本行内时点击不算）；页脚是唯一一行 chrome（状态、耗时、
 *   退出码、打开文件、复制），整行不带分割线段（tool-row.test 全行扫钉住）；
 *   页脚排在与触发条同一副列网格上（GUTTER/ICON_SLOT/COL_GAP 三档常量，
 *   测试单一断言点）；正文里不带状态——命令以 `$` 开头，不是状态 glyph；
 * - pi 截断了输出时两处点名：触发条尾部一枚紧凑计数（收拢态可扫描——
 *   「哪条 bash 吞了 2600 行」不随开合消失），完整事实行（总行数、完整
 *   输出路径）收在展开正文里（它们是这份被截断正文的属性，不是行
 *   chrome）；「打开完整输出」依赖外壳的编辑器 sheet，不画按钮，只落
 *   路径备查；「打开文件」走外壳通道（read/edit/write、
 *   已落定、带路径三条件，见 openFileTarget——路径是模型可控数据，交给
 *   外壳按会话 cwd 校验，不进 DOM）。
 *
 * 视觉照 v2 设计规格 §9.8 与 gallery 的会话底稿：TraceCollapsible + CodeBlock，
 * diff 用 CodeBlockLine 的 added/removed 变体，+N/−N 汇总挂在触发条尾部。
 */
import { signal } from "@preact/signals-react";
import { useRef, type ReactNode } from "react";
import { CheckIcon, CircleAlertIcon, CopyIcon, FileDiffIcon, FileIcon, FilePenIcon, FileTextIcon, SearchIcon, TerminalIcon, WrenchIcon } from "lucide-react";
import { cn } from "cn";
import { K, t } from "@/ui/i18n";
import { useReactive } from "@/ui/reactive";
import { copyText } from "@/ui/clipboard";
import { openFile } from "@/bridge/shell";
import { toolCardFor, toolCardAlways } from "@/session/tool-cards";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { CodeBlock, CodeBlockContent, CodeBlockLine } from "@/components/ui/code-block";
import { TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceDescription, TraceIcon } from "@/components/ui/trace";
import type { DiffBlock, ToolEntry } from "@/store/transcript";
// 装配期注册的卡（visualize / ask-result / dispatch / background 自注册进注册
// 表）：不引它们，注册表永远空
import "./visualize-card";
import "./ask-result-card";
import "./background-card";
import "./dispatch-card";

/** 每个 toolCallId 一个开合位：状态活在模块表里，不活在会被窗口化回收的行里 */
const expanded = signal<Record<string, boolean>>({});

function isOpen(id: string): boolean {
  return expanded.value[id] ?? false;
}

function setOpen(id: string, next: boolean): void {
  expanded.value = { ...expanded.value, [id]: next };
}

/** 复制钮的闪烁位：同款约定，按所有者的键索引，不活在行里 */
const flashed = signal<Record<string, boolean>>({});

const KINDS = ["execute", "read", "edit", "write", "search"];

/** 触发条与正文共用的等宽基调：13/20（设计规格的等宽档） */
const MONO = "font-mono text-[13px] leading-5";

/** 凹面无边框的代码面：挂在 Trace 竖线旁，不再套一层框（gallery 底稿同款） */
const TOOL_SURFACE = "border-none bg-inset";

/**
 * 列网格三档：页脚与触发条（TraceCollapsibleTrigger）共享同一副列，对齐
 * 是结构不是两处字面量的巧合。
 * 算术：状态 glyph 光学中心 = GUTTER(4) + ICON_SLOT(16)/2 = 12px，与触发
 * 条引导 icon（TraceIcon size-4 居中）同列；标题/耗时列 = 4 + 16 +
 * COL_GAP(4) = 24px，与展开正文（ml 7px + 1px 竖线 + pl-4）三处同列。
 * 同步义务：触发条的 px-1 左半与触发条列间距（components/ui/trace.tsx
 * TraceCollapsibleTrigger 基础类 gap-1）是对齐前提，动任一侧都要过这里。
 * background-card.tsx 的 chrome 微字行是 gap-1.5——它没有列网格要对，两族
 * 差一档是有意的，别「统一」。
 */
export const GUTTER = "pl-1";
export const ICON_SLOT = "flex size-4 shrink-0 items-center justify-center";
export const COL_GAP = "gap-1";

/** `1.8s`、`420ms`：一眼的执行耗时 */
function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/** 一行工具：有注册卡时走卡——缺省要求结果带 details，声明了 always 的卡
 * （dispatch 的「正在派发」）任何阶段都走；否则通用行 */
export function ToolBlock(props: { entry: () => ToolEntry; sessionId?: string; isLast: () => boolean }): ReactNode {
  useReactive();
  const entry = () => props.entry();
  const name = () => entry().name ?? "";
  const Card = toolCardFor(name());
  const cardShown = () => Card !== undefined && (toolCardAlways(name()) || entry().meta?.details !== undefined);
  if (Card !== undefined && cardShown()) {
    return (
      <div data-testid="tool-card" className="select-text">
        <Card
          name={entry().name ?? entry().title}
          sessionId={props.sessionId}
          entryId={entry().id}
          rawInput={entry().rawInput}
          details={entry().meta?.details}
          status={entry().status}
          output={entry().output}
          isLast={props.isLast()}
        />
      </div>
    );
  }
  return <CompactTool entry={props.entry} />;
}

// --- 通用行 ---------------------------------------------------------------------

function CompactTool(props: { entry: () => ToolEntry }): ReactNode {
  useReactive();
  const entry = () => props.entry();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const open = () => isOpen(entry().toolCallId);
  const empty = () => emptyBody(entry());
  // 拖选文本不触发开合：选区落在本行内时点击不算（v1 同款交互）
  const handleOpenChange = (next: boolean) => {
    const selection = document.getSelection();
    if (selection && !selection.isCollapsed && rootRef.current?.contains(selection.anchorNode)) return;
    setOpen(entry().toolCallId, next);
  };
  const stats = () => diffStats(entry().diffs ?? []);
  const summary = () => (entry().toolKind === "edit" || entry().toolKind === "write") && (stats().added > 0 || stats().removed > 0);
  // 收拢态的紧凑截断计数：与 diff 汇总同槽位语言，「哪条 bash 吞了 2600 行」
  // 扫转录时可见，不随开合消失
  const truncatedCount = () => {
    const total = entry().meta?.totalLines;
    return entry().meta?.truncated && typeof total === "number" ? t(K.tool.fullOutput, { count: total }) : null;
  };
  return (
    <div ref={rootRef} data-testid="tool-call" aria-label={toolLabel(entry())} className="flex select-text flex-col gap-1.5">
      <TraceCollapsible open={open()} onOpenChange={handleOpenChange}>
        <TraceCollapsibleTrigger
          data-testid={entry().toolKind === "execute" ? "tool-toggle" : `tool-toggle-${entry().toolKind ?? "other"}`}
          title={t(K.tool.output)}
          aria-label={toolLabel(entry())}
          className={cn("w-full rounded-md py-0.5 pr-1", GUTTER)}
        >
          <TraceIcon>
            <KindIcon kind={entry().toolKind} />
          </TraceIcon>
          <HeadLine entry={entry} open={open()} empty={empty()} />
          {summary() ? (
            <TraceDescription data-testid="tool-diff-summary" className="font-mono">
              <span className="text-success">+{stats().added}</span> <span className="text-destructive">−{stats().removed}</span>
            </TraceDescription>
          ) : null}
          {truncatedCount() ? (
            <TraceDescription data-testid="tool-truncated-count" className="font-mono">
              {truncatedCount()}
            </TraceDescription>
          ) : null}
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent className="border-line">
          <div data-testid="tool-body" className={cn("flex flex-col gap-2", MONO)}>
            <Body entry={entry} />
            {/* 截断事实随正文：描述的就是这份被截断的输出，收拢态不占行 chrome */}
            <TruncatedNote entry={entry} />
          </div>
        </TraceCollapsibleContent>
      </TraceCollapsible>
      <Footer entry={entry} />
    </div>
  );
}

/** 触发条的标题位：收拢是输入首行；展开按种类换成命令/参数；空正文落
 * 工具名（fallback）。种类是响应式分支——回收的细胞可能变成另一种类 */
function HeadLine(props: { entry: () => ToolEntry; open: boolean; empty: boolean }): ReactNode {
  const entry = props.entry;
  const kind = entry().toolKind;
  if (props.open && props.empty) {
    return (
      <span data-testid="tool-fallback" className={cn("min-w-0 flex-1 truncate", MONO)}>
        {entry().title || entry().name || "tool"}
      </span>
    );
  }
  if (props.open && kind === "execute") {
    const command = commandOf(entry());
    // 命令可能多行：pre-wrap 展平在触发条里，与收拢时的单行预览同源；
    // 不可断的长 token（长 URL/base64）由 break-word 兜底，命令永不横向溢出
    if (command) {
      return (
        // 续行悬挂在 `$ ` 之下：左内边距与首行负缩进都是两个等宽字符
        <span data-testid="tool-command" className={cn("min-w-0 flex-1 whitespace-pre-wrap wrap-break-word pl-[2ch] -indent-[2ch]", MONO)}>
          {`$ ${command}`}
        </span>
      );
    }
  }
  if (props.open && (kind === "read" || kind === "edit" || kind === "write" || kind === "search")) {
    return (
      <span data-testid="tool-params" className={cn("min-w-0 flex-1 truncate", MONO)}>
        {inputLine(entry())}
      </span>
    );
  }
  // 收拢、未知种类（正文里另有完整参数）、以及 execute 无命令的兜底
  return (
    <span data-testid="tool-preview" className={cn("min-w-0 flex-1 truncate", MONO)}>
      {previewOf(entry())}
    </span>
  );
}

/** 种类的图标：识别用的种子，不承载状态（状态在页脚） */
function KindIcon(props: { kind?: string }): ReactNode {
  const className = "size-3.5";
  switch (props.kind) {
    case "execute":
      return <TerminalIcon className={className} />;
    case "read":
      return <FileTextIcon className={className} />;
    case "edit":
      return <FileDiffIcon className={className} />;
    case "write":
      return <FilePenIcon className={className} />;
    case "search":
      return <SearchIcon className={className} />;
    default:
      return <WrenchIcon className={className} />;
  }
}

/** 种类的正文：只有展开才渲染 */
function Body(props: { entry: () => ToolEntry }): ReactNode {
  const entry = props.entry;
  const kind = () => entry().toolKind;
  return (
    <>
      {kind() === "execute" || kind() === "read" || kind() === "search" ? <OutputLane entry={entry} /> : null}
      {kind() === "edit" || kind() === "write" ? <EditBody entry={entry} /> : null}
      {!KINDS.includes(kind() ?? "") ? <OtherBody entry={entry} /> : null}
    </>
  );
}

/** 输出泳道：预格式化文本——换行与缩进原样保留（pre-wrap：长行折行，
 * 不横向滚），高度钳在 360px 内部滚 */
function OutputLane(props: { entry: () => ToolEntry }): ReactNode {
  const output = () => props.entry().output ?? "";
  if (output().length === 0) return null;
  return (
    <CodeBlock size="sm" className={TOOL_SURFACE} data-testid="tool-full-output">
      <CodeBlockContent wrap className="max-h-[360px] py-1.5 text-muted-foreground">
        {output()}
      </CodeBlockContent>
    </CodeBlock>
  );
}

function EditBody(props: { entry: () => ToolEntry }): ReactNode {
  const entry = props.entry;
  const diffs = () => entry().diffs ?? [];
  const output = () => entry().output ?? "";
  return (
    <>
      {diffs().length > 0 ? (
        <CodeBlock size="sm" className={TOOL_SURFACE} data-testid="tool-diff">
          <CodeBlockContent className="max-h-[360px] py-1.5">
            {diffRows(diffs()).map((row, index) => (
              <CodeBlockLine key={index} variant={row.variant}>
                {row.text.slice(1)}
              </CodeBlockLine>
            ))}
          </CodeBlockContent>
        </CodeBlock>
      ) : null}
      {output().length > 0 ? (
        <div data-testid="tool-output" className={cn("whitespace-pre-wrap text-muted-foreground select-text", MONO)}>
          {output()}
        </div>
      ) : null}
    </>
  );
}

function OtherBody(props: { entry: () => ToolEntry }): ReactNode {
  const entry = props.entry;
  const input = () => {
    const raw = entry().rawInput;
    return raw !== undefined ? JSON.stringify(raw, null, 2) : "";
  };
  return (
    <>
      {input() ? (
        <div data-testid="tool-params" className={cn("whitespace-pre-wrap select-text", MONO)}>
          {input()}
        </div>
      ) : null}
      <OutputLane entry={entry} />
    </>
  );
}

/** pi 截断了这份输出：点名事实（完整输出的打开按钮依赖外壳通道，不画，
 * 只落路径备查） */
function TruncatedNote(props: { entry: () => ToolEntry }): ReactNode {
  const entry = props.entry;
  const stats = () => entry().meta;
  if (!stats()?.truncated) return null;
  return (
    <div className="flex items-center gap-2 font-mono text-2xs leading-4 text-faint">
      {typeof stats()?.totalLines === "number" ? (
        <span data-testid="tool-total-lines">{t(K.tool.fullOutput, { count: stats()!.totalLines! })}</span>
      ) : null}
      {stats()?.fullOutputPath ? (
        <span data-testid="tool-full-output-path" className="min-w-0 truncate">
          {stats()!.fullOutputPath}
        </span>
      ) : null}
    </div>
  );
}

/** 页脚：状态、耗时、退出码，然后打开文件与复制。GUTTER + ICON_SLOT 把
 * glyph 光学中心送到触发条图标列（12px），COL_GAP 让耗时起点落在触发条
 * 标题列（24px）——页脚读作同一副列网格上的另一条行（算术见常量块） */
function Footer(props: { entry: () => ToolEntry }): ReactNode {
  const entry = props.entry;
  const stats = () => entry().meta;
  const copy = () => copyAction(entry());
  const target = openFileTarget(entry());
  return (
    <div data-testid="tool-footer" className={cn("flex min-w-0 items-center font-mono text-2xs leading-4 text-faint", COL_GAP, GUTTER)}>
      <StatusMark entry={entry} />
      {stats()?.durationMs ? <span data-testid="tool-duration">{formatDuration(stats()!.durationMs!)}</span> : null}
      {typeof stats()?.exitCode === "number" ? (
        <span data-testid="tool-exit" className={stats()!.exitCode === 0 ? "text-success" : "text-destructive"}>
          {`exit ${stats()!.exitCode}`}
        </span>
      ) : null}
      {target ? <OpenFileButton path={target} /> : null}
      {copy() ? (
        <ToolCopyButton testID={copy()!.testID} flashKey={`${entry().toolCallId}:copy`} label={copy()!.label} text={copy()!.text} />
      ) : null}
    </div>
  );
}

/** 一个图标：与复制同款排布，动作交给外壳通道 */
function OpenFileButton(props: { path: string }): ReactNode {
  const label = t(K.tool.openFile);
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      data-testid="tool-open-file"
      aria-label={label}
      title={label}
      className="text-muted-foreground"
      onClick={() => void openFile(props.path)}
    >
      <FileIcon />
    </Button>
  );
}

/** 状态：运行中一枚 Spinner；结束一枚勾或警。固定 16px 居中槽位（ICON_SLOT）——
 * 三种 glyph（都 12px）无论哪种，光学中心都落在触发条引导 icon 的同一列上 */
function StatusMark(props: { entry: () => ToolEntry }): ReactNode {
  const status = () => props.entry().status;
  const running = () => status() === "pending" || status() === "in_progress";
  return (
    <span data-testid="tool-status" className={ICON_SLOT}>
      {running() ? <Spinner className="size-3" data-testid="tool-running" /> : null}
      {status() === "failed" ? <CircleAlertIcon className="size-3 shrink-0 text-destructive" /> : null}
      {!running() && status() !== "failed" ? <CheckIcon className="size-3 shrink-0 text-success" /> : null}
    </span>
  );
}

/** 复制一个图标，闪成对勾 900ms 后回落（闪烁位在模块表，行回收不丢） */
function ToolCopyButton(props: { testID: string; flashKey: string; label: string; text: string }): ReactNode {
  useReactive();
  const copied = () => flashed.value[props.flashKey] ?? false;
  const copy = () => {
    const key = props.flashKey;
    flashed.value = { ...flashed.value, [key]: true };
    // 写不写成功都闪：失败没有可展示的去处
    void copyText(props.text).catch(() => {});
    setTimeout(() => {
      const next = { ...flashed.value };
      delete next[key];
      flashed.value = next;
    }, 900);
  };
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      data-testid={props.testID}
      aria-label={copied() ? t(K.session.copied) : props.label}
      title={copied() ? t(K.session.copied) : props.label}
      className="text-muted-foreground"
      onClick={copy}
    >
      {copied() ? <CheckIcon className="text-success" /> : <CopyIcon />}
    </Button>
  );
}

// --- 复制 ---------------------------------------------------------------------

/** 一个语境合适的复制动作：diff，否则输出，否则命令/输入 */
function copyAction(entry: ToolEntry): { testID: string; label: string; text: string } | null {
  const output = entry.output ?? "";
  const diffs = entry.diffs ?? [];
  if (diffs.length > 0) {
    return {
      testID: "tool-copy-diff",
      label: t(K.tool.copyDiff),
      text: diffRows(diffs)
        .map((row) => row.text)
        .join("\n"),
    };
  }
  if (output) return { testID: "tool-copy-output", label: t(K.tool.copyOutput), text: output };
  const command = commandOf(entry);
  if (entry.toolKind === "execute" && command) {
    return { testID: "tool-copy-command", label: t(K.tool.copyCommand), text: command };
  }
  if (entry.rawInput !== undefined) {
    return { testID: "tool-copy-input", label: t(K.tool.copyInput), text: JSON.stringify(entry.rawInput, null, 2) };
  }
  return null;
}

// --- 输入与派生 -----------------------------------------------------------------

/** read/edit/write 的「打开文件」目标：只有这三种、已落定、带路径才给出
 * 动作（路径取自工具参数或结果位置；执行中文件还没落地，不画） */
export function openFileTarget(entry: ToolEntry): string | undefined {
  const kind = entry.toolKind;
  if (kind !== "read" && kind !== "edit" && kind !== "write") return undefined;
  if (entry.status === "pending" || entry.status === "in_progress") return undefined;
  return pathOf(entry);
}

function pathOf(entry: ToolEntry): string | undefined {
  const raw = entry.rawInput as { path?: unknown } | undefined;
  if (typeof raw?.path === "string" && raw.path) return raw.path;
  return entry.locations?.[0]?.path;
}

function commandOf(entry: ToolEntry): string {
  const raw = entry.rawInput as { command?: unknown } | undefined;
  return typeof raw?.command === "string" ? raw.command : "";
}

/** 展开正文是否为空：什么都没有时触发条落工具名（tool-fallback） */
function emptyBody(entry: ToolEntry): boolean {
  return !(entry.output ?? "") && (entry.diffs ?? []).length === 0 && entry.rawInput === undefined && !pathOf(entry);
}

/** `read path:878-917`、`write path`、`edit path`、`grep pattern`、`bash $ cmd` */
function inputLine(entry: ToolEntry): string {
  const name = entry.name ?? entry.toolKind ?? "tool";
  const kind = entry.toolKind;
  if (kind === "execute") {
    const command = commandOf(entry);
    return command ? `$ ${command}` : entry.title;
  }
  if (kind === "read") {
    const path = pathOf(entry);
    if (!path) return entry.title;
    const raw = entry.rawInput as { line?: unknown; limit?: unknown } | undefined;
    const from = typeof raw?.line === "number" ? raw.line : undefined;
    const to = typeof raw?.limit === "number" && from !== undefined ? from + raw.limit - 1 : undefined;
    const range = from !== undefined ? `:${from}${to !== undefined ? `-${to}` : ""}` : "";
    return `${name} ${path}${range}`;
  }
  if (kind === "edit" || kind === "write") {
    const path = pathOf(entry);
    return path ? `${name} ${path}` : entry.title;
  }
  if (kind === "search") {
    const raw = entry.rawInput as { pattern?: unknown } | undefined;
    const pattern = typeof raw?.pattern === "string" ? raw.pattern : "";
    return pattern ? `${name} ${pattern}` : entry.title;
  }
  const json = entry.rawInput !== undefined ? JSON.stringify(entry.rawInput) : "";
  return json ? `${name} ${json}` : entry.title;
}

function firstLine(text: string): string {
  return (text.split("\n").find((line) => line.trim().length > 0) ?? "").trim();
}

/** 收拢行：输入的第一行，不是标题 */
function previewOf(entry: ToolEntry): string {
  return firstLine(inputLine(entry)) || entry.title;
}

/**
 * diff 的红绿行：每个 hunk 先删后加；空行不落（纯删除 hunk 的 newText 是
 * ""，"".split("\n") 得 [""]，不守卫会凭空报 +1）。text 带 v1 的 -/+ 前缀
 * ——复制文本与 v1 同源；渲染时剥掉前缀，符号由 CodeBlockLine 的变体标记出。
 */
function diffRows(diffs: DiffBlock[]): Array<{ text: string; variant: "removed" | "added" }> {
  const rows: Array<{ text: string; variant: "removed" | "added" }> = [];
  for (const diff of diffs) {
    for (const line of (diff.oldText ?? "").split("\n")) {
      if (line.length > 0) rows.push({ text: `-${line}`, variant: "removed" });
    }
    for (const line of diff.newText.split("\n")) {
      if (line.length > 0) rows.push({ text: `+${line}`, variant: "added" });
    }
  }
  return rows;
}

/** 汇总与 diffRows 同式：只数非空行 */
function diffStats(diffs: DiffBlock[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const diff of diffs) {
    removed += (diff.oldText ?? "").split("\n").filter((line) => line.length > 0).length;
    added += diff.newText.split("\n").filter((line) => line.length > 0).length;
  }
  return { added, removed };
}

/** 卡的读屏形状：工具、它的状态、它的退出码 */
function toolLabel(entry: ToolEntry): string {
  const state =
    entry.status === "in_progress" || entry.status === "pending"
      ? t(K.tool.running)
      : entry.status === "failed"
        ? t(K.tool.failed)
        : t(K.tool.done);
  const exit = typeof entry.meta?.exitCode === "number" ? ` · exit ${entry.meta.exitCode}` : "";
  return `${entry.title} · ${state}${exit}`;
}
