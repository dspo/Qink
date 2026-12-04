// Ink 富渲染器（TTY 默认）：内联实时任务流。
// <Static> 固化已完成步骤/阶段横幅（保留 scrollback），下方 live 区域渲染当前步骤：
// spinner + 耗时 + 进度条 + 命令输入行($) + 暗色输出行(│) + 静默指示（区分卡死/长静默）。
import React, { useEffect, useState } from "react";
import { render, Static, Box, Text } from "ink";
import type { Renderer, BundleEvent, Progress } from "../events";

interface StaticItem {
  key: string;
  kind: "phase" | "done" | "detail" | "error" | "summary";
  text: string;
  ok?: boolean;
  code?: number;
  secs?: number;
  index?: number;
  total?: number;
}
interface Active {
  id: number;
  label: string;
  command: string;
  out: { line: string; err: boolean; benign: boolean }[];
  progress: Progress | null;
  startedAt: number;
  lastOutputAt: number;
}
interface State {
  items: StaticItem[];
  active: Active | null;
}

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const SILENCE_MS = 3000;
const OUT_TAIL = 3;

function Bar({ p }: { p: Progress }) {
  if (p.total > 0) {
    const width = 20;
    const filled = Math.max(0, Math.min(width, Math.round((p.done / p.total) * width)));
    const pct = Math.round((p.done / p.total) * 100);
    return (
      <Text color="yellow">
        {" ▕"}
        {"█".repeat(filled)}
        {"░".repeat(width - filled)}
        {"▏"} {p.done}/{p.total} {pct}%
      </Text>
    );
  }
  // 不确定总量（如 configure 拉依赖）：只计数
  return <Text color="yellow"> {p.done} dependencies fetched</Text>;
}

function App({ state }: { state: State }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 120);
    return () => clearInterval(id);
  }, []);
  const a = state.active;
  const frame = SPINNER[Math.floor(now / 120) % SPINNER.length];
  const elapsed = a ? Math.round((now - a.startedAt) / 1000) : 0;
  const silenceMs = a ? now - a.lastOutputAt : 0;
  const silence = Math.round(silenceMs / 1000);
  // live 区域恒定高度：输出尾固定 OUT_TAIL 行（不足补空行），避免高度变化导致回擦残影
  const tail = a ? a.out.slice(-OUT_TAIL) : [];
  const paddedOut: ({ line: string; err: boolean; benign: boolean } | null)[] = [
    ...Array<null>(OUT_TAIL - tail.length).fill(null),
    ...tail,
  ];
  return (
    <Box flexDirection="column">
      <Static items={state.items}>
        {(it) => {
          switch (it.kind) {
            case "phase":
              return (
                <Text key={it.key} bold>
                  {`\n==> [${it.index}/${it.total}] ${it.text}`}
                </Text>
              );
            case "done":
              return it.ok ? (
                <Text key={it.key} color="green">
                  {`  ✓ ${it.text}  ${it.secs}s`}
                </Text>
              ) : (
                <Text key={it.key} color="red">
                  {`  ✗ ${it.text}  exit ${it.code}，${it.secs}s`}
                </Text>
              );
            case "error":
              return (
                <Text key={it.key} color="red">
                  {`error: ${it.text}`}
                </Text>
              );
            case "summary":
              return (
                <Text key={it.key} color="green">
                  {it.text}
                </Text>
              );
            default:
              return (
                <Text key={it.key} dimColor>
                  {`  ${it.text}`}
                </Text>
              );
          }
        }}
      </Static>
      {a && (
        <Box flexDirection="column">
          <Box flexDirection="row">
            <Box flexShrink={0}><Text color="cyan">{frame} </Text></Box>
            <Box flexShrink={1}><Text bold wrap="truncate">{a.label}</Text></Box>
            <Box flexShrink={0}><Text> {elapsed}s</Text></Box>
            {a.progress && <Box flexShrink={0}><Bar p={a.progress} /></Box>}
            {silenceMs > SILENCE_MS && (
              <Box flexShrink={0}><Text color="yellow"> · no output {silence}s</Text></Box>
            )}
          </Box>
          <Text color="cyan" bold wrap="truncate-end">
            {`$ ${a.command}`}
          </Text>
          {paddedOut.map((l, i) => (
            <Text key={i} dimColor wrap="truncate-end">
              {l ? `│ ${l.line}${l.benign ? "  [expected]" : ""}` : " "}
            </Text>
          ))}
        </Box>
      )}
    </Box>
  );
}

export class InkRenderer implements Renderer {
  private state: State = { items: [], active: null };
  private instance: ReturnType<typeof render>;
  private seq = 0;
  private pending = false;
  private disposed = false;

  constructor() {
    this.instance = render(<App state={this.state} />);
  }

  // 高频 out 事件合并到 ~60fps 重绘；App 内 120ms 时钟亦驱动耗时/静默/spinner。
  private bump(): void {
    if (this.pending || this.disposed) return;
    this.pending = true;
    setTimeout(() => {
      this.pending = false;
      if (!this.disposed) this.instance.rerender(<App state={this.state} />);
    }, 16);
  }
  private push(it: Omit<StaticItem, "key">): void {
    // Static 的 useMemo 依赖 items 引用：必须不可变追加（新数组），否则新增项被跳过
    this.state.items = [...this.state.items, { ...it, key: `s${this.seq++}` }];
  }

  emit(e: BundleEvent): void {
    switch (e.t) {
      case "phase":
        this.push({ kind: "phase", text: e.title, index: e.index, total: e.total });
        break;
      case "step":
        this.state.active = {
          id: e.id, label: e.label, command: e.command, out: [],
          progress: null, startedAt: Date.now(), lastOutputAt: Date.now(),
        };
        break;
      case "out":
        if (this.state.active?.id === e.id) {
          this.state.active.out.push({ line: e.line, err: e.err, benign: e.benign });
          if (this.state.active.out.length > 50) this.state.active.out.shift();
          this.state.active.lastOutputAt = Date.now();
        }
        break;
      case "progress":
        if (this.state.active?.id === e.id) this.state.active.progress = e.p;
        break;
      case "done": {
        const secs = Math.round(e.ms / 1000);
        this.push({ kind: "done", text: e.label, ok: e.ok, code: e.code, secs });
        if (!e.ok && e.dump) {
          for (const l of e.dump) this.push({ kind: "detail", text: l });
          this.push({ kind: "detail", text: `log: ${e.log}` });
        }
        this.state.active = null;
        break;
      }
      case "detail":
        this.push({ kind: "detail", text: e.text });
        break;
      case "error":
        this.push({ kind: "error", text: e.text });
        break;
      case "summary":
        for (const l of e.lines) this.push({ kind: "summary", text: l });
        break;
    }
    this.bump();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.instance.unmount();
    await this.instance.waitUntilExit();
  }
}
