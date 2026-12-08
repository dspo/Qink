/**
 * zu PTY 的子进程组装：`zu launch --pty -- <agent> [args]` 里「--」之后的
 * argv 如何落到 posix_spawn 上。
 *
 * 硬约束 3：子进程挂 slave——posix_spawn + POSIX_SPAWN_SETSID +
 * file_actions_addopen(0, slave, O_RDWR, 0)（刻意不加 O_NOCTTY：setsid 后
 * 首次 open tty 即取得控制终端）+ adddup2(0→1, 2)。
 * posix_spawn 不做 PATH 解析，argv[0] 必须先用 Bun.which 解析成绝对路径。
 * 硬约束 7：TERM=dumb/空透传会坑 TUI，spawn 时改写 xterm-256color。
 */

import { ptr } from "bun:ffi";
import {
  cstr,
  libc,
  nativeShim,
  O_RDWR,
  POSIX_SPAWN_SETSID,
  PtyError,
  type PtyEndpoints,
} from "./pty-ffi";

/** posix_spawnattr_t / posix_spawn_file_actions_t 的缓冲：darwin 约 64B、glibc 约 336B，512B 覆盖两者。 */
const SPAWN_STRUCT_BYTES = 512;

export interface SpawnSpec {
  /** 用户输入的 argv，argv[0] 允许是裸命令名（内部用 Bun.which 解析）。 */
  argv: string[];
  /** 对子进程环境的覆盖项；其余继承 zu 自身环境。 */
  env?: Record<string, string>;
  /** 继承阶段要剔除的键（envRemove 防继承语义：注入键不许被外层 shell 顶回来）。 */
  envRemove?: string[];
  /** 子进程工作目录（th_Q9E040：--cwd 的 PTY 路径，file_actions addchdir）。 */
  cwd?: string;
}

export interface SpawnPlan {
  /** argv[0] 已解析为绝对路径的最终 argv。 */
  argv: string[];
  /** `K=V` 形式的最终环境（覆盖项优先、去重、余项继承 zu 环境）。 */
  envParts: string[];
  /** TERM 是否被改写（dumb/空 → xterm-256color）。 */
  termRewritten: boolean;
  /** 改写后的 TERM 值。 */
  term: string;
  /** 子进程工作目录；posixSpawnChild 翻译成 file_actions addchdir。 */
  cwd?: string;
}

/** PATH 解析：posix_spawn 不做，必须显式解析。可注入 which 便于单测。 */
export function resolveExecutable(name: string, which: (s: string) => string | null): string {
  if (name.includes("/")) return name; // 绝对/相对路径原样交 posix_spawn
  const found = which(name);
  if (!found) throw new PtyError("exec-not-found", `在 PATH 中找不到可执行文件：${name}`);
  return found;
}

/** 判断 TERM 是否会坑 TUI（空/未设/dumb 都算非法）。 */
export function isTermUsable(term: string | undefined): term is string {
  return term !== undefined && term.length > 0 && term !== "dumb";
}

/** 纯函数：argv/env/TERM 组装，不触任何 FFI（单测直接覆盖）。 */
export function buildSpawnPlan(
  spec: SpawnSpec,
  processEnv: Record<string, string | undefined>,
  which: (s: string) => string | null = (s) => Bun.which(s),
): SpawnPlan {
  if (spec.argv.length === 0) throw new PtyError("spawn-failed", "argv 为空，无法 spawn");
  // TERM 判定源：调用方显式给的 spec.env.TERM 优先（显式指定即明确意图，包括
  // 合法值原样透传）；否则看继承的 process.env.TERM，非法（空/dumb，硬约束 7）
  // 才改写 xterm-256color。
  const explicitTerm = spec.env?.TERM;
  const inheritedTerm = processEnv.TERM;
  const usableTerm = explicitTerm !== undefined ? explicitTerm : inheritedTerm;
  const term = isTermUsable(usableTerm) ? usableTerm : "xterm-256color";
  const termRewritten = term !== usableTerm;

  const overrides: Record<string, string> = { ...spec.env, TERM: term };
  const removed = new Set(spec.envRemove ?? []);
  const envParts: string[] = [];
  const seen = new Set<string>();
  for (const [k, v] of Object.entries(overrides)) {
    if (!seen.has(k)) {
      envParts.push(`${k}=${v}`);
      seen.add(k);
    }
  }
  for (const [k, v] of Object.entries(processEnv)) {
    if (v !== undefined && !seen.has(k) && !removed.has(k)) {
      envParts.push(`${k}=${v}`);
      seen.add(k);
    }
  }

  return {
    argv: [resolveExecutable(spec.argv[0]!, which), ...spec.argv.slice(1)],
    envParts,
    termRewritten,
    term,
    ...(spec.cwd !== undefined ? { cwd: spec.cwd } : {}),
  };
}

