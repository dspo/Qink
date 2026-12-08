import { describe, expect, test } from "bun:test";
import {
  createSttyFallbackOps,
  decodeStatus,
  drain,
  IS_LINUX,
  libc,
  nativeShim,
  O_NONBLOCK,
  openPty,
  openSlaveFD,
  probeCc,
  PtyError,
} from "./pty-ffi";

/** 合成 PTY 端点（bun test 无真实终端也能拿到的 tty fd 对）。 */
function withPty<T>(fn: (master: number, slave: number, slavePath: string) => T): T {
  const { master, slavePath } = openPty();
  const slave = openSlaveFD(slavePath); // darwin：slave 先开，master 的 tty ioctl 才可用
  try {
    return fn(master, slave, slavePath);
  } finally {
    libc().close(slave);
    libc().close(master);
  }
}

describe("cc shim", () => {
  test("bun:cc 编译成功且符号可解析", () => {
    expect(probeCc()).toBe(true);
    // 编译产物真实可调：非 tty fd 上返回失败码，不崩进程
    const s = nativeShim();
    expect(Number(s.zu_get_winsize(0))).toBe(-1);
  });

  test("winsize get/set 往返（synthetic pty，走 ioctl shim）", () => {
    withPty((master, slave) => {
      const s = nativeShim();
      expect(Number(s.zu_get_winsize(slave))).toBeGreaterThanOrEqual(0);
      expect(Number(s.zu_set_winsize(master, (40 << 16) | 120))).toBe(0);
      const v = Number(s.zu_get_winsize(slave));
      expect(v >>> 16).toBe(40);
      expect(v & 0xffff).toBe(120);
    });
  });

  test("fd_flags / set_nonblock（fcntl shim，避开变参 FFI 错位）", () => {
    withPty((_master, slave) => {
      const s = nativeShim();
      const before = Number(s.zu_fd_flags(slave));
      expect(before).toBeGreaterThanOrEqual(0);
      expect(Number(s.zu_set_nonblock(slave, 1))).toBe(0);
      expect((Number(s.zu_fd_flags(slave)) & O_NONBLOCK) !== 0).toBe(true);
      expect(Number(s.zu_set_nonblock(slave, 0))).toBe(0);
      expect((Number(s.zu_fd_flags(slave)) & O_NONBLOCK) === 0).toBe(true);
      expect(Number(s.zu_fd_flags(slave))).toBe(before); // 逐位还原
    });
  });

  test("ptsname 经 C shim（原型差异不外泄到 JS）", () => {
    const { master, slavePath } = openPty();
    libc().close(master);
    const expectedPrefix = IS_LINUX ? "/dev/pts/" : "/dev/ttys";
    expect(slavePath.startsWith(expectedPrefix)).toBe(true);
  });
});

describe("termios（synthetic pty 上快照/raw/逐位恢复）", () => {
  const ISIG = IS_LINUX ? 0x1 : 0x80;
  const ICANON = IS_LINUX ? 0x2 : 0x100;
  const ECHO = 0x8;

  function flagsOf(fd: number): [number, number, number, number] {
    const raw = new ArrayBuffer(16);
    expect(nativeShim().zu_term_flags(fd, new Uint8Array(raw))).toBe(0);
    const dv = new DataView(raw);
    return [
      dv.getUint32(0, true),
      dv.getUint32(4, true),
      dv.getUint32(8, true),
      dv.getUint32(12, true),
    ];
  }

  test("applyRaw 关 ISIG/ICANON/ECHO，TCSADRAIN 恢复后逐位还原", () => {
    withPty((_master, slave) => {
      const saved = new ArrayBuffer(128); // 不透明 struct termios 快照
      expect(libc().tcgetattr(slave, new Uint8Array(saved))).toBe(0);
      const flagsBefore = flagsOf(slave);

      const rawCopy = saved.slice(0); // cfmakeraw 就地改写，必须动副本
      libc().cfmakeraw(new Uint8Array(rawCopy));
      expect(libc().tcsetattr(slave, 0 /* TCSANOW */, new Uint8Array(rawCopy))).toBe(0);

      const [, , , lflagRaw] = flagsOf(slave);
      expect((lflagRaw & ISIG) === 0).toBe(true);
      expect((lflagRaw & ICANON) === 0).toBe(true);
      expect((lflagRaw & ECHO) === 0).toBe(true);

      expect(libc().tcsetattr(slave, 1 /* TCSADRAIN */, new Uint8Array(saved))).toBe(0);
      expect(flagsOf(slave)).toEqual(flagsBefore); // 逐位还原
    });
  });

  test("同 fd 两次投影一致；非 tty fd 报失败（PENDIN 掩码不影响稳定性）", () => {
    withPty((_master, slave) => {
      expect(flagsOf(slave)).toEqual(flagsOf(slave));
      const out = new ArrayBuffer(16);
      expect(nativeShim().zu_term_flags(0, new Uint8Array(out))).toBe(-1); // fd0 是测试管道，非 tty
    });
  });
});

describe("wait status 解码（POSIX 编码）", () => {
  test("正常退出", () => {
    expect(decodeStatus(42 << 8)).toEqual({ code: 42, sig: null });
    expect(decodeStatus(0)).toEqual({ code: 0, sig: null });
  });
  test("信号终止", () => {
    expect(decodeStatus(15)).toEqual({ code: null, sig: 15 });
  });
  test("stopped 按异常对待", () => {
    expect(decodeStatus(0x7f)).toEqual({ code: null, sig: 31 });
  });
});

describe("drain / openPty", () => {
  test("空 master drain 返回 0 字节不阻塞", () => {
    withPty((master) => {
      const t0 = Date.now();
      const d = drain(master, () => undefined);
      expect(d.bytes).toBe(0);
      expect(d.eof).toBe(false);
      expect(Date.now() - t0).toBeLessThan(50);
    });
  });

  test("并发多 PTY 互不干扰", () => {
    const a = openPty();
    const b = openPty();
    expect(a.slavePath).not.toBe(b.slavePath);
    expect(a.master).not.toBe(b.master);
    libc().close(a.master);
    libc().close(b.master);
  });
});

describe("能力装配", () => {
  test("stty 降级实现的接口形状（kind 标识，不在 bun test 里触发 spawn）", () => {
    const ops = createSttyFallbackOps();
    expect(ops.ws.kind).toBe("stty-fallback");
    expect(ops.tc.kind).toBe("stty-fallback");
    expect(ops.ff.kind).toBe("stty-fallback");
    expect(ops.ff.get(0)).toBeNull();
    expect(ops.ff.set(0, 0)).toBe(false);
    expect(ops.tc.flags(0)).toBeNull();
  });

  test("PtyError 带结构化 kind", () => {
    const e = new PtyError("exec-not-found", "msg");
    expect(e.kind).toBe("exec-not-found");
    expect(e.name).toBe("PtyError");
  });
});
