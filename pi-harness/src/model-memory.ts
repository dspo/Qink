/**
 * 首条消息前的模型/档位选择记忆（issue_9）。
 *
 * Pi 的契约：首条 user/assistant 消息之前会话不落盘，setModel /
 * setThinkingLevel 这类 setup 条目只活在内存。于是「还没发消息」的会话
 * 在切容器或跨重启后重附着时，findPiSessionFile 落空 → 按同一 id 新建 →
 * 选择回落默认。本模块把这两项选择按会话 id 记在状态根的 sidecar 里：
 * attach 对无文件会话回放；会话文件出现（首条消息落盘，SDK 持久化接管）
 * 或会话删除时回收。不改 Pi「首条消息前不落盘」的契约——不提前建会话
 * 文件，也不污染 sessions 目录语义。
 *
 * 只收模型与档位：会话名等其它首条消息前内存态不夹带。
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

/** ThinkingLevel 经公开方法签名取（根入口不导出该类型，与 runtime.ts 的 AnyModel 同款） */
export type RememberedThinkingLevel = Parameters<AgentSession["setThinkingLevel"]>[0];

/**
 * SDK 的 ThinkingLevel 字面量全集——手抄镜像，源头是 pi-ai models.js 的
 * EXTENDED_THINKING_LEVELS（pi-agent-core types.d.ts 的 ThinkingLevel 同源）。
 * 读侧校验用，坏值直接丢。
 *
 * **SDK bump 时须同步核对这份镜像**（与 version.ts 的版本 pin、official.ts
 * 的内置登记同一套升级纪律）：上游增删档位而这里不动，新档位会被当坏值
 * 静默丢弃。无自动门禁，升级 SDK 时人工对照源头全集。
 */
const THINKING_LEVELS: ReadonlySet<string> = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** 会话 id 作为文件名的安全门槛（与 todos/core.ts 同一套约定） */
const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

/** sidecar 记住的选择：两项都可选，各记各的（用户可能只改了其中一项） */
export interface ModelMemory {
  model?: { provider: string; modelId: string };
  thinkingLevel?: RememberedThinkingLevel;
}

/**
 * `<状态根>/model-memory`。状态根由调用方传 settings.ts 的 `zuStateDir()`
 * ——与 todos/subagents 共用同一个派生，应用注入 `STEER_STATE_DIR` 时
 * sidecar 落在那个隔离目录里。
 */
export function modelMemoryRoot(stateDir: string): string {
  return join(stateDir, "model-memory");
}

/** `<root>/<sessionId>.json`；会话 id 不是路径段时抛错。 */
export function modelMemoryPath(sessionId: string, stateDir: string): string {
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error(`invalid session id for a model memory path: ${JSON.stringify(sessionId)}`);
  }
  return join(modelMemoryRoot(stateDir), `${sessionId}.json`);
}

/** 读侧宽容：文件缺失、写了一半或字段坏了都当「没有记忆」，绝不挡会话启动。 */
export function readModelMemory(sessionId: string, stateDir: string): ModelMemory | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(modelMemoryPath(sessionId, stateDir), "utf8"));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const record = parsed as Record<string, unknown>;
  const memory: ModelMemory = {};
  const model = record.model as Record<string, unknown> | undefined;
  if (
    typeof model === "object" &&
    model !== null &&
    typeof model.provider === "string" &&
    model.provider.length > 0 &&
    typeof model.modelId === "string" &&
    model.modelId.length > 0
  ) {
    memory.model = { provider: model.provider, modelId: model.modelId };
  }
  if (typeof record.thinkingLevel === "string" && THINKING_LEVELS.has(record.thinkingLevel)) {
    memory.thinkingLevel = record.thinkingLevel as RememberedThinkingLevel;
  }
  return memory.model || memory.thinkingLevel ? memory : undefined;
}

/** 落一份记忆：temp + rename，读一半的文件不会成为事实（与 subagents 索引同款）。 */
export function writeModelMemory(sessionId: string, stateDir: string, memory: ModelMemory): void {
  const path = modelMemoryPath(sessionId, stateDir);
  mkdirSync(modelMemoryRoot(stateDir), { recursive: true });
  const temp = `${path}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ v: 1, ...memory }, null, 2)}\n`, "utf8");
  renameSync(temp, path);
}

/**
 * 回收记忆：会话文件出现（SDK 持久化接管）或会话删除时调用。幂等——
 * 文件不在就当已回收。
 */
export function clearModelMemory(sessionId: string, stateDir: string): void {
  rmSync(modelMemoryPath(sessionId, stateDir), { force: true });
}
