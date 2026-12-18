/**
 * 后台 bash：模型的 `background_bash` / `task_output` / `task_stop` 三工具、
 * 按会话 id 建键的任务管理器与磁盘存储。
 *
 * 配 bounded bash（bounded-bash.ts 同名覆盖内置 `bash`）：模型主动放后台，
 * 或前台到预算被自动 promote 的进程，都进同一个管理器。正式任务领每会话
 * 自增的短 id（`bg-1`…）继续别的事；输出持续落该任务的输出文件；页面经
 * `_zu/tasks/*` 拉取预览（docs/pi-harness-protocol.md §4.3）。前台尚未转正
 * 的任务用内部号 `fg-M`，不列清单、不落索引、不发事件，退出即清掉、到点
 * promote 时才领 bg-N 号并迁文件/索引。
 *
 * 生命周期（定案语义）：
 * - 管理器按**会话 id**建键、进程内复用（`managerFor` 的注册表）：runtime
 *   休眠/关闭与 loadout 定稿重建（扩展实例重载）都不丢任务——扩展工厂每次
 *   重新绑定同一个管理器实例；任务比 runtime 的释放活得长。
 * - **不跨 sidecar 进程存活**：进程退出（mux.disposeAll、空闲自然退出、
 *   SIGTERM，全都汇到一条 onCleanup 路）时全部任务 SIGTERM → 宽限 1 秒 →
 *   SIGKILL，终态同步写回索引；`process.on("exit")` 里只做同步的尽力而为
 *  （直接 SIGKILL，退出处理器里没有事件循环可用）。新进程读索引时凡仍为
 *   running 的记录一律改判 killed——它们必然随旧进程死了。不留孤儿进程、
 *   不占磁盘，代价是任务也不阻止进程空闲退出（会话休眠满 60s 且无人再碰
 *   该会话，进程退出即任务终止；页面开着预览轮询会不断重附着 runtime，
 *   进程因此不会退）。
 * - **落定以 close 为准，但 exit 之后只等一个排空宽限**（`DEFAULT_DRAIN_GRACE_MS`）：
 *   close = shell 退出**且** stdio 排空完，末尾字节不丢。命令自己退了、它起的
 *   子进程却还握着 stdout/stderr 写端时（`cmd &`、自守护化），close 迟迟不
 *   来——宽限到点就按 shell 已拿到的退出码落定：记录不再卡在 running、完成
 *   通知照发、名额释放，之后的输出不再入库。还握着管道的子孙进程留在进程组
 *   里，记到「残留」表，进程退出清理时一并收（见 `drainGraceExpired`）。
 * - **Windows 上没有 POSIX 进程组**（libuv 也不接受负 pid），做法照 SDK 的前
 *   台 bash 工具与 `killProcessTree`：shell 不 detached（detached 的子进程会开
 *   自己的控制台窗口）并恒设 `windowsHide`，免得每次起任务弹一个黑窗；停任
 *   务/进程退出清理走 `System32\taskkill.exe /F /T /PID`，按父子关系整树强杀。
 *   两条已知限制：Windows 对控制台进程没有「先礼后兵」，task_stop 在那里一步
 *   硬杀；shell 自己先退出后，残留的子孙进程失去了树的根，taskkill 够不着
 *   （SDK 同样够不着；要彻底解决得用 Job Object，需要原生模块）。
 * - 后台任务**不计入**会话的「忙」：不进 runtime 的 sleepable/liveState/
 *   status 折叠（与 Q36 的子代理语义相反——那是「派出去还没回来的工作」，
 *   休眠会误杀；后台任务就是为了会话能休眠）。会话可以带着在跑的任务休眠。
 *
 * 存储：`<zuStateDir>/tasks/<sessionId>/` 下每任务一个 `<taskId>.log` 加一份
 * 索引 `tasks.json`（未公告前台任务的 `fg-M.log` 不写索引，结束即清）。输出文件每任务上限 16 MiB：超限后继续排空管道但不再
 * 写盘，`bytes` 封顶、`droppedBytes` 继续计。每会话同时在跑的上限 8 个；
 * 索引只留最近 30 条，更早的连同日志一起清。
 */

import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { getShellConfig, SHELL_COMMAND_ENV_VAR, type ExtensionAPI, type ShellConfig } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/** 一次后台 bash 任务（contracts/src/zu.ts 的 ZuBackgroundTask 是其线上镜像）。 */
export interface BackgroundTask {
  /** 每会话自增的短 id（`bg-1`…）；唯一性由磁盘索引保证（重建后接着最大号编） */
  taskId: string;
  sessionId: string;
  command: string;
  cwd: string;
  /** exited = 正常退出（带退出码）；killed = 被信号终止（含 stop 与进程退出清理） */
  status: "running" | "exited" | "killed";
  /** running 与 killed 恒 null */
  exitCode: number | null;
  startedAt: number;
  endedAt?: number;
  outputFile: string;
  /** 输出文件里保留的字节数（上限封顶） */
  bytes: number;
  /** 超过上限被丢弃的字节数 */
  droppedBytes: number;
}

// ── 可注入的常量（生产值；测试把上限调小） ─────────────────────────────

/** 单个任务输出文件的字节上限：超限继续排空、不再写盘 */
export const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
/** 每会话同时在跑的任务上限 */
export const DEFAULT_MAX_RUNNING = 8;
/** 索引里保留的最近记录数（更早的连同日志一起清） */
export const DEFAULT_RETENTION = 30;
/** task_stop 的 SIGTERM 宽限（毫秒），到点 SIGKILL */
export const DEFAULT_KILL_GRACE_MS = 1000;
/** background_bash 起跑后观察窗口（毫秒）：窗口内已退出则把退出码与输出一并带回 */
export const DEFAULT_EARLY_EXIT_MS = 100;
/**
 * shell 退出（exit）之后等 stdio 排空（close）的宽限（毫秒）：到点 close 仍
 * 未来，按 shell 的退出码落定（见文件头「落定」一条）。
 */
export const DEFAULT_DRAIN_GRACE_MS = 8000;
/** task_output 的 wait 上限（秒） */
export const MAX_WAIT_SECONDS = 60;
/** task_output 单次返回的字节数：缺省 16 KiB、封顶 64 KiB */
export const DEFAULT_MODEL_READ_BYTES = 16 * 1024;
export const MAX_MODEL_READ_BYTES = 64 * 1024;
/** `_zu/tasks/read`（页面拉取）单次读的字节数：缺省 32 KiB、封顶 256 KiB */
export const DEFAULT_PAGE_READ_BYTES = 32 * 1024;
export const MAX_PAGE_READ_BYTES = 256 * 1024;
/** 未投递的 started/exited 事件队列上限（绑定缺席跨休眠累积时的闸） */
const MAX_PENDING_EVENTS = 200;

/** 任务存储根：`<stateDir>/tasks`。 */
export function backgroundTasksRoot(stateDir: string): string {
  return join(stateDir, "tasks");
}

/** 一个会话的任务目录：索引与全部日志都在这里。 */
function sessionTasksDir(stateDir: string, sessionId: string): string {
  return join(backgroundTasksRoot(stateDir), sessionId);
}

interface BgIndexFile {
  v: 1;
  tasks: BackgroundTask[];
}

/** 索引读取：坏文件、半截文件一律读成空表（与 readSettledRuns 同一条纪律）。 */
export function readTaskIndex(sessionDir: string): BackgroundTask[] {
  try {
    const parsed = JSON.parse(readFileSync(join(sessionDir, "tasks.json"), "utf8")) as BgIndexFile;
    return Array.isArray(parsed.tasks) ? parsed.tasks.filter((task) => typeof task?.taskId === "string") : [];
  } catch {
    return [];
  }
}

