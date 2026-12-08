/**
 * zu PTY 中继的手动验收矩阵（**不进 bun test**：需要真实 PTY 时序与 TUI 行为）。
 *
 * 手动验收：`cd pi-harness && bun run scripts/pty-harness.ts`
 * 全绿输出 `SUMMARY: N/N PASS`。约 20–30s 跑完。
 *
 * 与 spike harness（.agents/artifacts/pty-spike/harness.ts，22/23 PASS）的差异：
 * - 不再拉起编译后的 zu-spike 二进制，而是进程内直接驱动生产 relay
 *   （src/launcher/pty/）——验收的就是将发布代码本身；
 * - spike G 组（zu 调试日志交叉核对）改为 onEvent 事件流交叉核对；
 * - spike G2（内核 SIGWINCH 进 Bun handler）实测 FAIL，裁决后本矩阵改为断言
 *   80ms 轮询权威路径（B2 via=poll）+ 自发信号兜底路径（G5 via=signal）；
 * - 新增 F3（输出缓冲上限触发）、H 组（stty 降级路径 darwin 冒烟）、
 *   I 组（TERM=dumb 改写）。
 *
 * 结构：harness 自建「外侧 PTY」扮演用户终端，relay 的 inFd/outFd 指向外侧
 * slave；harness 泵抽外侧 master 断言输出。
 */

import { writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  drain,
  libc,
  nativeShim,
  openPty,
  openSlaveFD,
  readOnce,
  SIGTERM,
} from "../src/launcher/pty/pty-ffi";
import {
  MAX_OUTPUT_QUEUE_BYTES,
  runPtySession,
  type PtyEvent,
  type PtySessionResult,
} from "../src/launcher/pty/relay";

