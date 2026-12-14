import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  MAX_INPUT_QUEUE_BYTES,
  MAX_OUTPUT_QUEUE_BYTES,
  NonblockingSink,
  OutQueue,
  runPtySession,
} from "./relay";
import { drain, libc, openPty, openSlaveFD, PtyError, SIGTERM } from "./pty-ffi";

describe("OutQueue（有界缓冲，超限丢最旧）", () => {
  test("上限内原样入队", () => {
    const q = new OutQueue(100);
    q.push(bytes("abc"));
    q.push(bytes("def"));
    expect(q.pending).toBe(6);
    expect(q.isEmpty).toBe(false);
    expect(text(q)).toBe("abcdef");
  });

  test("超过上限丢最旧、保留最新，丢弃量如实计数", () => {
    const q = new OutQueue(10);
    q.push(bytes("0123456789")); // 恰好填满
    q.push(bytes("abcdef"));     // 溢出 6 字节 → 从最旧块头部精确裁 6 字节
    expect(q.dropped).toBe(6);
    expect(q.pending).toBe(10);
    expect(text(q)).toBe("6789abcdef"); // 保留的是最新 10 字节
  });

  test("单块超上限：只留最新 cap 字节", () => {
    const q = new OutQueue(4);
    q.push(bytes("abcdefgh"));
    expect(q.dropped).toBe(4);
    expect(q.pending).toBe(4);
    expect(text(q)).toBe("efgh");
  });

  test("生产常量（8 MiB / 256 KiB）", () => {
    expect(MAX_OUTPUT_QUEUE_BYTES).toBe(8 * 1024 * 1024);
    expect(MAX_INPUT_QUEUE_BYTES).toBe(256 * 1024);
  });
});

describe("NonblockingSink（注入假 write/poll，不碰真 fd）", () => {
  test("立即全量写出则不入队", () => {
    const sink = new NonblockingSink(9, 1024, true, () => 3, () => 0);
    sink.write(bytes("abc"));
    expect(sink.queue.isEmpty).toBe(true);
  });

  test("EAGAIN → 入队，泵内 POLLOUT 门控续写", () => {
    let writable = false;
    const sink = new NonblockingSink(
      9,
      1024,
      true,
      (_fd, buf) => (writable ? buf.length : -1),
      () => (writable ? 4 : 0), // POLLOUT 位
    );
    sink.write(bytes("hello")); // 不可写：整块入队
    expect(sink.queue.pending).toBe(5);
    sink.pump(); // 仍不可写
    expect(sink.queue.pending).toBe(5);
    writable = true;
    sink.pump();
    expect(sink.queue.isEmpty).toBe(true);
  });

  test("部分写：余量入队不丢字节", () => {
    let budget = 2;
    const sink = new NonblockingSink(9, 1024, true, (_fd, buf) => Math.min(budget, buf.length), () => 4);
    sink.write(bytes("abcde")); // 先写 2，余 3 入队
    expect(sink.queue.pending).toBe(3);
    budget = 100;
    sink.pump();
    expect(sink.queue.isEmpty).toBe(true);
  });

  test("flushBounded 在期限内清空（可写）", () => {
    const sink = new NonblockingSink(9, 1024, true, (_fd, buf) => buf.length, () => 4);
    sink.write(bytes("x"));
    expect(sink.flushBounded(500)).toBe(0);
  });
});

