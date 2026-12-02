// 持久化任务图（M16-d，业务层；architecture.md §15.9 / §19.2 M16 stretch）。
//
// 边界：引擎只给 JSONL 原语（engine:jsonl append/read）+ 时钟（engine:runtime now）；
// 任务图格式、状态机、调度策略全部在本模块（持久化业务在 JS）。任务以 append-only
// 事件流承载，每个事件形如 {type, id, ...fields, timestamp}：
//   task_create / task_dep / task_running / task_done / task_failed /
//   task_waiting / task_sleeping / task_signal / task_wake
// 重建 = 按文件序折叠，同 id 的事件依次生效（latest event wins）。
//
// 状态机（TaskStatus）：
//   pending   等待依赖全部 done、且被滚动池调度
//   running   在滚动池中执行
//   waiting   外部信号门控（signal/wake 后回 pending；依赖仍需 done 才能运行）
//   sleeping  wakeAt 定时门控（到期由 readyTasks 提升为 pending；wake/signal 可提前唤醒）
//   done      成功终态（result 可选）
//   failed    失败终态（error）；失败任务的依赖者永不就绪
//
// 滚动池与 scheduler.ts 同构：每完成一个任务重新求就绪集合，池位有空即按创建序补位；
// run 只跑「当前已就绪」的任务——未来 wakeAt 的 sleeper 与未 signal 的 waiter 留给下一次
// run（调用方推进时钟/信号后再次 run），不让 run 悬挂等待远期时间点。
//
// 一致性：appendEvent 先 JSON 序列化 → append 落盘 → 再把同一行 JSON.parse 后折叠进内存，
// 保证内存态与「重启后重建」逐字段一致（undefined / 非 JSON 值不产生内存/磁盘分叉）。
// 依赖必须已存在（brief 允许前向引用，但内部生成 id 使前向引用不可表达，故选择严格校验；
// 依赖环在 depend 时检测并拒绝）。
import { append, read } from "engine:jsonl";
import { now } from "engine:runtime";

/** 任务状态（终态：done / failed）。 */
export type TaskStatus = "pending" | "running" | "waiting" | "sleeping" | "done" | "failed";

/** 单个任务的物化文档（由事件流折叠得到的当前快照）。 */
export interface TaskDoc {
  id: string;
  title: string;
  status: TaskStatus;
  /** 依赖任务 id（按声明序；全部 done 才就绪）。 */
  deps: string[];
  /** 创建时携带的任意业务载荷（JSON 值域）。 */
  payload?: unknown;
  /** markDone 的成功结果（JSON 值域）。 */
  result?: unknown;
  /** markFailed 的错误文本。 */
  error?: string;
  /** sleeping 的唤醒时间（epoch 毫秒）。 */
  wakeAt?: number;
  /** 任务创建事件时间（ISO8601）。 */
  createdAt: string;
  /** 最近一次有效状态变更事件时间（ISO8601）。 */
  updatedAt: string;
}

/** append-only 事件（JSONL 的一行；未知字段/未知 type 重建时忽略）。 */
export interface TaskEvent {
  type: string;
  id: string;
  /** ISO8601；手工构造的旧事件缺失时按既有状态容错。 */
  timestamp?: string;
  title?: string;
  deps?: string[];
  dep?: string;
  payload?: unknown;
  result?: unknown;
  error?: string;
  wakeAt?: number;
}

/** addTask 输入。 */
export interface AddTaskInput {
  title: string;
  /** 依赖任务 id；必须已存在（按声明序去重）。 */
  deps?: readonly string[];
  payload?: unknown;
  /** 直接以 sleeping 状态创建（epoch 毫秒）。 */
  wakeAt?: number;
}

/** run 选项。 */
export interface DurableRunOptions {
  /** 滚动池并发上限（缺省 DEFAULT_MAX_PARALLEL）。 */
  maxParallel?: number;
  /** 时钟（epoch 毫秒；测试可注入，缺省 engine:runtime now）。 */
  clock?: () => number;
}

/** 默认并发上限（滚动池容量，与 scheduler 一致）。 */
export const DEFAULT_MAX_PARALLEL = 8;

const EPOCH_ISO = new Date(0).toISOString();
const ID_HEX = "0123456789abcdef";

