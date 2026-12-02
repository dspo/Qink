// 示例 Agent 业务（第一方，ESM）。演示 harness 上的异步编排：
// 模拟 LLM 流式响应 + 工具调用循环，emit pi 风格的 AgentEvent（architecture.md 附录 C）。
// MVP 无 engine:net/llm，用 sleep 模拟 token 延迟；P1 接入真实流式后此层逻辑不变。
import { sleep, emit, traceId, exit } from "engine:runtime";
import { set } from "engine:state";

// 模拟历史的消息形状（tool 角色携带 tool_call_id，非 pi 持久化格式）
interface DemoHistoryMsg {
  role: "user" | "tool";
  content: string;
  tool_call_id?: string;
}

interface DemoToolCall {
  type: "tool_call";
  id: string;
  name: string;
  args: { city: string };
}

interface DemoToolResult {
  city: string;
  tempC: number;
  condition: string;
}

// 模拟 LLM 流（历史驱动）：尚无工具结果 → 发起工具调用；已有工具结果 → 最终答复（无工具调用）。
async function* mockLLMStream(history: DemoHistoryMsg[]): AsyncGenerator<DemoToolCall> {
  const last = history[history.length - 1];
  const reply = last && last.role === "tool"
    ? "It's 21°C and sunny in Paris."
    : "Let me check the weather.";
  emit("message_start", { role: "assistant" });
  for (const ch of reply) {
    await sleep(1);
    emit("message_update", { delta: ch });
  }
  emit("message_end", { role: "assistant" });
  if (!last || last.role !== "tool") {
    yield { type: "tool_call", id: "call_1", name: "get_weather", args: { city: "Paris" } };
  }
}

async function executeTool(call: DemoToolCall): Promise<DemoToolResult> {
  emit("tool_execution_start", { toolCallId: call.id, toolName: call.name, args: call.args });
  await sleep(3);
  const result: DemoToolResult = { city: call.args.city, tempC: 21, condition: "sunny" };
  emit("tool_execution_end", { toolCallId: call.id, toolName: call.name, result, isError: false });
  return result;
}

async function agentLoop(userInput: string): Promise<void> {
  emit("agent_start", { traceId: traceId() });
  const history: DemoHistoryMsg[] = [{ role: "user", content: userInput }];

  for (let turn = 1; turn <= 4; turn++) {
    emit("turn_start", { turn });
    const toolCalls: DemoToolCall[] = [];
    for await (const chunk of mockLLMStream(history)) {
      if (chunk.type === "tool_call") toolCalls.push(chunk);
    }
    // 数据驱动停止：无工具调用即结束（对齐 pi agent-loop 的停止判定）
    if (toolCalls.length === 0) {
      emit("turn_end", { turn });
      break;
    }
    for (const call of toolCalls) {
      const result = await executeTool(call);
      history.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
    }
    emit("turn_end", { turn });
  }

  set("demo", "lastHistory", JSON.stringify(history));
  emit("agent_end", { messages: history.length });
}

await agentLoop("What's the weather in Paris?");
exit(0);
