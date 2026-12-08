/**
 * zu PTY 的 FFI 绑定层——纯 `bun:ffi` + `bun:cc`，零 npm 依赖、零 .node 插件。
 *
 * 分层契约（spike 裁决硬约束）：
 * - 变参函数（ioctl / fcntl / open）一律住进 C shim（shim-source.ts，bun:cc 运行时
 *   编译）。Bun FFI 对变参函数在宽整型后实参排布错位（oven-sh/bun#33672）。
 * - FFI 直调面只留 spike 验证过的非变参安全形状：posix_openpt/grantpt/unlockpt、
 *   read/write、tcgetattr/tcsetattr/cfmakeraw、poll、posix_spawn 家族、waitpid、kill。
 * - `cc()` / TinyCC 是实验性能力（`bun --no-ffi-cc` 可整体禁用）：本模块对外的
 *   winsize / termios / fd-flags 能力全部接口化（WinsizeSource / TermiosController /
 *   FdFlagOps），主实现走 cc shim；cc 不可用时降级为 `stty -f /dev/fd/<fd>` 子进程
 *   实现。降级路径功能等价但代价高（同步 spawn），且**不经 bun test 覆盖**——只在
 *   scripts/pty-harness.ts 手动验收里有 darwin 冒烟（如实标注）。
 * - 平台差异（POSIX_SPAWN_SETSID 位值、O_NOCTTY 位值、ptsname 路径形状）在 JS 侧
 *   以常量分支；termios 结构布局 / ptsname_r 原型差异不外泄到 JS（全在 C shim 内
 *   `#ifdef __linux__`，Linux 分支编译级就绪、运行不验证）。
 */

import { cc, dlopen, FFIType as T, ptr } from "bun:ffi";
import { unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PTY_SHIM_SOURCE, PTY_SHIM_SYMBOLS } from "./shim-source";

// ---------------------------------------------------------------------------
// 错误类型
// ---------------------------------------------------------------------------

export type PtyErrorKind = "not-a-tty" | "already-active" | "exec-not-found" | "spawn-failed";

/** 结构化错误：launch CLI（source.ts，同伴模块）按 kind 映射 zu 退出码。 */
export class PtyError extends Error {
  readonly kind: PtyErrorKind;
  readonly detail?: string;

  constructor(kind: PtyErrorKind, message: string, detail?: string) {
    super(message);
    this.name = "PtyError";
    this.kind = kind;
    this.detail = detail;
  }
}

// ---------------------------------------------------------------------------
// 平台常量
// ---------------------------------------------------------------------------

export const IS_LINUX = process.platform === "linux";

export const O_RDWR = 0x2;
/** darwin 0x20000、Linux 0o400——位值不同，必须分平台。 */
export const O_NOCTTY = IS_LINUX ? 0o400 : 0x20000;
/** darwin 0x4、Linux 0x800——位值不同，必须分平台（shim 内部用系统头，不受此常量影响）。 */
export const O_NONBLOCK = IS_LINUX ? 0x800 : 0x4;

export const F_GETFL = 3;
export const F_SETFL = 4;

/** tcsetattr 可选项，两平台位值一致。 */
export const TCSANOW = 0;
export const TCSADRAIN = 1;
export const TCSAFLUSH = 2;

export const POLLIN = 0x1;
export const POLLOUT = 0x4;
export const POLLHUP = 0x10;

export const WNOHANG = 1;

export const SIGINT = 2;
export const SIGKILL = 9;
export const SIGTERM = 15;
/** SIGWINCH 在 darwin 与 Linux x86_64/arm64 都是 28。 */
export const SIGWINCH = 28;

/** darwin/XNU 0x400、glibc 0x80——位值不同，必须分平台。 */
export const POSIX_SPAWN_SETSID = IS_LINUX ? 0x80 : 0x400;

// ---------------------------------------------------------------------------
// libc 直调绑定（全部非变参、spike 验证过的安全形状）
// ---------------------------------------------------------------------------

const LIBC_PATH = IS_LINUX ? "libc.so.6" : "/usr/lib/libSystem.B.dylib";
// glibc 系统用 libc.so.6；musl 环境需另行提供映射，运行不验证（如实标注）。

/**
 * **惰性** dlopen（th_H1C7R4）：import 链 main → dispatch → launch → pty 是
 * 静态的，顶层 dlopen 会让 `zu run` / `zu models` 等不经 PTY 的路径在 import
 * 阶段就耦合 libc（musl/Alpine、Windows 上 libSystem/libc.so.6 解析不到 =
 * 连 sidecar 都起不来）。改为首次进入 PTY 能力面时才加载；加载失败自然折成
 * PtyError 形状的运行期错误，只有真的要用 PTY 的人付这个代价。
 */
