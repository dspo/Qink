#!/usr/bin/env python3
"""send 三模式端到端回归（sendWithMode 面）：mock Anthropic SSE + harness CLI（无需真实 API key）。

剧本（send_probe.js；cfg.interactive=1 → agent.js 顶层走交互式长活会话，首轮 turn
由 CLI 的 cfg.input 种子；send 命令经 globalThis.__postCommand 与
SessionHandle::PostCommand 同路径注入 dispatch.handleCommand）：

  run1：idle → send{queue} 空闲态开新 run（turn 1：get_weather 工具批）
       → turn 1 边界 send{steer} 入 steering 队列（下一次模型请求边界 drain）
  turn 2 自然停止点 → send{queue} 入 follow-up 队列（自然停止点 drain 后继续 turn 3）
  turn 3 起跑相位 → send{interrupt}：RunScope.abort（取消先于模型请求，aborted 恰一次）
       + startTurn 预约新 turn（run 落定后 waiting 自动补跑 = run2）
  run2（新 turn）→ 纯文本自然停止 → close 收尾（入口落定 = 会话结束）

断言：steer 落 wire 尾块（绝不在 tool_calls 与 results 之间）、queue 自然停止点送达
（turn 3 入上下文）、interrupt aborted 恰一次 + 新 turn 文本落 wire 尾部、请求数恰 3、
前缀 append-only、queue 快照 items 携 mode（steer/queue）、落盘无 fatal、退出码 0。
"""
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
# harness CLI 以 cwd 解析 business/*.js 相对路径（interactive_entry_test 同款约定）。
ROOT = os.path.join(REPO, "src", "thinking")
HARNESS = os.environ.get("HARNESS_BIN") or os.path.join(REPO, "build", "src", "thinking", "harness")
PROBE = os.path.join(REPO, "src", "backend", "thinking_tests", "send_probe.js")
PARKED_PROBE = os.path.join(REPO, "src", "backend", "thinking_tests", "parked_probe.js")

# 与 send_probe.js 保持一致的标记常量。
IDLE_TEXT = "SEND-TURN-ONE: weather?"
STEER_TEXT = "SEND-STEER: mind the gap."
QUEUE_TEXT = "SEND-QUEUE: one more thing."
INTERRUPT_TEXT = "SEND-INTERRUPT: stop that, do this."
ANSWER_ONE = "SEND-ANSWER-ONE after the tool batch."
INTERRUPT_ANSWER = "SEND-INTERRUPT-ANSWER new turn done."
PARKED_SEED = "PARKED-SEED: start run one."
PARKED_ITEM = "PARKED-ITEM: survive abort and deliver."
PARKED_SECOND = "PARKED-SECOND: start run two."
PARKED_ANSWER_ONE = "PARKED-ANSWER-ONE after run two turn one."
PARKED_ANSWER_TWO = "PARKED-ANSWER-TWO after parked drain."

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
    log_message = lambda self, *a: None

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
                self.send_sse(tool_use_sse("msg_s1", "toolu_s1", "get_weather", {"city": "Paris"}))
            elif n == 2:
                # turn 2（steer drain 后的模型请求）：纯文本自然停止。
                self.send_sse(text_sse("msg_s2", ANSWER_ONE))
            elif n == 3:
                # run2（interrupt 落定后的新 turn）：纯文本自然停止收尾。
                self.send_sse(text_sse("msg_s3", INTERRUPT_ANSWER))
            else:
                self.send_sse(text_sse("msg_sX", "SHOULD-NOT-BE-REQUESTED"))
        except (BrokenPipeError, ConnectionResetError):
            pass


class ParkedHandler(Handler):
    """停靠架 e2e：run1 在 turn-start 即 abort（零请求）；run2 两轮文本响应。"""

    def do_POST(self):
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
            self.server.bodies.append(body)
            n = len(self.server.bodies)
            if n == 1:
                self.send_sse(text_sse("msg_p1", PARKED_ANSWER_ONE))
            elif n == 2:
                self.send_sse(text_sse("msg_p2", PARKED_ANSWER_TWO))
            else:
                self.send_sse(text_sse("msg_pX", "SHOULD-NOT-BE-REQUESTED"))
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

def message_prefix_stable(bodies):
    """相邻请求（strip cache_control 后）messages 逐段为前缀（append-only 不破）。"""
    for early, later in zip(bodies, bodies[1:]):
        me = strip_cache_control(early.get("messages") or [])
        ml = strip_cache_control(later.get("messages") or [])
        if len(me) > len(ml) or me != ml[:len(me)]:
            return False
    return True

def message_text_of(msg):
    return "".join(b.get("text", "") for b in blocks_of(msg) if b.get("type") == "text")