/** taskId 的形状闸：`bg-<数字>`。外来的 id 先过这道，再拼路径。 */
function isWellFormedTaskId(taskId: string): boolean {
  return /^bg-\d+$/.test(taskId);
}

function numericOf(taskId: string): number {
  return Number(taskId.slice(3));
}

// ── 在飞的条目（记录 + 进程句柄 + 排空状态） ─────────────────────────

interface LiveTask {
  record: BackgroundTask;
  child: ChildProcess;
  /** 输出文件的写 fd；finalize 后 null */
  fd: number | null;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** exit 已到、close（stdio 排空完）未到 */
  finalized: boolean;
  /** stop/killAll 已安排的升级计时器 */
  killTimer: ReturnType<typeof setTimeout> | null;
  /** exit 之后等 close 的排空宽限计时器（到点按 exitCode 落定） */
  drainTimer: ReturnType<typeof setTimeout> | null;
  /** 前台任务（未公告）的流式输出监听；后台任务为 null */
  outputListener: ((chunk: Buffer) => void) | null;
}

/**
 * 已按 shell 的退出码落定、但它起的子进程还握着管道写端的任务（排空宽限到
 * 点）。这些进程仍在任务的进程组里，只是不再归属任何在飞的任务——记下来，
 * 进程退出清理时一并收（`killAll`/`killAllSync`）；管道写端全部松手（close
 * 到来）即摘除。
 */
interface LingeringTask {
  taskId: string;
  /** 进程组 id = 已退出的 shell 的 pid */
  pid: number;
}

/** 任务事件（经绑定的扩展写进会话：`zu.task` 条目 + 完成通知消息）。 */
interface PendingEvent {
  kind: "started" | "exited";
  customType: "zu.task";
  data: { v: 1; phase: "started" | "exited"; task: BackgroundTask };
  /** exited 事件附带的完成通知文本（给人读的通知行） */
  completionText?: string;
}

/**
 * 进程操作缝：生产值是 `node:child_process` 的 spawn 与 `process.kill`。抽出来
 * 是为了在没有 Windows 机器的前提下也能把 win32 分支钉进测试——注入假的
 * platform/spawn/kill，断言走 taskkill /F /T、不向负 pid 发信号、spawn 选项
 * 按平台闸（见 bgtasks.test.ts）。非 win32 分支的测试照旧用生产值跑真进程。
 */
export interface ProcessOps {
  /** 生产：`process.platform` */
  platform: NodeJS.Platform;
  /** 生产：`node:child_process` 的 spawn */
  spawn(command: string, args: readonly string[], options: SpawnOptions): ChildProcess;
  /** 生产：`process.kill`（信号 0 = 只探测进程组是否存在，不发送） */
  kill(pid: number, signal: NodeJS.Signals | 0): void;
}

const defaultProcessOps: ProcessOps = {
  platform: process.platform,
  spawn: (command, args, options) => spawn(command, [...args], options),
  kill: (pid, signal) => process.kill(pid, signal),
};

/**
 * 终止整棵进程树（命令自己再起的子进程一并），与 SDK 的 `killProcessTree`
 * 同款：
 * - Windows 没有 POSIX 进程组、libuv 不接受负 pid：走可信路径下的
 *   `System32\taskkill.exe /F /T /PID`（不依赖 PATH），按父子关系整树强杀。
 *   Windows 对控制台进程没有优雅终止，`signal` 在这里不区分 TERM 与 KILL。
 * - 其余平台：detached 起的进程组，负 pid 杀整组；组已经不在（ESRCH）时退回
 *   只杀子进程本身。
 */
function killTreeWith(ops: ProcessOps, pid: number, signal: NodeJS.Signals): void {
  if (ops.platform === "win32") {
    try {
      const killer = ops.spawn(
        join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"),
        ["/F", "/T", "/PID", String(pid)],
        // 不继承 stdio、不挂控制台、不弹窗；taskkill 只活一瞬
        { stdio: "ignore", detached: true, windowsHide: true },
      );
      // 起不来（error）是异步事件：消费掉，别让它冒成未处理错误
      killer.once("error", () => {});
    } catch {
      // 尽力而为：taskkill 失败不影响收尾
    }
    return;
  }
  try {
    ops.kill(-pid, signal);
  } catch {
    // 组已经不在（ESRCH）：进程可能只以单进程形态活着，兜底一次
    try {
      ops.kill(pid, signal);
    } catch {
      // 已经死了
    }
  }
}

/** 管理器往会话投递事件的口；扩展工厂装载时绑定，runtime 释放时解绑。 */
export interface BackgroundTaskDelivery {
  /** `pi.appendEntry`：条目才发原生 entry_appended 给页面 */
  appendEntry(customType: string, data: unknown): void;
  /** `pi.sendMessage(..., { triggerTurn: false })`：给模型的完成通知（不唤醒） */
  completion(text: string, task: BackgroundTask): void;
}

export interface BackgroundTaskManagerOptions {
  sessionId: string;
  /** settings.ts 的 `zuStateDir()`；任务落在它下面的 `tasks/<sessionId>/`。 */
  stateDir: string;
  log(message: string): void;
  maxOutputBytes?: number;
  maxRunning?: number;
  retention?: number;
  killGraceMs?: number;
  earlyExitMs?: number;
  /** exit 之后等 close 的排空宽限（毫秒） */
  drainGraceMs?: number;
  now?: () => number;
  /** 进程操作（平台与 spawn/kill）；缺省是生产值。测试注入假的以钉住 win32 分支。 */
  processOps?: Partial<ProcessOps>;
  /** 壳配置解析；缺省是 SDK 的 `getShellConfig()`。测试注入以覆盖 Windows env 传输分支。 */
  shellConfig?: (shellPath?: string) => ShellConfig;
}

export interface ModelReadResult {
  task: BackgroundTask;
  /** 自上次读取以来的新输出（有损 UTF-8 解码；字节游标仍按字节推进） */
  text: string;
  /** 本次返回时任务是否已在终态 */
  terminal: boolean;
  /** 本块因单次上限被截（剩下的留给下一次读） */
  chunkTruncated: boolean;
}

export interface ForegroundStartOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  shellPath?: string;
  /** 每块输出回调（前台流式增量；promote 后仍会继续回调，由调用方自行停用） */
  onOutput?: (chunk: Buffer) => void;
}

export interface ForegroundWaitResult {
  status: "terminal" | "timeout";
  task: BackgroundTask;
}

export interface PageReadResult {
  taskId: string;
  status: BackgroundTask["status"];
  /** 当前输出文件字节数 */
  size: number;
  /** 本次读到的原始字节（base64） */
  chunk: string;
  /** 下一次读取的字节偏移 */
  nextOffset: number;
  exitCode: number | null;
  /** 该任务曾有输出被上限丢弃 */
  truncated: boolean;
}

/**
 * 一个会话的后台任务管理器。生命周期长于 runtime：同进程内跨休眠与 loadout
 * 重建复用（经 `managerFor` 的注册表）；进程退出经 `killAll`/`killAllSync`
 * 全杀（见文件头）。
 */
