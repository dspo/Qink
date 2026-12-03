// thinking_approval_test 交互式入口 fixture（P3a，方案 §3.3 审批 control 通道）：
// 确定性审批会话，零网络零 LLM——「mock provider」扮演模型侧工具调用，真实通道
// （control_request 经 sink → UI 审批卡 → ThinkingLink.approve → PostCommand →
// onCommand 决策回流）端到端走真。
//
// 每 turn 剧本（按 user_message 文本键入）：
//   approval-allow       → write_file 发 control_request（等待审批卡）→ 决策 allow
//                          → 工具执行行完成；allow 一次性，不记忆。
//   approval-deny        → bash 发 control_request → 决策 deny → 工具行 error 分类
//                          （status failed + isError）。
//   approval-session-1   → edit_file 发 control_request → 决策 allow_session → 执行 +
//                          会话级记忆（同工具后续免问）。
//   approval-session-2   → edit_file 二次调用：无 control_request（会话记忆放行），
//                          直接执行完成——「二次免问」判据。
//   其他文本             → echo 回声（兜底通用 turn）。
//
// 事件序镜像真实业务（agent.ts tools.dispatch gate）：tool_execution_start（执行行）
// → control_request（等待态翻转同一行）→ 决策 → tool_execution_end（终态收卡）。
// JSONL 落盘 user/assistant 两行（快照回放与 echo fixture 同构）。
import { emit, exit } from "engine:runtime";
import { create_dir } from "engine:fs";
import { append } from "engine:jsonl";
import { onCommand } from "engine:host";

const cfg = globalThis.__config || {};
const sp = cfg.sessionPath;
const sid = cfg.sessionId;

let closeResolve = () => {};
const closed = new Promise((res) => {
  closeResolve = res;
});

// 待决审批 id → 决策 resolver（approve 命令回流结算；turn 串行驱动，单待决即可，
// Map 承接防御性并发）。
const pending = new Map();
// allow_session 会话级记忆（跨 turn 存活 = 会话生命周期）。
const sessionAllowed = new Set();

// 剧本表：工具名 / 待决 id（与工具行同 rowId）/ 输入摘要（审批卡展示）。
const SCENARIOS = {
  "approval-allow": {
    tool: "write_file",
    id: "call-allow",
    summary: '{"path":"notes.txt","content":"hello"}',
  },
  "approval-deny": {
    tool: "bash",
    id: "call-deny",
    summary: '{"command":"rm -rf /tmp/scratch"}',
  },
  "approval-session-1": {
    tool: "edit_file",
    id: "call-sess-1",
    summary: '{"path":"config.txt","edit":"append"}',
  },
  "approval-session-2": {
    tool: "edit_file",
    id: "call-sess-2",
    summary: '{"path":"config.txt","edit":"trim"}',
  },
};

async function turn(text) {
  const plan = SCENARIOS[text];
  emit("agent_start", { session: sid });
  append(sp, JSON.stringify({ type: "message", role: "user", text }));

  if (plan === undefined) {
    // 兜底 echo turn（通用会话面；审批剧本之外不另设语义）
    const reply = "echo:" + text;
    emit("message_start", { role: "assistant" });
    emit("message_update", { delta: reply });
    emit("message_end", { role: "assistant", text: reply });
    append(sp, JSON.stringify({ type: "message", role: "assistant", text: reply }));
    emit("agent_end", { session: sid });
    return;
  }

  const sessionHit = sessionAllowed.has(plan.tool);
  if (!sessionHit) {
    // 事件序镜像真实业务 gate（agent.ts：start 先行，gate 在 dispatch 内发
    // control_request 翻转同一行等待态；approval:"ask" 随 start 供 UI 徽标语义）。
    emit("tool_execution_start", {
      toolCallId: plan.id,
      toolName: plan.tool,
      args: {},
      approval: "ask",
    });
    emit("control_request", {
      kind: "permission",
      id: plan.id,
      tool: plan.tool,
      summary: plan.summary,
    });
    const decision = await new Promise((resolve) => {
      pending.set(plan.id, resolve);
    });
    if (decision === "deny") {
      emit("tool_execution_end", {
        toolCallId: plan.id,
        toolName: plan.tool,
        status: "failed",
        isError: true,
        output: "user denied approval for tool: " + plan.tool,
      });
    } else {
      emit("tool_execution_end", {
        toolCallId: plan.id,
        toolName: plan.tool,
        status: "completed",
        isError: false,
        output: plan.tool + " ok",
      });
      // allow 一次性不记忆；allow_session 入会话记忆（二次免问判据）
      if (decision === "allow_session") sessionAllowed.add(plan.tool);
    }
  } else {
    // 二次免问：会话记忆放行，无 control_request（不弹卡），直接执行完成。
    emit("tool_execution_start", {
      toolCallId: plan.id,
      toolName: plan.tool,
      args: {},
      approval: "ask",
    });
    emit("tool_execution_end", {
      toolCallId: plan.id,
      toolName: plan.tool,
      status: "completed",
      isError: false,
      output: plan.tool + " ok (session-allowed)",
    });
  }

  const reply = sessionHit
    ? "完成:" + plan.tool + "（本会话已放行）"
    : "决策已回流: " + plan.tool;
  emit("message_start", { role: "assistant" });
  emit("message_update", { delta: reply });
  emit("message_end", { role: "assistant", text: reply });
  append(sp, JSON.stringify({ type: "message", role: "assistant", text: reply }));
  emit("agent_end", { session: sid });
}

onCommand((json) => {
  const cmd = JSON.parse(json);
  create_dir(sp.slice(0, sp.lastIndexOf("/")));
  if (cmd.cmd === "user_message") void turn(cmd.text);
  else if (cmd.cmd === "approve") {
    const resolve = pending.get(cmd.id);
    if (resolve !== undefined) {
      pending.delete(cmd.id);
      resolve(cmd.decision);
    }
  } else if (cmd.cmd === "close") closeResolve();
});

await closed;
exit(0);
