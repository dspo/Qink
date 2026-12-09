/**
 * picker TUI 壳的自动 smoke（真 TTY）：th_20251209 那类「单测全绿而 picker
 * 永久卡死」的接线回归（addChild/setFocus/start 三件套）、以及 th_BGVGHH
 * 的高亮不变量（首行置灰时高亮须落在可选项上），单测靠注入 step 抓不到，
 * 这里用 @steer/pty 拉真终端子进程喂字节来抓。
 *
 * 协议：拉起 fixtures/picker-smoke-child.ts → 稳定延时后 inject 回车（组件
 * 在首帧绘制前就可交互，过早也无害；不走 masterFd 轮询——relay 的读泵与
 * 我们抢同一份 master 字节，永远凑不齐判据）→ 子进程把 PickerStepResult
 * 落到 PICKER_SMOKE_OUT → 断言 picked.value === "claude"（若高亮停在置灰
 * 首行，Enter 是静默死键，子进程 20s 超时自毁 exit 3）。
 *
 * TTY 前置：runPtySession 是 zu launch --pty 的进程形态——它要把宿主终端
 * 接进中继，宿主 fd=0 必须是真 TTY。bun test 从真终端跑（开发机常态）时
 * 本测试自动执行；CI/管道下没有宿主 TTY，自跳过（跳过不是通过，关注
 * bun test 输出里的 skip 计数）。
 */

import { readFileSync, rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { runPtySession } from "@steer/pty";

const INJECT_AFTER_MS = 1_200;

describe("picker TUI 壳 smoke（真 TTY）", () => {
  const hostTty = process.stdin.isTTY === true && process.stdout.isTTY === true;
  const smoke = hostTty ? test : test.skip;
  smoke("三件套接线 + 高亮不变量：首行置灰时回车选中第一个可注入项", async () => {
    const dir = mkdtempSync(join(tmpdir(), "picker-smoke-"));
    const outPath = join(dir, "result.json");
    try {
      const result = await runPtySession({
        argv: [process.execPath, join(import.meta.dir, "fixtures", "picker-smoke-child.ts")],
        env: { ...process.env, PICKER_SMOKE_OUT: outPath },
        envRemove: [],
        onReady: (handle) => {
          setTimeout(() => handle.inject(new TextEncoder().encode("\r")), INJECT_AFTER_MS);
        },
      });
      expect(result.code).toBe(0);
      const picked = JSON.parse(readFileSync(outPath, "utf8")) as { kind: string; value?: string };
      expect(picked).toEqual({ kind: "picked", value: "claude" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
