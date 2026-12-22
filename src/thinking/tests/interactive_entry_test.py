#!/usr/bin/env python3
"""P0b-2 可重入业务入口端到端回归：mock Anthropic SSE + harness CLI（无需真实 API key）。

剧本（interactive_probe.js；cfg.interactive=1 → agent.js 顶层走交互式长活会话，
首轮 turn 由 CLI 的 cfg.input 种子；后续宿主命令经 globalThis.__postCommand 与
SessionHandle::PostCommand 同路径注入 dispatch.handleCommand）：

  idle → user_message 开新 run（turn 1：get_weather 工具批）
       → turn 1 边界 steer 命令入 steering 队列（下一次模型请求边界 drain）
  turn 2 自然停止点 → follow_up 命令入 follow-up 队列（drain 后继续 turn 3，非结束）
  turn 3（长 Bash sleep 5 执行中）→ abort 命令（RunScope.abort 快速取消、aborted 恰一次）
  收尾 → 空闲探测确认后 close 命令（入口落定 = 会话结束）

断言：steer/follow_up 均落 wire messages 尾部（绝不在 tool_calls 与 results 之间）、
abort 快速收敛（<6s；未取消会等满 sleep 5 + 链路）、请求数恰 3、落盘无 fatal、
退出码 0、run 内既有语义（前缀 append-only）不破。

追加剧本（三轮评审阻断项 7）：pre-step reject 优雅停——run 1 种子轮被拒（零请求），
run 2 空闲开新 run；wire 断言 turn_end 先于 agent_end、run 2 轮计数重置；归约断言
production 事件序列喂 TranscriptStore.reduce 后轮头结算、下一 run 不并进死头。
"""
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
from _harness_bin import HARNESS  # HARNESS_BIN env → monorepo build → 清晰报错
PROBE = os.path.join(ROOT, "business", "interactive_probe.js")
EDIT_PROBE = os.path.join(ROOT, "business", "interactive_edit_probe.js")

# 与 business/src/interactive_probe.ts 保持一致的标记常量。
IDLE_TEXT = "INTERACTIVE-TURN-ONE: weather?"
STEER_TEXT = "INTERACTIVE-STEER: mind the gap."
FOLLOWUP_TEXT = "INTERACTIVE-FOLLOWUP: one more thing."
EDIT_TEXT = "INTERACTIVE-EDIT: rerun with this."
ABORT_REASON = "INTERACTIVE-ABORT: user cancelled."
ANSWER_ONE = "INTERACTIVE-ANSWER-ONE after the tool batch."
# reject 回归（三轮评审阻断项 7）：run 1 种子轮被 pre-step reject；run 2 正常单轮文本。
REJECT_SEED = "INTERACTIVE-REJECT: seed turn."
REJECT_RUN2 = "INTERACTIVE-REJECT-RUN-TWO: proceed."
REJECT_ANSWER = "INTERACTIVE-REJECT-ANSWER: run two alive."

FAIL = 0
def check(cond, name):
    global FAIL
    print(("PASS " if cond else "FAIL ") + name)
    if not cond:
        FAIL += 1

def sse(event, data):
    return f"event: {event}\ndata: {json.dumps(data)}\n\n"

def tool_use_sse(msg_id, tool_id, name, args):
    """单个 tool_use 响应的 SSE（参数以一个 input_json_delta 完整下发）。"""
    return (
        sse("message_start", {"type": "message_start", "message": {"id": msg_id, "usage": {
            "input_tokens": 30, "output_tokens": 1,
            "cache_read_input_tokens": 100, "cache_creation_input_tokens": 0}}})
        + sse("content_block_start", {"type": "content_block_start", "index": 0,
            "content_block": {"type": "tool_use", "id": tool_id, "name": name, "input": {}}})
        + sse("content_block_delta", {"type": "content_block_delta", "index": 0,
            "delta": {"type": "input_json_delta", "partial_json": json.dumps(args)}})
        + sse("content_block_stop", {"type": "content_block_stop", "index": 0})
        + sse("message_delta", {"type": "message_delta", "delta": {"stop_reason": "tool_use"},
            "usage": {"output_tokens": 20}})
        + sse("message_stop", {"type": "message_stop"})
    )

def bash_tool_sse(msg_id, tool_id):
    return tool_use_sse(msg_id, tool_id, "Bash", {"command": "sleep 5", "timeout": 60000})

