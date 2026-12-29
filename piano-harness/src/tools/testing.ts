/**
 * 工具单元测试用的 ToolExecutionApi 伪造器：工具只用到 api 的一小部分（env /
 * conversationId / output / retainedOutput / diagnostic / agent / models），这里给一个
 * 可编程的最小实现，输出缓冲按 durable 的语义——`output()` 追加、`retainedOutput()`
 * 读回、`diagnostic()` 收集。真实链路（Harness 调度、faux 模型）由 smoke 覆盖。
 */

import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createModels, type Models } from "@earendil-works/pi-ai/models";
import type { ToolDiagnostic, ToolExecutionApi } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";

export interface FakeToolApiOptions {
  readonly env: ExecutionEnv;
  readonly conversationId?: number;
  readonly caller?: "model" | "tools";
  readonly models?: Models;
  /** 会话模型（read 的图片上限按它取）；缺省无模型 → 默认上限。 */
  readonly model?: { provider: string; modelId: string } | undefined;
}

export interface FakeToolApi {
  readonly api: ToolExecutionApi;
  readonly diagnostics: ToolDiagnostic[];
  readonly details: unknown[];
  /** 到目前为止 api.output() 累积的文本。 */
  outputText(): string;
}

export function fakeToolApi(options: FakeToolApiOptions): FakeToolApi {
  let text = "";
  const diagnostics: ToolDiagnostic[] = [];
  const details: unknown[] = [];
  const models = options.models ?? createModels();
  const api = {
    taskId: 1,
    conversationId: options.conversationId ?? 1,
    callId: "call-1",
    caller: options.caller ?? "model",
    wake: undefined,
    checkpoint: undefined,
    env: options.env,
    models,
    now: () => Date.now(),
    outputWindow: undefined,
    output(chunk: string | Uint8Array) {
      text += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
    },
    retainedOutput: () => ({ text, truncated: false }),
    diagnostic(diagnostic: ToolDiagnostic) {
      diagnostics.push(diagnostic);
    },
    details: async (value: unknown) => {
      details.push(value);
    },
    agent: async () => ({ model: options.model }),
  } as unknown as ToolExecutionApi;
  return { api, diagnostics, details, outputText: () => text };
}

/** 单元测试统一用 BACKGROUND_CONTEXT（不可中止、无截止）。 */
export const TEST_CONTEXT: Context = BACKGROUND_CONTEXT;
