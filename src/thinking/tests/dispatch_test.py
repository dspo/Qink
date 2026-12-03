#!/usr/bin/env python3
"""P0a control dispatcher 端到端回归：mock Anthropic SSE + harness CLI（无需真实 API key）。

两个剧本（宿主命令经 engine:host onCommand → dispatch.handleCommand 分发；队列与
drain 时序完全复用 M13-b 既有语义，本测试断言 dispatcher 路径不破坏它们）：

1. **steer / follow_up 命令时序**（dispatch_probe.js）：turn 1 工具批落盘后 steer 命令
   入 steering 队列（下一次模型请求边界 drain）；turn 2 自然停止点 follow_up 命令入
   follow-up 队列（drain 后继续 turn 3）。断言两次追加都落在 wire messages 尾部
   （绝不在 tool_calls 与 results 之间），相邻请求 strip cache_control 后仍为前缀，
   落盘 entry 顺序一致。
2. **abort 命令**（dispatch_abort_probe.js）：Bash `sleep 5` 执行中经 handleCommand
   abort（RunScope.abort 复用）→ 进程快速返回、只发 1 个请求、落盘 tool_result 为
   aborted 且 tool_use 配对完整、aborted 事件恰一次、无 fatal。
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
# 默认 build/harness；CMake 注入 HARNESS_BIN，使 build-delivery 的 ctest 跑本目录 CLI。
HARNESS = os.environ.get("HARNESS_BIN") or os.path.join(ROOT, "build", "harness")
DISPATCH_PROBE = os.path.join(ROOT, "business", "dispatch_probe.js")
DISPATCH_ABORT_PROBE = os.path.join(ROOT, "business", "dispatch_abort_probe.js")

# 与 business/src/dispatch_probe.ts 保持一致的标记常量。
STEER_TEXT = "DISPATCH-STEER-MARKER: mind the gap."
FOLLOWUP_TEXT = "DISPATCH-FOLLOWUP-MARKER: one more thing."
FIRST_ANSWER = "DISPATCH-ANSWER-ONE after the tool batch."
SECOND_ANSWER = "DISPATCH-ANSWER-TWO after the follow-up."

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
            elif mode == "abort":
                # 长 Bash：dispatch_abort_probe 会在执行中经 dispatcher 取消本 run。
                if n == 1:
                    self.send_sse(tool_use_sse("msg_a1", "toolu_a1", "Bash",
                                               {"command": "sleep 5", "timeout": 60000}))
                else:
                    self.send_sse(text_sse("msg_a2", "SHOULD-NOT-BE-REQUESTED"))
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

        # ---------------- 剧本一：dispatcher steer / follow_up 命令时序 ----------------
        r, sid = new_session()
        check(r.returncode == 0, "dispatch.new_exit")
        path = os.path.join(tmp, sid + ".jsonl")
        server.mode = "steer"
        server.bodies = []
        r = run(["prompt", sid, "What's the weather in Paris?", "--script", DISPATCH_PROBE,
                 "--dir", tmp], env)
        check(r.returncode == 0, "dispatch.prompt_exit")

        bodies = list(server.bodies)
        check(len(bodies) == 3, "dispatch.three_model_requests")
        if len(bodies) == 3:
            req2, req3 = bodies[1], bodies[2]
            check(system_stable(bodies), "dispatch.system_prefix_stable")
            check(message_prefix_stable(bodies), "dispatch.messages_append_only_prefix")

            # req2：steer 命令文本在尾消息 text 尾块（tool_result 之后，绝不在中间）。
            msgs2 = req2.get("messages") or []
            check(len(msgs2) == 3, "dispatch.req2_message_count")
            if len(msgs2) == 3:
                user_msg = msgs2[2]
                types = block_types(user_msg)
                blocks = blocks_of(user_msg)
                check(user_msg.get("role") == "user" and types and types[0] == "tool_result",
                      "dispatch.req2_tool_result_first")
                check(types[-1] == "text" and blocks[-1].get("text") == STEER_TEXT,
                      "dispatch.req2_steer_at_tail")
                first_text = types.index("text")
                last_result = max(i for i, t in enumerate(types) if t == "tool_result")
                check(first_text > last_result,
                      "dispatch.req2_steer_never_between_tool_calls_and_results")

            # req3：尾消息是 follow-up；前缀含 req2 全部消息 + FIRST_ANSWER。
            msgs3 = req3.get("messages") or []
            check(len(msgs3) == 5, "dispatch.req3_message_count")
            if len(msgs3) == 5:
                check(message_text(msgs3[3]) == FIRST_ANSWER, "dispatch.req3_has_first_answer")
                tail = msgs3[4]
                check(tail.get("role") == "user"
                      and block_types(tail)[-1] == "text"
                      and blocks_of(tail)[-1].get("text") == FOLLOWUP_TEXT,
                      "dispatch.req3_followup_at_tail")
            check(FOLLOWUP_TEXT not in json.dumps(req2), "dispatch.followup_absent_before_stop")

            # 落盘：steer 在完整 toolResult 之后；follow-up 在第一段回答之后；线性 append-only。
            records = session_records(path)
            check(chain_linear(records), "dispatch.session_linear_append_only")
            messages = [e for e in records if e.get("type") == "message"]
            texts = [message_text(e.get("message") or {}) for e in messages]
            steer_idx = next((i for i, t in enumerate(texts) if STEER_TEXT in t), -1)
            follow_idx = next((i for i, t in enumerate(texts) if FOLLOWUP_TEXT in t), -1)
            last_tool_idx = max((i for i, e in enumerate(messages)
                                 if has_tool_result(e.get("message") or {})), default=-1)
            first_answer_idx = next((i for i, t in enumerate(texts) if FIRST_ANSWER in t), -1)
            check(steer_idx > last_tool_idx >= 0, "dispatch.persisted_after_tool_results")
            check(follow_idx > first_answer_idx >= 0, "dispatch.followup_persisted_after_answer")

        evs = events(r.stdout)
        types = [e["type"] for e in evs]
        check("fatal" not in types, "dispatch.no_fatal")
        check("aborted" not in types and "doom_loop" not in types, "dispatch.no_abort_or_doom")
        probe = next((e["payload"] for e in evs if e["type"] == "dispatch_probe"), None)
        check(probe is not None and probe.get("steered") is True and probe.get("followedUp") is True,
              "dispatch.probe_enqueued_both")
        check(probe is not None and probe.get("hostCommands") == 0,
              "dispatch.no_host_commands_in_cli")

        # ---------------- 剧本二：dispatcher abort 命令（长 Bash 执行中取消） ----------------
        r, sid = new_session()
        check(r.returncode == 0, "dabort.new_exit")
        path = os.path.join(tmp, sid + ".jsonl")
        server.mode = "abort"
        server.bodies = []
        t0 = time.monotonic()
        r = run(["prompt", sid, "Run a long command.", "--script", DISPATCH_ABORT_PROBE,
                 "--dir", tmp], env)
        elapsed = time.monotonic() - t0
        check(r.returncode == 0, "dabort.prompt_exit")
        check(elapsed < 4.0, "dabort.exec_cancelled_fast")  # 未取消会等满 sleep 5
        bodies = list(server.bodies)
        check(len(bodies) == 1, "dabort.no_request_after_cancel")

        evs = events(r.stdout)
        types = [e["type"] for e in evs]
        check("aborted" in types, "dabort.event_emitted")
        check(types.count("aborted") == 1, "dabort.event_exactly_once")
        check("fatal" not in types, "dabort.no_fatal")
        check("agent_end" in types, "dabort.agent_end")
        probe = next((e["payload"] for e in evs if e["type"] == "dispatch_abort_probe"), None)
        check(probe is not None and probe.get("abortDispatched") is True, "dabort.probe_dispatched")

        # 落盘一致性：user → assistant(tool_use) → toolResult(aborted)，配对完整、前缀零改写。
        records = session_records(path)
        check(chain_linear(records), "dabort.session_linear_append_only")
        messages = [e.get("message") for e in records if e.get("type") == "message"]
        check(len(messages) == 3, "dabort.three_message_entries")
        if len(messages) == 3:
            check(messages[1].get("role") == "assistant"
                  and any(b.get("type") == "tool_use" and b.get("name") == "Bash"
                          for b in blocks_of(messages[1])),
                  "dabort.persisted_assistant_tool_use")
            tool_msg = messages[2]
            check(tool_msg.get("role") == "toolResult"
                  and "aborted" in message_text(tool_msg),
                  "dabort.persisted_tool_result_aborted")

    server.shutdown()
    print(f"\n{'ALL PASS' if FAIL == 0 else 'FAILED'} ({FAIL} failures)")
    sys.exit(0 if FAIL == 0 else 1)


if __name__ == "__main__":
    main()
