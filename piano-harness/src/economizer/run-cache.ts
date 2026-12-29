/**
 * run 级增量 fold 缓存：把 committed entries 按 toolCallId 配对成已完成调用，增量喂给
 * TurnAccumulator，避免每个 afterTool 重读整个 run 并 O(N²) 折叠。
 *
 * 只有「assistant toolCall + 已提交的 tool-result」都齐的调用才 emit：并行工具轮次里
 * 尚未完成的 sibling 不会被计入；进程重启后缓存丢失，下一次 sync 会从 run.first 重建。
 */

import type { EntryRecord, JsonObject } from "@earendil-works/pi-durable";
import { TurnAccumulator, type SpiralState } from "./loopguard";
import { toolCallsOfEntry, toolResultOfEntry, type ToolInvocation } from "./transcript";

type PendingCall = {
  readonly name: string;
  readonly arguments: JsonObject;
  readonly timestamp: number;
};

type TrackedResult = {
  readonly content: string;
  readonly details?: unknown;
  readonly isError: boolean;
  readonly timestamp: number;
  readonly name: string;
};

export class RunInvocationTracker {
  readonly accumulator = new TurnAccumulator();
  lastEntryId = 0;
  private readonly pending = new Map<string, PendingCall>();
  private readonly results = new Map<string, TrackedResult>();
  private readonly order: string[] = [];
  private readonly emitted = new Set<string>();
  private nextIndex = 0;

  constructor(readonly runKey: number) {}

  ingest(entries: readonly EntryRecord[]): void {
    for (const entry of entries) {
      if (entry.id > this.lastEntryId) this.lastEntryId = entry.id;
      for (const call of toolCallsOfEntry(entry)) {
        const id = call.id !== "" ? call.id : `call-${this.order.length}`;
        if (!this.pending.has(id)) {
          this.pending.set(id, {
            name: call.name,
            arguments: call.arguments as unknown as JsonObject,
            timestamp: call.timestamp,
          });
          this.order.push(id);
        }
      }
      const result = toolResultOfEntry(entry);
      if (result !== undefined) {
        this.results.set(result.toolCallId, {
          content: result.content,
          ...(result.details !== undefined ? { details: result.details } : {}),
          isError: result.isError,
          timestamp: result.timestamp,
          name: result.toolName,
        });
      }
      this.flush();
    }
  }

  private flush(): void {
    while (this.nextIndex < this.order.length) {
      const id = this.order[this.nextIndex]!;
      if (this.emitted.has(id)) {
        this.nextIndex += 1;
        continue;
      }
      const call = this.pending.get(id);
      const result = this.results.get(id);
      if (call === undefined || result === undefined) break; // 等更早的调用落定，保持 call 顺序
      const invocation: ToolInvocation = {
        callId: id,
        name: call.name,
        arguments: call.arguments,
        resultText: result.content,
        ...(result.details !== undefined ? { resultDetails: result.details } : {}),
        isError: result.isError,
        timestamp: call.timestamp,
        resultTimestamp: result.timestamp,
      };
      this.accumulator.addCompleted(invocation);
      this.emitted.add(id);
      this.nextIndex += 1;
    }
  }

  viewWith(current?: ToolInvocation): { whole: SpiralState; segment: SpiralState; markers: number } {
    return this.accumulator.viewWith(current);
  }
}
