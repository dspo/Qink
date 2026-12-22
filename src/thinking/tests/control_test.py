#!/usr/bin/env python3
"""M13-b 控制流回归：mock Anthropic SSE + harness CLI（无需真实 API key）。

四个剧本（架构 §20.3：steering/follow-up 只做尾部追加，前缀缓存逐字节稳定）：

1. **steering / follow-up**（control_probe.js）：turn 1 工具批结果落盘后 steer 一条
   user 消息；turn 2 自然停止点入队 follow-up。断言两次追加都落在 wire messages 尾部
   （tool_result 之后，绝不在 tool_calls 与 results 之间），相邻请求 strip cache_control
   后仍为 element-wise 前缀，落盘 entry 顺序一致。
2. **无硬轮数上限**：mock 连续 8 个工具 turn + 最终文本（旧实现固定 6 turn 会截断），
   断言完整跑完（9 个请求），无 doom_loop / max_turns / fatal。
3. **abort**（abort_probe.js）：Bash `sleep 5` 执行中 200ms 后取消本 run；断言进程快速
   返回（远小于 5s）、只发 1 个请求、落盘 tool_result 为 aborted 且 tool_use 配对完整、
   aborted 事件恰一次、无 fatal、已持久化前缀零改写。
4. **doom 提醒（warning 语义，不再断路）**：mock 连续 6 轮完全相同的工具调用后返回文本；
   断言第 3 批触发 doom_loop（streak=3）但循环不被断路（跑到文本收敛，7 个请求），
   harness_reminder（custom_message）落盘且注入第 4 请求尾部（<harness type="doom">）。
5. **maxTurns 显式安全上限**：--max-turns 2 + mock 永远先工具调用 → 2 个请求后 emitted
   max_turns 并停止（缺省 0 = 不限；硬上限是 opt-in 资源兑底，不与 doom 提醒混淆）。
6. **缺省无轮数上限 + doom 每情节只警告一次**：210 轮相同调用后文本收敛（211 个请求），
   全程无 max_turns、doom_loop 恰一次、harness_reminder 恰一条（提醒流不刷屏）。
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
AGENT = os.path.join(ROOT, "business", "agent.js")
CONTROL_PROBE = os.path.join(ROOT, "business", "control_probe.js")
ABORT_PROBE = os.path.join(ROOT, "business", "abort_probe.js")

# 与 business/src/control_probe.ts 保持一致的标记常量。
STEER_TEXT = "STEER-MARKER: also check the wind."
FOLLOWUP_TEXT = "FOLLOWUP-MARKER: summarize the result."
FIRST_ANSWER = "ANSWER-ONE after the tool batch."
SECOND_ANSWER = "ANSWER-TWO after the follow-up."
LONG_ANSWER = "LONG-SCENARIO-DONE after eight tool turns."
DOOM_FINAL_TEXT = "DOOM-CONVERGED after the repeated-call warning."
UNBOUNDED_FINAL_TEXT = "UNBOUNDED-CONVERGED after 210 tool turns."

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
            n = len(self.server.bodies)
            mode = self.server.mode
            if mode == "steer":
                if n == 1:
                    self.send_sse(tool_use_sse("msg_s1", "toolu_s1", "get_weather", {"city": "Paris"}))
                elif n == 2:
                    self.send_sse(text_sse("msg_s2", FIRST_ANSWER))
                else:
                    self.send_sse(text_sse("msg_s3", SECOND_ANSWER))
            elif mode == "long":
                if n <= 8:
                    self.send_sse(tool_use_sse(f"msg_l{n}", f"toolu_l{n}", "get_weather",
                                               {"city": f"city-{n}"}))
                else:
                    self.send_sse(text_sse("msg_l9", LONG_ANSWER))
            elif mode == "abort":
                # 长 Bash：abort_probe 会在执行中取消本 run。
                if n == 1:
                    self.send_sse(tool_use_sse("msg_a1", "toolu_a1", "Bash",
                                               {"command": "sleep 5", "timeout": 60000}))
                else:
                    self.send_sse(text_sse("msg_a2", "SHOULD-NOT-BE-REQUESTED"))
            elif mode == "doom":
                # 剧本四：连续相同工具调用（id 变、name+args 不变）→ 第 3 批触发 doom 提醒
                # （warning 语义，不再断路）；6 轮后返回文本，证明循环继续跑到收敛。
                if n <= 6:
                    self.send_sse(tool_use_sse(f"msg_d{n}", f"toolu_d{n}", "get_weather",
                                               {"city": "Paris"}))
                else:
                    self.send_sse(text_sse("msg_d7", DOOM_FINAL_TEXT))
            elif mode == "doom_unbounded":
                # 剧本六：210 轮相同调用后文本收敛——缺省无轮数上限（maxTurns=0），
                # doom 每情节恰一次警告，提醒流不是断路面。
                if n <= 210:
                    self.send_sse(tool_use_sse(f"msg_u{n}", f"toolu_u{n}", "get_weather",
                                               {"city": "Paris"}))
                else:
                    self.send_sse(text_sse("msg_u211", UNBOUNDED_FINAL_TEXT))
            else:
                self.send_sse(text_sse("msg_x", "unexpected mode"))
        except (BrokenPipeError, ConnectionResetError):
            pass


def run(args, env, timeout=60):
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
    """递归剥掉 cache_control（断点标记不属于缓存内容，移动断点不改变前缀字节）。"""
    if isinstance(obj, dict):
        return {k: strip_cache_control(v) for k, v in obj.items() if k != "cache_control"}
    if isinstance(obj, list):
        return [strip_cache_control(v) for v in obj]
    return obj

def message_prefix_stable(bodies):
    """相邻请求（strip cache_control 后）messages 逐段为前缀。"""
    for early, later in zip(bodies, bodies[1:]):
        me = strip_cache_control(early.get("messages") or [])
        ml = strip_cache_control(later.get("messages") or [])
        if len(me) > len(ml) or me != ml[:len(me)]:
            return False
    return True

def system_stable(bodies):
    texts = []
    for body in bodies:
        blocks = body.get("system") or []
        texts.append("".join(b.get("text", "") for b in blocks if isinstance(b, dict)))
    return all(t == texts[0] for t in texts) if texts else True

def tools_stable(bodies):
    def defs(body):
        return [(t.get("name"), t.get("description"),
                 json.dumps(t.get("input_schema"), sort_keys=True))
                for t in (body.get("tools") or [])]
    first = defs(bodies[0]) if bodies else []
    return all(defs(b) == first for b in bodies)

def blocks_of(message):
    content = message.get("content")
    if isinstance(content, str):
        return [{"type": "text", "text": content}]
    return [b for b in (content or []) if isinstance(b, dict)]

def block_types(message):
    return [b.get("type") for b in blocks_of(message)]

def message_text(message):
    parts = []
    for b in blocks_of(message):
        if b.get("type") == "text":
            parts.append(b.get("text") or "")
    return "\n".join(parts)

def has_tool_result(message):
    # wire 形态：user 消息内的 tool_result 块；持久化形态（pi session）：role=toolResult entry。
    return message.get("role") == "toolResult" or "tool_result" in block_types(message)

def chain_linear(records):
    """append-only 线性链：每条非 header entry 的 parentId = 上一条的 id，id 唯一。"""
    ids = set()
    prev = None
    for e in records:
        if e.get("type") == "session":
            continue
        if e.get("id") in ids or e.get("parentId") != prev:
            return False
        ids.add(e.get("id"))
        prev = e.get("id")
    return True


def main():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.bodies = []
    server.mode = "steer"
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()

    with tempfile.TemporaryDirectory() as tmp:
        env = dict(os.environ,
                   ANTHROPIC_BASE_URL=f"http://127.0.0.1:{port}",
                   ANTHROPIC_API_KEY="test-key",
                   ANTHROPIC_MODEL="claude-test",
                   HARNESS_SESSIONS=tmp)

        def new_session():
            r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], env)
            return r, json.loads(r.stdout.strip())["id"]

        # ---------------- 剧本一：steering / follow-up（缓存前缀稳定） ----------------
        r, sid = new_session()
        check(r.returncode == 0, "steer.new_exit")
        path = os.path.join(tmp, sid + ".jsonl")
        server.mode = "steer"
        server.bodies = []
        r = run(["prompt", sid, "What's the weather in Paris?", "--script", CONTROL_PROBE,
                 "--dir", tmp], env)
        check(r.returncode == 0, "steer.prompt_exit")

        bodies = list(server.bodies)
        check(len(bodies) == 3, "steer.three_model_requests")
        if len(bodies) == 3:
            req1, req2, req3 = bodies

            # 前缀缓存不变量：system/tools 稳定 + messages append-only 前缀。
            check(system_stable(bodies), "steer.system_prefix_stable")
            check(tools_stable(bodies), "steer.tools_prefix_stable")
            check(message_prefix_stable(bodies), "steer.messages_append_only_prefix")

            # req2：assistant tool_use → user(tool_result..., steer text) 作为尾消息。
            msgs2 = req2.get("messages") or []
            check(len(msgs2) == 3, "steer.req2_message_count")
            if len(msgs2) == 3:
                assistant_msg, user_msg = msgs2[1], msgs2[2]
                check(assistant_msg.get("role") == "assistant"
                      and "tool_use" in block_types(assistant_msg),
                      "steer.req2_assistant_tool_use")
                types = block_types(user_msg)
                blocks = blocks_of(user_msg)
                check(user_msg.get("role") == "user" and types and types[0] == "tool_result",
                      "steer.req2_tool_result_first")
                check(types[-1] == "text" and blocks[-1].get("text") == STEER_TEXT,
                      "steer.req2_steer_at_tail")
                first_text = types.index("text")
                last_result = max(i for i, t in enumerate(types) if t == "tool_result")
                check(first_text > last_result,
                      "steer.req2_steer_never_between_tool_calls_and_results")

            # req3：尾消息是 follow-up；前缀含 req2 全部消息 + assistant FIRST_ANSWER。
            msgs3 = req3.get("messages") or []
            check(len(msgs3) == 5, "steer.req3_message_count")
            if len(msgs3) == 5:
                check(message_text(msgs3[3]) == FIRST_ANSWER, "steer.req3_has_first_answer")
                tail = msgs3[4]
                check(tail.get("role") == "user"
                      and block_types(tail)[-1] == "text"
                      and blocks_of(tail)[-1].get("text") == FOLLOWUP_TEXT,
                      "steer.req3_followup_at_tail")
            check(FOLLOWUP_TEXT not in json.dumps(req2), "steer.followup_absent_before_stop")

            # 落盘：steer 在完整 toolResult 之后；follow-up 在第一段回答之后；线性 append-only。
            records = session_records(path)
            check(chain_linear(records), "steer.session_linear_append_only")
            messages = [e for e in records if e.get("type") == "message"]
            texts = [message_text(e.get("message") or {}) for e in messages]
            steer_idx = next((i for i, t in enumerate(texts) if STEER_TEXT in t), -1)
            follow_idx = next((i for i, t in enumerate(texts) if FOLLOWUP_TEXT in t), -1)
            last_tool_idx = max((i for i, e in enumerate(messages)
                                 if has_tool_result(e.get("message") or {})), default=-1)
            first_answer_idx = next((i for i, t in enumerate(texts) if FIRST_ANSWER in t), -1)
            check(steer_idx > last_tool_idx >= 0, "steer.persisted_after_tool_results")
            check(follow_idx > first_answer_idx >= 0, "steer.followup_persisted_after_answer")

        evs = events(r.stdout)
        types = [e["type"] for e in evs]
        check("fatal" not in types, "steer.no_fatal")
        check("aborted" not in types and "doom_loop" not in types, "steer.no_abort_or_doom")
        probe = next((e["payload"] for e in evs if e["type"] == "control_probe"), None)
        check(probe is not None and probe.get("steered") is True and probe.get("followedUp") is True,
              "steer.probe_enqueued_both")

        # ---------------- 剧本二：无硬轮数上限（8 工具 turn > 旧 6 上限） ----------------
        r, sid = new_session()
        check(r.returncode == 0, "long.new_exit")
        path = os.path.join(tmp, sid + ".jsonl")
        server.mode = "long"
        server.bodies = []
        r = run(["prompt", sid, "Iterate many tool turns.", "--script", AGENT, "--dir", tmp], env)
        check(r.returncode == 0, "long.prompt_exit")
        bodies = list(server.bodies)
        check(len(bodies) == 9, "long.nine_requests_beyond_old_cap")
        check(message_prefix_stable(bodies), "long.messages_append_only_prefix")
        evs = events(r.stdout)
        types = [e["type"] for e in evs]
        check("fatal" not in types, "long.no_fatal")
        check("doom_loop" not in types and "max_turns" not in types, "long.no_guard_trips")
        streamed = "".join(e["payload"].get("delta", "") for e in evs if e["type"] == "message_update")
        check(LONG_ANSWER in streamed, "long.final_text_streamed")
        records = session_records(path)
        tool_results = [e for e in records if e.get("type") == "message"
                        and has_tool_result(e.get("message") or {})]
        check(len(tool_results) == 8, "long.eight_tool_results_persisted")

        # ---------------- 剧本三：abort（长 Bash 执行中取消） ----------------
        r, sid = new_session()
        check(r.returncode == 0, "abort.new_exit")
        path = os.path.join(tmp, sid + ".jsonl")
        server.mode = "abort"
        server.bodies = []
        t0 = time.monotonic()
        r = run(["prompt", sid, "Run a long command.", "--script", ABORT_PROBE, "--dir", tmp], env)
        elapsed = time.monotonic() - t0
        check(r.returncode == 0, "abort.prompt_exit")
        check(elapsed < 4.0, "abort.exec_cancelled_fast")  # 未取消会等满 sleep 5
        bodies = list(server.bodies)
        check(len(bodies) == 1, "abort.no_request_after_cancel")

        evs = events(r.stdout)
        types = [e["type"] for e in evs]
        check("aborted" in types, "abort.event_emitted")
        check(types.count("aborted") == 1, "abort.event_exactly_once")
        check("fatal" not in types, "abort.no_fatal")
        check("doom_loop" not in types, "abort.no_doom")
        check("agent_end" in types, "abort.agent_end")
        probe = next((e["payload"] for e in evs if e["type"] == "abort_probe"), None)
        check(probe is not None and probe.get("abortScheduled") is True, "abort.probe_scheduled")

        # 落盘一致性：user → assistant(tool_use) → toolResult(aborted)，配对完整、前缀零改写。
        records = session_records(path)
        check(chain_linear(records), "abort.session_linear_append_only")
        messages = [e.get("message") for e in records if e.get("type") == "message"]
        check(len(messages) == 3, "abort.three_message_entries")
        if len(messages) == 3:
            check(messages[0].get("role") == "user"
                  and message_text(messages[0]) == "Run a long command.",
                  "abort.persisted_user_unchanged")
            check(messages[1].get("role") == "assistant"
                  and any(b.get("type") == "tool_use" and b.get("name") == "Bash"
                          for b in blocks_of(messages[1])),
                  "abort.persisted_assistant_tool_use")
            tool_msg = messages[2]
            blocks = blocks_of(tool_msg)
            check(tool_msg.get("role") == "toolResult"
                  and blocks and "aborted" in message_text(tool_msg),
                  "abort.persisted_tool_result_aborted")
            check(blocks and blocks[0].get("type") == "text"
                  and "aborted" in (blocks[0].get("text") or ""),
                  "abort.tool_result_converged_to_aborted")

        # ---------------- 剧本四：doom 提醒（warning 语义，不再断路） ----------------
        r, sid = new_session()
        check(r.returncode == 0, "doom.new_exit")
        path = os.path.join(tmp, sid + ".jsonl")
        server.mode = "doom"
        server.bodies = []
        r = run(["prompt", sid, "Repeat the same tool call.", "--script", AGENT, "--dir", tmp], env)
        check(r.returncode == 0, "doom.prompt_exit")
        bodies = list(server.bodies)
        # 旧断路语义在第 4 请求前停；新语义循环继续：6 个工具轮 + 1 个文本轮 = 7 请求。
        check(len(bodies) == 7, "doom.not_broken_at_threshold")
        evs = events(r.stdout)
        types = [e["type"] for e in evs]
        check("fatal" not in types, "doom.no_fatal")
        check("max_turns" not in types, "doom.not_max_turns")
        doom_events = [e.get("payload", {}) for e in evs if e["type"] == "doom_loop"]
        check(len(doom_events) == 1, "doom.warns_once_per_episode")
        if doom_events:
            payload = doom_events[0]
            check(payload.get("streak") == 3, "doom.streak_is_threshold")
            check(payload.get("tool") == "get_weather", "doom.carries_tool_name")
            check(isinstance(payload.get("signature"), str)
                  and "get_weather" in payload["signature"],
                  "doom.signature_carries_tool_name")

        # 注入面：第 3 请求无提醒；第 4 请求尾部恰为 <harness type="doom">（append-only）。
        check('<harness type="doom">' not in json.dumps(bodies[2]), "doom.absent_before_threshold")
        if len(bodies) >= 4:
            msgs4 = bodies[3].get("messages") or []
            tail = msgs4[-1] if msgs4 else {}
            tail_text = message_text(tail)
            check(tail.get("role") == "user" and tail_text.startswith('<harness type="doom">'),
                  "doom.injected_at_req4_tail")
            check("get_weather" in tail_text and "3 times in a row" in tail_text,
                  "doom.reminder_names_tool_and_count")
        check(message_prefix_stable(bodies), "doom.messages_append_only_prefix")

        # 落盘面：harness_reminder（custom_message）恰一条，位于第 3 批结果之后、
        # 字节与 wire 注入一致；后续不重复落盘（每情节恰一次）。
        records = session_records(path)
        check(chain_linear(records), "doom.session_linear_append_only")
        reminders = [e for e in records if e.get("type") == "custom_message"
                     and e.get("customType") == "harness_reminder"]
        check(len(reminders) == 1, "doom.reminder_persisted_once")
        tool_result_idxs = [i for i, e in enumerate(records)
                            if e.get("type") == "message" and has_tool_result(e.get("message") or {})]
        check(len(tool_result_idxs) == 6, "doom.six_tool_results")
        if reminders and len(tool_result_idxs) >= 4 and len(bodies) >= 4:
            reminder_idx = records.index(reminders[0])
            check(tool_result_idxs[2] < reminder_idx < tool_result_idxs[3],
                  "doom.reminder_after_third_batch")
            check(reminders[0].get("content") == message_text(bodies[3]["messages"][-1]),
                  "doom.persisted_matches_wire")
        assistant_tool_uses = [e for e in records if e.get("type") == "message"
                               and any(b.get("type") == "tool_use"
                                       for b in blocks_of(e.get("message") or {}))]
        check(len(assistant_tool_uses) == 6, "doom.six_batches_before_text")
        check(len(bodies) == len(assistant_tool_uses) + 1, "doom.one_batch_per_request")
        streamed = "".join(e["payload"].get("delta", "") for e in evs if e["type"] == "message_update")
        check(DOOM_FINAL_TEXT in streamed, "doom.final_text_streamed")

        # ---------------- 剧本五：cfg.maxTurns 显式安全上限（2；缺省 0 = 不限） ----------------
        r, sid = new_session()
        check(r.returncode == 0, "cap.new_exit")
        server.mode = "doom"  # 前 6 轮永远工具调用：2 轮内只有显式上限能停
        server.bodies = []
        r = run(["prompt", sid, "Loop forever.", "--script", AGENT, "--dir", tmp,
                 "--max-turns", "2"], env)
        check(r.returncode == 0, "cap.prompt_exit")
        bodies = list(server.bodies)
        check(len(bodies) == 2, "cap.two_turns_then_stop")
        evs = events(r.stdout)
        types = [e["type"] for e in evs]
        check("fatal" not in types, "cap.no_fatal")
        check("doom_loop" not in types, "cap.not_doom")
        cap_events = [e.get("payload", {}) for e in evs if e["type"] == "max_turns"]
        check(len(cap_events) == 1 and cap_events[0].get("maxTurns") == 2,
              "cap.max_turns_event")

        # ---------------- 剧本六：缺省无轮数上限 + doom 每情节恰一次警告 ----------------
        # 210 轮相同调用后文本收敛（211 请求）：无 max_turns（缺省 0 = 不限），
        # doom_loop 恰一次（streak=3，streak 4..210 不重复提醒），harness_reminder 恰一条。
        r, sid = new_session()
        check(r.returncode == 0, "unbounded.new_exit")
        path = os.path.join(tmp, sid + ".jsonl")
        server.mode = "doom_unbounded"
        server.bodies = []
        r = run(["prompt", sid, "Loop for a long while.", "--script", AGENT, "--dir", tmp],
                env, timeout=150)
        check(r.returncode == 0, "unbounded.prompt_exit")
        bodies = list(server.bodies)
        check(len(bodies) == 211, "unbounded.211_requests_no_default_cap")
        evs = events(r.stdout)
        types = [e["type"] for e in evs]
        check("fatal" not in types, "unbounded.no_fatal")
        check("max_turns" not in types, "unbounded.no_max_turns_default_zero")
        doom_events = [e.get("payload", {}) for e in evs if e["type"] == "doom_loop"]
        check(len(doom_events) == 1 and doom_events[0].get("streak") == 3,
              "unbounded.doom_warns_exactly_once")
        records = session_records(path)
        reminders = [e for e in records if e.get("type") == "custom_message"
                     and e.get("customType") == "harness_reminder"]
        check(len(reminders) == 1, "unbounded.reminder_persisted_once")
        tool_results = [e for e in records if e.get("type") == "message"
                        and has_tool_result(e.get("message") or {})]
        check(len(tool_results) == 210, "unbounded.210_tool_results_paired")
        streamed = "".join(e["payload"].get("delta", "") for e in evs if e["type"] == "message_update")
        check(UNBOUNDED_FINAL_TEXT in streamed, "unbounded.final_text_streamed")

    server.shutdown()
    print(f"\n{'ALL PASS' if FAIL == 0 else 'FAILED'} ({FAIL} failures)")
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
