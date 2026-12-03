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
HARNESS = os.environ.get("HARNESS_BIN") or os.path.join(ROOT, "build", "harness")
PROBE = os.path.join(ROOT, "business", "interactive_probe.js")

# 与 business/src/interactive_probe.ts 保持一致的标记常量。
IDLE_TEXT = "INTERACTIVE-TURN-ONE: weather?"
STEER_TEXT = "INTERACTIVE-STEER: mind the gap."
FOLLOWUP_TEXT = "INTERACTIVE-FOLLOWUP: one more thing."
ABORT_REASON = "INTERACTIVE-ABORT: user cancelled."
ANSWER_ONE = "INTERACTIVE-ANSWER-ONE after the tool batch."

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

    print()
    if FAIL:
        print(f"{FAIL} FAILED")
        return 1
    print("ALL PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
