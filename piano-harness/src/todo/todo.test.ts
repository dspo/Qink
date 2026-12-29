/**
 * todo 文档与工具的组装测试：faux 模型（无网络、临时目录）驱动一轮
 * todo_write → todo_read，验证清单落盘且 id 分配稳定（未给 id 按 content
 * 复用、给 id 沿用）、分叉的新会话得空白清单、同一 stateRoot 重开后
 * snapshot 仍在、坏参数（缺 content）是校验错误而非抛出。
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxProviderHandle, FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId, EntryRecord } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, test } from "bun:test";
import { openPianoHarness } from "../harness";
import { PianoTodoDoc, todoItemsOf } from "./doc";

const context = BACKGROUND_CONTEXT;
const dirs: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

/**
 * 注入 faux provider 的模型目录（每个用例独立）。句柄与 models 一起返回：
 * setResponses 只影响同一个注册实例，后续轮次续设 responses 必须持住句柄。
 */
function fauxModels(responses: FauxResponseStep[] = []): { models: ReturnType<typeof createModels>; faux: FauxProviderHandle } {
  const faux = fauxProvider();
  faux.setResponses(responses);
  const models = createModels();
  models.setProvider(faux.provider);
  return { models, faux };
}

type Harness = Awaited<ReturnType<typeof openPianoHarness>>;

/** 会话里最近一条某工具的 tool-result（desc 扫描）；只认 toolResult 消息。 */
async function latestToolResult(
  harness: Harness,
  conversationId: ConversationId,
  toolName: string,
): Promise<{ isError: boolean; text: string } | undefined> {
  return harness.harness.commit(async (tx) => {
    const page = await tx.scanEntries({ conversationId, order: "descending" }, 60, undefined);
    for (const entry of page.items) {
      const result = toolResultOf(entry);
      if (result !== undefined && result.toolName === toolName) {
        return { isError: result.isError, text: result.text };
      }
    }
    return undefined;
  }, context);
}

/** 从 EntryRecord 里认 toolResult 消息（防御性读取，结构不对返回 undefined）。 */
function toolResultOf(entry: EntryRecord): { toolName: string; isError: boolean; text: string } | undefined {
  if (entry.kind !== "pi.tool-result") return undefined;
  const message: unknown = entry.model?.[0];
  if (typeof message !== "object" || message === null) return undefined;
  const record = message as Record<string, unknown>;
  if (record.role !== "toolResult" || typeof record.toolName !== "string") return undefined;
  const blocks = Array.isArray(record.content) ? record.content : [];
  const text = blocks
    .map((block) => {
      const candidate: unknown = block;
      if (typeof candidate !== "object" || candidate === null) return "";
      const item = candidate as Record<string, unknown>;
      return item.type === "text" && typeof item.text === "string" ? item.text : "";
    })
    .join("");
  return { toolName: record.toolName, isError: record.isError === true, text };
}

