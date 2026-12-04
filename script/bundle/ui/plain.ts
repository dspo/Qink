// Plain 渲染器：非 TTY / CI / 管道 / NO_COLOR 的安静结构化输出，以及 -v 透传。
// 观感对齐 sh 版：阶段横幅 + 每步一行状态；-v 时额外透传命令输入行与原始输出。
import type { Renderer, BundleEvent } from "../events";

const ansi = (on: boolean) =>
  on
    ? { bold: "\x1b[1m", dim: "\x1b[2m", red: "\x1b[31m", green: "\x1b[32m", cyan: "\x1b[36m", reset: "\x1b[0m" }
    : { bold: "", dim: "", red: "", green: "", cyan: "", reset: "" };

export class PlainRenderer implements Renderer {
  private c: ReturnType<typeof ansi>;
  constructor(
    private verbose: boolean,
    color: boolean,
  ) {
    this.c = ansi(color);
  }

  private w(s: string): void {
    process.stdout.write(s);
  }

  emit(e: BundleEvent): void {
    const c = this.c;
    switch (e.t) {
      case "phase":
        this.w(`\n${c.bold}==> [${e.index}/${e.total}] ${e.title}${c.reset}\n`);
        break;
      case "step":
        if (this.verbose) this.w(`  ${c.cyan}${e.label}${c.reset}\n${c.cyan}${c.bold}$ ${e.command}${c.reset}\n`);
        else this.w(`  ${c.cyan}${e.label}${c.reset} … `);
        break;
      case "out":
        if (this.verbose) this.w(`${c.dim}│ ${e.line}${e.benign ? "  [expected]" : ""}${c.reset}\n`);
        break;
      case "progress":
        break;
      case "done": {
        const secs = Math.round(e.ms / 1000);
        if (e.ok) {
          if (this.verbose) this.w(`  ${c.green}✓${c.reset} ${e.label}（${secs}s）\n`);
          else this.w(`${c.green}ok${c.reset} ${secs}s\n`);
        } else {
          if (this.verbose) this.w(`  ${c.red}✗${c.reset} ${e.label}（exit ${e.code}，${secs}s）\n`);
          else this.w(`${c.red}✗${c.reset} exit ${e.code}，${secs}s\n`);
          if (!this.verbose && e.dump) {
            process.stderr.write(`${c.dim}toolchain output (${e.label}):${c.reset}\n`);
            process.stderr.write(e.dump.join("\n") + "\n");
          }
          process.stderr.write(`${c.dim}log: ${e.log}${c.reset}\n`);
        }
        break;
      }
      case "detail":
        this.w(`  ${c.dim}${e.text}${c.reset}\n`);
        break;
      case "error":
        process.stderr.write(`${c.red}error:${c.reset} ${e.text}\n`);
        break;
      case "summary":
        this.w("\n" + e.lines.join("\n") + "\n");
        break;
    }
  }

  async dispose(): Promise<void> {
    /* 纯文本无终端状态需恢复 */
  }
}