def text_sse(msg_id, text):
    return (
        sse("message_start", {"type": "message_start", "message": {"id": msg_id, "usage": {
            "input_tokens": 40, "output_tokens": 1,
            "cache_read_input_tokens": 120, "cache_creation_input_tokens": 0}}})
        + sse("content_block_start", {"type": "content_block_start", "index": 0,
            "content_block": {"type": "text", "text": ""}})
        + sse("content_block_delta", {"type": "content_block_delta", "index": 0,
            "delta": {"type": "text_delta", "text": text}})
        + sse("content_block_stop", {"type": "content_block_stop", "index": 0})
        + sse("message_delta", {"type": "message_delta", "delta": {"stop_reason": "end_turn"},
            "usage": {"output_tokens": 15}})
        + sse("message_stop", {"type": "message_stop"})
    )


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send_sse(self, payload):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for frame in payload.split("\n\n"):
            if not frame:
                continue
            self.wfile.write((frame + "\n\n").encode())
            self.wfile.flush()
            time.sleep(0.002)

    def do_POST(self):
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
            self.server.bodies.append(body)
            if getattr(self.server, "text_only", False):
                # reject 回归段：run 2 单轮文本应答（无工具批 → 轮数确定，判闲不漂移）
                self.send_sse(text_sse("msg_r", REJECT_ANSWER))
                return
            n = len(self.server.bodies)
            if n == 1:
                self.send_sse(tool_use_sse("msg_i1", "toolu_i1", "get_weather", {"city": "Paris"}))
            elif n == 2:
                self.send_sse(text_sse("msg_i2", ANSWER_ONE))
            elif n == 3:
                # turn 3：长 Bash——探针会在 TURN_START(3) 注入 abort，快速取消。
                self.send_sse(bash_tool_sse("msg_i3", "toolu_i3"))
            else:
                self.send_sse(text_sse("msg_iX", "SHOULD-NOT-BE-REQUESTED"))
        except (BrokenPipeError, ConnectionResetError):
            pass


def run(args, env, timeout=90):
    return subprocess.run([HARNESS] + args, capture_output=True, text=True, env=env,
                          timeout=timeout, cwd=ROOT)

def events(stdout):
    out = []
    for line in stdout.splitlines():
        line = line.strip()
        if line.startswith("{"):
            try:
                out.append(json.loads(line))
            except json.JSONDecodeError:
                pass
    return out

def session_records(path):
    return [json.loads(line) for line in open(path) if line.strip()]

def strip_cache_control(obj):
    if isinstance(obj, dict):
        return {k: strip_cache_control(v) for k, v in obj.items() if k != "cache_control"}
    if isinstance(obj, list):
        return [strip_cache_control(v) for v in obj]
    return obj

def blocks_of(msg):
    c = msg.get("content")
    if isinstance(c, str):
        return [{"type": "text", "text": c}]
    return c or []

def block_types(msg):
    return [b.get("type") for b in blocks_of(msg)]

def message_text(msg):
    return "".join(b.get("text", "") for b in blocks_of(msg) if b.get("type") == "text")

def message_prefix_stable(bodies):
    """相邻请求（strip cache_control 后）messages 逐段为前缀（append-only 不破）。"""
    for early, later in zip(bodies, bodies[1:]):
        me = strip_cache_control(early.get("messages") or [])
        ml = strip_cache_control(later.get("messages") or [])
        if len(me) > len(ml) or me != ml[:len(me)]:
            return False
    return True