describe("todo 扩展", () => {
  test("write→read 落盘：id 稳定、分叉空白、重开 snapshot 仍在", async () => {
    const stateRoot = await tempDir("piano-todo-state-");
    const agentDir = await tempDir("piano-todo-agent-");
    const { models, faux } = fauxModels([
      // 第一轮：建清单（三项，第一项不给 status → pending）
      fauxAssistantMessage([
        fauxToolCall("todo_write", {
          items: [
            { content: "读 build/p2p3-plan.md" },
            { content: "实现 PianoTodoDoc", status: "in_progress", priority: "high" },
            { content: "跑测试" },
          ],
        }),
      ], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("todo_read", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage("第一轮完成"),
    ]);
    const harness = await openPianoHarness({ stateRoot, agentDir, storage: "jsonl", models, userSkillsDir: "", mcp: false });
    const root = await harness.harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
    const settled = await (await root.submit({ type: "input", content: "开始干活" }, context)).wait(context);
    expect(settled.status).toBe("done");

    // 文档落盘：值形状与 id 分配
    const saved = await harness.harness.snapshot(PianoTodoDoc, root.id, context);
    expect(saved?.items).toHaveLength(3);
    const first = saved?.items[0]!;
    const second = saved?.items[1]!;
    expect(first.id).not.toBe("");
    expect(first.status).toBe("pending");
    expect(second.status).toBe("in_progress");
    expect(second.priority).toBe("high");
    expect(first.id).not.toBe(second.id);

    // todo_read 回显文本清单（带序号与状态统计）
    const readResult = await latestToolResult(harness, root.id, "todo_read");
    expect(readResult).toBeDefined();
    expect(readResult?.isError).toBe(false);
    expect(readResult?.text).toContain("- [ ] 1. 读 build/p2p3-plan.md");
    expect(readResult?.text).toContain("- [~] 2. 实现 PianoTodoDoc");
    expect(readResult?.text).toContain("- [ ] 3. 跑测试");
    expect(readResult?.text).toContain("0/3 completed, 1 in progress, 2 pending");

    // todo_write 回显结构化输出（structuredOutput：回写后的清单）
    const writeResult = await latestToolResult(harness, root.id, "todo_write");
    expect(writeResult).toBeDefined();
    expect(writeResult?.isError).toBe(false);

    // 分叉：fork initial ⇒ 子会话读得空白清单（文档缺席即 initial，不物化空副本）
    const at = await harness.harness.commit(async (tx) => await tx.latestEntryId(root.id), context);
    expect(at).toBeDefined();
    const child = await root.fork(at!, { ownership: { kind: "ownerless" } }, context);
    expect(todoItemsOf(await harness.harness.snapshot(PianoTodoDoc, child.id, context))).toEqual([]);

    // 子会话首写从空白起：只有本轮一项，父会话清单不泄漏进来
    faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall("todo_write", { items: [{ content: "子会话的事" }] }),
      ], { stopReason: "toolUse" }),
      fauxAssistantMessage("子会话完成"),
    ]);
    const childSettled = await (await child.submit({ type: "input", content: "子会话干活" }, context)).wait(context);
    expect(childSettled.status).toBe("done");
    const childSaved = await harness.harness.snapshot(PianoTodoDoc, child.id, context);
    expect(childSaved?.items).toHaveLength(1);
    expect(childSaved?.items[0]?.content).toBe("子会话的事");

    // 第二轮：未给 id 的同 content 项复用 id；给 id 的沿用；其余项被整单替换掉
    faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall("todo_write", {
          items: [
            { content: "读 build/p2p3-plan.md", status: "completed" },
            { id: "pinned-1", content: "新增项" },
          ],
        }),
      ], { stopReason: "toolUse" }),
      fauxAssistantMessage("第二轮完成"),
    ]);
    const settled2 = await (await root.submit({ type: "input", content: "继续" }, context)).wait(context);
    expect(settled2.status).toBe("done");
    const saved2 = await harness.harness.snapshot(PianoTodoDoc, root.id, context);
    expect(saved2?.items).toHaveLength(2);
    expect(saved2?.items[0]?.id).toBe(first.id);
    expect(saved2?.items[0]?.status).toBe("completed");
    expect(saved2?.items[1]?.id).toBe("pinned-1");

    await harness.close(context);

    // 持久化：同一 stateRoot 重开，清单原样还在
    const reopened = await openPianoHarness({ stateRoot, agentDir, storage: "jsonl", models: fauxModels().models, userSkillsDir: "", mcp: false });
    expect(await reopened.harness.conversation(root.id, context)).toBeDefined();
    const saved3 = await reopened.harness.snapshot(PianoTodoDoc, root.id, context);
    expect(saved3?.items).toEqual(saved2?.items);
    // 分叉出的子会话清单仍是它自己写入的那一项
    const childAgain = await reopened.harness.conversation(child.id, context);
    expect(childAgain).toBeDefined();
    expect((await reopened.harness.snapshot(PianoTodoDoc, child.id, context))?.items).toEqual(childSaved?.items);
    await reopened.close(context);
  });

  test("坏参数（缺 content）是校验错误而非抛出，清单不被污染", async () => {
    const stateRoot = await tempDir("piano-todo-bad-");
    const agentDir = await tempDir("piano-todo-bad-agent-");
    const { models } = fauxModels([
      fauxAssistantMessage([fauxToolCall("todo_write", { items: [{ status: "pending" }] })], { stopReason: "toolUse" }),
      fauxAssistantMessage("收到错误"),
    ]);
    const harness = await openPianoHarness({ stateRoot, agentDir, storage: "jsonl", models, userSkillsDir: "", mcp: false });
    const root = await harness.harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
    const settled = await (await root.submit({ type: "input", content: "写坏参数" }, context)).wait(context);
    expect(settled.status).toBe("done");

    // 工具结果是一条 isError 的校验错误（invalid_arguments），不是异常中断
    const result = await latestToolResult(harness, root.id, "todo_write");
    expect(result).toBeDefined();
    expect(result?.isError).toBe(true);
    expect(result?.text).toContain("Validation failed for tool \"todo_write\"");
    expect(result?.text).toContain("items.0.content: missing");

    // 清单从未写入：文档不存在（值为 undefined），而非半成品
    const saved = await harness.harness.snapshot(PianoTodoDoc, root.id, context);
    expect(saved).toBeUndefined();
    await harness.close(context);
  });
});