export class BackgroundTaskManager {
  /** 全部已知任务的记录（在跑的与已终态的），taskId → record */
  private readonly records = new Map<string, BackgroundTask>();
  /** 在跑的任务（终态即摘除） */
  private readonly live = new Map<string, LiveTask>();
  /** 模型侧读游标：每任务一个，读取推进 */
  private readonly modelCursors = new Map<string, number>();
  /** 下一个任务号（从磁盘索引的最大号之后续） */
  private nextSeq: number;
  /** 未公告前台任务的内部号（fg-1…）：只在转正时才领正式 bg-N 号 */
  private nextForegroundSeq = 1;
  /** 扩展绑定的投递口；runtime 释放后为 null（事件排队等重绑定） */
  private delivery: BackgroundTaskDelivery | null = null;
  /** 绑定缺席/投递失败时攒下的事件，重绑定即冲刷 */
  private pendingEvents: PendingEvent[] = [];
  /** 扩展工厂绑定的会话 cwd（每次装载刷新；重附着可能换 cwd） */
  private cwd: string | null = null;
  /** 有新输出或任务终态时唤醒 task_output 的等待者 */
  private readonly waiters = new Map<string, Set<() => void>>();
  /** 仅终态唤醒的等待者（前台有界等待用；不被普通输出块唤醒） */
  private readonly terminalWaiters = new Map<string, Set<() => void>>();
  /** 未公告的前台任务 id：不进 list/persist/事件，promote 后转正 */
  private readonly unannounced = new Set<string>();
  /** 已落定、子进程仍握着管道的任务（见 LingeringTask）；close 到来即摘除 */
  private readonly lingering = new Map<string, LingeringTask>();
  private readonly ops: ProcessOps;
  private readonly maxOutputBytes: number;
  private readonly maxRunning: number;
  private readonly retention: number;
  private readonly killGraceMs: number;
  private readonly earlyExitMs: number;
  private readonly drainGraceMs: number;
  private readonly now: () => number;
  private readonly shellConfigFor: (shellPath?: string) => ShellConfig;

  constructor(private readonly options: BackgroundTaskManagerOptions) {
    this.ops = { ...defaultProcessOps, ...options.processOps };
    this.shellConfigFor = options.shellConfig ?? getShellConfig;
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.maxRunning = options.maxRunning ?? DEFAULT_MAX_RUNNING;
    this.retention = options.retention ?? DEFAULT_RETENTION;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.earlyExitMs = options.earlyExitMs ?? DEFAULT_EARLY_EXIT_MS;
    this.drainGraceMs = options.drainGraceMs ?? DEFAULT_DRAIN_GRACE_MS;
    this.now = options.now ?? (() => Date.now());
    // 磁盘为事实：载入索引；上个进程遗留的 running 一律改判 killed（它们必然
    // 随旧进程死了），任务号接着最大号往后编。
    const dir = sessionTasksDir(options.stateDir, options.sessionId);
    const onDisk = readTaskIndex(dir);
    let rejudged = false;
    for (const task of onDisk) {
      if (task.status === "running") {
        rejudged = true;
        task.status = "killed";
        task.exitCode = null;
        task.endedAt = task.endedAt ?? this.now();
      }
      this.records.set(task.taskId, task);
    }
    this.nextSeq = onDisk.reduce((max, task) => Math.max(max, isWellFormedTaskId(task.taskId) ? numericOf(task.taskId) : 0), 0) + 1;
    if (rejudged) {
      // 改判落盘，别让索引里留着 running 形状的行等到下一次写索引才被修正
      this.persist();
    }
  }

  /** 起跑观察窗口（毫秒）：`background_bash` 工具等这么久看命令是否已退出。 */
  get earlyExitWindowMs(): number {
    return this.earlyExitMs;
  }

  /** 任务清单（最近的在前）；未公告的前台任务不在此列。 */
  list(): BackgroundTask[] {
    return [...this.records.values()]
      .filter((task) => !this.unannounced.has(task.taskId))
      .sort((a, b) => b.startedAt - a.startedAt || numericOf(b.taskId) - numericOf(a.taskId))
      .map((task) => ({ ...task }));
  }

  /** 某一任务的记录快照；未知或未公告的前台任务返回 undefined。 */
  task(taskId: string): BackgroundTask | undefined {
    if (this.unannounced.has(taskId)) return undefined;
    const record = this.records.get(taskId);
    return record ? { ...record } : undefined;
  }

  /** 是否有在跑的正式后台任务（信息面用；未公告前台任务不算，也**不**计入会话的忙判定）。 */
  hasRunningTasks(): boolean {
    for (const taskId of this.live.keys()) {
      if (!this.unannounced.has(taskId)) return true;
    }
    return false;
  }

  /**
   * 在会话 cwd 起一个脱离前台等待的 shell：stdin 忽略、stdout/stderr 经管道
   * 由管理器排空追加进该任务的输出文件。立即返回，不等命令结束。并发超限
   * 抛错（工具转 isError 文本）。输出文件建不出来（EMFILE、盘只读……）同样
   * 抛错，且此时**还没有起任何进程**。
   */
  start(command: string, cwdOverride?: string): BackgroundTask {
    return this.spawnTask(command, { cwd: cwdOverride, announced: true });
  }

  /**
   * 起一个**未公告**的前台任务（bounded bash）：进程、输出文件、终态与退出码
   * 都走同一套生命周期，但不进清单、不落索引、不发 started/exited 事件。
   * 调用方等 `waitForeground`：到预算前退出就 `releaseForeground` 清掉临时
   * 记录与文件；到点仍在跑就 `promote` 转为正式后台任务（从此刻起可见、可
   * 读、可停，输出文件从起跑起就完整落盘）。
   */
  startForeground(command: string, options: ForegroundStartOptions = {}): BackgroundTask {
    return this.spawnTask(command, {
      cwd: options.cwd,
      env: options.env,
      shellPath: options.shellPath,
      announced: false,
      onOutput: options.onOutput,
    });
  }

  /**
   * 等前台任务在预算内落定或到点。到点但仍在跑返回 status:"timeout"；终态
   * 返回 status:"terminal"（含退出码）。墙钟用 Date.now（可注入时钟只管记账
   * 时刻，不驱动等待）。
   */
  async waitForeground(taskId: string, budgetMs: number): Promise<ForegroundWaitResult> {
    const deadline = Date.now() + Math.max(0, budgetMs);
    for (;;) {
      const record = this.records.get(taskId);
      if (!record) throw new Error(`unknown foreground task: ${taskId}`);
      if (record.status !== "running") return { status: "terminal", task: { ...record } };
      const left = deadline - Date.now();
      if (left <= 0) return { status: "timeout", task: { ...record } };
      await this.waitTerminalOnce(taskId, left);
    }
  }

  /** 等前台任务真正落定（abort / 硬超时杀进程之后用，不设预算）。 */
  async waitForegroundTerminal(taskId: string): Promise<BackgroundTask | undefined> {
    for (;;) {
      const record = this.records.get(taskId);
      if (!record) return undefined;
      if (record.status !== "running") return { ...record };
      await this.waitTerminalOnce(taskId, 1000);
    }
  }

  /**
   * 把未公告的前台任务转成正式后台任务：从此刻起进清单、落索引、发 started
   * 事件；进程与输出文件不动（起跑时已开始写盘）。任务已终态或未知时原样
   * 返回快照，不补公告。
   */
  promote(taskId: string): BackgroundTask | undefined {
    const record = this.records.get(taskId);
    if (!record) return undefined;
    if (!this.unannounced.has(taskId)) return { ...record };
    if (record.status !== "running") return { ...record };
    const entry = this.live.get(taskId);
    // 正式号在转正时现领（bg-N）：未公告的前台任务用独立 fg-M 号，不消耗
    // background_bash 的短号序列；输出文件一并改名（Windows rename 可能失败，
    // 失败则沿用 fg-M.log 路径，任务仍完整可用）。
    const nextTaskId = `bg-${this.nextSeq}`;
    this.nextSeq += 1;
    const oldOutputFile = record.outputFile;
    const nextOutputFile = join(sessionTasksDir(this.options.stateDir, this.options.sessionId), `${nextTaskId}.log`);
    let outputFile = oldOutputFile;
    try {
      renameSync(oldOutputFile, nextOutputFile);
      outputFile = nextOutputFile;
    } catch (error) {
      this.options.log(`foreground task rename failed (${String(error)}); keeping ${oldOutputFile}`);
    }
    record.taskId = nextTaskId;
    record.outputFile = outputFile;
    this.unannounced.delete(taskId);
    this.records.delete(taskId);
    this.records.set(nextTaskId, record);
    if (entry) {
      this.live.delete(taskId);
      this.live.set(nextTaskId, entry);
    }
    const cursor = this.modelCursors.get(taskId) ?? 0;
    this.modelCursors.delete(taskId);
    this.modelCursors.set(nextTaskId, cursor);
    const waiters = this.waiters.get(taskId);
    if (waiters) {
      this.waiters.delete(taskId);
      this.waiters.set(nextTaskId, waiters);
    }
    const terminalWaiters = this.terminalWaiters.get(taskId);
    if (terminalWaiters) {
      this.terminalWaiters.delete(taskId);
      this.terminalWaiters.set(nextTaskId, terminalWaiters);
    }
    this.emitEvent("started", record);
    this.persist();
    return { ...record };
  }

