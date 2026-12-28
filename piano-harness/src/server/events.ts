/**
 * 服务端 → 宿主的推送汇（tests 直接捕获，stdio 适配层订阅后写帧）。
 *
 * 每条消息 = `地址 + 负载`：负载是单行 JSON（协议 §3 的 event 形状），
 * 地址是频道地址或 /process。emit 是同步入队、同步派发；订阅方不应阻塞
 * （stdio 适配层只把行交给 LineWriter 的 FIFO，写序即 emit 序）。
 */

/** 一条待写出的协议行：地址（频道或 /process）+ 单行 JSON 负载。 */
export interface SinkMessage {
  readonly address: string;
  readonly payload: string;
}

export interface EventSink {
  /** 推一条 event：对象在此处 JSON.stringify（单行）。 */
  emit(address: string, event: object): void;
  /** 推一条已序列化的负载（复用器内部用，避免二次序列化）。 */
  emitLine(address: string, payload: string): void;
  /** 订阅；返回退订函数（幂等）。 */
  subscribe(listener: (message: SinkMessage) => void): () => void;
}

export function createEventSink(): EventSink {
  const listeners = new Set<(message: SinkMessage) => void>();
  const emitLine = (address: string, payload: string): void => {
    const message: SinkMessage = { address, payload };
    for (const listener of [...listeners]) listener(message);
  };
  return {
    emit(address: string, event: object): void {
      emitLine(address, JSON.stringify(event));
    },
    emitLine,
    subscribe(listener: (message: SinkMessage) => void): () => void {
      listeners.add(listener);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        listeners.delete(listener);
      };
    },
  };
}

/** 局部汇：把某个源的消息过滤转发到主汇（测试捕获单个频道时用）。 */
export function forwarded(sink: EventSink, address: string): SinkMessage[] {
  const captured: SinkMessage[] = [];
  sink.subscribe((message) => {
    if (message.address === address) captured.push(message);
  });
  return captured;
}
