// Ink 富渲染器（TTY 默认）：内联实时任务流。
// <Static> 固化已完成步骤/阶段横幅（保留 scrollback），下方 live 区域渲染当前步骤：
// spinner + 耗时 + 进度条 + 命令输入行($) + 暗色输出行(│) + 静默指示（区分卡死/长静默）。
import React, { useEffect, useState } from "react";
import { render, Static, Box, Text } from "ink";
import type { Renderer, BundleEvent, Progress } from "../events";
import { appendOut } from "./out-tail";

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
const OUT_TAIL = 6;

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
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;

  constructor() {
    // Bun 在无窗口尺寸的 pty（script(1) 裸起、部分 CI/agent 环境）下 stdout.columns/rows
    // 为 0，Ink 每帧调 getWindowSize 时会落到 terminal-size 的 darwin 回落 devTty()：
    // 每次调用 fs.openSync('/dev/tty') 开一个 fd 且从不关闭（terminal-size@4.0.1 与
    // ink@8.0.0 均未修）。fd 数越过 Darwin OPEN_MAX(10240) 后，任何 pipe 型子进程 spawn
    // 都报 EBADF——管线实测 ~17-22 fds/s，约 8 分钟打包即在 Deploy 起点崩溃。
    // terminal-size 在碰 /dev/tty 之前先认 COLUMNS/LINES env：这里垫上真实尺寸
    // （stty 可读则用之，否则 Ink 自身的 80×24 缺省），渲染结果不变、泄漏路径整个消失。
    if (
      (!process.stdout.columns || !process.stdout.rows)
      && !(process.env.COLUMNS && process.env.LINES)
    ) {
      const stty = Bun.spawnSync({
        cmd: ["stty", "size"],
        stdin: "inherit",
        stdout: "pipe",
        stderr: "ignore",
      });
      const [rows, cols] = stty.stdout.toString().trim().split(/\s+/).map(Number);
      process.env.LINES = String(rows !== undefined && rows > 0 ? rows : 24);
      process.env.COLUMNS = String(cols !== undefined && cols > 0 ? cols : 80);
    }
    this.instance = render(<App state={this.state} />);
  }

  // 高频 out 事件合并到 ~60fps 重绘；App 内 120ms 时钟亦驱动耗时/静默/spinner。
  private bump(): void {
    if (this.pending || this.disposed) return;
    this.pending = true;
    this.timer = setTimeout(() => {
      this.pending = false;
      this.timer = null;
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
          appendOut(this.state.active, e);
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

  dispose(): Promise<void> {
    // 收尾前的最后一批事件（失败步骤的 done + 日志尾、error、成功时的 summary）只更新了
    // state，还没提交给 React：合并定时器被 disposed 拦下，而 Ink 的 unmount 只冲刷「已提交
    // 但被节流」的那一帧——直接卸载会把这些行整个吞掉，终端里只剩进程莫名退出。所以先
    // 取消定时器、同步重绘并等这一帧真正写到终端，再卸载。
    this.disposed = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending = false;
    // Ctrl-C 会先后触发两条收尾路径（信号处理 + 在跑步骤被打断后抛出的 StepError）：
    // 重绘与卸载只做一次——对已卸载的实例重绘会静默重挂载组件树（副作用重跑，App 的
    // 120ms 时钟被重建且无人清理），只因 index.ts 收尾即 process.exit 才无害
    this.disposePromise ??= this.flushAndUnmount();
    return this.disposePromise;
  }

  private async flushAndUnmount(): Promise<void> {
    // 渲染异常（Ink ErrorBoundary → exitPromise reject）不得反噬收尾：dispose 的职责只是
    // 尽力画出最后一帧并恢复终端，管线自身的错误由 index.ts 上报——若让冲刷/卸载的拒绝
    // 穿透，index.ts catch 里第二次 dispose 会再抛，变成 unhandled rejection 掩盖原始错误
    try {
      this.instance.rerender(<App state={this.state} />);
      await this.instance.waitUntilRenderFlush();
    } catch (e) {
      process.stderr.write(`bundle: renderer flush failed: ${e instanceof Error ? e.message : String(e)}\n`);
    }
    try {
      this.instance.unmount();
      await this.instance.waitUntilExit();
    } catch { /* Ink 已恢复终端；exitPromise 的拒绝吞掉即可 */ }
  }
}