/** 向 zu 进程自身发信号（SIGTERM 转发场景 / SIGWINCH 兜底场景）。 */
function killSelf(sig: number): void {
  libc().kill(process.pid, sig);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const results: { name: string; pass: boolean; detail: string }[] = [];
function record(name: string, pass: boolean, detail = ""): void {
  results.push({ name, pass, detail });
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}${detail ? ` — ${detail}` : ""}`);
}

// ---- 12MiB 验收数据文件（tmpdir 自产，不依赖 spike 目录）----
const BIG = join(tmpdir(), "zu-pty-harness-big.txt");
{
  const line = `${"the quick brown fox jumps over the lazy dog ".repeat(24)}\n`;
  const ab = new Uint8Array(12 * 1024 * 1024);
  const lineBytes = new TextEncoder().encode(line);
  for (let off = 0; off < ab.length; off += lineBytes.length) {
    ab.set(lineBytes.subarray(0, Math.min(lineBytes.length, ab.length - off)), off);
  }
  writeFileSync(BIG, ab);
}

// ---- 外侧用户终端 ----
interface Outer {
  master: number;
  slave: number;
  slavePath: string;
  acc: Uint8Array[];
  bytes: number;
  pumping: boolean;
  pump: () => void;
  text: () => string;
  send: (s: string) => void;
  resize: (rows: number, cols: number) => void;
  flags: () => string;
  /** 读端模式为子进程时：关掉自己那份 master，等子进程 EOF 退出并返回交付字节数。 */
  readerCount: () => Promise<number>;
  close: () => void;
}

type ReaderMode = "self" | "child" | "stalled-child";

/**
 * 外侧用户终端。
 * - "self"：进程内 setImmediate 递归泵抽 master（交互式断言用）。darwin pty
 *   的 tty 输出队列仅 ~1KB（write 每次钳制 1024B）且要在读端实际 read 后才
 *   腾位，管道速率 = 读端 cadence；timer 泵只有 ~1MiB/s，够交互场景用。
 * - "child"/"stalled-child"：把 master fd 交给独立子进程（wc -c）以内核速度
 *   连续读——真实终端模拟器（独立进程阻塞 read）的等价物，吞吐数字才有意义。
 *   "stalled-child" 先睡 2s 再读，模拟读端停摆（背压场景）。
 */
async function openOuter(mode: ReaderMode = "self"): Promise<Outer> {
  const { master, slavePath } = openPty();
  const slave = openSlaveFD(slavePath); // darwin：slave 先开，master ioctl 才可用
  const o: Outer = {
    master,
    slave,
    slavePath,
    acc: [],
    bytes: 0,
    pumping: true,
    pump() {
      if (!o.pumping) return;
      drain(master, (u8) => {
        o.bytes += u8.length;
        o.acc.push(u8);
      }, 262144);
    },
    text: () => o.acc.map((u8) => new TextDecoder().decode(u8)).join(""),
    send: (s) => {
      const u8 = new TextEncoder().encode(s);
      libc().write(master, u8, u8.length);
    },
    resize: (rows, cols) => {
      nativeShim().zu_set_winsize(master, (rows << 16) | cols);
    },
    flags: () => {
      const out4 = new ArrayBuffer(16);
      const rc = nativeShim().zu_term_flags(slave, new Uint8Array(out4));
      return rc === 0 ? JSON.stringify(new Uint32Array(out4)) : `err${rc}`;
    },
    readerCount: async () => 0,
    close: () => undefined,
  };

  if (mode === "self") {
    let closed = false;
    const loop = (): void => {
      if (closed) return;
      o.pump();
      setImmediate(loop);
    };
    setImmediate(loop);
    o.close = () => {
      closed = true;
      libc().close(slave);
      libc().close(master);
    };
    return o;
  }

  // 子进程读端：node:child_process 的数字 fd stdio 是 spike q3a 验证过的形状。
  const { spawn } = await import("node:child_process");
  const cmd = mode === "stalled-child" ? "sleep 2; wc -c" : "wc -c";
  const reader = spawn("/bin/sh", ["-c", cmd], { stdio: [master, "pipe", "ignore"] } as never);
  let count = -1;
  reader.stdout?.on("data", (d: Buffer) => {
    count = Number(d.toString().trim());
  });
  const done = new Promise<void>((resolve) => {
    reader.on("exit", () => resolve());
  });
  o.readerCount = async () => {
    // slave+master 都得关（relay 已关它的 outFd 副本）：只要还有进程持有
    // slave，master 读端就永远等不到 EOF，wc 会挂死。
    libc().close(slave);
    libc().close(master);
    await done;
    return count;
  };
  o.close = () => {
    libc().close(slave);
    libc().close(master);
  };
  return o;
}

interface SessionOutcome {
  result: PtySessionResult;
  events: PtyEvent[];
}

/** 跑一场进程内 relay 会话；会话期间外侧泵持续抽输出。 */
async function session(o: Outer, argv: string[], opts?: {
  env?: Record<string, string>;
  opsForce?: "cc" | "stty";
}): Promise<SessionOutcome> {
  const flagsBefore = o.flags();
  const events: PtyEvent[] = [];
  const result = await runPtySession({
    argv,
    inFd: o.slave,
    outFd: o.slave,
    env: opts?.env,
    opsForce: opts?.opsForce,
    crashPolicy: "swallow", // harness 进程内驱动，uncaught 不退进程
    onEvent: (e) => events.push(e),
  });
  // relay 同步 finish 期间外侧泵（同一线程 JS timer）无法并发抽，内核缓冲
  // 里还有尾包；真实场景终端模拟器是独立进程无此限制，这里给 200ms 尾抽窗口。
  await sleep(200);
  const restored = o.flags() === flagsBefore;
  record(`termios restored (${argv[0]})`, restored, `flags=${o.flags()}`);
  return { result, events };
}

(async () => {
  // ============ A — 真实 TUI（less）穿双层 PTY ============
  {
    const o = await openOuter();
    o.resize(40, 120);
    let outcome: SessionOutcome | null = null;
    const running = session(o, ["less", BIG]).then((x) => {
      outcome = x;
    });
    await sleep(900);
    const text = o.text();
    record("A1 less 渲染 TUI（转义序列穿双层 pty）", /\x1b\[|\x1b\?|\x1b7|\x1b8|\x1b\(B/.test(text), `bytes=${o.bytes}`);
    record("A2 文件内容到达外侧终端", text.includes("quick brown fox"));
    o.send("q"); // 退出 less → relay 收割 → resolve
    await running;
    const s = (outcome as SessionOutcome | null)!;
    record("A3 'q' 退出 less；退出码 0", s.result.code === 0, `${JSON.stringify(s.result)}`);
    record("G1 事件流：raw-entered", s.events.some((e) => e.type === "raw-entered"));
    record("G3 事件流：termios-restored", s.events.some((e) => e.type === "termios-restored"));
    o.close();
  }

  // ============ B — resize：80ms 轮询权威路径 ============
  {
    const o = await openOuter();
    o.resize(40, 120);
    let outcome: SessionOutcome | null = null;
    const running = session(o, ["less", BIG]).then((x) => {
      outcome = x;
    });
    await sleep(800);
    const before = o.bytes;
    o.resize(30, 100);
    await sleep(800);
    const grew = o.bytes - before;
    record("B1 resize → less 重绘（SIGWINCH 经轮询转发）", grew > 100, `new bytes=${grew}`);
    o.send("q"); // 等 less 结束：relay 收割后 resolve
    await running;
    const evs = (outcome as SessionOutcome | null)?.events ?? [];
    record(
      "B2 winsize 转发来自 80ms 轮询（via=poll，裁决硬约束 2）",
      evs.some((e) => e.type === "winsize-forwarded" && e.via === "poll"),
    );
    record("B3 resize 后退出码 0", (outcome as SessionOutcome | null)?.result.code === 0, `${JSON.stringify((outcome as SessionOutcome | null)?.result)}`);
    o.close();
  }

  // ============ C — 退出码与信号 ============
  {
    const o = await openOuter();
    const s = await session(o, ["/bin/sh", "-c", "exit 42"]);
    record("C1 子进程退出码透传（42）", s.result.code === 42, `${JSON.stringify(s.result)}`);
    o.close();
  }
  {
    const o = await openOuter();
    let outcome: SessionOutcome | null = null;
    const running = session(o, ["/bin/sh", "-c", "echo started; sleep 30"]).then((x) => {
      outcome = x;
    });
    await sleep(500);
    o.send("\x03"); // raw 态下 0x03 直达内侧 pty 线路规程 → SIGINT 子进程
    await running;
    // relay 透传子进程原始状态 {code:null, sig:2}；zu CLI 映射退出码 128+2=130（spike 同语义）
    const r2 = (outcome as SessionOutcome | null)?.result;
    record("C2 Ctrl+C(0x03) 命中子进程而非 zu；zu 退出码 130", r2?.code === null && r2?.sig === 2, `${JSON.stringify(r2)}`);
    o.close();
  }
  {
    // C4：zu 自身收 SIGTERM → 转发子进程 → 子进程 sig=15 → zu 退出码 143
    const o = await openOuter();
    let outcome: SessionOutcome | null = null;
    const running = session(o, ["/bin/sleep", "30"]).then((x) => {
      outcome = x;
    });
    await sleep(500);
    killSelf(SIGTERM);
    await running;
    const r = (outcome as SessionOutcome | null)?.result;
    record("C4 zu SIGTERM → 转发子进程 → zu 退出码 143", r?.code === null && r?.sig === 15, `${JSON.stringify(r)}`);
    record(
      "C5 事件流：signal-forwarded(15)",
      (outcome as SessionOutcome | null)?.events.some((e) => e.type === "signal-forwarded") ?? false,
    );
    o.close();
  }
  {
    // G5：自发 SIGWINCH 兜底路径
    const o = await openOuter();
    let outcome: SessionOutcome | null = null;
    const running = session(o, ["/bin/sleep", "2"]).then((x) => {
      outcome = x;
    });
    await sleep(500);
    killSelf(28 /* SIGWINCH */);
    await running;
    record(
      "G5 自发 SIGWINCH 兜底 handler 存活（via=signal）",
      (outcome as SessionOutcome | null)?.events.some((e) => e.type === "winsize-forwarded" && e.via === "signal") ?? false,
    );
    o.close();
  }

  // ============ D — 吞吐：12MiB 穿双层 PTY（独立子进程读端）============
  {
    // 读端 = 独立 wc -c 进程（真实终端模拟器的等价物）：relay 内侧抽速由
    // pump-stats 佐证，外侧交付/吞吐用 wc 的字节计数衡量。进程内 timer 泵的
    // lockstep cadence（~1MiB/s）不能代表真实部署，不作吞吐断言。
    const o = await openOuter("child");
    const t0 = Date.now();
    const s = await session(o, ["cat", BIG]);
    const ms = Date.now() - t0;
    const delivered = await o.readerCount();
    const stats = s.events.find((e) => e.type === "pump-stats");
    const innerMib = stats !== undefined && stats.type === "pump-stats" ? stats.bytesOut / 1048576 : 0;
    record("D1 cat 12MiB 完成，退出码 0", s.result.code === 0, `${JSON.stringify(s.result)}`);
    record("D1b relay 内侧全量抽完（≥12MiB，pump 读泵职能）", innerMib >= 12, `${innerMib.toFixed(1)}MiB in ${ms}ms = ${(innerMib / (ms / 1000)).toFixed(1)}MiB/s`);
    record("D2 12MiB 到达独立读端（不丢包交付）", delivered > 11 * 1048576, `${(delivered / 1048576).toFixed(1)}MiB`);
    record("D3 端到端吞吐（独立读端）", delivered / 1048576 / (ms / 1000) > 2, `${(delivered / 1048576).toFixed(1)}MiB in ${ms}ms = ${(delivered / 1048576 / (ms / 1000)).toFixed(1)}MiB/s`);
    record(
      "G4 事件流：pump-stats 完整（eagain/dropped 统计在场）",
      stats !== undefined && stats.type === "pump-stats" && stats.eagain >= 0,
      stats && stats.type === "pump-stats" ? `in=${stats.bytesIn} out=${stats.bytesOut} eagain=${stats.eagain} dropped=${stats.dropped} pending=${stats.pending}` : "missing",
    );
    o.close();
  }

  // ============ E — O_NONBLOCK / EAGAIN 语义 ============
  {
    const { master } = openPty();
    nativeShim().zu_set_nonblock(master, 1);
    const ab = new Uint8Array(16);
    const t0 = Date.now();
    const n = readOnce(master, ab); // 无 poll 门控 → 必须立即返回 -1
    const dt = Date.now() - t0;
    record("E1 非阻塞 master 无数据读 → 立即 -1（EAGAIN）", n === -1 && dt < 25, `n=${n} elapsed=${dt}ms`);
    libc().close(master);
  }

  // ============ F — 背压：读端停摆 → 反压转嫁，零丢包 ============
  {
    // 读端先睡 2s 不抽：外侧写 EAGAIN → pending 越过高水位 → 内侧抽水暂停，
    // cat 被自身 pty 缓冲反压（硬约束 6：绝不阻塞事件循环、绝不丢慢读者的
    // 数据）；读端恢复后自动续流全量交付。8MiB 硬上限只在读端死透时才由
    // 应急阀越过（丢最旧保收尾）——那条路径在 relay.test.ts 的 bun test 里
    // 用「master 无人读」场景覆盖。
    const o = await openOuter("stalled-child");
    const s = await session(o, ["cat", BIG]);
    const delivered = await o.readerCount();
    const stats = s.events.find((e) => e.type === "pump-stats");
    record(
      "F1 读端停摆 2s 期间 relay 存活且会话正常收尾",
      s.result.code === 0,
      `${JSON.stringify(s.result)}`,
    );
    record(
      "F2 反压零丢包：停摆成本转嫁为延迟，12MiB 全量交付",
      delivered > 11 * 1048576 && stats !== undefined && stats.type === "pump-stats" && stats.dropped === 0,
      stats && stats.type === "pump-stats" ? `delivered=${(delivered / 1048576).toFixed(1)}MiB dropped=${stats.dropped}` : `delivered=${delivered}`,
    );
    record(
      "F3 输出缓冲有界（pending ≤ 8MiB 硬上限）",
      stats !== undefined && stats.type === "pump-stats" && stats.pending <= MAX_OUTPUT_QUEUE_BYTES,
      stats && stats.type === "pump-stats" ? `pending=${(stats.pending / 1048576).toFixed(2)}MiB` : "missing",
    );
    o.close();
  }

  // ============ I — TERM 改写（硬约束 7）============
  {
    const o = await openOuter();
    const s = await session(o, ["/bin/sh", "-c", "echo TERM=$TERM"], { env: { TERM: "dumb" } });
    record("I1 TERM=dumb → 子进程看到 xterm-256color", o.text().includes("TERM=xterm-256color"), o.text().trim().slice(0, 60));
    record("I1b 会话退出码 0", s.result.code === 0);
    o.close();
  }
  {
    const o = await openOuter();
    await session(o, ["/bin/sh", "-c", "echo TERM=$TERM"], { env: { TERM: "alacritty" } });
    record("I2 合法 TERM 原样透传", o.text().includes("TERM=alacritty"), o.text().trim().slice(0, 60));
    o.close();
  }

  // ============ H — stty 降级路径 darwin 冒烟（不经 bun test，如实标注）============
  {
    const o = await openOuter();
    o.resize(33, 111);
    // 降级 winsize：stty -f /dev/fd/N 读外侧 pty 尺寸
    const { createSttyFallbackOps } = await import("../src/launcher/pty/pty-ffi");
    const stty = createSttyFallbackOps();
    const ws = stty.ws.get(o.slave);
    record("H1 stty 降级 winsize get 读到外侧尺寸", ws?.rows === 33 && ws?.cols === 111, `${JSON.stringify(ws)}`);
    record("H1b stty 降级 winsize set + 读回", stty.ws.set(o.slave, 24, 80) && (() => {
      const w = stty.ws.get(o.slave);
      return w?.rows === 24 && w?.cols === 80;
    })());
    // 降级 termios：快照 → raw → 逐位恢复
    const snap = stty.tc.snapshot(o.slave);
    record("H2 stty 降级 termios 快照可得", snap !== null && snap.kind === "stty-fallback");
    if (snap) {
      const rawOk = stty.tc.applyRaw(o.slave, snap);
      const restored = stty.tc.restore(snap, o.slave);
      record("H3 stty 降级 raw 进出 + 快照恢复", rawOk && restored, `snap len=${snap.kind === "stty-fallback" ? snap.saved.length : 0}`);
    }
    // 降级整场会话（opsForce=stty）：CC 路径全旁路
    const s = await session(o, ["/bin/sh", "-c", "echo degraded-ok"], { opsForce: "stty" });
    record("H4 stty 降级整场会话跑通", s.result.code === 0 && o.text().includes("degraded-ok"), `${JSON.stringify(s.result)} text=${o.text().trim().slice(0, 40)}`);
    o.close();
  }

  // ============ J — idle CPU 预算（th_FKAX1Q：1ms 恒频空转 ~4.8% 单核）============
  // 自适应 tick：有字节流动走 1ms 快档，空闲 100ms 后落 8ms 慢档。空转会话
  // （sleep 3，外侧活读端）的进程 CPU 总量（user+sys）须显著低于恒频基线
  // 167ms/3.5s——预算定 120ms/3.2s（≈3.7%→预期 <1.5%），超了说明节拍回归。
  {
    // 读端用独立子进程（wc 阻塞读，CPU 记在它自己的进程）：本进程的
    // cpuUsage 才量的是 relay 泵。self 读端是 setImmediate 紧循环，会把
    // 测量本身撑爆，不能当 idle 基准。
    const o = await openOuter("child");
    const before = process.cpuUsage();
    const t0 = Date.now();
    const s = await session(o, ["/bin/sleep", "3"]);
    const elapsed = Date.now() - t0;
    const delta = process.cpuUsage(before);
    const totalMs = (delta.user + delta.system) / 1000;
    record(
      "J1 空转会话 CPU 预算（自适应 tick 慢档）",
      totalMs < 120,
      `idle ${elapsed}ms → cpu user ${Math.round(delta.user / 1000)}ms sys ${Math.round(delta.system / 1000)}ms total ${Math.round(totalMs)}ms（预算 120ms；恒频 1ms 基线 ≈ 167ms/3.5s ≈ 4.8% 单核）`,
    );
    record("J1b 会话正常收尾", s.result.code === 0, `${JSON.stringify(s.result)}`);
    const count = await o.readerCount();
    record("J1c 空会话零字节交付", count === 0, `wc=${count}`);
  }

  try {
    unlinkSync(BIG);
  } catch {
    // 清理失败可忽略
  }

  const pass = results.filter((r) => r.pass).length;
  console.log(`\nSUMMARY: ${pass}/${results.length} PASS`);
  process.exit(pass === results.length ? 0 : 1);
})();
