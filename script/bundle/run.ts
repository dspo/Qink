// 命令执行器：Bun.spawn 流式读 stdout/stderr → 喂渲染器 + 落盘 + 解析进度。
// 失败抛 StepError 中断管线（渲染器已负责贴日志）。runFn 用于内部多命令操作
// （helper 修复 / sidecar / 抹 rpath / 签名），同样落盘 + 发事件，保持日志 parity。
import { basename } from "node:path";
import type { Renderer } from "./events";
import { StepError } from "./events";
import { parseNinjaProgress, parseFetchDep } from "./progress";
import { classifyLine } from "./classify";

export interface RunOpts {
  cwd?: string;
  env?: Record<string, string>;
}
export interface StepResult {
  ok: boolean;
  code: number;
  ms: number;
  log: string;
}

const pad = (n: number) => String(n).padStart(2, "0");
const slug = (s: string) => s.replace(/[^A-Za-z0-9]/g, "_");
/** 仅用于「输入行」展示的命令 quoting（不影响实际执行，执行走 argv 数组）。 */
function displayCommand(argv: string[]): string {
  return argv
    .map((a) => (/[^A-Za-z0-9_./:=@%+-]/.test(a) ? `'${a.replace(/'/g, "'\\''")}'` : a))
    .join(" ");
}

export class Runner {
  private num = 0;
  private active: Bun.Subprocess | null = null;
  constructor(
    private r: Renderer,
    private logDir: string,
  ) {}

  /** SIGINT 时杀掉在跑的子进程。 */
  kill(): void {
    this.active?.kill();
  }

  private logPath(id: number, tool: string): string {
    return `${this.logDir}/${pad(id)}-${slug(tool)}.log`;
  }

  /** 执行外部命令（argv 数组，无 shell 注入风险）。 */
  async run(label: string, argv: string[], opts: RunOpts = {}): Promise<StepResult> {
    const id = ++this.num;
    const tool = basename(argv[0] ?? "cmd");
    const log = this.logPath(id, tool);
    this.r.emit({ t: "step", id, label, tool, command: displayCommand(argv) });
    const t0 = performance.now();
    const writer = Bun.file(log).writer();
    const proc = Bun.spawn({
      cmd: argv,
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env } as Record<string, string>,
      stdout: "pipe",
      stderr: "pipe",
    });
    this.active = proc;
    const fetched = new Set<string>();
    const handle = (line: string, err: boolean) => {
      writer.write(line + "\n");
      this.r.emit({ t: "out", id, line, err, benign: classifyLine(tool, line) === "benign" });
      const np = parseNinjaProgress(line);
      if (np) this.r.emit({ t: "progress", id, p: np });
      const dep = parseFetchDep(line);
      if (dep && !fetched.has(dep)) {
        fetched.add(dep);
        this.r.emit({ t: "progress", id, p: { done: fetched.size, total: 0 } });
      }
    };
    const pump = async (stream: ReadableStream<Uint8Array>, err: boolean) => {
      const reader = stream.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          handle(buf.slice(0, i), err);
          buf = buf.slice(i + 1);
        }
      }
      buf += dec.decode();
      if (buf.length > 0) handle(buf, err);
    };
    await Promise.all([pump(proc.stdout, false), pump(proc.stderr, true)]);
    const code = await proc.exited;
    await writer.end();
    this.active = null;
    return this.finish(id, label, code, performance.now() - t0, log);
  }

  /** 内部操作：fn 经 out 回调输出行（落盘 + 发事件），抛错即失败。 */
  async runFn(
    label: string,
    tool: string,
    fn: (out: (line: string) => void) => Promise<void> | void,
  ): Promise<StepResult> {
    const id = ++this.num;
    const log = this.logPath(id, tool);
    this.r.emit({ t: "step", id, label, tool, command: `(${tool})` });
    const t0 = performance.now();
    const writer = Bun.file(log).writer();
    const out = (line: string) => {
      writer.write(line + "\n");
      this.r.emit({ t: "out", id, line, err: false, benign: classifyLine(tool, line) === "benign" });
    };
    let code = 0;
    try {
      await fn(out);
    } catch (e) {
      code = 1;
      out(e instanceof Error ? e.message : String(e));
    }
    await writer.end();
    return this.finish(id, label, code, performance.now() - t0, log);
  }

  private async finish(
    id: number,
    label: string,
    code: number,
    ms: number,
    log: string,
  ): Promise<StepResult> {
    const ok = code === 0;
    let dump: string[] | undefined;
    if (!ok) {
      const lines = (await Bun.file(log).text()).split("\n");
      dump = lines.length > 60 ? lines.slice(-60) : lines;
    }
    this.r.emit({ t: "done", id, label, ok, code, ms, log, dump });
    if (!ok) throw new StepError(label, code, log);
    return { ok, code, ms, log };
  }
}
