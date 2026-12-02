/**
 * RPC helper：把桥的 request/response 信号对（void + id 对账）包成 Promise。
 * 自增 id、pending 表匹配应答、超时兜底——宿主契约见 CodespaceBridge.h：
 * void request(id, method, paramsJson) + response(id, resultJson) 信号。
 */
import type { CodespaceBridge, FsMethod } from "./types";

export interface RpcOptions {
  /** 单次请求的超时（毫秒）；到期 reject 并从 pending 表摘除 */
  timeoutMs?: number;
}

export interface Rpc {
  /** 发一次 fs 请求；resolve 解析后的结果对象（ok:true/false 由调用方分流） */
  request(method: FsMethod, params: Record<string, unknown>): Promise<unknown>;
  /** 退订信号、reject 所有在途请求（组件卸载/桥更换时调） */
  dispose(): void;
}

interface Pending {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_TIMEOUT_MS = 15_000;

export function createRpc(bridge: CodespaceBridge, options: RpcOptions = {}): Rpc {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let nextId = 1;
  let disposed = false;
  const pending = new Map<number, Pending>();

  // 先订阅再放行请求：应答不可能早于订阅
  const off = bridge.onResponse((id, resultJson) => {
    const entry = pending.get(id);
    if (!entry) return; // 未知 id（已超时/重复应答）：忽略
    pending.delete(id);
    clearTimeout(entry.timer);
    let parsed: unknown;
    try {
      parsed = JSON.parse(resultJson);
    } catch {
      entry.reject(new Error(`response ${id} 不是合法 JSON`));
      return;
    }
    entry.resolve(parsed);
  });

  return {
    request(method, params) {
      if (disposed) return Promise.reject(new Error("RPC 已销毁"));
      const id = nextId;
      nextId += 1;
      return new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`请求超时（${method} #${id}，${timeoutMs}ms）`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        bridge.request(id, method, JSON.stringify(params));
      });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      off();
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error("RPC 已销毁，请求中止"));
      }
      pending.clear();
    },
  };
}