  /** 前台任务被 abort / 硬超时杀进程：立即 SIGKILL 整棵进程树（不设 TERM 宽限）。 */
  killForeground(taskId: string): void {
    const entry = this.live.get(taskId);
    if (!entry) return;
    this.killTree(entry, "SIGKILL");
  }

  /**
   * 释放未公告的前台任务：删记录与临时输出文件。调用方须保证进程已落定
   * （终态或已 promote 的不调用）；仍在跑的防御性地不动，避免丢跟踪。
   */
  releaseForeground(taskId: string): void {
    if (!this.unannounced.has(taskId) || this.live.has(taskId)) return;
    const record = this.records.get(taskId);
    this.unannounced.delete(taskId);
    this.records.delete(taskId);
    this.modelCursors.delete(taskId);
    if (record) {
      try {
        unlinkSync(record.outputFile);
      } catch {
        // 终态清理时已删或本来就没有
      }
    }
  }

  private spawnTask(
    command: string,
    options: {
      cwd?: string;
      env?: NodeJS.ProcessEnv;
      shellPath?: string;
      announced: boolean;
      onOutput?: (chunk: Buffer) => void;
    },
  ): BackgroundTask {
    const runningAnnounced = [...this.live.keys()].filter((taskId) => !this.unannounced.has(taskId)).length;
    if (options.announced && runningAnnounced >= this.maxRunning) {
      throw new Error(
        `background task limit reached: at most ${this.maxRunning} tasks can run at once in this session (read or stop one with task_output / task_stop)`,
      );
    }
    const cwd = options.cwd ?? this.cwd ?? process.cwd();
    const dir = sessionTasksDir(this.options.stateDir, this.options.sessionId);
    mkdirSync(dir, { recursive: true });
    const taskId = options.announced ? `bg-${this.nextSeq}` : `fg-${this.nextForegroundSeq}`;
    const outputFile = join(dir, `${taskId}.log`);
    // 输出文件必须先于进程建好：建不出来就在这里抛，没有进程可漏。反过来
    // （先 spawn 再 open）一旦 open 失败，已经起跑的进程组不进 records/live、
    // 没有任何 data/error/close 监听——恰好泄漏一个没人认领的进程组。
    const fd = openSync(outputFile, "w");
    // shell 与参数照 SDK 的 getShellConfig()（与内置 bash 工具同一解析）：
    // Unix 是 /bin/bash -c；旧 WSL bash 走 stdin 传输；1.8.0 起 Windows 的
    // Git Bash / MSYS2 / Cygwin 等走 env 传输（命令放 `SHELL_COMMAND_ENV_VAR`，
    // 不拼进 args——Cygwin 运行时会截断过长的 `bash -c` 参数）。
    const shell = this.shellConfigFor(options.shellPath);
    const transport = shell.commandTransport;
    const stdinTransport = transport === "stdin";
    const envTransport = transport === "env";
    const env = envTransport
      ? { ...(options.env ?? process.env), [SHELL_COMMAND_ENV_VAR]: command }
      : (options.env ?? process.env);
    const args = transport === undefined || transport === "argv" ? [...shell.args, command] : shell.args;
    let child: ChildProcess;
    try {
      child = this.ops.spawn(shell.shell, args, {
        cwd,
        env,
        // 与 SDK 前台 bash 同款，按平台闸：
        // - POSIX：独立进程组（pgid = 子进程 pid）——停任务杀整组，含命令
        //   自己再起的子进程；父进程退出也不受终端信号牵连。
        // - Windows：没有进程组可 detached，detached 的子进程会开一个自己的
        //   控制台窗口，所以关掉；杀树改走 taskkill /T。
        detached: this.ops.platform !== "win32",
        // 不弹控制台窗口（Windows 上恒设，否则每次起任务闪一个黑窗；POSIX 忽略）
        windowsHide: true,
        // stdin 忽略（stdin 传输的旧 WSL 例外：命令本身经 stdin 喂入）
        stdio: stdinTransport ? ["pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      // spawn 同步抛错（参数非法等）：输出文件已经建了，fd 别漏
      try {
        closeSync(fd);
      } catch {
        // 已经关了
      }
      throw error;
    }
    if (options.announced) this.nextSeq += 1;
    else this.nextForegroundSeq += 1;
    const record: BackgroundTask = {
      taskId,
      sessionId: this.options.sessionId,
      command,
      cwd,
      status: "running",
      exitCode: null,
      startedAt: this.now(),
      outputFile,
      bytes: 0,
      droppedBytes: 0,
    };
    const entry: LiveTask = {
      record,
      child,
      fd,
      exitCode: null,
      signal: null,
      finalized: false,
      killTimer: null,
      drainTimer: null,
      outputListener: options.onOutput ?? null,
    };
    if (stdinTransport) {
      // 写端提前关掉时 error 异步到达：消费掉（与 SDK 同款）
      child.stdin?.on("error", () => {});
      child.stdin?.end(command);
    }
    child.stdout?.on("data", (chunk: Buffer) => this.appendOutput(entry, chunk));
    child.stderr?.on("data", (chunk: Buffer) => this.appendOutput(entry, chunk));
    child.on("error", (error: Error) => {
      // spawn 本身失败（shell 不存在等）：错误写进日志再收尾，close 可能不
      // 会来，这里直接终态化（finalized 闸保证与 close 路径互斥）。
      this.appendOutput(entry, Buffer.from(`\n[background task failed to start: ${error.message}]\n`));
      entry.signal = "SIGKILL";
      this.finalize(entry);
    });
    child.on("exit", (code, signal) => {
      entry.exitCode = code;
      entry.signal = signal;
      // shell 退出后还有子进程握着管道写端时 close 会迟到：只等一个排空宽限
      this.armDrainTimer(entry);
    });
    // close 在 stdio 全部排空之后：终态以它为准，末尾字节不丢
    child.on("close", () => this.finalize(entry));
    this.records.set(taskId, record);
    this.live.set(taskId, entry);
    this.modelCursors.set(taskId, 0);
    if (!options.announced) {
      this.unannounced.add(taskId);
      return { ...record };
    }
    this.persist();
    this.emitEvent("started", record);
    return { ...record };
  }

  /**
   * 模型侧读取：返回自上次读取以来的新输出（每任务一个字节游标，存管理器
   * 里）。wait 秒内等「新输出 / 任务结束 / 到点」，先到先回（上限 60 秒，
   * 缺省 0 = 立即返回）。maxBytes 缺省 16 KiB、封顶 64 KiB，超出的留给下一
   * 次。任务终态后的读把尾量给全并带退出码。未知 taskId 返回 null。
   */
  async readModelOutput(
    taskId: string,
    opts: { waitSeconds?: number; maxBytes?: number } = {},
  ): Promise<ModelReadResult | null> {
    const record = this.records.get(taskId);
    if (!record || this.unannounced.has(taskId)) return null;
    const requested = opts.maxBytes ?? DEFAULT_MODEL_READ_BYTES;
    const maxBytes = Math.max(1, Math.min(Math.floor(requested), MAX_MODEL_READ_BYTES));
    const waitSeconds = Math.max(0, Math.min(opts.waitSeconds ?? 0, MAX_WAIT_SECONDS));
    // 等待的墙钟用 Date.now（可注入时钟只管记账时刻，不驱动等待——注入的
    // 静态时钟会把 wait 拖成死循环）
    const deadline = waitSeconds > 0 ? Date.now() + waitSeconds * 1000 : 0;
    for (;;) {
      const snapshot = { ...record };
      const cursor = this.modelCursors.get(taskId) ?? 0;
      const size = this.outputSizeOf(snapshot);
      const available = Math.max(0, size - cursor);
      if (available > 0) {
        const take = Math.min(available, maxBytes);
        const text = this.readSliceAsText(snapshot.outputFile, cursor, take);
        this.modelCursors.set(taskId, cursor + take);
        return {
          task: snapshot,
          text,
          terminal: snapshot.status !== "running",
          chunkTruncated: take < available,
        };
      }
      if (snapshot.status !== "running") {
        // 终态且没有尾量：带最终状态返回，游标归位到文件末尾
        this.modelCursors.set(taskId, size);
        return { task: snapshot, text: "", terminal: true, chunkTruncated: false };
      }
      if (deadline === 0 || Date.now() >= deadline) {
        return { task: snapshot, text: "", terminal: false, chunkTruncated: false };
      }
      await this.waitOnce(taskId, deadline - Date.now());
    }
  }

  /**
   * 页面拉取（`_zu/tasks/read`）：从字节偏移读一段原始字节，base64 返回。
   * 刻意便宜——单次一个文件区间读，不把整个文件读进内存再切（预览按固定
   * 间隔轮询）。offset 超过 size 时空读、nextOffset 原样。未知 taskId 返回
   * null（调用方回 success:false）。
   */
  readChunk(taskId: string, offset: number, maxBytes?: number): PageReadResult | null {
    const record = this.records.get(taskId);
    if (!record || this.unannounced.has(taskId) || !Number.isFinite(offset) || offset < 0 || !Number.isInteger(offset)) return null;
    const requested = maxBytes ?? DEFAULT_PAGE_READ_BYTES;
    const cap = Math.max(1, Math.min(Math.floor(requested), MAX_PAGE_READ_BYTES));
    const snapshot = { ...record };
    let size = 0;
    let chunk = "";
    let fd: number | null = null;
    try {
      if (existsSync(snapshot.outputFile)) {
        fd = openSync(snapshot.outputFile, "r");
        size = fstatSync(fd).size;
        const take = Math.max(0, Math.min(size - offset, cap));
        if (take > 0) {
          const buffer = Buffer.alloc(take);
          const read = readSync(fd, buffer, 0, take, offset);
          chunk = buffer.subarray(0, read).toString("base64");
        }
      }
    } catch {
      // 文件此刻读不了（被删/被占）：给空读，不把错误冒成任务状态
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // 已经关了
        }
      }
    }
    return {
      taskId,
      status: snapshot.status,
      size,
      chunk,
      nextOffset: offset > size ? offset : offset + Buffer.byteLength(chunk, "base64"),
      exitCode: snapshot.exitCode,
      truncated: snapshot.droppedBytes > 0,
    };
  }

  /**
   * 停任务：进程树 SIGTERM（命令自己起的子进程一并），宽限后 SIGKILL 兜底；
   * Windows 上没有优雅终止，直接 taskkill /F /T 整树强杀。已在终态的原样
   * 返回（不发信号，不算错）；未知 taskId 返回 undefined。
   */
  stop(taskId: string): BackgroundTask | undefined {
    const record = this.records.get(taskId);
    if (!record || this.unannounced.has(taskId)) return undefined;
    const entry = this.live.get(taskId);
    if (!entry) return { ...record };
    this.killTree(entry, "SIGTERM");
    if (!entry.killTimer) {
      entry.killTimer = setTimeout(() => {
        entry.killTimer = null;
        if (this.live.get(taskId) === entry) this.killTree(entry, "SIGKILL");
      }, this.killGraceMs);
      entry.killTimer.unref?.();
    }
    return { ...record };
  }

  /**
   * 进程退出路径（mux.disposeAll / 自然退出 / SIGTERM 汇合处）：全部任务
   * TERM → 宽限 → KILL，终态同步写回索引。宽限与调用方的其余收尾并行跑。
   * 排空宽限到点后已落定、子进程仍握着管道的任务（残留）一并收掉。
   */
  async killAll(graceMs: number = this.killGraceMs): Promise<void> {
    const pending = [...this.live.values()];
    for (const entry of pending) {
      this.clearKillTimer(entry);
      this.killTree(entry, "SIGTERM");
    }
    if (pending.length > 0) {
      const deadline = Date.now() + Math.max(0, graceMs);
      while (Date.now() < deadline && this.live.size > 0) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      // 宽限到了还没走的硬杀；close 迟到也无妨（finalized 闸挡住二次写）
      for (const entry of [...this.live.values()]) {
        this.killTree(entry, "SIGKILL");
      }
      const hardDeadline = Date.now() + 250;
      while (Date.now() < hardDeadline && this.live.size > 0) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      // close 始终没来的（进程假死等）：按 killed 收尾，索引不留 running
      for (const entry of [...this.live.values()]) {
        entry.signal = entry.signal ?? "SIGKILL";
        this.finalize(entry);
      }
    }
    this.killLingering();
    this.persist();
  }

  /**
   * `process.on("exit")` 里的同步尽力而为：没有事件循环可用，直接 SIGKILL
   * 整棵进程树、终态落索引（writeFileSync）。SIGTERM 的体面留给 killAll。
   * Windows 上 taskkill 是同步 CreateProcess，在退出处理器里照样起得来。
   */
  killAllSync(): void {
    for (const entry of [...this.live.values()]) {
      this.clearKillTimer(entry);
      this.killTree(entry, "SIGKILL");
      entry.signal = entry.signal ?? "SIGKILL";
      try {
        this.finalize(entry);
      } catch {
        // 尽力而为
      }
    }
    try {
      this.killLingering();
    } catch {
      // 尽力而为
    }
    try {
      this.persist();
    } catch {
      // 尽力而为
    }
  }

  /** 扩展工厂装载时绑定投递口与会话 cwd；绑定即冲刷攒下的事件。 */
  bindDelivery(cwd: string, delivery: BackgroundTaskDelivery): void {
    this.cwd = cwd;
    this.delivery = delivery;
    if (this.pendingEvents.length === 0) return;
    const queued = this.pendingEvents.splice(0, this.pendingEvents.length);
    for (const event of queued) {
      try {
        delivery.appendEntry(event.customType, event.data);
        if (event.kind === "exited" && event.completionText) {
          delivery.completion(event.completionText, event.data.task);
        }
      } catch (error) {
        this.options.log(`background task event delivery failed: ${String(error)}`);
      }
    }
  }

  /** runtime 释放时解绑（已经没有会话可投递）；事件攒到下次绑定。 */
  unbindDelivery(): void {
    this.delivery = null;
  }

  // ── 内部 ─────────────────────────────────────────────────────────

  /** 管道数据排空：追加写进输出文件，超上限后只计丢弃。 */
  private appendOutput(entry: LiveTask, chunk: Buffer): void {
    const record = entry.record;
    if (entry.fd === null) {
      record.droppedBytes += chunk.length;
      this.wake(record.taskId);
      return;
    }
    const remaining = this.maxOutputBytes - record.bytes;
    if (chunk.length <= remaining) {
      try {
        writeSync(entry.fd, chunk);
        record.bytes += chunk.length;
      } catch (error) {
        // 写盘失败（盘满等）：转成丢弃计数，管道继续排空（绝不能让任务卡死）
        this.options.log(`background task ${record.taskId} output write failed: ${String(error)}`);
        record.droppedBytes += chunk.length;
      }
    } else {
      const keep = Math.max(0, remaining);
      if (keep > 0) {
        try {
          writeSync(entry.fd, chunk.subarray(0, keep));
        } catch (error) {
          this.options.log(`background task ${record.taskId} output write failed: ${String(error)}`);
        }
      }
      record.bytes += keep;
      record.droppedBytes += chunk.length - keep;
    }
    if (entry.outputListener) {
      try {
        entry.outputListener(chunk);
      } catch (error) {
        this.options.log(`foreground bash output listener failed: ${String(error)}`);
      }
    }
    this.wake(record.taskId);
  }

  /** 唯一的终态写入点（exit→close 或排空宽限到点、spawn 失败或硬杀兜底）。 */
  private finalize(entry: LiveTask): void {
    if (entry.finalized) return;
    entry.finalized = true;
    const record = entry.record;
    this.clearKillTimer(entry);
    this.clearDrainTimer(entry);
    if (entry.fd !== null) {
      try {
        closeSync(entry.fd);
      } catch {
        // 已经关了
      }
      entry.fd = null;
    }
    const killed = entry.signal !== null;
    record.status = killed ? "killed" : "exited";
    record.exitCode = killed ? null : entry.exitCode;
    record.endedAt = this.now();
    this.live.delete(record.taskId);
    if (this.unannounced.has(record.taskId)) {
      // 未公告的前台任务：不落盘、不发事件；输出文件由 SDK 的前台结果自带
      // 临时文件兜底，这里直接清掉，避免留下无人认领的日志。
      try {
        unlinkSync(record.outputFile);
      } catch {
        // 删除失败不影响终态
      }
    } else {
      this.persist();
      this.emitEvent("exited", record);
    }
    this.wake(record.taskId);
    this.wakeTerminal(record.taskId);
  }

  /** 向任务的整棵进程树发信号（平台分支见 `killTreeWith`）。 */
  private killTree(entry: LiveTask, signal: NodeJS.Signals): void {
    const pid = entry.child.pid;
    if (pid === undefined) return;
    killTreeWith(this.ops, pid, signal);
  }

  /** 收掉残留任务的进程组（已落定、子进程仍握着管道的那批）。 */
  private killLingering(): void {
    for (const item of this.lingering.values()) {
      killTreeWith(this.ops, item.pid, "SIGKILL");
    }
    this.lingering.clear();
  }

  private armDrainTimer(entry: LiveTask): void {
    if (entry.finalized || entry.drainTimer) return;
    entry.drainTimer = setTimeout(() => this.drainGraceExpired(entry), this.drainGraceMs);
    entry.drainTimer.unref?.();
  }

  /**
   * exit 之后的排空宽限到点、close 仍未来：shell 已经退出，握着 stdout/stderr
   * 写端的是命令自己起的子进程（`cmd &`、自守护化）。任务到此为止——按 shell
   * 的退出码落定（记录、完成通知、名额），之后的输出不再入库。
   *
   * 残留的子进程怎么收：
   * - POSIX：它们仍在任务的进程组里（detached 起的组，pgid = 已退出的 shell
   *   的 pid；调过 setsid/setpgid 自立门户的守护进程除外——那类进程任何按组
   *   的信号都够不着，与 SDK 的 killProcessTree 是同一个边界，只能尽力而为）。
   *   记进残留表，进程退出清理时一并 SIGKILL；写端全部松手（close 到来）即
   *   摘除。记录只在组的成员还活着时存在，所以按 pgid 发信号不会误伤 pid 回
   *   绕后拿到同一个号的外人（残留的极小概率：写端持有者已脱离进程组、组内
   *   其余成员之后死光——只能知情接受）。**不**在落定当时就杀：`cmd &` 留下
   *   的可能正是用户要的东西（比如顺带拉起的 GUI 程序），它只在 sidecar 进程
   *   退出时才随任务一起收。
   * - Windows：shell 已退出，taskkill /T 要根进程活着才能按父子关系找树，
   *   残留的子孙进程够不着（文件头「Windows」一条）。只能断开这一端的读端，
   *   别让管道读端一直挂着。
   */
  private drainGraceExpired(entry: LiveTask): void {
    entry.drainTimer = null;
    if (entry.finalized) return;
    const { record, child } = entry;
    // 已经读进流、还没派发的字节先落盘，再断输出这条线
    this.flushBuffered(entry);
    this.finalize(entry);
    const pid = child.pid;
    if (pid === undefined) return;
    if (this.ops.platform === "win32") {
      child.stdout?.destroy();
      child.stderr?.destroy();
      return;
    }
    // 信号 0 只探测不发送：组已经空了，说明握着管道的进程早已脱离进程组，
    // 没有可收的东西，也就不必留记录
    try {
      this.ops.kill(-pid, 0);
    } catch {
      return;
    }
    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue;
      // 数据监听换成空转：继续排空管道——写端既不会因管道满而卡住，也不会
      // 因读端关闭而 EPIPE
      stream.removeAllListeners("data");
      stream.on("data", () => {});
      // 残留进程不阻止本进程空闲退出（退出钩子里的 killAllSync 会收它们）。
      // 管道在运行时是 net.Socket，有 unref；类型上只声明成 Readable
      (stream as { unref?: () => void }).unref?.();
    }
    this.lingering.set(record.taskId, { taskId: record.taskId, pid });
    child.once("close", () => this.lingering.delete(record.taskId));
  }

