// bundle-mac 编排入口（bun + TypeScript）。由 script/bundle-mac 薄 shim 调起。
// 契约与 sh 版一致：[-i] [-o] [-v] [out-dir]，MACDEPLOYQT / NO_COLOR 环境变量。
import { resolve } from "node:path";
import { $ } from "bun";
import { parseArgs, USAGE } from "./cli";
import { selectRenderer } from "./ui/select";
import { Runner } from "./run";
import { pipeline } from "./pipeline";
import { StepError } from "./events";

async function main(): Promise<void> {
  const root = resolve(import.meta.dir, "..", "..");
  const parsed = parseArgs(process.argv.slice(2), root);
  if (parsed.kind === "help") {
    process.stdout.write(USAGE + "\n");
    process.exit(0);
  }
  if (parsed.kind === "error") {
    process.stderr.write(`error: ${parsed.message}\n${USAGE}\n`);
    process.exit(1);
  }
  const cfg = parsed.config;
  if (process.platform !== "darwin") {
    process.stderr.write("error: bundle-mac only supports macOS (macdeployqt / codesign / hdiutil)\n");
    process.exit(1);
  }

  const renderer = await selectRenderer({ tty: cfg.tty, verbose: cfg.verbose, noColor: cfg.noColor });
  const runner = new Runner(renderer, cfg.logDir);
  const onSignal = () => {
    runner.kill();
    void renderer.dispose().finally(() => process.exit(130));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const t0 = Date.now();
  try {
    const { result, dmg } = await pipeline({ cfg, r: renderer, runner });
    const secs = Math.round((Date.now() - t0) / 1000);
    const duLines = (await $`du -sh ${cfg.app} ${dmg}`.text()).trim().split("\n");
    const appSize = duLines[0]?.split(/\s+/)[0] ?? "?";
    const dmgSize = duLines[1]?.split(/\s+/)[0] ?? "?";
    // 明确告知产物输出位置（绝对路径 + 大小），安装包(dmg)单列一行
    renderer.emit({
      t: "summary",
      lines: [
        "✓ Bundle complete",
        `  output:    ${cfg.outDir}`,
        `  app:       ${cfg.app} (${appSize})`,
        `  installer: ${dmg} (${dmgSize})`,
        ...(cfg.install ? [`  installed: ${result}`] : []),
      ],
    });
    renderer.emit({ t: "detail", text: `elapsed ${secs}s; logs ${cfg.logDir}` });
    await renderer.dispose();
    process.exit(0);
  } catch (e) {
    // StepError 已由渲染器贴日志；其余（语义检查）在此发 error 事件
    if (!(e instanceof StepError)) {
      renderer.emit({ t: "error", text: e instanceof Error ? e.message : String(e) });
    }
    await renderer.dispose();
    process.exit(1);
  }
}

void main();
