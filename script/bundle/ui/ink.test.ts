// InkRenderer 收尾纪律（TTY 下才走 Ink，需伪终端）：dispose 前最后一批事件——失败步骤的
// done + 日志尾、error、成功时的 summary——只更新 state 还没进 React，Ink 的 unmount 只冲刷
// 「已提交但被节流」的那一帧；dispose 若直接卸载，终端里只剩进程莫名退出、没有任何原因。
// 这里经 macOS script(1) 开伪终端跑真实渲染器，钉住「最后一帧必须落到终端」。
// 仅 macOS：探针用 BSD script(1)「capture 后直接跟命令」的位置参数形态，util-linux script
// 旧版只认 -c；ink.tsx 亦服务 Linux（flatpak 管线共用 select.ts），待 Linux 腿验证后放宽 skipIf。
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { InkRenderer } from "./ink";

const inkPath = join(dirname(fileURLToPath(import.meta.url)), "ink.tsx");

/** 在伪终端里跑一段渲染器脚本，返回剥掉 ANSI 转义后的终端输出 */
function inPty(body: string): { output: string; code: number } {
  const dir = mkdtempSync(join(tmpdir(), "steer-ink-test-"));
  try {
    const probe = join(dir, "probe.ts");
    const capture = join(dir, "pty.log");
    // 探针放在临时目录，按绝对路径导入渲染器：ink/react 自 ink.tsx 所在的仓内 node_modules 解析
    writeFileSync(probe, `const { InkRenderer } = await import(${JSON.stringify(inkPath)});\n${body}\n`);
    const p = Bun.spawnSync({
      cmd: ["script", "-q", capture, process.execPath, probe],
      env: { ...process.env, TERM: "xterm-256color", NO_COLOR: "1" },
      stdout: "ignore",
      stderr: "ignore",
      // 收尾若挂起（本测试回归的正是「进程莫名退出」的反面）必须到点判失败，不吊死 CI
      timeout: 15000,
    });
    const raw = readFileSync(capture);
    const output = new TextDecoder()
      .decode(raw)
      .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
      .replace(/\r/g, "");
    return { output, code: p.exitCode };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform !== "darwin")("InkRenderer 收尾不吞最后一帧", () => {
  test("dispose 前紧挨着发的 detail + error 必须出现在终端", () => {
    const { output } = inPty(`
      const r = new InkRenderer();
      r.emit({ t: "detail", text: "DETAIL_MARKER" });
      r.emit({ t: "error", text: "ERROR_MARKER: something failed" });
      await r.dispose();
    `);
    expect(output).toContain("DETAIL_MARKER");
    expect(output).toContain("ERROR_MARKER");
  });

  test("失败步骤的 done 与日志尾（StepError 路径）必须出现在终端", () => {
    const { output } = inPty(`
      const r = new InkRenderer();
      r.emit({ t: "step", id: 1, label: "failing step", tool: "sh", command: "sh -c false" });
      r.emit({ t: "done", id: 1, label: "failing step", ok: false, code: 1, ms: 3, log: "/tmp/x.log", dump: ["boom: line 1"] });
      await r.dispose();
    `);
    expect(output).toContain("failing step");
    expect(output).toContain("boom: line 1");
    expect(output).toContain("log: /tmp/x.log");
  });

  test("成功收尾的 summary 必须出现在终端", () => {
    const { output } = inPty(`
      const r = new InkRenderer();
      r.emit({ t: "summary", lines: ["✓ Bundle complete", "  output: /tmp/dist"] });
      await r.dispose();
    `);
    expect(output).toContain("✓ Bundle complete");
    expect(output).toContain("/tmp/dist");
  });

  test("dispose 可重入（Ctrl-C 的信号路径 + 被打断步骤的 StepError 路径先后各调一次）", () => {
    const { output, code } = inPty(`
      const r = new InkRenderer();
      r.emit({ t: "summary", lines: ["SUMMARY_MARKER"] });
      await Promise.all([r.dispose(), r.dispose()]);
      await r.dispose();
    `);
    expect(output).toContain("SUMMARY_MARKER");
    expect(code).toBe(0);
  });
});

describe("InkRenderer 无尺寸终端的 fd 泄漏防线", () => {
  test("columns/rows 为 0 时垫 COLUMNS/LINES env，绕开 terminal-size 每帧 openSync('/dev/tty')", () => {
    // @types/bun 把 COLUMNS/LINES 收窄成 undefined-only，读写都经 Record 视图
    const env = process.env as Record<string, string | undefined>;
    const prev = { COLUMNS: env.COLUMNS, LINES: env.LINES };
    delete env.COLUMNS;
    delete env.LINES;
    try {
      // bun test 下 stdout 是管道（columns/rows undefined），正是触发回落的无尺寸形态
      const r = new InkRenderer();
      // bun-types 的 toBe 泛型会顺着 undefined-only 的 env 类型把期望值收窄成 undefined：
      // 断言前先 String() 落到 string
      expect(String(env.COLUMNS)).toBe("80");
      expect(String(env.LINES)).toBe("24");
      return r.dispose();
    } finally {
      if (prev.COLUMNS === undefined) delete env.COLUMNS;
      else env.COLUMNS = prev.COLUMNS;
      if (prev.LINES === undefined) delete env.LINES;
      else env.LINES = prev.LINES;
    }
  });

  test("COLUMNS/LINES 已在场时不覆写（terminal-size 认 env，本就不泄漏）", () => {
    const env = process.env as Record<string, string | undefined>;
    env.COLUMNS = "123";
    env.LINES = "45";
    try {
      const r = new InkRenderer();
      expect(String(env.COLUMNS)).toBe("123");
      expect(String(env.LINES)).toBe("45");
      return r.dispose();
    } finally {
      delete env.COLUMNS;
      delete env.LINES;
    }
  });
});