type LibcSymbols = ReturnType<typeof loadLibcSymbols>;

let loadedLibc: LibcSymbols | null = null;

function loadLibcSymbols() {
  return dlopen(LIBC_PATH, {
    getpid: { args: [], returns: T.i32 },
    isatty: { args: [T.i32], returns: T.i32 },
    posix_openpt: { args: [T.i32], returns: T.i32 },
    grantpt: { args: [T.i32], returns: T.i32 },
    unlockpt: { args: [T.i32], returns: T.i32 },
    close: { args: [T.i32], returns: T.i32 },
    read: { args: [T.i32, T.ptr, T.i64], returns: T.i64 },
    write: { args: [T.i32, T.ptr, T.i64], returns: T.i64 },
    tcgetattr: { args: [T.i32, T.ptr], returns: T.i32 },
    tcsetattr: { args: [T.i32, T.i32, T.ptr], returns: T.i32 },
    cfmakeraw: { args: [T.ptr], returns: T.void },
    poll: { args: [T.ptr, T.i32, T.i32], returns: T.i32 },
    posix_spawn_file_actions_init: { args: [T.ptr], returns: T.i32 },
    posix_spawn_file_actions_addopen: { args: [T.ptr, T.i32, T.ptr, T.i32, T.i32], returns: T.i32 },
    posix_spawn_file_actions_adddup2: { args: [T.ptr, T.i32, T.i32], returns: T.i32 },
    posix_spawn_file_actions_destroy: { args: [T.ptr], returns: T.i32 },
    posix_spawnattr_init: { args: [T.ptr], returns: T.i32 },
    posix_spawnattr_setflags: { args: [T.ptr, T.i16], returns: T.i32 },
    posix_spawnattr_destroy: { args: [T.ptr], returns: T.i32 },
    posix_spawn: { args: [T.ptr, T.ptr, T.ptr, T.ptr, T.ptr, T.ptr], returns: T.i32 },
    waitpid: { args: [T.i32, T.ptr, T.i32], returns: T.i32 },
    kill: { args: [T.i32, T.i32], returns: T.i32 },
  }).symbols;
}

/** libc 符号访问器（进程内单例，首次调用完成 dlopen）。 */
export function libc(): LibcSymbols {
  if (loadedLibc === null) loadedLibc = loadLibcSymbols();
  return loadedLibc;
}

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

const enc = new TextEncoder();
const dec = new TextDecoder();

/** NUL 结尾的 C 字符串缓冲。 */
export function cstr(s: string): ArrayBuffer {
  const b = enc.encode(s);
  const ab = new ArrayBuffer(b.length + 1);
  new Uint8Array(ab).set(b);
  return ab;
}

export function readOnce(fd: number, buf: Uint8Array): number {
  return Number(libc().read(fd, ptr(buf), buf.byteLength));
}

export function writeOnce(fd: number, buf: Uint8Array): number {
  return Number(libc().write(fd, ptr(buf), buf.byteLength));
}

export function closeFD(fd: number): void {
  try {
    libc().close(fd);
  } catch {
    // 关闭失败不外抛——fd 泄漏好过恢复流程被打断
  }
}

/** 单次 poll；返回 revents 位掩码（>0）、超时 0、错误 -1。 */
export function pollOnce(fd: number, events: number, timeoutMs: number): number {
  const pfd = new ArrayBuffer(8); // struct pollfd { int fd; short events; short revents; }
  const dv = new DataView(pfd);
  dv.setInt32(0, fd, true);
  dv.setInt16(4, events, true);
  dv.setInt16(6, 0, true);
  const rc = libc().poll(new Uint8Array(pfd), 1, timeoutMs);
  return rc <= 0 ? rc : dv.getUint16(6, true);
}

export interface DrainResult {
  bytes: number;
  /** -1（EAGAIN / 子进程死后 EIO）出现次数：本轮「无数据」而非错误。 */
  eagain: number;
  eof: boolean;
}

/**
 * poll 门控的非阻塞式读尽（spike 实测 64KiB 块 14MiB/s 底线）。
 * fd 必须已置 O_NONBLOCK 或经 poll 门控，否则会阻塞事件循环。
 */