def run_parked_scenario():
    """停靠架 e2e（真实 main()）：入队 → abort 停靠 → 再发领取 → follow-up 送达。"""
    server = ThreadingHTTPServer(("127.0.0.1", 0), ParkedHandler)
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
        check(r.returncode == 0, "parked.new_exit")
        sid = json.loads(r.stdout.strip())["id"]
        path = os.path.join(tmp, sid + ".jsonl")
        server.bodies = []
        t0 = time.monotonic()
        r = run(["prompt", sid, PARKED_SEED, "--script", PARKED_PROBE, "--dir", tmp], env)
        elapsed = time.monotonic() - t0
        check(r.returncode == 0, "parked.prompt_exit")
        check(elapsed < 10.0, "parked.fast_settle")

        bodies = list(server.bodies)
        check(len(bodies) == 2, "parked.two_requests")
        if len(bodies) >= 2:
            req1 = "".join(b.get("text", "") for m in bodies[0].get("messages", [])
                           for b in blocks_of(m) if b.get("type") == "text")
            req2 = "".join(b.get("text", "") for m in bodies[1].get("messages", [])
                           for b in blocks_of(m) if b.get("type") == "text")
            check(PARKED_SECOND in req1 and PARKED_ITEM not in req1,
                  "parked.req1_before_followup_drain")
            check(PARKED_ITEM in req2, "parked.req2_parked_item_delivered")

        evs = events(r.stdout)
        types = [e.get("type") for e in evs]
        check("fatal" not in types, "parked.no_fatal")
        check(types.count("aborted") == 1, "parked.aborted_once")
        probe = next((e.get("payload") for e in evs if e.get("type") == "parked_probe"), None)
        check(probe is not None and probe.get("queued") is True and probe.get("aborted") is True,
              "parked.probe_enqueued_and_aborted")
        check(probe is not None and probe.get("secondSendOk") is True
              and probe.get("closed") is True, "parked.probe_second_and_closed")
        check(probe is not None and probe.get("run2TurnEnds") == 2, "parked.probe_two_turns")

        has_item = lambda e: any(PARKED_ITEM in str(it.get("text", ""))
                                 for it in ((e.get("payload") or {}).get("items") or []))
        queue_idx = [i for i, e in enumerate(evs) if e.get("type") == "queue"]
        abort_idx = next((i for i, e in enumerate(evs) if e.get("type") == "aborted"), -1)
        parked_snaps = [i for i in queue_idx if i > abort_idx and has_item(evs[i])]
        check(abort_idx >= 0 and len(parked_snaps) >= 2,
              "parked.queue_parked_and_claimed_snapshots")
        if parked_snaps:
            first_parked = parked_snaps[0]
            claim_idx = next((i for i in parked_snaps if i > first_parked
                              and any(e.get("type") == "agent_start" for e in evs[first_parked:i])), -1)
            check(claim_idx >= 0, "parked.claim_snapshot_after_agent_start")
        if queue_idx:
            check(((evs[queue_idx[-1]].get("payload") or {}).get("items") or []) == [],
                  "parked.final_snapshot_empty")
        max_count = max((sum(1 for it in ((evs[i].get("payload") or {}).get("items") or [])
                             if PARKED_ITEM in str(it.get("text", ""))) for i in queue_idx), default=0)
        check(max_count == 1, "parked.no_duplicate_ownership")

        records = session_records(path)
        messages = [e for e in records if e.get("type") == "message"]
        texts = [message_text_of(m.get("message") or {}) for m in messages]
        roles = [(m.get("message") or {}).get("role") for m in messages]
        check(any(PARKED_ITEM in t for t in texts), "parked.persisted_parked_item")
        check(not any(e.get("type") == "fatal" for e in records), "parked.persisted_no_fatal")
        check(bool(roles) and roles[-1] == "assistant" and PARKED_ANSWER_TWO in texts[-1],
              "parked.answer_two_last")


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
        check(r.returncode == 0, "send.new_exit")
        sid = json.loads(r.stdout.strip())["id"]
        path = os.path.join(tmp, sid + ".jsonl")
        server.bodies = []
        t0 = time.monotonic()
        # 首轮文本 idle 态 send{queue} 等价路径：cfg.input 种子（user_message 契约同源）；
        # 后续 send 三模式全由探针在 run 相位注入。
        r = run(["prompt", sid, IDLE_TEXT, "--script", PROBE, "--dir", tmp], env)
        elapsed = time.monotonic() - t0
        check(r.returncode == 0, "send.prompt_exit")
        check(elapsed < 10.0, "send.fast_settle")  # 无长工具；interrupt 不收敛会多跑请求

        bodies = list(server.bodies)
        # 恰 3 条请求：run1 两轮（turn 1 工具批 + turn 2 steer drain 后自然停止），
        # turn 3 在 turn_start 相位被 interrupt 取消（先于模型请求，零请求）；
        # run2（新 turn）一条。interrupt 不收敛会多跑请求（SHOULD-NOT-BE-REQUESTED）。
        check(len(bodies) == 3, "send.three_model_requests")

        if len(bodies) >= 2:
            # req2：steer 文本落尾消息 text 尾块（tool_result 之后，绝不在中间）。
            msgs2 = bodies[1].get("messages") or []
            tail = msgs2[-1]
            tail_types = block_types(tail)
            check(tail.get("role") == "user" and tail_types[-1] == "text"
                  and blocks_of(tail)[-1].get("text") == STEER_TEXT,
                  "send.req2_steer_at_tail")
            last_result = max(i for i, t in enumerate(tail_types) if t == "tool_result")
            check(len(tail_types) - 1 > last_result,
                  "send.steer_never_between_tool_calls")
            check(message_prefix_stable(bodies[:2]), "send.prefix_stable_pair")

        if len(bodies) >= 3:
            # req3（run2 新 turn）：M14-b 运行时上下文 meta 是尾 user 消息内的**尾 text
            # 块**（只在内存不落盘——跨 run wire 在 meta 处不同属既有 sanctioned 语义，
            # 跨 run 不做前缀断言，改断历史块级形状）；interrupt 文本为最后一个真实
            # 文本块；queue 文本已随 run1 turn 2 自然停止点送达（位于 answer 之后、
            # interrupt 之前；相邻 user 消息在 wire 上合并为多 text 块，既有行为）。
            msgs3 = bodies[2].get("messages") or []
            text_blocks = [b.get("text", "") for m in msgs3 for b in blocks_of(m)
                           if b.get("type") == "text"]
            check(bool(msgs3) and msgs3[-1].get("role") == "user"
                  and text_blocks and text_blocks[-1].startswith("<runtime-context>"),
                  "send.req3_meta_user_tail")
            real_blocks = [t for t in text_blocks if not t.startswith("<runtime-context>")]
            check(bool(real_blocks) and real_blocks[-1] == INTERRUPT_TEXT,
                  "send.req3_interrupt_at_tail")
            check(QUEUE_TEXT in text_blocks and ANSWER_ONE in text_blocks
                  and text_blocks.index(QUEUE_TEXT) > text_blocks.index(ANSWER_ONE)
                  and text_blocks.index(INTERRUPT_TEXT) > text_blocks.index(QUEUE_TEXT),
                  "send.queue_delivered_at_natural_stop")
        check("SHOULD-NOT-BE-REQUESTED" not in json.dumps(bodies), "send.no_stray_request")

        # 事件面：无 fatal；aborted 恰一次（interrupt 复用 RunScope.abort 语义）；
        # 探针回执全链路命中；queue 快照 items 携 mode（steer/queue）且落定后清空。
        evs = events(r.stdout)
        types = [e["type"] for e in evs]
        check("fatal" not in types, "send.no_fatal")
        check(types.count("aborted") == 1, "send.aborted_exactly_once")
        probe = next((e["payload"] for e in evs if e["type"] == "send_probe"), None)
        check(probe is not None and probe.get("steered") is True
              and probe.get("queued") is True, "send.probe_steer_and_queue_enqueued")
        check(probe is not None and probe.get("interrupted") is True, "send.probe_interrupted")
        check(probe is not None and probe.get("newTurnStarted") is True, "send.probe_new_turn_started")
        check(probe is not None and probe.get("closed") is True, "send.probe_closed")

        queue_events = [e.get("payload", {}) for e in evs if e.get("type") == "queue"]
        items = [it for q in queue_events for it in (q.get("items") or [])]
        steer_item = next((it for it in items if STEER_TEXT in str(it.get("text"))), None)
        queue_item = next((it for it in items if QUEUE_TEXT in str(it.get("text"))), None)
        check(steer_item is not None and steer_item.get("mode") == "steer"
              and steer_item.get("lane") == "steering", "queue.steer_item_mode_field")
        check(queue_item is not None and queue_item.get("mode") == "queue"
              and queue_item.get("lane") == "follow_up", "queue.followup_item_mode_field")
        check(len(queue_events) >= 1 and queue_events[-1].get("items") == [],
              "queue.final_snapshot_empty_after_run")

        # 落盘（pi 格式 append-only）：user → asst tool_use → toolResult → user(steer)
        # → asst(answer) → user(queue, turn3 输入) → user(interrupt, run2) → asst(answer)。
        records = session_records(path)
        messages = [e for e in records if e.get("type") == "message"]
        check(len(messages) == 8, "send.persisted_message_count")
        texts = [message_text_of(m.get("message") or {}) for m in messages]
        roles = [(m.get("message") or {}).get("role") for m in messages]
        check("fatal" not in [e["type"] for e in records], "send.persisted_no_fatal")
        check(QUEUE_TEXT in texts and INTERRUPT_TEXT in texts, "send.persisted_queue_and_interrupt")
        if QUEUE_TEXT in texts and INTERRUPT_TEXT in texts:
            check(texts.index(QUEUE_TEXT) < texts.index(INTERRUPT_TEXT),
                  "send.queue_before_interrupt")
        check(roles[-1] == "assistant" and INTERRUPT_ANSWER in texts[-1],
              "send.interrupt_answer_is_last")

    run_parked_scenario()

    print()
    if FAIL:
        print(f"{FAIL} FAILED")
        return 1
    print("ALL PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
