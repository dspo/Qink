/**
 * background_bash 与自动转后台的 bash 的工具行（trace 泳道的后台命令行）：
 * 模型把命令放到后台跑，转录里是一行命令加它此后的状态——
 *
 *   [▣] $ bun run dev                              ● 运行中 1m12s   [■]
 *
 * 与工具行同一族（mono 13/20 的命令、同样的折叠暗示与开合位约定），区别在状态
 * 活在行上：任务记录来自 store 的任务清单（`_zu/tasks/list` + `zu.task` 条目），
 * 结果里的 details.task 只是它还没到时的兜底。运行中：状态点 + 活时长 + 行尾的
 * 停止钮（在触发条外面，与开合无关）；结束：退出码照工具页脚的写法（exit 0 绿、
 * 非零红），被停的画「已停止」。
 *
 * 展开体是输出预览：components/ui/terminal 的只读终端按固定间隔拉任务的输出
 * （拉不推，Q50），ANSI 颜色与进度行（\\r）原样渲染；下面一行是任务 id、输出
 * 大小、「打开输出文件」，输出超出上限被丢弃时点明。details 是模型可控数据：
 * 只读、验形状，不插 HTML、不 eval。
 */
import { signal } from "@preact/signals-react";
import { useEffect, useRef, type ReactNode } from "react";
import { FileIcon, SquareIcon, SquareTerminalIcon } from "lucide-react";
import { cn } from "cn";
import { K, t } from "@/ui/i18n";
import { useReactive } from "@/ui/reactive";
import { backgroundTaskFor, dark, readTaskOutput, stopBackgroundTask } from "@/store/sessions";
import { openFile } from "@/bridge/shell";
import { registerToolCard, type ToolCardProps } from "@/session/tool-cards";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { OutputTerminal } from "@/components/ui/terminal";
import { TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceDescription, TraceIcon } from "@/components/ui/trace";
import type { ZuBackgroundTask } from "@steer/pi-contracts";

/** 触发条与正文共用的等宽基调：13/20（与工具行同度） */
const MONO = "font-mono text-[13px] leading-5";

/** 活时长的读秒信号：有任务在跑时每秒跳一下（模块级一份，所有卡共用） */
const clock = signal(Date.now());
let clockTimer: number | null = null;
let clockUsers = 0;

/** 读秒的引用计数：最后一个在跑的卡卸载时停表 */
function useClock(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    clockUsers += 1;
    if (clockTimer === null) clockTimer = window.setInterval(() => (clock.value = Date.now()), 1000);
    return () => {
      clockUsers -= 1;
      if (clockUsers === 0 && clockTimer !== null) {
        window.clearInterval(clockTimer);
        clockTimer = null;
      }
    };
  }, [active]);
}