export function drain(fd: number, sink: (u8: Uint8Array) => void, chunk = 65536): DrainResult {
  const res: DrainResult = { bytes: 0, eagain: 0, eof: false };
  for (;;) {
    const re = pollOnce(fd, POLLIN, 0);
    if (re <= 0) break;
    if (re & POLLHUP && !(re & POLLIN)) {
      res.eof = true;
      break;
    }
    const ab = new ArrayBuffer(chunk);
    const n = readOnce(fd, new Uint8Array(ab));
    if (n > 0) {
      res.bytes += n;
      sink(new Uint8Array(ab, 0, n));
      continue;
    }
    if (n === 0) {
      res.eof = true;
      break;
    }
    res.eagain++;
    break; // -1：EAGAIN / slave 关闭后的 EIO，按「本轮无数据」处理
  }
  return res;
}

// ---------------------------------------------------------------------------
// C shim（bun:cc 运行时编译；变参 ioctl/fcntl/open + 平台差异的唯一住址）
// ---------------------------------------------------------------------------

export interface PtyShim {
  zu_get_winsize(fd: number): bigint;
  zu_set_winsize(fd: number, packed: number): bigint;
  zu_fd_flags(fd: number): bigint;
  zu_set_fd_flags(fd: number, flags: number): bigint;
  zu_set_nonblock(fd: number, on: number): bigint;
  // bun:ffi 的指针形参类型只收 TypedArray/Pointer（运行时也按视图解释），故
  // 统一用 Uint8Array 视图传 C 缓冲。
  zu_open_rw(path: Uint8Array): number;
  zu_ptsname(fd: number, buf: Uint8Array, buflen: number): number;
  zu_ttyname(fd: number, buf: Uint8Array, buflen: number): number;
  zu_term_flags(fd: number, out4: Uint8Array): number;
  /** spawn 前 chdir（--cwd 的 PTY 路径；darwin addchdir / glibc addchdir_np 在 C 内分支）。 */
  zu_spawn_addchdir(fa: Uint8Array, path: Uint8Array): number;
}

export class CcUnavailableError extends Error {
  constructor(reason: string) {
    super(`bun:cc 不可用（可能被 --no-ffi-cc 禁用或 TinyCC 不支持本平台）：${reason}`);
    this.name = "CcUnavailableError";
  }
}

let shim: PtyShim | null = null;

/** 惰性编译 C shim（约 20ms，进程内缓存单例）。 */
export function nativeShim(): PtyShim {
  if (shim) return shim;
  const path = join(tmpdir(), `zu-pty-shim-${process.pid}.c`);
  writeFileSync(path, PTY_SHIM_SOURCE);
  try {
    const { symbols } = cc({ source: path, symbols: PTY_SHIM_SYMBOLS as never });
    shim = symbols as unknown as PtyShim;
  } catch (e) {
    throw new CcUnavailableError(e instanceof Error ? e.message : String(e));
  } finally {
    try {
      unlinkSync(path);
    } catch {
      // 临时文件清理失败可忽略
    }
  }
  return shim;
}