  /** 把流里已读到、尚未派发的字节落盘（断开输出这条线之前，末尾不丢）。 */
  private flushBuffered(entry: LiveTask): void {
    for (const stream of [entry.child.stdout, entry.child.stderr]) {
      if (!stream) continue;
      try {
        for (let chunk = stream.read(); chunk !== null; chunk = stream.read()) {
          this.appendOutput(entry, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
        }
      } catch {
        // 读不出就算了
      }
    }
  }

  private clearKillTimer(entry: LiveTask): void {
    if (entry.killTimer) {
      clearTimeout(entry.killTimer);
      entry.killTimer = null;
    }
  }

  private clearDrainTimer(entry: LiveTask): void {
    if (entry.drainTimer) {
      clearTimeout(entry.drainTimer);
      entry.drainTimer = null;
    }
  }

  private outputSizeOf(record: BackgroundTask): number {
    // 记账的 bytes 就是文件大小（写盘路径唯一），直接用，免一次 stat
    return record.bytes;
  }

  private readSliceAsText(path: string, offset: number, length: number): string {
    let fd: number | null = null;
    try {
      fd = openSync(path, "r");
      const buffer = Buffer.alloc(length);
      const read = readSync(fd, buffer, 0, length, offset);
      // 有损解码：非法序列与被切断的多字节字符换成替换符，工具文本永远是
      // 合法字符串；字节游标按字节推进，不因解码受影响
      return buffer.subarray(0, read).toString("utf8");
    } catch {
      return "";
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // 已经关了
        }
      }
    }
  }

  private waitOnce(taskId: string, maxMs: number): Promise<void> {
    return new Promise((resolve) => {
      const set = this.waiters.get(taskId) ?? new Set<() => void>();
      this.waiters.set(taskId, set);
      let done = false;
      const waiter = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        set.delete(waiter);
        resolve();
      };
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        set.delete(waiter);
        resolve();
      }, Math.max(0, maxMs));
      timer.unref?.();
      set.add(waiter);
    });
  }

  private wake(taskId: string): void {
    const set = this.waiters.get(taskId);
    if (!set) return;
    this.waiters.delete(taskId);
    for (const waiter of set) waiter();
  }

  private waitTerminalOnce(taskId: string, maxMs: number): Promise<void> {
    return new Promise((resolve) => {
      const set = this.terminalWaiters.get(taskId) ?? new Set<() => void>();
      this.terminalWaiters.set(taskId, set);
      let done = false;
      const waiter = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        set.delete(waiter);
        resolve();
      };
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        set.delete(waiter);
        resolve();
      }, Math.max(0, maxMs));
      timer.unref?.();
      set.add(waiter);
    });
  }

  private wakeTerminal(taskId: string): void {
    const set = this.terminalWaiters.get(taskId);
    if (!set) return;
    this.terminalWaiters.delete(taskId);
    for (const waiter of set) waiter();
  }

  /** 起跑/结束事件：条目进会话（页面刷新任务清单），结束另发完成通知。 */
  private emitEvent(kind: "started" | "exited", record: BackgroundTask): void {
    const snapshot = { ...record };
    const event: PendingEvent = {
      kind,
      customType: "zu.task",
      data: { v: 1, phase: kind, task: snapshot },
      ...(kind === "exited" ? { completionText: completionTextOf(snapshot) } : {}),
    };
    const delivery = this.delivery;
    if (!delivery) {
      this.pendingEvents.push(event);
      if (this.pendingEvents.length > MAX_PENDING_EVENTS) this.pendingEvents.shift();
      return;
    }
    try {
      delivery.appendEntry(event.customType, event.data);
      if (event.completionText) delivery.completion(event.completionText, snapshot);
    } catch (error) {
      // 会话正在重建等窗口期：攒给下次绑定，不丢账
      this.options.log(`background task event delivery failed: ${String(error)}`);
      this.pendingEvents.push(event);
      if (this.pendingEvents.length > MAX_PENDING_EVENTS) this.pendingEvents.shift();
    }
  }

  /** 索引落盘：temp + rename（读一半的文件不会成为事实）；顺带做保留清理。 */
  private persist(): void {
    const dir = sessionTasksDir(this.options.stateDir, this.options.sessionId);
    try {
      mkdirSync(dir, { recursive: true });
      const all = [...this.records.values()]
        .filter((task) => !this.unannounced.has(task.taskId))
        .sort((a, b) => b.startedAt - a.startedAt || numericOf(b.taskId) - numericOf(a.taskId));
      // 保留最近 N 条（在跑的任务绝不进清理候选——它必然是最新的一批，但
      // 不赌排序细节）；更早的连同日志一起清。
      const keep = new Set(all.slice(0, this.retention).map((task) => task.taskId));
      for (const task of all) {
        if (keep.has(task.taskId)) continue;
        if (this.live.has(task.taskId)) continue;
        this.records.delete(task.taskId);
        this.modelCursors.delete(task.taskId);
        try {
          unlinkSync(task.outputFile);
        } catch {
          // 本来就没有
        }
      }
      const index = join(dir, "tasks.json");
      const temp = `${index}.tmp`;
      writeFileSync(
        temp,
        JSON.stringify(
          { v: 1, tasks: all.filter((task) => keep.has(task.taskId)) } satisfies BgIndexFile,
          null,
          2,
        ),
      );
      renameSync(temp, index);
    } catch (error) {
      this.options.log(`background task index write failed: ${String(error)}`);
    }
  }
}

