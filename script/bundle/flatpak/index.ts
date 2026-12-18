// bundle-flatpak 编排入口（bun + TypeScript）。由 script/bundle-flatpak 薄 shim 调起。
// 契约：[-i] [-o] [-v] [--git-tag <tag>] [out-dir]，STEER_QT_PREFIX / STEER_FLATPAK_BUILDER /
// STEER_CMAKE_EXTRA_ARGS / NO_COLOR 环境变量。版本推导与构建源复用 ../version.ts / ../source.ts。
import { resolve } from "node:path";
import { $ } from "bun";
import { parseArgs, USAGE, APP_ID } from "./cli";
import { selectRenderer } from "../ui/select";
import { Runner } from "../run";
import { pipeline } from "./pipeline";
import { StepError } from "../events";
import { resolveSource, verifyTag, type BuildSource } from "../source";

async function main(): Promise<void> {
  // script/bundle/flatpak/ → 仓库根（bundle → script → root，三级）
  const root = resolve(import.meta.dir, "..", "..", "..");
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
  if (process.platform !== "linux") {
    process.stderr.write("error: bundle-flatpak only supports Linux (flatpak-builder / KDE runtime)\n");
    process.exit(1);
  }
  // tag 不存在早拒（渲染器未起，直接 stderr + 退出，与 parse 错误同形态）
  if (cfg.gitTag !== null && !verifyTag(root, cfg.gitTag)) {
    process.stderr.write(`error: git tag '${cfg.gitTag}' not found (refs/tags/${cfg.gitTag}); refusing to build\n`);
    process.exit(1);
  }

  const renderer = await selectRenderer({ tty: cfg.tty, verbose: cfg.verbose, noColor: cfg.noColor });
  const runner = new Runner(renderer, cfg.logDir);
  let src: BuildSource | null = null;
  const onSignal = () => {
    runner.kill();
    void (async () => {
      await src?.cleanup().catch(() => {});
      await renderer.dispose();
      process.exit(130);
    })();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const t0 = Date.now();
  try {
    src = await resolveSource(root, cfg.gitTag);
    renderer.emit({ t: "detail", text: `version ${src.version} (source: ${src.root})` });
    const { result, bundle } = await pipeline({ cfg, r: renderer, runner, src });
    await src.cleanup();
    if (cfg.gitTag !== null) renderer.emit({ t: "detail", text: `temporary tag worktree removed: ${src.root}` });
    const secs = Math.round((Date.now() - t0) / 1000);
    const duLines = (await $`du -sh ${bundle}`.text()).trim().split("\n");
    const bundleSize = duLines[0]?.split(/\s+/)[0] ?? "?";
    const updateTar = `${cfg.outDir}/Steer-${src.version}-linux-x86_64.tar.zst`;
    // 明确告知产物输出位置（绝对路径 + 大小）；安装/启动结果单列
    renderer.emit({
      t: "summary",
      lines: [
        "✓ Bundle complete",
        `  output:    ${cfg.outDir}`,
        `  bundle:    ${bundle} (${bundleSize})`,
        `  update:    ${updateTar}`,
        ...(cfg.install ? [`  installed: ${result} (user flatpak installation)`] : []),
        ...(cfg.open && !cfg.install ? [`  installed: ${result} (user flatpak installation, required to launch)`] : []),
        ...(cfg.open ? [`  launched:  ${APP_ID}`] : []),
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
    // 异常路径同样回收临时 worktree（不掩盖原始错误）
    await src?.cleanup().catch(() => {});
    await renderer.dispose();
    process.exit(1);
  }
}

void main();