/**
 * 组装并执行 posix_spawn，返回子进程 pid。
 * file actions：addopen(0, slave, O_RDWR, 0)（无 O_NOCTTY）→ adddup2(0,1) → adddup2(0,2)。
 * attr：POSIX_SPAWN_SETSID（子进程自立会话，脱离 zu 的进程组——终端信号经 tty
 * 线路规程送达，而非继承 zu 的信号处置）。
 */
export function posixSpawnChild(plan: SpawnPlan, endpoints: PtyEndpoints): number {
  // bun:ffi 指针形参统一传 Uint8Array 视图（TS 类型不收裸 ArrayBuffer）
  const fa = new Uint8Array(SPAWN_STRUCT_BYTES);
  const at = new Uint8Array(SPAWN_STRUCT_BYTES);
  if (libc().posix_spawn_file_actions_init(fa) !== 0) throw new PtyError("spawn-failed", "file_actions_init 失败");
  if (libc().posix_spawnattr_init(at) !== 0) throw new PtyError("spawn-failed", "attr_init 失败");

  const rAddOpen = libc().posix_spawn_file_actions_addopen(fa, 0, new Uint8Array(cstr(endpoints.slavePath)), O_RDWR, 0);
  if (rAddOpen !== 0) throw new PtyError("spawn-failed", `file_actions_addopen 失败 rc=${rAddOpen}`);
  if (plan.cwd !== undefined) {
    // --cwd 的 PTY 路径（th_Q9E040）：直连分支 Bun.spawn({cwd}) 是生效的，
    // 这里不加 chdir 会让旗标被静默忽略——两种模式语义必须一致。
    const rcChdir = nativeShim().zu_spawn_addchdir(fa, new Uint8Array(cstr(plan.cwd)));
    if (rcChdir !== 0) {
      throw new PtyError("spawn-failed", `file_actions_addchdir 失败 rc=${rcChdir}（cwd=${plan.cwd}）`, "目录不存在或不可进入");
    }
  }
  libc().posix_spawn_file_actions_adddup2(fa, 0, 1);
  libc().posix_spawn_file_actions_adddup2(fa, 0, 2);
  if (libc().posix_spawnattr_setflags(at, POSIX_SPAWN_SETSID) !== 0) {
    throw new PtyError("spawn-failed", "spawnattr_setflags(POSIX_SPAWN_SETSID) 失败");
  }

  // argv / envp 的 char*[]：keep 数组钉住所有 C 字符串缓冲直到 spawn 返回
  const keep: Uint8Array[] = [];
  const mk = (s: string): Uint8Array => {
    const u8 = new Uint8Array(cstr(s));
    keep.push(u8);
    return u8;
  };

  const argvBuf = new ArrayBuffer((plan.argv.length + 1) * 8);
  const adv = new DataView(argvBuf);
  plan.argv.forEach((s, i) => {
    adv.setBigUint64(i * 8, BigInt(ptr(mk(s))), true);
  });

  const envBuf = new ArrayBuffer((plan.envParts.length + 1) * 8);
  const edv = new DataView(envBuf);
  plan.envParts.forEach((s, i) => {
    edv.setBigUint64(i * 8, BigInt(ptr(mk(s))), true);
  });

  const pathBuf = mk(plan.argv[0]!);
  const pidBuf = new ArrayBuffer(4);
  const rc = libc().posix_spawn(new Uint8Array(pidBuf), pathBuf, fa, at, new Uint8Array(argvBuf), new Uint8Array(envBuf));
  libc().posix_spawn_file_actions_destroy(fa);
  libc().posix_spawnattr_destroy(at);
  if (rc !== 0) {
    throw new PtyError("spawn-failed", `posix_spawn 失败 rc=${rc}（path=${plan.argv[0]}）`);
  }
  return new DataView(pidBuf).getInt32(0, true);
}