/** 完成通知的文本（页面把它当通知行渲染）：「后台任务 bg-3 已结束：exit 0 · cmd」。 */
export function completionTextOf(task: BackgroundTask): string {
  const ended =
    task.status === "exited" ? `exit ${task.exitCode}` : task.status === "killed" ? "已停止" : "已结束";
  const command = task.command.length > 80 ? `${task.command.slice(0, 80)}…` : task.command;
  return `后台任务 ${task.taskId} 已结束：${ended} · ${command}`;
}

// ── 扩展工厂：三个模型工具 ───────────────────────────────────────────

/** 扩展装载时由工厂填写的投递口（与 SubagentNoteSink 同款）。 */
export interface BackgroundTaskNoteSink {
  appendEntry: ((customType: string, data?: unknown) => void) | null;
  sendMessage:
    | ((message: Record<string, unknown>, options: { triggerTurn: boolean }) => boolean)
    | null;
}

function textResult(text: string, details: unknown = {}, isError = false) {
  return { content: [{ type: "text" as const, text }], details, ...(isError ? { isError: true } : {}) };
}

/** 任务状态的一个人话行（工具文本的公共骨架）。 */
function taskStatusLine(task: BackgroundTask): string {
  if (task.status === "running") return `${task.taskId} · running`;
  if (task.status === "killed") return `${task.taskId} · killed`;
  return `${task.taskId} · exited (code ${task.exitCode})`;
}

