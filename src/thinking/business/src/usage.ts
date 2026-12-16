// LLM 用量核算（业务层，M9-b；architecture.md §20.4）。
// 消费 engine:llm 统一 StreamEvent 的用量字段，产出 turn / session 两级
// {input, output, reasoningTokens, cacheRead, cacheWrite, cacheWrite1h} 与缓存命中率。
// 纯核算、不触引擎（指标与 AgentEvent 发射由 ./agent.ts 负责）。
//
// 语义：同一条响应内 message_start / usage 事件携带的是**累计快照**而非增量
//（message_delta.usage.output_tokens 为最终输出总量），故同字段后到覆盖、不相加；
// 跨 turn 才累加进 session 总计。
import type { StreamEvent } from "engine:llm";

/** 单 turn / session 的用量分解（tokens）。 */
export interface Usage {
  input: number;
  output: number;
  /** 推理 token（output 的子集；OpenAI wire 携带，其余 wire 缺省 0）。 */
  reasoningTokens: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
}

/** 全零用量。 */
export function zeroUsage(): Usage {
  return { input: 0, output: 0, reasoningTokens: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
}

/** 两级用量相加（session 累计）。 */
export function addUsage(a: Usage, b: Usage): Usage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    cacheWrite1h: a.cacheWrite1h + b.cacheWrite1h,
  };
}

/** 缓存命中率 = cacheRead / (cacheRead + input + cacheWrite)；分母为 0 → 0。 */
export function cacheHitRate(u: Usage): number {
  const denom = u.cacheRead + u.input + u.cacheWrite;
  return denom > 0 ? u.cacheRead / denom : 0;
}

/** 用量累加器：逐事件喂入，turn 结束取快照并累加进 session 总计。 */
export class UsageAccumulator {
  private turn: Usage = zeroUsage();
  private session: Usage = zeroUsage();

  /** 消费一个 StreamEvent（只取出现的用量字段；引擎未设置 = 该字段本事件无值）。 */
  observe(ev: StreamEvent): void {
    const t = this.turn;
    if (ev.inputTokens !== undefined) t.input = ev.inputTokens;
    if (ev.outputTokens !== undefined) t.output = ev.outputTokens;
    if (ev.reasoningTokens !== undefined) t.reasoningTokens = ev.reasoningTokens;
    if (ev.cacheReadTokens !== undefined) t.cacheRead = ev.cacheReadTokens;
    if (ev.cacheWriteTokens !== undefined) t.cacheWrite = ev.cacheWriteTokens;
    if (ev.cacheWrite1hTokens !== undefined) t.cacheWrite1h = ev.cacheWrite1hTokens;
  }

  /** 丢弃当前 turn 的未完成快照（retry 重发：失败尝试的用量不计入 turn/session 总量）。 */
  discardTurn(): void {
    this.turn = zeroUsage();
  }

  /** 结束当前 turn：返回本 turn 快照，累加进 session 总计并清零。 */
  endTurn(): Usage {
    const turn = this.turn;
    this.session = addUsage(this.session, turn);
    this.turn = zeroUsage();
    return turn;
  }

  /** session 累计（副本，防外部改写）。 */
  get total(): Usage {
    return { ...this.session };
  }
}
