#!/usr/bin/env python3
"""M24 会话级 todo 端到端回归：mock Anthropic SSE + harness CLI（无需真实 API key）。

剧本（run A；同一会话随后 run B resume）：
  turn 1 模型 tool_use(todo_write, 2 items)；
  turn 2 tool_result 落盘/入 wire；同一 turn 模型再次 tool_use(todo_write, 3 items 整表替换)；
  turn 3 tool_result #2 入 wire，模型输出最终文本。
  run B 对同一会话再次 prompt：resume 从 custom entry 恢复清单。

断言：
  - todo_write 的 custom entry 落盘（latest-wins：最终 3 items），reminder 本身**不落盘**；
  - 清单变化后下一请求的**尾部** meta-user 消息携带 `<todo-list>`（模型可见），
    且 reminder 不在 system/tools 前缀里；
  - system/tools 在全部请求（含 resume）逐字节恒定；messages 前缀 append-only
    （后续请求的已提交消息是前次请求逐字节前缀，strip cache_control 后比较）；
  - resume 后的首个请求重新携带最新清单 reminder（重启重建，无需重写历史）。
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
AGENT = os.path.join(ROOT, "business", "agent.js")

TODO_TAG = "<todo-list>"
INITIAL_ITEMS = [
    {"content": "read the brief", "status": "completed"},
    {"content": "implement todo_write", "status": "in_progress",
     "activeForm": "implementing todo_write"},
]
UPDATED_ITEMS = [
    {"content": "read the brief", "status": "completed"},
    {"content": "implement todo_write", "status": "completed"},
    {"content": "write e2e test", "status": "pending"},
]

FAIL = 0
def check(cond, name):
    global FAIL
    print(("PASS " if cond else "FAIL ") + name)
    if not cond:
        FAIL += 1

def sse(event, data):
    return f"event: {event}\ndata: {json.dumps(data)}\n\n"

def message_start(msg_id, input_tokens=30):
    return sse("message_start", {"type": "message_start", "message": {
        "id": msg_id,
        "usage": {"input_tokens": input_tokens, "output_tokens": 1,
                  "cache_read_input_tokens": 100, "cache_creation_input_tokens": 10}}})

def text_sse(text, msg_id="msg_todo_text"):
    return (
        message_start(msg_id)
        + sse("content_block_start", {"type": "content_block_start", "index": 0,
                                      "content_block": {"type": "text", "text": ""}})
        + sse("content_block_delta", {"type": "content_block_delta", "index": 0,
                                      "delta": {"type": "text_delta", "text": text}})
        + sse("content_block_stop", {"type": "content_block_stop", "index": 0})
        + sse("message_delta", {"type": "message_delta",
                                "delta": {"stop_reason": "end_turn"},
                                "usage": {"output_tokens": 12}})
        + sse("message_stop", {"type": "message_stop"})
    )

def tool_use_sse(tool_id, name, args, msg_id):
    partial = json.dumps(args)
    half = len(partial) // 2
    return (
        message_start(msg_id)
        + sse("content_block_start", {"type": "content_block_start", "index": 0,
                                      "content_block": {"type": "tool_use", "id": tool_id,
                                                        "name": name, "input": {}}})
        + sse("content_block_delta", {"type": "content_block_delta", "index": 0,
                                      "delta": {"type": "input_json_delta",
                                                "partial_json": partial[:half]}})
        + sse("content_block_delta", {"type": "content_block_delta", "index": 0,
                                      "delta": {"type": "input_json_delta",
                                                "partial_json": partial[half:]}})
        + sse("content_block_stop", {"type": "content_block_stop", "index": 0})
        + sse("message_delta", {"type": "message_delta",
                                "delta": {"stop_reason": "tool_use"},
                                "usage": {"output_tokens": 20}})
        + sse("message_stop", {"type": "message_stop"})
    )

def tool_results(body):
    out = []
    for message in body.get("messages") or []:
        content = message.get("content")
        if not isinstance(content, list):
            continue
        for block in content:
            if isinstance(block, dict) and block.get("type") == "tool_result":
                out.append(block)
    return out

def block_text(block):
    """tool_result block 的文本面（string 或 text block 数组）。"""
    content = block.get("content") if isinstance(block, dict) else None
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(b.get("text", "") for b in content
                       if isinstance(b, dict) and b.get("type") == "text")
    return ""

def strip_cache_control(obj):
    if isinstance(obj, dict):
        return {k: strip_cache_control(v) for k, v in obj.items() if k != "cache_control"}
    if isinstance(obj, list):
        return [strip_cache_control(v) for v in obj]
    return obj

def system_text(body):
    blocks = body.get("system") or []
    if isinstance(blocks, str):
        return blocks
    return "".join(b.get("text", "") for b in blocks if isinstance(b, dict))

def last_user_message(body):
    for message in reversed(body.get("messages") or []):
        if message.get("role") == "user":
            return message
    return None

def text_blocks(message):
    if not message:
        return []
    return [b.get("text", "") for b in message.get("content") or []
            if isinstance(b, dict) and b.get("type") == "text"]

def all_text(body):
    return "\n".join(text for m in body.get("messages") or [] for text in text_blocks(m))

def todo_mentions(body):
    return all_text(body).count(TODO_TAG)

def read_entries(path):
    entries = []
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                try:
                    entries.append(json.loads(line))
                except json.JSONDecodeError:
                    pass
    return entries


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
            results = tool_results(body)
            if len(results) == 0:
                # run A turn 1：先创建清单。
                self.send_sse(tool_use_sse(
                    "toolu_todo1", "todo_write", {"todos": INITIAL_ITEMS}, "msg_todo_1"))
            elif len(results) == 1:
                # run A turn 2：整表替换（latest-wins）。
                self.send_sse(tool_use_sse(
                    "toolu_todo2", "todo_write", {"todos": UPDATED_ITEMS}, "msg_todo_2"))
            else:
                # run A turn 3 / run B resume 首请求：自然结束。
                self.send_sse(text_sse("TODO-DONE"))
        except (BrokenPipeError, ConnectionResetError):
            pass


def run(args, env, timeout=60):
    return subprocess.run([HARNESS] + args, capture_output=True, text=True,
                          env=env, timeout=timeout, cwd=ROOT)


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
                   HARNESS_MAX_RETRIES="0")

        r = run(["new", "--cwd", tmp, "--dir", tmp], env)
        check(r.returncode == 0, "todo.new_exit")
        sid = json.loads(r.stdout.strip())["id"]

        r = run(["prompt", sid, "Plan the work", "--script", AGENT, "--dir", tmp], env)
        check(r.returncode == 0, "todo.run_a_exit")
        bodies = list(server.bodies)
        check(len(bodies) == 3, "todo.run_a_three_requests")
        if len(bodies) != 3:
            server.shutdown()
            print(f"\nFAILED ({FAIL} failures)")
            return 1

        p1, p2, p3 = bodies

        # ---- 首请求：尚无清单 → 无 reminder；tools 已包含 todo_write ----
        check(TODO_TAG not in json.dumps(p1), "todo.initial_no_reminder")
        check(any(t.get("name") == "todo_write" for t in p1.get("tools") or []),
              "todo.tool_registered")

        # ---- 第二次请求：tool_result 入 wire + 尾部 reminder（模型可见）----
        results2 = tool_results(p2)
        check(len(results2) == 1, "todo.first_tool_result")
        check(results2 and block_text(results2[0]) == "updated todo list (2 items)",
              "todo.first_result_output")
        tail2 = text_blocks(last_user_message(p2))
        check(bool(tail2) and "implement todo_write" in tail2[-1] and TODO_TAG in tail2[-1],
              "todo.reminder_tail_user")
        check("- [~] implement todo_write" in tail2[-1] and "- [x] read the brief" in tail2[-1],
              "todo.reminder_status_marks")
        check(TODO_TAG not in system_text(p2), "todo.reminder_not_in_system")
        check("implement todo_write" not in system_text(p2), "todo.items_not_in_system")
        check(TODO_TAG not in json.dumps(p2.get("tools") or []), "todo.reminder_not_in_tools")

        # ---- 第三次请求：整表替换后的 reminder 反映最新清单（3 items）----
        results3 = tool_results(p3)
        check(len(results3) == 2, "todo.second_tool_result")
        check(len(results3) > 1 and block_text(results3[1]) == "updated todo list (3 items)",
              "todo.second_result_output")
        tail3 = text_blocks(last_user_message(p3))
        check(bool(tail3) and "- [ ] write e2e test" in tail3[-1] and
              "- [x] implement todo_write" in tail3[-1],
              "todo.updated_reminder_latest_wins")
        check(TODO_TAG not in system_text(p3), "todo.updated_reminder_not_in_system")

        # ---- system/tools 前缀跨 turn 字节稳定；messages append-only ----
        check(system_text(p1) == system_text(p2) == system_text(p3), "todo.system_prefix_stable")
        check(p1.get("tools") == p2.get("tools") == p3.get("tools"), "todo.tools_prefix_stable")
        m1 = strip_cache_control(p1.get("messages") or [])
        m2 = strip_cache_control(p2.get("messages") or [])
        m3 = strip_cache_control(p3.get("messages") or [])
        check(len(m1) < len(m2) < len(m3) and json.dumps(m2[:len(m1)]) == json.dumps(m1),
              "todo.messages_prefix_stable_1")
        check(json.dumps(m3[:len(m2)]) == json.dumps(m2), "todo.messages_prefix_stable_2")

        # ---- 落盘：custom entry latest-wins（reminder 不落盘，resume 不重复历史）----
        entries = read_entries(os.path.join(tmp, sid + ".jsonl"))
        todo_entries = [e for e in entries
                        if e.get("type") == "custom" and e.get("customType") == "todo"]
        check(len(todo_entries) == 2, "todo.two_custom_entries")
        latest = todo_entries[-1].get("data", {}).get("items") if todo_entries else None
        check(latest == UPDATED_ITEMS, "todo.persisted_latest_wins")
        persisted_messages = [e.get("message") for e in entries if e.get("type") == "message"]
        check(TODO_TAG not in json.dumps(persisted_messages), "todo.reminder_not_persisted")

        # ---- run B：resume 首请求从 custom entry 恢复清单，尾部提醒；前缀仍稳定 ----
        before = len(server.bodies)
        r = run(["prompt", sid, "Continue", "--script", AGENT, "--dir", tmp], env)
        check(r.returncode == 0, "todo.run_b_exit")
        bodies = list(server.bodies)
        check(len(bodies) == before + 1, "todo.run_b_one_request")
        if len(bodies) != before + 1:
            server.shutdown()
            print(f"\nFAILED ({FAIL} failures)")
            return 1
        p4 = bodies[-1]

        tail4 = text_blocks(last_user_message(p4))
        check(bool(tail4) and TODO_TAG in tail4[-1] and "- [ ] write e2e test" in tail4[-1],
              "todo.resume_reminder_tail")
        check(todo_mentions(p4) == 1, "todo.resume_single_reminder")
        check(system_text(p4) == system_text(p1), "todo.resume_system_prefix_stable")
        check(p4.get("tools") == p1.get("tools"), "todo.resume_tools_prefix_stable")
        check(TODO_TAG not in system_text(p4), "todo.resume_reminder_not_in_system")
        check("Continue" in all_text(p4), "todo.resume_input_present")

    server.shutdown()
    print(f"\n{'ALL PASS' if FAIL == 0 else 'FAILED'} ({FAIL} failures)")
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    sys.exit(main())