def main():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.bodies = []
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()

    with tempfile.TemporaryDirectory() as tmp:
        env = dict(os.environ,
                   ANTHROPIC_BASE_URL=f"http://127.0.0.1:{port}",
                   ANTHROPIC_API_KEY="test-key",
                   ANTHROPIC_MODEL="claude-test",
                   HARNESS_SESSIONS=tmp,
                   HARNESS_INTERACTIVE="1")

        r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], env)
        check(r.returncode == 0, "interactive.new_exit")
        sid = json.loads(r.stdout.strip())["id"]
        path = os.path.join(tmp, sid + ".jsonl")
        server.bodies = []
        t0 = time.monotonic()
        r = run(["prompt", sid, IDLE_TEXT, "--script", PROBE, "--dir", tmp], env)
        elapsed = time.monotonic() - t0
        check(r.returncode == 0, "interactive.prompt_exit")
        check(elapsed < 6.0, "interactive.abort_cancelled_fast")  # 未取消会等满 sleep 5 + 链路

        bodies = list(server.bodies)
        # 恰 2 条请求：turn 3 在 turn_start 相位被 abort（RunScope 取消先于模型请求）——
        # 证明 abort 命令打在活动 run 上且快速收敛；P0a dispatch_e2e 另有 Bash 执行中
        # 中途取消的同构覆盖。
        check(len(bodies) == 2, "interactive.two_model_requests")
        check(message_prefix_stable(bodies), "interactive.messages_append_only_prefix")

        if len(bodies) == 2:
            # 评审 S1 回归：首条 user 消息 text 块全文里 turnInput 恰出现一次——
            # 落盘提前后 loadContext 读盘已含该消息，再 push 即双份投喂；wire 同
            # 角色块合并使条数断言盲区，故按块级全文计数设门槛。
            msgs1 = bodies[0].get("messages") or []
            first_user = next((m for m in msgs1 if m.get("role") == "user"), None)
            check(first_user is not None
                  and message_text(first_user).count(IDLE_TEXT) == 1,
                  "interactive.req1_user_input_once")
            # req2：steer 命令文本在尾消息 text 尾块（tool_result 之后，绝不在中间；
            # wire 里含 M14-b 运行时上下文 meta-user 尾注入，故不断言精确条数）。
            msgs2 = bodies[1].get("messages") or []
            # 3 条：user(+runtime-context 尾注入) / assistant tool_use / user(tool_result
            # + steer 尾块)——steer 在下一次模型请求边界 drain，落尾消息 text 尾块。
            check(len(msgs2) == 3, "interactive.req2_message_count")
            if len(msgs2) == 3:
                tail = msgs2[-1]
                tail_types = block_types(tail)
                check(tail.get("role") == "user" and tail_types[-1] == "text"
                      and blocks_of(tail)[-1].get("text") == STEER_TEXT,
                      "interactive.req2_steer_at_tail")
                last_result = max(i for i, t in enumerate(tail_types) if t == "tool_result")
                check(len(tail_types) - 1 > last_result,
                      "interactive.steer_never_between_tool_calls")
            check(message_prefix_stable([bodies[0], bodies[1]]),
                  "interactive.prefix_stable_pair")
            check(FOLLOWUP_TEXT not in json.dumps(bodies), "interactive.followup_absent_on_wire")

        # 落盘：无 fatal；aborted 事件恰一次（abort 分类沿用 01c283a 守卫）；探针回执。
        evs = events(r.stdout)
        types = [e["type"] for e in evs]
        check("fatal" not in types, "interactive.no_fatal")
        check(types.count("aborted") == 1, "interactive.aborted_exactly_once")
        probe = next((e["payload"] for e in evs if e["type"] == "interactive_probe"), None)
        check(probe is not None and probe.get("steered") is True
              and probe.get("followedUp") is True, "interactive.probe_enqueued_both")
        check(probe is not None and probe.get("aborted") is True, "interactive.probe_aborted")
        check(probe is not None and probe.get("closed") is True, "interactive.probe_closed")

        # P3-H queue 面板（契约外运维面）：dispatch 入队/drain 后推待发快照——
        # 待发时 steer/follow-up 文本可见；run 落定后末份快照空（队列随 run 消亡）。
        queue_events = [e.get("payload", {}) for e in evs if e.get("type") == "queue"]
        queued_texts = [str(item.get("text"))
                        for q in queue_events for item in (q.get("items") or [])]
        check(any(STEER_TEXT in t for t in queued_texts), "queue.steer_visible_while_pending")
        check(any(FOLLOWUP_TEXT in t for t in queued_texts), "queue.followup_visible_while_pending")
        check(len(queue_events) >= 1 and queue_events[-1].get("items") == [],
              "queue.final_snapshot_empty_after_run")

        # 落盘记录（pi 格式 append-only）：user → asst tool_use → toolResult →
        # user(steer) → asst(answer) → user(follow-up)；abort 收敛后无半截 assistant。
        records = session_records(path)
        messages = [e for e in records if e.get("type") == "message"]
        check(len(messages) == 6, "interactive.persisted_message_count")
        texts = [message_text(m.get("message") or {}) for m in messages]
        steer_idx = next((i for i, t in enumerate(texts) if STEER_TEXT in t), -1)
        follow_idx = next((i for i, t in enumerate(texts) if FOLLOWUP_TEXT in t), -1)
        answer_idx = next((i for i, t in enumerate(texts) if ANSWER_ONE in t), -1)
        last_result_idx = max((i for i, m in enumerate(messages)
                               if (m.get("message") or {}).get("role") == "toolResult"), default=-1)
        check(steer_idx > last_result_idx >= 0, "interactive.steer_persisted_after_tool_result")
        check(follow_idx > answer_idx >= 0, "interactive.followup_persisted_after_answer")
        check(messages[-1].get("message", {}).get("role") == "user"
              and FOLLOWUP_TEXT in message_text(messages[-1].get("message") or {}),
              "interactive.followup_is_last_persisted")

        # ---- 业务入口编辑族 e2e（B-4 follow-up）：活 entryId 直接 edit/retry/fork ----
        with tempfile.TemporaryDirectory() as tmp2:
            env2 = dict(env, HARNESS_SESSIONS=tmp2)
            r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp2], env2)
            check(r.returncode == 0, "editfam.new_exit")
            sid2 = json.loads(r.stdout.strip())["id"]
            server.bodies = []
            r = run(["prompt", sid2, IDLE_TEXT, "--script", EDIT_PROBE, "--dir", tmp2], env2)
            check(r.returncode == 0, "editfam.prompt_exit")
            evs2 = events(r.stdout)
            types2 = [e["type"] for e in evs2]
            check("fatal" not in types2, "editfam.no_fatal")
            probe2 = next((e["payload"] for e in evs2
                           if e["type"] == "interactive_edit_probe"), None)
            check(probe2 is not None and probe2.get("editOk") is True,
                  "editfam.live_entryid_edit_ok")
            check(probe2 is not None and probe2.get("retryOk") is True,
                  "editfam.turnid_retry_ok")
            check(probe2 is not None and probe2.get("forkOk") is True,
                  "editfam.fullcopy_fork_ok")
            # wire：编辑文本进重跑轮首条 user 且恰一次（S1 同口径块级计数）
            edit_reqs = [b for b in server.bodies
                         if any(EDIT_TEXT in message_text(m)
                                for m in (b.get("messages") or []) if m.get("role") == "user")]
            check(len(edit_reqs) >= 2, "editfam.edit_and_retry_on_wire")
            if edit_reqs:
                first_user = next(m for m in edit_reqs[0]["messages"] if m.get("role") == "user")
                check(message_text(first_user).count(EDIT_TEXT) == 1,
                      "editfam.edit_text_once")
            # fork 全量副本：新 JSONL 文件出现且源文件 append-only 不被改写
            files2 = [f for f in os.listdir(tmp2) if f.endswith(".jsonl")]
            check(len(files2) == 2, "editfam.fork_new_file")

        # ---- 三轮评审阻断项 7 回归：pre-step reject 优雅停的轮闭合（production 序）----
        # run 1 种子轮被 pre-step reject（零模型请求）；run 2 空闲 user_message 开新 run。
        # 断言两层：
        #   wire 层——run 1 的 turn_end(1) 先于 agent_end 发行（与自然停止同词汇，
        #     不是 aborted）；run 2 的 turn_start(1) 在 run 1 agent_end 之后（轮计数
        #     每 run 重置）；
        #   归约层——production 事件序列原样喂 TranscriptStore.reduce（与 ThinkingSheet
        #     单出口同形）：run 1 轮头结算（durationMs>=0 / open=false）、run 2 另开
        #     第二个轮头、run 2 user 行不并进死头（旧缺陷：agent_end 无 case，轮头
        #     永久开放，下一 run 同 turnId turn_start 幂等并进）。
        with tempfile.TemporaryDirectory() as tmp3:
            env3 = dict(env, HARNESS_SESSIONS=tmp3)
            biz = os.path.join(ROOT, "business")
            probe3 = os.path.join(tmp3, "reject_probe.js")
            with open(probe3, "w") as f:
                f.write(f'''// reject 回归探针（interactive_entry_test.py 生成）：绝对路径导入与业务
// 相对导入经引擎词法归一为同一模块 → 同一 HookBus 单例。
import {{ emit, exit, sleep }} from "engine:runtime";
import {{ hooks }} from "{biz}/hooks.js";
import {{ HOOK_PRE_STEP, HOOK_TURN_END }} from "{biz}/agent_hooks.js";

const r = {{ rejected: false, run2Started: false, closed: false, idle1: false, idle2: false }};
hooks.on(HOOK_PRE_STEP, (p, next) => {{
  if (!r.rejected) {{ r.rejected = true; return {{ kind: "reject" }}; }}
  return next();
}});
let turnEnds = 0;
hooks.on(HOOK_TURN_END, () => {{ turnEnds++; }});
const post = (json) => {{
  const fn = globalThis.__postCommand;
  return fn !== undefined ? fn(json) : {{ ok: false, error: "not_interactive" }};
}};
// 判闲无副作用：edit_user 未知 rowId——运行态 editFamilyBusy 回 busy_run，空闲回
// unknown_row / idle_no_session_path（不切支不落盘；queue_* 已改操作停靠架，不再
// 以 idle_no_run 区分运行态）。
const waitIdle = async () => {{
  for (let i = 0; i < 120; ++i) {{
    await sleep(50);
    const probe = post(JSON.stringify({{ cmd: "edit_user", rowId: "__idle_probe__", newText: "x" }}));
    if (probe.ok === false && probe.error !== "busy_run") return true;
  }}
  return false;
}};
const drive = async () => {{
  // 等 run 1 的 turn_end（reject 结算）出现再判闲——消除 run 未起跑的假空闲
  for (let i = 0; i < 120 && turnEnds < 1; ++i) await sleep(50);
  r.idle1 = await waitIdle();
  r.run2Started = post(JSON.stringify({{ cmd: "user_message", text: {json.dumps(REJECT_RUN2)} }})).ok;
  for (let i = 0; i < 120 && turnEnds < 2; ++i) await sleep(50);
  r.idle2 = await waitIdle();
  r.closed = post(JSON.stringify({{ cmd: "close" }})).ok;
}};
void drive();
await import("{biz}/agent.js");
emit("reject_probe", r);
exit(0);
''')
            r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp3], env3)
            check(r.returncode == 0, "reject.new_exit")
            sid3 = json.loads(r.stdout.strip())["id"]
            server.bodies = []
            server.text_only = True
            try:
                r = run(["prompt", sid3, REJECT_SEED, "--script", probe3, "--dir", tmp3], env3)
            finally:
                server.text_only = False
            check(r.returncode == 0, "reject.prompt_exit")
            evs3 = events(r.stdout)
            types3 = [e["type"] for e in evs3]
            check("fatal" not in types3, "reject.no_fatal")
            probe_r = next((e["payload"] for e in evs3 if e["type"] == "reject_probe"), None)
            check(probe_r is not None and probe_r.get("rejected") is True,
                  "reject.probe_rejected_turn1")
            check(probe_r is not None and probe_r.get("run2Started") is True,
                  "reject.run2_started")
            check(probe_r is not None and probe_r.get("idle1") is True
                  and probe_r.get("idle2") is True, "reject.both_runs_settled_idle")
            check(probe_r is not None and probe_r.get("closed") is True, "reject.closed")
            # wire：reject 轮零请求；run 2 恰 1（单轮文本应答）
            check(len(server.bodies) == 1, "reject.only_run2_requested")
            ends = [i for i, t in enumerate(types3) if t == "agent_end"]
            check(len(ends) == 2, "reject.two_agent_ends")
            if len(ends) == 2:
                run1 = evs3[:ends[0] + 1]
                run2 = evs3[ends[0] + 1:ends[1] + 1]
                t1 = [e["type"] for e in run1]
                check("turn_start" in t1 and "user" in t1, "reject.run1_header_and_user")
                check("turn_end" in t1 and t1.index("turn_end") > t1.index("turn_start"),
                      "reject.run1_turn_end_after_turn_start")
                te1 = next(e["payload"] for e in run1 if e["type"] == "turn_end")
                check(te1.get("turn") == 1, "reject.turn_end_settles_turn1")
                check("message_start" not in t1 and "message_end" not in t1,
                      "reject.run1_no_model_response")
                check("aborted" not in t1, "reject.graceful_not_abort")
                t2 = [e["type"] for e in run2]
                check("turn_start" in t2 and "user" in t2 and "message_end" in t2
                      and "turn_end" in t2, "reject.run2_full_turn")
                ts2 = next(e["payload"] for e in run2 if e["type"] == "turn_start")
                check(ts2.get("turn") == 1, "reject.run2_turn_counter_reset")

            # 归约层：production 事件（payload+type，ThinkingSheet.onEvent 同形）喂
            # TranscriptStore.reduce——引擎自身当 JS 运行时（harness run），零新依赖。
            # Phase 3 迁移后 TranscriptStore.js 已删（归约器迁 C++ TranscriptStore，
            # 回归由 transcript_store_test 覆盖）；文件缺失时跳过本段，不误报。
            store_path = os.path.abspath(os.path.join(
                ROOT, "..", "..", "Steer", "thinking", "TranscriptStore.js"))
            # Phase 3 迁移后归约回归由 transcript_store_test（C++）覆盖；文件缺失跳过。
            if not os.path.isfile(store_path):
                check(True, "reject.reduce_skipped_after_cxx_migration")
            else:
                with open(store_path) as f:
                    store_lines = f.read().split("\n")
                check(store_lines[0].strip() == ".pragma library", "reject.store_pragma_head")
                store_js = "\n".join(store_lines[1:])  # .pragma library 是 QML 指令，喂引擎前剥掉
                prod_events = [dict(e.get("payload") or {}, type=e["type"]) for e in evs3]
                driver = os.path.join(tmp3, "reject_reduce_driver.js")
                with open(driver, "w") as f:
                    f.write('import { emit, exit } from "engine:runtime";\n')
                    f.write(store_js)
                    f.write(f'''
    // ---- reject 回归驱动：production 事件序列 → reduce（阻断项 7 结算/死头断言）----
    const EVENTS = {json.dumps(prod_events)};
    const RUN2_TEXT = {json.dumps(REJECT_RUN2)};
    const rows = [];
    const model = {{
        get count() {{ return rows.length; }},
        get(i) {{ return rows[i]; }},
        append(r) {{ rows.push(r); }},
        setProperty(i, k, v) {{ rows[i][k] = v; }},
        set(i, patch) {{ Object.assign(rows[i], patch); }},
    }};
    let run1Headers = -1, run1Open = -1, run1OpenTrue = -1, run1Duration = -1, agentEnds = 0;
    for (const ev of EVENTS) {{
        reduce(model, ev);
        if (ev.type === "agent_end") {{
            agentEnds++;
            if (agentEnds === 1) {{
                const hs = rows.filter(r => r.kind === "turnHeader");
                run1Headers = hs.length;
                run1Open = hs.filter(h => h.durationMs < 0).length; // 未结算头数（开合纯用户驱动，结算不动 open）
                run1OpenTrue = hs.filter(h => h.open === true).length;
                run1Duration = hs.length > 0 ? hs[0].durationMs : -1;
            }}
        }}
    }}
    const headerIdx = [];
    rows.forEach((r, i) => {{ if (r.kind === "turnHeader") headerIdx.push(i); }});
    const headers = rows.filter(r => r.kind === "turnHeader");
    const run2UserIdx = rows.findIndex(r => r.kind === "user" && r.text === RUN2_TEXT);
    emit("reject_reduce", {{
        agentEnds: agentEnds,
        run1Headers: run1Headers,
        run1Open: run1Open,
        run1Duration: run1Duration,
        totalHeaders: headerIdx.length,
        allClosed: headers.every(h => h.durationMs >= 0),
        run1OpenTrue: run1OpenTrue,
        run1FoldedRows: rows.filter(r => r.kind !== "turnHeader" && r.folded === true).length,
        run2UserFound: run2UserIdx >= 0,
        run2UserAfterSecondHeader: headerIdx.length >= 2 && run2UserIdx > headerIdx[1],
    }});
    exit(0);
    ''')
                rr = run(["run", driver], env3)
                check(rr.returncode == 0, "reject.reducer_exit")
                res = next((e["payload"] for e in events(rr.stdout)
                            if e["type"] == "reject_reduce"), None)
                check(res is not None, "reject.reducer_result_present")
                if res is not None:
                    check(res.get("agentEnds") == 2, "reject.reduce_two_runs")
                    check(res.get("run1Headers") == 1, "reject.reduce_single_header_run1")
                    check(res.get("run1Open") == 0 and res.get("run1Duration", -1) >= 0,
                          "reject.reduce_run1_header_settled")
                    check(res.get("run1OpenTrue") == 1 and res.get("run1FoldedRows") == 0,
                          "reject.reduce_open_folded_single_path_sync")
                    check(res.get("totalHeaders") == 2, "reject.reduce_run2_opens_new_header")
                    check(res.get("allClosed") is True, "reject.reduce_all_headers_closed")
                    check(res.get("run2UserFound") is True
                          and res.get("run2UserAfterSecondHeader") is True,
                          "reject.reduce_run2_user_not_in_dead_head")

    print()
    if FAIL:
        print(f"{FAIL} FAILED")
        return 1
    print("ALL PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