// 8 位 hex 任务 id（与 session.genId 同形；仅需图内唯一，非安全用途）。
function genTaskId(): string {
  let id = "";
  for (let i = 0; i < 8; i++) id += ID_HEX[Math.floor(Math.random() * 16)];
  return id;
}

function isoNow(): string {
  return new Date().toISOString();
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

// 字符串数组归一：丢弃非字符串/空串/自身依赖，按首次出现序去重。
function dependencyIds(value: unknown, selfId: string): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || item === "" || item === selfId || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

// JSON 值深拷贝（与持久化语义一致：undefined 原样，非对象原样，对象经 JSON round-trip）。
function cloneValue<T>(value: T): T {
  if (value === undefined || value === null || typeof value !== "object") return value;
  const text = JSON.stringify(value);
  if (text === undefined) return value;
  return JSON.parse(text) as T;
}

// 对外快照（含可选字段的固定键序；调用方无法借此改内部状态）。
function cloneTask(task: TaskDoc): TaskDoc {
  const out: TaskDoc = {
    id: task.id,
    title: task.title,
    status: task.status,
    deps: [...task.deps],
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
  if (task.payload !== undefined) out.payload = cloneValue(task.payload);
  if (task.result !== undefined) out.result = cloneValue(task.result);
  if (task.error !== undefined) out.error = task.error;
  if (task.wakeAt !== undefined) out.wakeAt = task.wakeAt;
  return out;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    const text = JSON.stringify(error);
    return text === undefined ? String(error) : text;
  } catch {
    return String(error);
  }
}

/**
 * 纯折叠：事件数组（文件序）→ Map<id, TaskDoc>。
 * 未知 type / 缺 id / 状态事件引用不存在的任务一律忽略（坏行不拖垮整图）。
 * 不修改入参、不触 IO，供重建与单测直接使用。
 */
export function reconstructTasks(events: readonly TaskEvent[]): Map<string, TaskDoc> {
  const tasks = new Map<string, TaskDoc>();
  for (const event of events) applyTaskEvent(tasks, event);
  return tasks;
}

// 单事件折叠（reconstructTasks 与 DurableTaskGraph.appendEvent 共用的唯一状态迁移实现）。
function applyTaskEvent(tasks: Map<string, TaskDoc>, event: TaskEvent): void {
  if (typeof event !== "object" || event === null) return;
  if (typeof event.id !== "string" || event.id === "") return;
  if (typeof event.type !== "string") return;
  const timestamp = typeof event.timestamp === "string" ? event.timestamp : undefined;
  const existing = tasks.get(event.id);

  switch (event.type) {
    case "task_create": {
      if (typeof event.title !== "string") return;
      const wakeAt = finiteNumber(event.wakeAt);
      const task: TaskDoc = {
        id: event.id,
        title: event.title,
        status: wakeAt !== undefined ? "sleeping" : "pending",
        deps: dependencyIds(event.deps, event.id),
        createdAt: timestamp ?? existing?.createdAt ?? EPOCH_ISO,
        updatedAt: timestamp ?? existing?.updatedAt ?? EPOCH_ISO,
      };
      if (event.payload !== undefined) task.payload = cloneValue(event.payload);
      if (wakeAt !== undefined) task.wakeAt = wakeAt;
      tasks.set(event.id, task); // 同 id 重复 create：最新 create 重置该任务
      return;
    }
    case "task_dep": {
      if (existing === undefined) return;
      if (typeof event.dep !== "string" || event.dep === "" || event.dep === event.id) return;
      if (existing.deps.includes(event.dep)) return;
      existing.deps.push(event.dep);
      existing.updatedAt = timestamp ?? existing.updatedAt;
      return;
    }
    case "task_running": {
      if (existing === undefined) return;
      existing.status = "running";
      delete existing.error;
      delete existing.wakeAt;
      existing.updatedAt = timestamp ?? existing.updatedAt;
      return;
    }
    case "task_done": {
      if (existing === undefined) return;
      existing.status = "done";
      if (event.result !== undefined) existing.result = cloneValue(event.result);
      else delete existing.result;
      delete existing.error;
      delete existing.wakeAt;
      existing.updatedAt = timestamp ?? existing.updatedAt;
      return;
    }
    case "task_failed": {
      if (existing === undefined) return;
      existing.status = "failed";
      existing.error = typeof event.error === "string" ? event.error : String(event.error ?? "");
      delete existing.result;
      delete existing.wakeAt;
      existing.updatedAt = timestamp ?? existing.updatedAt;
      return;
    }
    case "task_waiting": {
      if (existing === undefined) return;
      existing.status = "waiting";
      delete existing.wakeAt;
      existing.updatedAt = timestamp ?? existing.updatedAt;
      return;
    }
    case "task_sleeping": {
      if (existing === undefined) return;
      const wakeAt = finiteNumber(event.wakeAt);
      if (wakeAt === undefined) return;
      existing.status = "sleeping";
      existing.wakeAt = wakeAt;
      existing.updatedAt = timestamp ?? existing.updatedAt;
      return;
    }
    case "task_signal":
    case "task_wake": {
      if (existing === undefined) return;
      if (existing.status !== "waiting" && existing.status !== "sleeping") return;
      existing.status = "pending";
      delete existing.wakeAt;
      existing.updatedAt = timestamp ?? existing.updatedAt;
      return;
    }
    default:
      return; // 未知事件类型：前向兼容，忽略
  }
}

// 逐行解析（坏行跳过；缺文件 → []）。事件只要求 type + id，其余字段按类型容错。
function readTaskEvents(path: string): TaskEvent[] {
  const events: TaskEvent[] = [];
  for (const line of read(path)) {
    if (!line) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    const record = value as Record<string, unknown>;
    if (typeof record.type !== "string" || typeof record.id !== "string" || record.id === "") {
      continue;
    }
    events.push(record as unknown as TaskEvent);
  }
  return events;
}

/**
 * 持久化任务图（每个 path 一个实例；append-only JSONL，构造时重建）。
 *
 * 典型用法：
 *   const graph = new DurableTaskGraph("/path/tasks.jsonl");
 *   const a = graph.addTask({ title: "fetch" });
 *   graph.addTask({ title: "summarize", deps: [a] });
 *   await graph.run(async (task) => { ... return result; });
 * 进程重启后 new DurableTaskGraph(同一 path) 即恢复全部任务/状态/依赖，可继续 run。
 */
export class DurableTaskGraph {
  private readonly path: string;
  private readonly tasks: Map<string, TaskDoc>;

  /** 载入/重建：缺文件 → 空图；坏行跳过。构造不写盘（父目录须已存在，engine:jsonl append 语义）。 */
  constructor(path: string) {
    if (typeof path !== "string" || path === "") {
      throw new Error("DurableTaskGraph: path must be a non-empty string");
    }
    this.path = path;
    this.tasks = reconstructTasks(readTaskEvents(path));
  }

  /**
   * 追加 task_create 并返回新 id。title 必须非空；deps 必须已存在且不含自身/重复
   * （重复静默去重）。带 wakeAt → 直接 sleeping，否则 pending。
   */
  addTask(input: AddTaskInput): string {
    if (typeof input !== "object" || input === null) {
      throw new Error("addTask: input object required");
    }
    if (typeof input.title !== "string" || input.title.trim() === "") {
      throw new Error("addTask: title must be a non-empty string");
    }
    let id = genTaskId();
    while (this.tasks.has(id)) id = genTaskId();

    const deps: string[] = [];
    for (const dep of input.deps ?? []) {
      if (typeof dep !== "string" || dep === "") {
        throw new Error("addTask: dependency id must be a non-empty string");
      }
      if (dep === id) throw new Error("addTask: task cannot depend on itself");
      if (deps.includes(dep)) continue;
      if (!this.tasks.has(dep)) throw new Error("addTask: unknown dependency: " + dep);
      deps.push(dep);
    }
    const wakeAt = input.wakeAt;
    if (wakeAt !== undefined && !Number.isFinite(wakeAt)) {
      throw new Error("addTask: wakeAt must be a finite number");
    }

    const event: TaskEvent = { type: "task_create", id, title: input.title, timestamp: isoNow() };
    if (deps.length > 0) event.deps = deps;
    if (input.payload !== undefined) event.payload = input.payload;
    if (wakeAt !== undefined) event.wakeAt = wakeAt;
    this.appendEvent(event);
    return id;
  }

  /** 追加依赖边 taskId → depId；depId 必须已存在，重复依赖 no-op，环（含自依赖）拒绝。 */
  depend(taskId: string, depId: string): void {
    const task = this.requireTask(taskId);
    if (typeof depId !== "string" || depId === "") {
      throw new Error("depend: dependency id must be a non-empty string");
    }
    if (taskId === depId) throw new Error("depend: task cannot depend on itself: " + taskId);
    if (!this.tasks.has(depId)) throw new Error("depend: unknown dependency: " + depId);
    if (task.deps.includes(depId)) return;
    this.assertNoCycle(taskId, depId);
    this.appendEvent({ type: "task_dep", id: taskId, dep: depId, timestamp: isoNow() });
  }

  /** pending/waiting/sleeping/failed → running（done 不可重开；running 幂等）。 */
  markRunning(taskId: string): void {
    const task = this.requireTask(taskId);
    if (task.status === "running") return;
    if (task.status === "done") throw new Error("markRunning: task already done: " + taskId);
    this.appendEvent({ type: "task_running", id: taskId, timestamp: isoNow() });
  }

  /** → done（result 可选；幂等）。 */
  markDone(taskId: string, result?: unknown): void {
    const task = this.requireTask(taskId);
    if (task.status === "done") return;
    const event: TaskEvent = { type: "task_done", id: taskId, timestamp: isoNow() };
    if (result !== undefined) event.result = result;
    this.appendEvent(event);
  }

  /** → failed（error 文本；幂等；done 任务不可改写为 failed）。 */
  markFailed(taskId: string, error: string): void {
    const task = this.requireTask(taskId);
    if (task.status === "done") throw new Error("markFailed: task already done: " + taskId);
    if (task.status === "failed") return;
    this.appendEvent({ type: "task_failed", id: taskId, error: String(error), timestamp: isoNow() });
  }

  /** → waiting（外部信号门控；signal/wake 唤醒；终态拒绝）。 */
  wait(taskId: string): void {
    const task = this.requireTask(taskId);
    if (task.status === "done" || task.status === "failed") {
      throw new Error("wait: task is terminal: " + taskId);
    }
    if (task.status === "waiting") return;
    this.appendEvent({ type: "task_waiting", id: taskId, timestamp: isoNow() });
  }

  /** → sleeping（wakeAt 到期由 readyTasks 提升为 pending；终态拒绝）。 */
  sleep(taskId: string, wakeAt: number): void {
    const task = this.requireTask(taskId);
    if (!Number.isFinite(wakeAt)) throw new Error("sleep: wakeAt must be a finite number");
    if (task.status === "done" || task.status === "failed") {
      throw new Error("sleep: task is terminal: " + taskId);
    }
    if (task.status === "sleeping" && task.wakeAt === wakeAt) return;
    this.appendEvent({ type: "task_sleeping", id: taskId, wakeAt, timestamp: isoNow() });
  }

  /** 外部信号：waiting/sleeping → pending（终态 no-op；其他状态记录事件但不改状态）。 */
  signal(taskId: string): void {
    this.emitWake(taskId, "task_signal");
  }

  /** 提前唤醒 sleeping（语义同 signal；适用于时钟驱动的 sleeper）。 */
  wake(taskId: string): void {
    this.emitWake(taskId, "task_wake");
  }

  /** 任务快照（缺 id → undefined）。 */
  getTask(taskId: string): TaskDoc | undefined {
    const task = this.tasks.get(taskId);
    return task === undefined ? undefined : cloneTask(task);
  }

  /** 全部任务快照（按创建序）。 */
  allTasks(): TaskDoc[] {
    return [...this.tasks.values()].map(cloneTask);
  }

  /**
   * 就绪任务（按创建序）：pending 且依赖全部 done。
   * 副作用：把 wakeAt <= nowMs 的 sleeping 任务提升为 pending（持久化 task_wake 事件）。
   * nowMs 缺省取 engine:runtime now（测试可显式传入以确定性推进时钟）。
   */
  readyTasks(nowMs?: number): TaskDoc[] {
    const at = nowMs === undefined ? now() : nowMs;
    if (typeof at !== "number" || !Number.isFinite(at)) {
      throw new Error("readyTasks: now must be a finite number");
    }
    this.promoteDueSleepers(at);
    const ready: TaskDoc[] = [];
    for (const task of this.tasks.values()) {
      if (task.status !== "pending") continue;
      if (!this.dependenciesDone(task)) continue;
      ready.push(cloneTask(task));
    }
    return ready;
  }

  /**
   * 执行就绪任务直到无进展（有界滚动池）：
   * markRunning → await runner(task) → markDone(result) / markFailed(error)。
   * 每完成一个任务重新求就绪集合，依赖解除的任务立即补位；runner 异常收敛为 failed
   * （不冒泡，其余独立任务继续）。run 在无 in-flight 且无就绪任务时返回——未 signal 的
   * waiting、未到期的 sleeping、依赖失败/未完成的任务留待后续 run。
   * 仅持久化 IO 等框架级异常会向上抛出（已失败的在途任务先自然收敛）。
   */
  async run(
    runner: (task: TaskDoc) => Promise<unknown> | unknown,
    opts: DurableRunOptions = {},
  ): Promise<void> {
    if (typeof runner !== "function") throw new Error("run: runner function required");
    const raw = opts.maxParallel;
    const maxParallel =
      raw === undefined || !Number.isFinite(raw) || raw < 1
        ? DEFAULT_MAX_PARALLEL
        : Math.floor(raw);
    const clock = opts.clock ?? now;
    const inFlight = new Set<Promise<void>>();
    const failures: unknown[] = [];

    const launch = (task: TaskDoc): void => {
      this.markRunning(task.id);
      const current = this.getTask(task.id) ?? task;
      const work = (async (): Promise<void> => {
        try {
          const result = await runner(current);
          this.markDone(task.id, result);
        } catch (error) {
          this.markFailed(task.id, errorText(error));
        }
      })();
      const tracked = work
        .catch((error: unknown) => {
          failures.push(error); // 框架级（如落盘）异常：停止补位，等在途收敛后上抛
        })
        .finally(() => {
          inFlight.delete(tracked);
        });
      inFlight.add(tracked);
    };

    for (;;) {
      if (failures.length === 0) {
        const ready = this.readyTasks(clock());
        while (failures.length === 0 && inFlight.size < maxParallel && ready.length > 0) {
          const next = ready.shift();
          if (next === undefined) break;
          try {
            launch(next);
          } catch (error) {
            failures.push(error); // markRunning 落盘失败：停止补位，等在途收敛后上抛
            break;
          }
        }
      }
      if (inFlight.size === 0) break;
      await Promise.race(inFlight);
    }
    if (failures.length > 0) throw failures[0];
  }

  // ---- 内部 ----

  private requireTask(taskId: string): TaskDoc {
    const task = this.tasks.get(taskId);
    if (task === undefined) throw new Error("durable: unknown task: " + taskId);
    return task;
  }

  private dependenciesDone(task: TaskDoc): boolean {
    for (const dep of task.deps) {
      const other = this.tasks.get(dep);
      if (other === undefined || other.status !== "done") return false;
    }
    return true;
  }

  // 依赖边 taskId → depId 若成环（depId 可沿 deps 回到 taskId）则拒绝。
  private assertNoCycle(taskId: string, depId: string): void {
    const stack = [depId];
    const seen = new Set<string>();
    while (stack.length > 0) {
      const current = stack.pop() as string;
      if (current === taskId) {
        throw new Error("durable: dependency cycle: " + taskId + " -> " + depId);
      }
      if (seen.has(current)) continue;
      seen.add(current);
      const task = this.tasks.get(current);
      if (task !== undefined) {
        for (const next of task.deps) stack.push(next);
      }
    }
  }

  private promoteDueSleepers(at: number): void {
    for (const task of [...this.tasks.values()]) {
      if (task.status !== "sleeping") continue;
      if (task.wakeAt === undefined || task.wakeAt > at) continue;
      this.appendEvent({ type: "task_wake", id: task.id, timestamp: isoNow() });
    }
  }

  // 唯一写路径：先落盘，再以「盘上同一行」折叠内存 → 内存/重建恒等。
  private appendEvent(event: TaskEvent): void {
    const line = JSON.stringify(event);
    append(this.path, line);
    applyTaskEvent(this.tasks, JSON.parse(line) as TaskEvent);
  }

  private emitWake(taskId: string, type: "task_signal" | "task_wake"): void {
    const task = this.requireTask(taskId);
    if (task.status === "done" || task.status === "failed") return;
    this.appendEvent({ type, id: taskId, timestamp: isoNow() });
  }
}