describe("runPtySession（synthetic pty 端到端，无真实终端）", () => {
  function makeUserSide(): { inFd: number; outFd: number; master: number; close(): void } {
    const { master, slavePath } = openPty();
    const slave = openSlaveFD(slavePath);
    return { inFd: slave, outFd: slave, master, close: () => { libc().close(slave); libc().close(master); } };
  }

  test("子进程退出码透传", async () => {
    const side = makeUserSide();
    try {
      const result = await runPtySession({ argv: ["/bin/sh", "-c", "exit 42"], inFd: side.inFd, outFd: side.outFd });
      expect(result).toEqual({ code: 42, sig: null });
    } finally {
      side.close();
    }
  });

  test("非 tty 输入 → PtyError(not-a-tty)", async () => {
    const fd = openSlaveFD("/dev/null"); // 经 shim open(O_RDWR)，非 tty
    try {
      await runPtySession({ argv: ["/bin/sh"], inFd: fd, outFd: fd });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(PtyError);
      expect((e as PtyError).kind).toBe("not-a-tty");
    } finally {
      libc().close(fd);
    }
  });

  test("会话进行中并发第二次调用 → already-active", async () => {
    const side = makeUserSide();
    try {
      const first = runPtySession({ argv: ["/bin/sleep", "1"], inFd: side.inFd, outFd: side.outFd });
      await new Promise((r) => setTimeout(r, 50));
      try {
        await runPtySession({ argv: ["/bin/true"], inFd: side.inFd, outFd: side.outFd });
        expect.unreachable();
      } catch (e) {
        expect((e as PtyError).kind).toBe("already-active");
      }
      const r = await first;
      expect(r).toEqual({ code: 0, sig: null });
    } finally {
      side.close();
    }
  });

  test("子进程被信号杀死 → sig 透传且会话恢复收尾", async () => {
    const side = makeUserSide();
    const events: string[] = [];
    try {
      const result = await runPtySession({
        argv: ["/bin/sh", "-c", "kill -TERM $$"],
        inFd: side.inFd,
        outFd: side.outFd,
        onEvent: (e) => events.push(e.type),
      });
      expect(result.code).toBeNull();
      expect(result.sig).toBe(15);
      expect(events).toContain("raw-entered");
      expect(events).toContain("termios-restored");
      expect(events).toContain("child-exit");
      expect(events).toContain("pump-stats");
    } finally {
      side.close();
    }
  });

  test("exec 找不到 → raw 已进则恢复后抛 exec-not-found", async () => {
    const side = makeUserSide();
    const events: string[] = [];
    try {
      try {
        await runPtySession({
          argv: ["definitely-no-such-zu-agent"],
          inFd: side.inFd,
          outFd: side.outFd,
          onEvent: (e) => events.push(e.type),
        });
        expect.unreachable();
      } catch (e) {
        expect((e as PtyError).kind).toBe("exec-not-found");
      }
      // 恢复矩阵对「spawn 失败」出口同样生效
      expect(events).toContain("termios-restored");
    } finally {
      side.close();
    }
  });

  test("spec.cwd 经 file_actions addchdir 落到子进程（th_Q9E040）", async () => {
    const side = makeUserSide();
    const workdir = mkdtempSync(join(tmpdir(), "zu-pty-cwd-"));
    try {
      let seen = "";
      let reading = true;
      const reader = (async () => {
        const decoder = new TextDecoder();
        while (reading) {
          drain(side.master, (u8) => {
            seen += decoder.decode(u8, { stream: true });
          });
          await Bun.sleep(5);
        }
      })();
      const result = await runPtySession({
        argv: ["/bin/sh", "-c", "pwd"],
        inFd: side.inFd,
        outFd: side.outFd,
        cwd: workdir,
      });
      reading = false;
      await reader;
      expect(result.code).toBe(0);
      expect(seen).toContain(basename(workdir));
    } finally {
      side.close();
      rmSync(workdir, { recursive: true, force: true });
    }
  });

  test("handle.inject 经键盘同道到达子进程（socket 注入器的接线面）", async () => {
    const side = makeUserSide();
    try {
      // 外侧读端并发消费：inject 的回显与子进程应答都要经 outFd（side slave）
      // 落到 side.master 才能被断言读到。
      let seen = "";
      let reading = true;
      const reader = (async () => {
        const decoder = new TextDecoder();
        while (reading) {
          drain(side.master, (u8) => {
            seen += decoder.decode(u8, { stream: true });
          });
          await Bun.sleep(5);
        }
      })();

      const result = await runPtySession({
        argv: ["/bin/sh", "-c", "read line; printf 'got:%s\\n' \"$line\""],
        inFd: side.inFd,
        outFd: side.outFd,
        onReady: (h) => h.inject(new TextEncoder().encode("ping\n")),
      });

      reading = false;
      await reader;
      expect(result.code).toBe(0);
      expect(seen).toContain("got:ping");
    } finally {
      side.close();
    }
  });

  test("读端死透：反压下无限期等待但信号可逃生，零丢包、缓冲有界", async () => {
    // master 无人读 = 外侧读端已死。水位反压把 pending 压在 ~1MiB（远低于
    // 8MiB 硬上限），relay 无限期等待但事件循环/信号处理保持存活：SIGTERM
    // 照常转发子进程并收尾（spike 的阻塞写在同一场景下是整个事件循环冻结）。
    //
    // 这条用例曾在本机偶发超时：读端死透、子进程阻塞在写上时收到 SIGTERM，
    // 子进程停在退出态、迟迟不落定（观察到的事实、推断的机制与复现条件见
    // relay.ts 里「逃生窗口例外」的说明）。relay 在信号转发后开一段逃生窗口，
    // 期间不设反压、照常抽内侧，此后同一复现不再出现；本例就是这条路径的
    // 回归门。
    // 时限放宽到 15s：正常路径本身要 0.5s 等待 + 0.12s 尾抽 + 死读端上 1s 的
    // 退出冲刷，慢载机器上累计耗时可能超过缺省的 5s——那不是本例要抓的卡死。
    // 生产者是无限的：有限文件（cat BIG）在外侧缓冲偏大的负载形态下会被
    // 写完自然退出（code 0），逃生断言就被竞态吞掉——无限生产保证子进程
    // 必然阻塞在反压上，SIGTERM 逃生是唯一出口。
    const side = makeUserSide();
    const events: string[] = [];
    const statsArr: { dropped: number; pending: number }[] = [];
    try {
      const running = runPtySession({
        argv: ["/bin/sh", "-c", "while true; do printf 'AAAAAAAAAAAAAAAAAAAA'; done"],
        inFd: side.inFd,
        outFd: side.outFd,
        onEvent: (e) => {
          events.push(e.type);
          if (e.type === "pump-stats") statsArr.push({ dropped: e.dropped, pending: e.pending });
        },
        crashPolicy: "swallow",
      });
      await new Promise((r) => setTimeout(r, 500)); // cat 先灌满水位、反压生效
      libc().kill(process.pid, SIGTERM); // 死读端下的逃生路径
      const result = await running;
      const statsSeen = statsArr[0] ?? null;
      expect(result).toEqual({ code: null, sig: 15 });
      expect(events).toContain("signal-forwarded");
      expect(events).toContain("termios-restored");
      expect(statsSeen).not.toBeNull();
      expect(statsSeen?.dropped).toBe(0); // 反压语义：零丢包
      expect(statsSeen?.pending).toBeLessThanOrEqual(MAX_OUTPUT_QUEUE_BYTES); // 缓冲有界
      expect(statsSeen?.pending).toBeGreaterThan(0); // 死读端：尾包滞留是预期
    } finally {
      side.close();
    }
  }, 15_000);
});

// ---- 小工具 ----
function bytes(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

function text(q: OutQueue): string {
  const dec = new TextDecoder();
  let out = "";
  while (!q.isEmpty) {
    out += dec.decode(q.shift());
  }
  return out;
}