/** `1m12s`、`45s`：活时长的写法 */
function elapsedOf(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m${seconds % 60}s`;
}

/** `12.4 KB`、`1.2 MB` */
function bytesOf(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function commandOf(raw: unknown): string {
  return typeof (raw as { command?: unknown } | undefined)?.command === "string"
    ? (raw as { command: string }).command
    : "";
}

/** 结果里的任务记录（details.task）：taskId 与 status 是字面量才采信 */
function taskOfDetails(details: unknown): ZuBackgroundTask | undefined {
  if (!details || typeof details !== "object") return undefined;
  const task = (details as { task?: unknown }).task;
  if (!task || typeof task !== "object") return undefined;
  const record = task as Record<string, unknown>;
  if (typeof record.taskId !== "string" || !record.taskId) return undefined;
  if (record.status !== "running" && record.status !== "exited" && record.status !== "killed") return undefined;
  return record as unknown as ZuBackgroundTask;
}

// ── 开合位（模块表，照 tool-row 同款约定）────────────────────────────────

const expanded = signal<Record<string, boolean>>({});

/** 测试复位：模块表跨用例共享 */
export function resetBackgroundExpansion(): void {
  expanded.value = {};
}

/** 停止请求在途的任务（按会话 + 任务记）：在途时停止钮禁用，不重发 */
const stopping = signal<Record<string, boolean>>({});

export function BackgroundCard(props: ToolCardProps): ReactNode {
  useReactive();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const entryId = props.entryId ?? "background";
  const command = () => commandOf(props.rawInput);
  // 任务记录：清单是权威（起跑后随 zu.task 条目实时更新），结果里的兜底
  const detailsTask = () => taskOfDetails(props.details);
  const taskId = () => detailsTask()?.taskId;
  const task = () => backgroundTaskFor(props.sessionId, taskId()) ?? detailsTask();
  const running = () => (task() ? task()!.status === "running" : props.status === "pending" || props.status === "in_progress");
  useClock(running());
  const open = () => expanded.value[entryId] ?? false;
  const stopKey = `${props.sessionId ?? ""}:${taskId() ?? ""}`;
  const stopInFlight = () => stopping.value[stopKey] === true;

  // 拖选文本不触发开合：选区落在本行内时点击不算（工具行同款交互）
  const handleOpenChange = (next: boolean) => {
    const selection = document.getSelection();
    if (selection && !selection.isCollapsed && rootRef.current?.contains(selection.anchorNode)) return;
    expanded.value = { ...expanded.value, [entryId]: next };
  };
  const stop = async () => {
    const id = taskId();
    if (!id || !props.sessionId || stopInFlight()) return;
    stopping.value = { ...stopping.value, [stopKey]: true };
    try {
      await stopBackgroundTask(props.sessionId, id);
    } finally {
      const rest = { ...stopping.value };
      delete rest[stopKey];
      stopping.value = rest;
    }
  };
  const sessionId = props.sessionId;
  const current = task();


  /** 行尾状态：运行中（状态点 + 活时长）→ 退出码 / 已停止；输出大小常伴 */
  function statusNode(record: ZuBackgroundTask | undefined, isRunning: boolean): ReactNode {
    // 没有任务记录、调用也已结束（details 不合法或还没到）：无从画状态
    if (!record && !isRunning) return null;
    // 输出大小只在结束后画：在跑时清单里的字节数不随滴答刷新（终端预览才是实时的）
    const size = record && !isRunning ? bytesOf(record.bytes) : "";
    return (
      <TraceDescription data-testid="bg-status" data-status={record?.status ?? "running"} className="flex items-center gap-1.5 font-mono">
        {record?.status === "exited" ? (
          <span data-testid="bg-exit" className={record.exitCode === 0 ? "text-success" : "text-destructive"}>
            {`exit ${record.exitCode ?? ""}`}
          </span>
        ) : record?.status === "killed" ? (
          <span className="text-muted-foreground">{t(K.traceBg.stopped)}</span>
        ) : (
          <span className="flex items-center gap-1">
            <span className="size-1.5 rounded-full bg-brand" aria-hidden="true" />
            {t(K.traceBg.running)}
            {record ? <span data-testid="bg-elapsed" className="text-faint">{elapsedOf(clock.value - record.startedAt)}</span> : null}
          </span>
        )}
        {size ? <span data-testid="bg-size" className="text-faint">{size}</span> : null}
      </TraceDescription>
    );
  }

  /** 读屏用的状态一句话 */
  function statusText(record: ZuBackgroundTask | undefined): string {
    if (record?.status === "exited") return `exit ${record.exitCode ?? ""}`;
    if (record?.status === "killed") return t(K.traceBg.stopped);
    return t(K.traceBg.running);
  }

  /** 预览下面的一行：任务 id、输出被截断的提示、打开输出文件 */
  function metaNode(record: ZuBackgroundTask | undefined): ReactNode {
    if (!record) return null;
    return (
      <div className="flex min-w-0 items-center gap-1.5 font-mono text-2xs leading-4 text-faint">
        <span data-testid="bg-task-id">{record.taskId}</span>
        {record.droppedBytes > 0 ? (
          <span data-testid="bg-truncated" className="text-warning" title={t(K.traceBg.truncated)}>
            {t(K.traceBg.truncated)}
          </span>
        ) : null}
        {record.outputFile ? (
          <Button
            variant="ghost"
            size="icon-xs"
            data-testid="bg-open-log"
            aria-label={t(K.traceBg.openLog)}
            title={`${t(K.traceBg.openLog)}：${record.outputFile}`}
            className="ml-auto text-muted-foreground"
            onClick={() => void openFile(record.outputFile)}
          >
            <FileIcon />
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    <div ref={rootRef} data-testid="bg-card" className="select-text">
      <div className="flex min-w-0 items-start gap-1">
        <TraceCollapsible open={open()} onOpenChange={handleOpenChange} className="min-w-0 flex-1">
          <TraceCollapsibleTrigger
            data-testid="bg-toggle"
            title={command()}
            aria-label={`${command()} · ${statusText(current)}`}
            className="w-full rounded-md px-1 py-0.5"
          >
            <TraceIcon>{running() ? <Spinner className="size-3" /> : <SquareTerminalIcon className="size-3.5" />}</TraceIcon>
            {open() ? (
              // 展开后命令完整留在触发条里（换行与缩进原样；长行折行），与工具行同一做法
              <span data-testid="bg-command" className={cn("min-w-0 flex-1 whitespace-pre-wrap wrap-break-word pl-[2ch] -indent-[2ch]", MONO)}>
                {`$ ${command()}`}
              </span>
            ) : (
              <span data-testid="bg-command" className={cn("min-w-0 flex-1 truncate", MONO)}>
                {`$ ${command()}`}
              </span>
            )}
            {statusNode(current, running())}
          </TraceCollapsibleTrigger>
          <TraceCollapsibleContent className="border-line">
            <div data-testid="bg-body" className="flex flex-col gap-2">
              <OutputTerminal
                testID="bg-terminal"
                theme={{ get: () => (dark.value ? "dark" : "light"), subscribe: (callback) => dark.subscribe(callback) }}
                // 清单没到之前没有任务可读：读成一个空块，等清单到了再读
                read={async (offset) => {
                  const id = taskId();
                  if (!sessionId || !id) return { chunk: "", nextOffset: offset, size: offset };
                  const read = await readTaskOutput(sessionId, id, offset);
                  return read ? { chunk: read.chunk, nextOffset: read.nextOffset, size: read.size } : null;
                }}
                live={running}
              />
              {metaNode(current)}
            </div>
          </TraceCollapsibleContent>
        </TraceCollapsible>
        {/* 停止钮在触发条外面：它不是开合的一部分；只在任务还在跑时出现 */}
        {current && running() ? (
          <Button
            variant="ghost"
            size="icon-xs"
            data-testid="bg-stop"
            aria-label={t(K.traceBg.stop)}
            title={t(K.traceBg.stop)}
            disabled={stopInFlight()}
            className="mt-0.5 text-muted-foreground"
            onClick={() => void stop()}
          >
            <SquareIcon />
          </Button>
        ) : null}
      </div>
    </div>
  );


}

// 装配期注册（tool-row.tsx 引本模块）：always = 结果还没到时也走卡（命令一放下
// 就是一行命令 + 运行中的状态）；同名再注册是替换，重载安全
registerToolCard("background_bash", BackgroundCard, { always: true });
// 前台 bash 到预算自动转后台的结果（details.task 形状合法）也走同一张卡；
// 普通前台结果 details 只有 truncation/fullOutputPath，when=false 落回通用工具行。
registerToolCard("bash", BackgroundCard, { when: (props) => taskOfDetails(props.details) !== undefined });
