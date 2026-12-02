// HookBus：harness 生命周期钩子基底（M3-a）。五种分发模式语义 clean-room 移植自
//  的  primer（Dispatch Modes / Waterfall Semantics）；模式是事件的
// 公开契约：同一事件只按一种模式注册与分发（注册方与分发方约定一致，总线不强制）。
// 本模块是纯 TS 子strate（不依赖 engine:*）：agent loop 在 JS，hook 基底随业务层交付；
// 用户扩展经 hooks.on 插入——注册皆可逆（on 返回解绑函数），scope 标签支持整组解绑
// （扩展卸载/重载语义）。harness 默认总线为单例 hooks（工具拦截契约见 ./tools.ts）。
//
// 分发模式（对齐 ）：
//   emit      — 观察扇出，注册序；无返回值；单监听器错误被包含（不炸其余监听器与分发方）。
//   waterfall — around-middleware（核心拦截原语）：监听器收 (payload, next)，调 next() 委托
//               下游（末位接 finalNext）并取其（可能已包装的）结果；不调 next() 直接返回即
//               短路（跳过下游监听器与 finalNext）。值经 next() 的返回值逐层传播。
//   parallel  — 并发观察扇出（Promise.all）；无返回值；错误被包含。
//   serial    — 注册序逐个 await；返回最后一个非 undefined 结果（undefined = 观察者不表态）。
//   bail      — 注册序跑到首个返回非 undefined 的监听器即停（first bail wins）。
// 错误面：观察模式（emit/parallel）监听器异常一律包含；裁决模式（waterfall/serial/bail）
// 监听器异常向分发方传播（由分发方决定收敛方式，如 dispatch 的 isError 收敛）。

/** waterfall 链的委托句柄（分发方入参）：finalNext 可同步返回。 */
export type Next<R> = () => R | Promise<R>;

/**
 * 监听器统一形状（一次注册，返回值语义随事件的分发模式）：
 * - waterfall：必收 (payload, next)；next() 恒返回 Promise<R>（总线保证，末位接 finalNext），
 *   调 next() 委托并取下游结果，不调 next() 直接返回即短路。
 * - emit/parallel：观察者——返回值与 next 均忽略（非 waterfall 模式调 next() 属误用，抛错）。
 * - serial：返回值参与记账（最后一个非 undefined 胜出）；undefined/void = 不表态。
 * - bail：返回非 undefined 即停；undefined/void = 继续。
 */
export type HookListener<P, R> = (payload: P, next: () => Promise<R>) => R | Promise<R> | void;

export interface HookOptions {
  /** 作用域标签：offScope 可把同标签的注册跨事件整组解绑（扩展卸载语义）。 */
  scope?: string;
  /** 前插（ prepend 语义）：必须先于既有普通注册运行的监听器用。 */
  prepend?: boolean;
}

// 注册表条目（listener 存 any 形状，类型面由 on 的泛型签名约束）。
interface HookEntry {
  listener: HookListener<any, any>;
  scope?: string;
}

// 非 waterfall 模式的 next 句柄：调用即暴露误用（emit/parallel 被 contain，serial/bail 传播）。
function notWaterfallNext(): never {
  throw new Error("next() is only valid for waterfall-mode events (around-middleware)");
}

export class HookBus {
  private reg = new Map<string, HookEntry[]>();

  // 某事件的注册快照（注册序；prepend 者在前）。分发只遍历快照：分发中解绑/注册不影响本次。
  private snapshot(event: string): HookEntry[] {
    return (this.reg.get(event) || []).slice();
  }