/**
 * 三个工具，只注册在主会话上（子代理经 excludeTools 排除，见 runtime）。
 * 工厂每次装载（attach 与 loadout 重建）都执行：重新绑定投递口与会话 cwd，
 * 管理器实例本身跨重建是同一个（`managerFor` 注册表）。
 */
export function backgroundTasksExtension(
  manager: BackgroundTaskManager,
  sink: BackgroundTaskNoteSink,
  cwd: string,
) {
  return (pi: ExtensionAPI): void => {
    // 条目经 pi.appendEntry 写才有原生 entry_appended；完成通知走 sendMessage
    //（不唤醒，triggerTurn:false）。
    sink.appendEntry = (customType, data) => pi.appendEntry(customType, data);
    sink.sendMessage = (message, options) => {
      try {
        pi.sendMessage(message as Parameters<ExtensionAPI["sendMessage"]>[0], { triggerTurn: options.triggerTurn });
        return true;
      } catch {
        return false;
      }
    };
    manager.bindDelivery(cwd, {
      appendEntry: (customType, data) => sink.appendEntry?.(customType, data),
      completion: (text, task) => {
        sink.sendMessage?.(
          {
            customType: "zu.task.completion",
            display: true,
            content: [{ type: "text", text }],
            details: { task },
          },
          { triggerTurn: false },
        );
      },
    });

    pi.registerTool({
      name: "background_bash",
      label: "Run in background",
      description:
        "Start a shell command in the background in the session directory and return immediately with a task id (bg-1, bg-2, …). Its output is appended to a per-task file while it runs; read new output with task_output and stop it with task_stop. Use this for long-running commands whose completion you do not need before continuing: dev servers, watchers, long builds, batch jobs. A completion notice tells you when it exits, but it does not wake an idle session: read the task with task_output (bounded wait) when you need the result soon. At most eight background tasks run per session. The command runs in its own process tree, so task_stop stops the whole tree, children included. Run the long-running command directly, without `&`, `nohup` or `disown`: the task is already in the background, and a task ends when its shell exits.",
      promptSnippet: "run a shell command in the background and continue without waiting",
      promptGuidelines: [
        "Use background_bash for long-running commands (dev servers, watchers, long builds) whose output you do not need right away; the session stays free while the command runs.",
        "Do not use background_bash for commands whose result you need before continuing — use the regular bash tool so you see the full output and exit code directly.",
        "After starting a background task, read its output with task_output instead of guessing whether it is ready.",
        "Write the command as you would in the foreground of a terminal — no trailing `&`, no nohup. A background_bash task is already in the background; it ends when its shell exits, and output from children the shell leaves behind is no longer captured.",
      ],
      parameters: Type.Object({
        command: Type.String({ description: "Shell command to run in the background" }),
      }),
      async execute(_toolCallId: string, params: Record<string, unknown>) {
        try {
          if (typeof params.command !== "string" || params.command.trim().length === 0) {
            return textResult("command is required", {}, true);
          }
          const record = manager.start(params.command);
          // 起跑观察窗口：立即就退的命令（拼写错误 exit 127 等）把退出码与
          // 已有输出一并带回，省一次轮询。窗口取管理器的注入值。
          await new Promise((resolve) => setTimeout(resolve, manager.earlyExitWindowMs));
          const current = manager.task(record.taskId) ?? record;
          if (current.status !== "running") {
            const read = await manager.readModelOutput(current.taskId);
            const output = read?.text ?? "";
            return textResult(
              [
                taskStatusLine(current),
                `command: ${current.command}`,
                `output file: ${current.outputFile}`,
                output ? `output:\n${output}` : "output: (none)",
              ].join("\n"),
              { task: current },
            );
          }
          return textResult(
            [
              taskStatusLine(current),
              `command: ${current.command}`,
              `output file: ${current.outputFile}`,
              "The command keeps running while you continue. Read new output with task_output; stop it with task_stop.",
            ].join("\n"),
            { task: current },
          );
        } catch (error) {
          return textResult(error instanceof Error ? error.message : String(error), {}, true);
        }
      },
    });

    pi.registerTool({
      name: "task_output",
      label: "Read background task output",
      description:
        `Read the new output of a background task (background_bash) since your last read — a per-task cursor is kept for you, so repeated reads continue where the last one stopped. wait: seconds to block for new output or task exit before returning (max ${MAX_WAIT_SECONDS}, default 0 = return immediately). maxBytes: cap for one read (default 16 KiB, max 64 KiB); anything beyond is left for the next read. Returns the task status; once the task has ended you also get its exit code. Unknown taskId is an error.`,
      promptSnippet: "read new output of a background task",
      promptGuidelines: [
        "Use task_output to check on a background task's progress; pass wait (a few seconds) to pause for output instead of busy-polling.",
        `task_output's wait blocks up to ${MAX_WAIT_SECONDS} seconds for new output or task exit; background_bash completion notices do not wake an idle session, so pass a bounded wait when you need the result soon or check back on your next turn.`,
        "A task_output read with no new output means the command produced nothing since your last read — not that it finished; check the returned status.",
      ],
      parameters: Type.Object({
        taskId: Type.String({ description: "Task id from background_bash (e.g. bg-1)" }),
        wait: Type.Optional(
          Type.Number({ description: `Seconds to wait for new output or task exit (max ${MAX_WAIT_SECONDS}; default 0)` }),
        ),
        maxBytes: Type.Optional(
          Type.Number({ description: "Max bytes returned in this read (default 16384, max 65536)" }),
        ),
      }),
      async execute(_toolCallId: string, params: Record<string, unknown>) {
        try {
          const taskId = typeof params.taskId === "string" ? params.taskId : "";
          if (!isWellFormedTaskId(taskId)) return textResult("taskId is required (e.g. bg-1)", {}, true);
          const waitSeconds = typeof params.wait === "number" && Number.isFinite(params.wait) ? params.wait : 0;
          const maxBytes = typeof params.maxBytes === "number" && Number.isFinite(params.maxBytes) ? params.maxBytes : undefined;
          const read = await manager.readModelOutput(taskId, { waitSeconds, ...(maxBytes !== undefined ? { maxBytes } : {}) });
          if (!read) return textResult(`unknown task: ${taskId}`, { taskId }, true);
          const lines = [taskStatusLine(read.task), `output file: ${read.task.outputFile}`];
          if (read.task.droppedBytes > 0) {
            lines.push(
              `note: ${read.task.droppedBytes} bytes of output were dropped (exceeded the ${Math.floor(DEFAULT_MAX_OUTPUT_BYTES / (1024 * 1024))} MiB per-task cap)`,
            );
          }
          lines.push(read.text ? `new output:\n${read.text}` : "new output: (none since your last read)");
          if (read.chunkTruncated) lines.push("(more output remains; call task_output again)");
          return textResult(lines.join("\n"), { task: read.task });
        } catch (error) {
          return textResult(error instanceof Error ? error.message : String(error), {}, true);
        }
      },
    });

    pi.registerTool({
      name: "task_stop",
      label: "Stop background task",
      description:
        "Stop a background task (background_bash): terminate its whole process tree — children the command spawned included — asking it to end first (SIGTERM) and forcing it (SIGKILL) after a 1-second grace; on Windows the tree is ended immediately. Stopping an already-ended task just reports its final state and sends nothing; unknown taskId is an error.",
      promptSnippet: "stop a background task",
      promptGuidelines: [
        "Use task_stop to stop a background task you no longer need (for example a dev server you are done with); it kills the entire process tree.",
      ],
      parameters: Type.Object({
        taskId: Type.String({ description: "Task id from background_bash (e.g. bg-1)" }),
      }),
      async execute(_toolCallId: string, params: Record<string, unknown>) {
        try {
          const taskId = typeof params.taskId === "string" ? params.taskId : "";
          if (!isWellFormedTaskId(taskId)) return textResult("taskId is required (e.g. bg-1)", {}, true);
          const record = manager.stop(taskId);
          if (!record) return textResult(`unknown task: ${taskId}`, { taskId }, true);
          const state = manager.task(taskId) ?? record;
          // stop 只对当时还在跑的任务发信号（返回的快照 status 为 running）。
          // 措辞看这份快照而不是事后重读的状态：刚被这一下停掉的任务，重读
          // 已经是终态，但信号确实发过。
          const signalSent = record.status === "running";
          const tail = signalSent ? "stop signal sent" : "already ended; nothing to stop";
          return textResult(`${taskStatusLine(state)} — ${tail}`, { task: state });
        } catch (error) {
          return textResult(error instanceof Error ? error.message : String(error), {}, true);
        }
      },
    });
  };
}

