// 渲染器选择：TTY 且非 NO_COLOR 非 -v → Ink 富渲染；否则 plain。
// Ink 仅在需要时动态 import，避免 CI/管道里无谓加载 react/yoga-wasm。
import type { Renderer } from "../events";
import { PlainRenderer } from "./plain";

export async function selectRenderer(opts: {
  tty: boolean;
  verbose: boolean;
  noColor: boolean;
}): Promise<Renderer> {
  if (opts.verbose) return new PlainRenderer(true, opts.tty && !opts.noColor);
  if (!opts.tty || opts.noColor) return new PlainRenderer(false, false);
  const { InkRenderer } = await import("./ink");
  return new InkRenderer();
}