  /**
   * 注册监听器（可逆）：返回解绑函数（幂等；重复调用无害；解绑后可重注册）。
   * 泛型参数按事件契约的模式显式给出（如 waterfall 事件 on<P, R>，观察事件只标 P）。
   */
  on<P = unknown, R = unknown>(
    event: string,
    listener: HookListener<P, R>,
    opts?: HookOptions,
  ): () => void {
    if (typeof listener !== "function") throw new Error("HookBus.on: listener must be a function");
    const list = this.reg.get(event) || [];
    const entry: HookEntry = { listener: listener as HookListener<any, any>, scope: opts && opts.scope };
    if (opts && opts.prepend) list.unshift(entry);
    else list.push(entry);
    this.reg.set(event, list);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const cur = this.reg.get(event);
      if (!cur) return;
      const i = cur.indexOf(entry);
      if (i >= 0) cur.splice(i, 1);
    };
  }

  /** 按作用域整组解绑（跨事件），返回解绑的监听器数。 */
  offScope(scope: string): number {
    let n = 0;
    for (const [event, list] of this.reg) {
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].scope === scope) {
          list.splice(i, 1);
          n++;
        }
      }
      if (list.length === 0) this.reg.delete(event);
    }
    return n;
  }

  /**
   * emit（观察扇出）：注册序逐个 await（QuickJS 业务异步，顺序确定可断言）；无返回值。
   * 单监听器异常（throw / rejected promise）被包含，不影响其余监听器与分发方。
   * 分发方可不 await 返回的 Promise（fire-and-forget 安全：错误已包住）。
   */
  async emit<P>(event: string, payload: P): Promise<void> {
    for (const e of this.snapshot(event)) {
      try {
        await e.listener(payload, notWaterfallNext);
      } catch {
        // 包含：观察模式单监听器失败不断他人（ emit 语义 + 容错要求）。
      }
    }
  }

  /**
   * waterfall（around-middleware，核心拦截原语）：监听器按注册序串链
   * L1 → L2 → … → finalNext；调 next() 委托下游并取其结果（可包装后返回），
   * 不调 next() 直接返回即短路（下游监听器与 finalNext 都不执行）。
   * 监听器看到的 next() 恒返回 Promise<R>（finalNext 为同步函数也经 async 尾节点归一）。
   * next() 应只调用一次；监听器异常向分发方传播（Promise reject）。
   */
  async waterfall<P, R>(event: string, payload: P, finalNext: Next<R>): Promise<R> {
    // reduceRight 自尾向头串链：acc 即「下游的 next」，头节点调用即整链入口；
    // async 尾节点把 finalNext 的同步返回归一为 Promise（监听器可 await / .then 无差别）。
    const chain = this.snapshot(event).reduceRight<() => Promise<R>>(
      (acc, e) => () => Promise.resolve(e.listener(payload, acc)),
      async () => finalNext(),
    );
    return chain();
  }

  /** serial：注册序逐个 await；返回最后一个非 undefined 结果（undefined = 不表态）。 */
  async serial<P, R>(event: string, payload: P): Promise<R | undefined> {
    let last: R | undefined;
    for (const e of this.snapshot(event)) {
      const v = await e.listener(payload, notWaterfallNext);
      if (v !== undefined) last = v;
    }
    return last;
  }

  /** bail：注册序跑到首个返回非 undefined 的监听器即停（first bail wins）；无表态 → undefined。 */
  async bail<P, R>(event: string, payload: P): Promise<R | undefined> {
    for (const e of this.snapshot(event)) {
      const v = await e.listener(payload, notWaterfallNext);
      if (v !== undefined) return v;
    }
    return undefined;
  }

  /** parallel：并发观察扇出（Promise.all 真并发）；无返回值；单监听器错误被包含。 */
  async parallel<P>(event: string, payload: P): Promise<void> {
    await Promise.all(
      this.snapshot(event).map(async (e) => {
        try {
          await e.listener(payload, notWaterfallNext);
        } catch {
          // 包含：并行观察者互不影响。
        }
      }),
    );
  }
}

// harness 默认总线单例：工具拦截（tools/pre-execute / tools/post-execute / tools/result）
// 与后续 agent-loop 生命周期钩子（M3-b）共用；用户扩展经 hooks.on 插入。
export const hooks = new HookBus();