// ── 进程级注册表：管理器按会话 id 建键，跨 runtime 休眠/重建复用 ─────────

const registry = new Map<string, BackgroundTaskManager>();
let exitHookInstalled = false;

function registryKey(stateDir: string, sessionId: string): string {
  return `${stateDir}\u0000${sessionId}`;
}

/**
 * 取（或建）一个会话的管理器：同进程内同 key 恒同一个实例——runtime 休眠
 * 重附着、loadout 定稿重建都从这里拿同一个，任务与游标不丢。首次调用装上
 * `process.on("exit")` 的同步兜底（SIGKILL 全组 + 终态写索引）。
 */
export function backgroundTaskManagerFor(
  sessionId: string,
  stateDir: string,
  log: (message: string) => void,
  options: Partial<BackgroundTaskManagerOptions> = {},
): BackgroundTaskManager {
  const key = registryKey(stateDir, sessionId);
  const existing = registry.get(key);
  if (existing) return existing;
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.on("exit", () => {
      for (const manager of registry.values()) {
        try {
          manager.killAllSync();
        } catch {
          // 尽力而为：退出处理器里没有任何异步机会
        }
      }
    });
  }
  const manager = new BackgroundTaskManager({ sessionId, stateDir, log, ...options });
  registry.set(key, manager);
  return manager;
}

/**
 * 进程退出路径的体面终止（mux.disposeAll 调）：全部会话的全部任务
 * TERM → 宽限 → KILL，终态同步写索引。各管理器并行收尾。
 */
export function disposeAllBackgroundTasks(graceMs?: number): Promise<void> {
  const jobs: Promise<void>[] = [];
  for (const manager of registry.values()) {
    jobs.push(
      manager.killAll(graceMs).catch(() => {
        // 收尾失败不挡进程退出；exit 钩子还有一次硬杀兜底
      }),
    );
  }
  return Promise.all(jobs).then(() => {});
}

/** 测试收尾：硬杀注册表里的全部任务并清空（不留孤儿进程拖住 bun test）。 */
export function clearBackgroundTasksForTests(): void {
  for (const manager of registry.values()) {
    try {
      manager.killAllSync();
    } catch {
      // 尽力而为
    }
  }
  registry.clear();
}