/** cc 可用性探测：true = 主实现可用；false = 必须走 stty 降级实现。 */
export function probeCc(): boolean {
  try {
    nativeShim();
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// PTY 生命周期
// ---------------------------------------------------------------------------

export interface PtyEndpoints {
  master: number;
  slavePath: string;
}

/** posix_openpt + grantpt + unlockpt + ptsname（Q2 验证过的最小序列）。 */
export function openPty(): PtyEndpoints {
  const master = libc().posix_openpt(O_RDWR | O_NOCTTY);
  if (master < 0) throw new Error("posix_openpt 失败");
  if (libc().grantpt(master) !== 0) throw new Error(`grantpt 失败 (fd=${master})`);
  if (libc().unlockpt(master) !== 0) throw new Error(`unlockpt 失败 (fd=${master})`);
  const ab = new ArrayBuffer(128);
  if (nativeShim().zu_ptsname(master, new Uint8Array(ab), 128) !== 0) throw new Error(`ptsname 失败 (fd=${master})`);
  const u8 = new Uint8Array(ab);
  const n = u8.indexOf(0);
  return { master, slavePath: dec.decode(u8.subarray(0, n)) };
}

/**
 * 打开 slave 端（经 C shim 的 open(O_RDWR, 0)，不带 O_NOCTTY）。
 * darwin 上 master fd 的 tty ioctl 在 slave 首次 open 前全败，master 持有者
 * 必须自开一个 slave fd 撑住整场会话（硬约束 4）。
 */
export function openSlaveFD(slavePath: string): number {
  const fd = nativeShim().zu_open_rw(new Uint8Array(cstr(slavePath)));
  if (fd < 0) throw new Error(`open(${slavePath}) 失败`);
  return fd;
}

// ---------------------------------------------------------------------------
// wait status 解码（POSIX 编码，两平台一致）
// ---------------------------------------------------------------------------

export type ChildStatus = { code: number | null; sig: number | null };

export function decodeStatus(s: number): ChildStatus {
  const low = s & 0x7f;
  if (low === 0) return { code: (s >>> 8) & 0xff, sig: null };
  if (low === 0x7f) return { code: null, sig: 31 }; // stopped——按异常终止对待
  return { code: null, sig: low };
}

/** WNOHANG 收割；尚未退出返回 null。 */
export function reaped(pid: number): ChildStatus | null {
  const st = new ArrayBuffer(4);
  const r = libc().waitpid(pid, new Uint8Array(st), WNOHANG);
  return r === pid ? decodeStatus(new DataView(st).getInt32(0, true)) : null;
}

// ---------------------------------------------------------------------------
// 能力接口：WinsizeSource / TermiosController / FdFlagOps（硬约束 9 的接口化）
// ---------------------------------------------------------------------------

export type Winsize = { rows: number; cols: number };

export interface WinsizeSource {
  readonly kind: "cc-shim" | "stty-fallback";
  get(fd: number): Winsize | null;
  set(fd: number, rows: number, cols: number): boolean;
}

export interface TermiosFlags {
  iflag: number;
  oflag: number;
  cflag: number;
  lflag: number;
}

/**
 * termios 快照的两种载体：cc 路径是不透明 struct termios 缓冲（布局不外泄）；
 * stty 路径是 `stty -g` 的可重放字符串。restore 都要求逐位还原。
 */
export type TermiosSnapshot =
  | { kind: "cc-shim"; raw: ArrayBuffer }
  | { kind: "stty-fallback"; saved: string };

export interface TermiosController {
  readonly kind: "cc-shim" | "stty-fallback";
  /** 不支持/非 tty 返回 null。 */
  snapshot(fd: number): TermiosSnapshot | null;
  /** 从快照副本派生 raw 态并应用（不动快照本身）。 */
  applyRaw(fd: number, snap: TermiosSnapshot): boolean;
  /** 逐位恢复。失败返回 false，不抛（恢复路径禁外抛，硬约束 5）。 */
  restore(snap: TermiosSnapshot, fd: number): boolean;
  /** 平台掩码后的标志投影；stty 路径恒 null。 */
  flags(fd: number): TermiosFlags | null;
}

/** fd 标志读写（O_NONBLOCK 等）。stty 降级实现不支持（get 恒 null / set 恒 false）。 */
export interface FdFlagOps {
  readonly kind: "cc-shim" | "stty-fallback";
  get(fd: number): number | null;
  set(fd: number, flags: number): boolean;
  setNonblock(fd: number, on: boolean): boolean;
}

/** tty fd 的真实设备路径（经 C shim 的 ttyname_r）；解析失败返回 null。 */
export function ttyDevice(fd: number): string | null {
  const ab = new ArrayBuffer(128);
  if (nativeShim().zu_ttyname(fd, new Uint8Array(ab), 128) !== 0) return null;
  const u8 = new Uint8Array(ab);
  const n = u8.indexOf(0);
  return n > 0 ? dec.decode(u8.subarray(0, n)) : null;
}

function sttySync(args: string[]): { ok: boolean; stdout: string } {
  const p = Bun.spawnSync(["stty", ...args], { stdout: "pipe", stderr: "pipe" });
  return { ok: p.exitCode === 0, stdout: p.stdout.toString().trim() };
}

/** 主实现：bun:cc C shim。 */
export function createCcOps(): { ws: WinsizeSource; tc: TermiosController; ff: FdFlagOps } {
  const s = nativeShim();
  return {
    ws: {
      kind: "cc-shim",
      get(fd) {
        const v = Number(s.zu_get_winsize(fd));
        return v < 0 ? null : { rows: v >>> 16, cols: v & 0xffff };
      },
      set(fd, rows, cols) {
        return Number(s.zu_set_winsize(fd, ((rows & 0xffff) << 16) | (cols & 0xffff))) === 0;
      },
    },
    tc: {
      kind: "cc-shim",
      snapshot(fd) {
        const ab = new ArrayBuffer(128); // darwin sizeof=72、glibc sizeof=60，128 冗余安全
        if (libc().tcgetattr(fd, new Uint8Array(ab)) !== 0) return null;
        return { kind: "cc-shim", raw: ab };
      },
      applyRaw(fd, snap) {
        if (snap.kind !== "cc-shim") return false;
        const copy = snap.raw.slice(0); // cfmakeraw 就地改写，必须动副本不动快照
        libc().cfmakeraw(new Uint8Array(copy));
        return libc().tcsetattr(fd, TCSANOW, new Uint8Array(copy)) === 0;
      },
      restore(snap, fd) {
        if (snap.kind !== "cc-shim") return false;
        try {
          // TCSANOW 而非 TCSADRAIN：TCSADRAIN（darwin TIOCSETAW）会同步等待 tty
          // 输出队列排空，若此刻唯一在读对端的就是本进程自己的泵（pty-harness
          // 进程内驱动、或用户终端停走），ioctl 永久阻塞、整个事件循环冻结
          // （lldb 实证：tcsetattr → ioctl → __ioctl 卡死）。恢复前输出已由
          // finish() 的 flushBounded 尽力冲净，残余字节按原始 termios 后处理
          // 送出，仅余外观级差异，换得恢复路径永不阻塞（硬约束 5：一切先
          // try/catch、不可冻结）。spike 用 TCSADRAIN 未炸只因 zu 是独立进程、
          // harness 泵在另一进程并发抽。
          return libc().tcsetattr(fd, TCSANOW, new Uint8Array(snap.raw)) === 0;
        } catch {
          return false;
        }
      },
      flags(fd) {
        const out4 = new ArrayBuffer(16);
        if (s.zu_term_flags(fd, new Uint8Array(out4)) !== 0) return null;
        const dv = new DataView(out4);
        return {
          iflag: dv.getUint32(0, true),
          oflag: dv.getUint32(4, true),
          cflag: dv.getUint32(8, true),
          lflag: dv.getUint32(12, true),
        };
      },
    },
    ff: {
      kind: "cc-shim",
      get(fd) {
        const v = Number(s.zu_fd_flags(fd));
        return v < 0 ? null : v;
      },
      set(fd, flags) {
        return Number(s.zu_set_fd_flags(fd, flags)) === 0;
      },
      setNonblock(fd, on) {
        return Number(s.zu_set_nonblock(fd, on ? 1 : 0)) === 0;
      },
    },
  };
}

/**
 * 降级实现：`stty -f /dev/fd/<fd>` 子进程（cc 不可用时）。
 * 代价：每次操作一个同步 spawn；fd 标志能力缺失（非阻塞写退化为
 * POLLOUT 门控 + 小块写，见 relay.ts）。注意：本实现不经 bun test 覆盖，
 * 仅在 scripts/pty-harness.ts 有 darwin 手动冒烟（如实标注）。
 */
export function createSttyFallbackOps(): { ws: WinsizeSource; tc: TermiosController; ff: FdFlagOps } {
  return {
    ws: {
      kind: "stty-fallback",
      get(fd) {
        const dev = ttyDevice(fd);
        if (!dev) return null;
        const r = sttySync(["-f", dev, "size"]);
        if (!r.ok) return null;
        const m = /^(\d+)\s+(\d+)$/.exec(r.stdout);
        return m ? { rows: Number(m[1]), cols: Number(m[2]) } : null;
      },
      set(fd, rows, cols) {
        const dev = ttyDevice(fd);
        if (!dev) return false;
        return sttySync(["-f", dev, "rows", String(rows), "cols", String(cols)]).ok;
      },
    },
    tc: {
      kind: "stty-fallback",
      snapshot(fd) {
        const dev = ttyDevice(fd);
        if (!dev) return null;
        const r = sttySync(["-f", dev, "-g"]);
        return r.ok && r.stdout.length > 0 ? { kind: "stty-fallback", saved: r.stdout } : null;
      },
      applyRaw(fd) {
        const dev = ttyDevice(fd);
        return dev !== null && sttySync(["-f", dev, "raw", "-echo"]).ok;
      },
      restore(snap, fd) {
        if (snap.kind !== "stty-fallback") return false;
        const dev = ttyDevice(fd);
        if (!dev) return false;
        try {
          return sttySync(["-f", dev, snap.saved]).ok;
        } catch {
          return false;
        }
      },
      flags() {
        return null; // stty 路径拿不到位级投影
      },
    },
    ff: {
      kind: "stty-fallback",
      get() {
        return null;
      },
      set() {
        return false;
      },
      setNonblock() {
        return false;
      },
    },
  };
}

/**
 * 按可用性装配能力集：cc shim 主实现优先，不可用（--no-ffi-cc / TinyCC 不支持）
 * 自动降级 stty。`force` 参数供手动验收强制降级路径。
 */
export function createOps(force?: "cc" | "stty"): {
  ws: WinsizeSource;
  tc: TermiosController;
  ff: FdFlagOps;
  ccAvailable: boolean;
} {
  const ccAvailable = force === "stty" ? false : probeCc();
  const ops = ccAvailable ? createCcOps() : createSttyFallbackOps();
  return { ...ops, ccAvailable };
}
