/**
 * headless 信号处理的单测：SIGINT/SIGTERM → session.abort() 折入既有 exit
 * 语义（aborted → 1 由 runDispatch 的既有判据负责，这里验证接线本身）。
 * 信号总线用注入的假对象，不向测试进程发真信号（bun 下真信号会带走 runner）。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { installDispatchSignalHandlers, runDispatch, type AbortableSession, type SignalBus } from "./headless";

/** 假信号总线：记录注册的 handler，测试直接调用它们。 */
function fakeBus(): SignalBus & { fire(signal: "SIGINT" | "SIGTERM"): void; count(): number } {
  const handlers = new Map<string, Set<() => void>>();
  return {
    on(signal, handler): void {
      const set = handlers.get(signal) ?? new Set();
      set.add(handler);
      handlers.set(signal, set);
    },
    removeListener(signal, handler): void {
      handlers.get(signal)?.delete(handler);
    },
    fire(signal): void {
      for (const handler of handlers.get(signal) ?? []) handler();
    },
    count(): number {
      let total = 0;
      for (const set of handlers.values()) total += set.size;
      return total;
    },
  };
}

describe("installDispatchSignalHandlers", () => {
  let uninstall: (() => void) | undefined;

  afterEach(() => {
    uninstall?.();
    uninstall = undefined;
  });

  test("安装/卸载成对；getSession 为空时不动作", () => {
    let probes = 0;
    const bus = fakeBus();
    uninstall = installDispatchSignalHandlers(() => {
      probes += 1; // 借计数器验证 getSession 被调
      return undefined; // 无会话：不 abort
    }, bus);
    expect(bus.count()).toBe(2); // SIGINT + SIGTERM 各一
    bus.fire("SIGINT");
    bus.fire("SIGTERM");
    expect(probes).toBe(2);
    uninstall();
    uninstall = undefined;
    expect(bus.count()).toBe(0);
  });

  test("SIGINT/SIGTERM → abort() 调用；abort 拒绝被吞", async () => {
    let aborts = 0;
    const session: AbortableSession = {
      abort: async () => {
        aborts += 1;
        throw new Error("abort 拒绝也不许崩进程");
      },
    };
    const bus = fakeBus();
    uninstall = installDispatchSignalHandlers(() => session, bus);
    bus.fire("SIGINT");
    bus.fire("SIGTERM");
    // abort 是 fire-and-forget：让微队列跑完
    await new Promise((wake) => setTimeout(wake, 5));
    expect(aborts).toBe(2);
  });

  test("runDispatch 在会话建出时装 handler，收尾（finally）时卸载", async () => {
    // 用法错误早退路径：--subagent 未知 → handler 还没装（进程级计数不变）
    const beforeInt = process.listenerCount("SIGINT");
    expect(await runDispatch(["--subagent", "nope", "x"])).toBe(2);
    expect(process.listenerCount("SIGINT")).toBe(beforeInt);

    // 完整路径：计数点放在 prompt 里（install 之后被调）；返回后归零
    let duringPrompt = -1;
    const session = {
      sessionId: "sess-signals",
      sessionManager: { getHeader: () => null },
      state: { messages: [] },
      subscribe: () => () => {},
      prompt: () => {
        duringPrompt = process.listenerCount("SIGINT");
        return Promise.resolve();
      },
      dispose: () => {},
      abort: async () => {},
    };
    const code = await runDispatch(["prompt"], {
      readStdin: async () => "prompt",
      createServices: async () => ({}) as never,
      createSession: async () => ({ session: session as never }),
    });
    expect(code).toBe(0);
    expect(duringPrompt).toBe(beforeInt + 1);
    expect(process.listenerCount("SIGINT")).toBe(beforeInt);
  });

  test("SIGINT 在 prompt 期间到达 → abort 被调，折入 aborted → exit 1", async () => {
    let aborts = 0;
    let releasePrompt: (() => void) | undefined;
    const session = {
      sessionId: "sess-signals-abort",
      sessionManager: { getHeader: () => null },
      // prompt 期间 state 是空的；abort 落下 aborted 停因（真实会话的消息流形状）
      state: { messages: [] as Array<{ role: string; stopReason?: string }> },
      subscribe: () => () => {},
      prompt: () =>
        new Promise<void>((resolve) => {
          releasePrompt = resolve;
          // prompt 受理后从假总线发一次「Ctrl+C」（runDispatch 已把假总线装上）
          queueMicrotask(() => bus.fire("SIGINT"));
        }),
      dispose: () => {},
      abort: () => {
        aborts += 1;
        session.state.messages.push({ role: "assistant", stopReason: "aborted" });
        releasePrompt?.();
        return Promise.resolve();
      },
    };
    const bus = fakeBus();
    const code = await runDispatch(["prompt"], {
      readStdin: async () => "prompt",
      createServices: async () => ({}) as never,
      createSession: async () => ({ session: session as never }),
      signalBus: bus,
    });
    expect(aborts).toBe(1);
    expect(code).toBe(1); // 既有判据：消息流 aborted → 1
  });
});
