/**
 * 每会话的上下文组成追踪器：持最近一次真实请求的快照 + 修订号 + 作废语义。
 *
 * 两态（设计文档 §2.3）：
 * - `request`：`context_with_system` 喂进来的上次真实请求快照（含 system 段
 *   与工具声明），服务商 usage 到达后补 provider 对照数；
 * - `draft-preview`：快照被作废（compact/换模型/MCP 变化）或所查模型与快照
 *   不同时，用会话当前状态（systemPrompt 解析 sections + getAllTools +
 *   messages）估算。预演只读，不发请求、不跑 hooks、不落库。
 *
 * revision 从 0 单调递增；同一事件轮内的多次变更用 queueMicrotask 合并加一，
 * 消费方按修订号丢弃旧结果。
 */

import { calculateContextTokens, type AgentSession, type ToolInfo } from "@earendil-works/pi-coding-agent";
import type { ContextCompositionData } from "@steer/pi-contracts";
import { cacheStats, validAssistantUsage, type ContextUsage } from "./cache";
import { classify, type ContextMessage } from "./classify";
import { measureContextUsage, unknownContextUsage } from "./measure";

export interface ContextModelSelection {
  providerId: string;
  modelId: string;
}

/** 快照里的模型标识与窗口（窗口未知 null） */
export interface ContextModelInfo extends ContextModelSelection {
  contextWindow: number | null;
}

/** 一次真实请求的快照（context_with_system 时刻） */
interface RequestSnapshot {
  messages: readonly ContextMessage[];
  tools: readonly ToolInfo[];
  sections: Record<string, string | null>;
  model: ContextModelInfo;
  usage: ContextUsage | null;
  measuredAt: number;
}

/** 无会话/未就绪时的应答（existing-only：enabled:false，其余空值） */
export function disabledContextComposition(now: number = Date.now()): ContextCompositionData {
  return {
    enabled: false,
    revision: 0,
    phase: "draft-preview",
    measuredAt: now,
    tokenMethod: "estimated",
    model: { providerId: "", modelId: "", contextWindow: null },
    estimatedTokens: 0,
    providerInputTokens: null,
    providerContextTokens: null,
    freeTokens: null,
    categories: [],
    coarse: [],
    cache: { hitRate: null, read: 0, write: 0, input: 0 },
    contextUsage: unknownContextUsage(),
  };
}

/** system 消息 content 的文本（字符串或文本块拼接） */
function systemContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as Array<{ type?: string; text?: string }>)
    .filter((block) => block.type === "text" && block.text)
    .map((block) => block.text)
    .join("\n");
}

/**
 * 回放转录里的 system 消息得到当前命名节：首条声明（forced prompt 无节时
 * content 即基文，记为 preamble），其后按名补丁（null = 移除）。
 */
export function replaySections(messages: readonly ContextMessage[]): Record<string, string | null> {
  const sections: Record<string, string | null> = {};
  let sawLeading = false;
  for (const message of messages) {
    if (message.role !== "system") continue;
    if (!sawLeading) {
      sawLeading = true;
      const base = systemContentText(message.content);
      if (base && !message.sections) sections.preamble = base;
    }
    for (const [name, value] of Object.entries(message.sections ?? {})) {
      sections[name] = value;
    }
  }
  return sections;
}

/**
 * 从渲染后的 systemPrompt 文本解析命名节（draft-preview 用）。
 *
 * pi 的渲染规则（system-prompt.ts 契约）：preamble 是无标签基文在最前，其余
 * 每节包成独行 `<name>` … `</name>`，节间空行分隔。据此逐行扫描：开标签行
 * 到首个同名闭标签行（含标签本身，与转录 sections 的值同形）归该节；其余
 * 前导文本归 preamble。节内容自带同名闭合行的极端情形会截断——启发式估算
 * 可接受，不引入完整 XML 解析。
 */
export function parseSections(prompt: string): Record<string, string | null> {
  const sections: Record<string, string | null> = {};
  if (!prompt) return sections;
  const lines = prompt.split("\n");
  const preamble: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const open = /^<([A-Za-z_][A-Za-z0-9_-]*)>$/.exec(lines[i] ?? "");
    if (open) {
      const name = open[1]!;
      const closing = `</${name}>`;
      let close = -1;
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j] === closing) {
          close = j;
          break;
        }
      }
      if (close > i) {
        sections[name] = lines.slice(i, close + 1).join("\n");
        i = close + 1;
        while (i < lines.length && lines[i] === "") i++;
        continue;
      }
    }
    preamble.push(lines[i]!);
    i++;
  }
  const base = preamble.join("\n").replace(/\n+$/, "");
  if (base) sections.preamble = base;
  return sections;
}

export class ContextCompositionTracker {
  private request: RequestSnapshot | null = null;
  private revision = 0;
  private bumpScheduled = false;
  private readonly now: () => number;

  constructor(options?: { now?: () => number }) {
    this.now = options?.now ?? (() => Date.now());
  }

  /** 同轮合并的修订号加一：一个事件轮内多次变更只加一次 */
  private scheduleBump(): void {
    if (this.bumpScheduled) return;
    this.bumpScheduled = true;
    queueMicrotask(() => {
      this.bumpScheduled = false;
      this.revision += 1;
    });
  }

  /**
   * 记录一次真实请求（context_with_system 喂）。usage 此时尚未产生，由
   * recordUsage 在该请求的 assistant message_end 时补上。
   */
  captureRequest(
    messages: readonly ContextMessage[],
    tools: readonly ToolInfo[],
    model: ContextModelInfo | null,
  ): void {
    this.request = {
      messages: [...messages],
      tools: [...tools],
      sections: replaySections(messages),
      model: model ?? { providerId: "", modelId: "", contextWindow: null },
      usage: null,
      measuredAt: this.now(),
    };
    this.scheduleBump();
  }

  /** assistant message_end：给在途快照补服务商 usage（有效判定照 SDK） */
  recordUsage(message: ContextMessage): void {
    if (!this.request) return;
    const usage = validAssistantUsage(message);
    if (!usage) return;
    this.request.usage = usage;
    this.scheduleBump();
  }

  /** compact / 换模型 / MCP 变化 / loadout 变化：作废快照，转预演 */
  invalidate(): void {
    this.request = null;
    this.scheduleBump();
  }

  /** 当前修订号（同轮变更合并后单调递增） */
  get currentRevision(): number {
    return this.revision;
  }

  /**
   * 取组成分解。快照有效且所查模型（省略 = 会话当前模型）与快照一致 →
   * request；否则用会话当前状态构 draft-preview。只读，无副作用。
   */
  get(session: AgentSession, modelSelection?: ContextModelSelection): ContextCompositionData {
    const currentModel = session.model;
    const target: ContextModelSelection | undefined =
      modelSelection ?? (currentModel ? { providerId: currentModel.provider, modelId: currentModel.id } : undefined);
    const snapshot = this.request;
    const useRequest =
      snapshot !== null &&
      target !== undefined &&
      snapshot.model.providerId === target.providerId &&
      snapshot.model.modelId === target.modelId;

    if (useRequest && snapshot) {
      const result = classify({
        sections: snapshot.sections,
        tools: snapshot.tools,
        messages: snapshot.messages,
      });
      const usage = snapshot.usage;
      return this.compose({
        phase: "request",
        measuredAt: snapshot.measuredAt,
        model: snapshot.model,
        result,
        // prompt 侧总输入（pi 的 input 不含 cache）；上下文占用与读数行同式
        providerInputTokens: usage ? usage.input + usage.cacheRead + usage.cacheWrite : null,
        providerContextTokens: usage ? calculateContextTokens(usage) : null,
        session,
      });
    }

    // draft-preview：会话当前状态，只读估算
    const result = classify({
      sections: parseSections(session.systemPrompt),
      tools: session.getAllTools(),
      messages: session.messages,
    });
    const matchesCurrent =
      target !== undefined &&
      currentModel !== undefined &&
      target.providerId === currentModel.provider &&
      target.modelId === currentModel.id;
    const model: ContextModelInfo = {
      providerId: target?.providerId ?? "",
      modelId: target?.modelId ?? "",
      // 所查模型不是当前模型时窗口未知（不查目录，预演无副作用）
      contextWindow: matchesCurrent && currentModel ? currentModel.contextWindow : null,
    };
    return this.compose({
      phase: "draft-preview",
      measuredAt: this.now(),
      model,
      result,
      providerInputTokens: null,
      providerContextTokens: null,
      session,
    });
  }

  private compose(parts: {
    phase: "request" | "draft-preview";
    measuredAt: number;
    model: ContextModelInfo;
    result: ReturnType<typeof classify>;
    providerInputTokens: number | null;
    providerContextTokens: number | null;
    session: AgentSession;
  }): ContextCompositionData {
    const { result, model } = parts;
    return {
      enabled: true,
      revision: this.revision,
      phase: parts.phase,
      measuredAt: parts.measuredAt,
      tokenMethod: "estimated",
      model,
      estimatedTokens: result.estimatedTokens,
      providerInputTokens: parts.providerInputTokens,
      providerContextTokens: parts.providerContextTokens,
      freeTokens: model.contextWindow !== null ? Math.max(0, model.contextWindow - result.estimatedTokens) : null,
      categories: result.categories,
      coarse: result.coarse,
      cache: cacheStats(parts.session.sessionManager.getEntries()),
      // 头条测量：会话当前态，与 phase（分解快照来源）解耦。读面不齐
      // （测试假 session）落诚实未知态，不拿分解估算冒充测量。
      contextUsage: measureContextUsage(parts.session) ?? unknownContextUsage(model.contextWindow ?? 0),
    };
  }
}