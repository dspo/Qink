#!/usr/bin/env python3
"""M22 子代理变体端到端回归：mock Anthropic SSE + harness CLI（无需真实 API key）。

剧本一（history-seeded）：
  parent turn 1 → tool_use(task, inherit_history=true)
  child          → 最终文本 CHILD-SEED-FINAL-22（子请求 messages 以父前缀开头）
  parent turn 2 → 最终文本
断言：
  - 子请求 messages 的 user 块前缀与父首个请求逐块一致（strip cache_control 后），
    仅尾部追加 task prompt（history-seeded 共享父 messages 前缀）；
  - 子请求仍是子 system（marker）+ 排除 task 的工具池；
  - task 工具结果 = 子最终文本，嵌套内容不泄漏。

剧本二（background + 完成通知）：
  parent turn 1 → tool_use(task, background=true) → 立即返回 task id（不阻塞）
  child          → 最终文本 CHILD-BG-FINAL-22
  parent turn 2 → 父先收到 "launched background subagent <id>"（此时无子结果）
  parent turn 3 → 子完成后经 M13 follow-up 队列注入的完成通知再入父 loop → 最终文本
断言：
  - 父首个 task 结果立即含 task id，且父第二次请求尚无子 final（后台启动不阻塞）；
  - 子结果最终以 user 通知进入父历史（含 id + 子 final 文本）；
  - subagent_background_end 事件 status=done；父共 3 次请求（通知再入驱动 turn 3）。
"""
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HARNESS = os.environ.get("HARNESS_BIN") or os.path.join(ROOT, "build", "harness")
AGENT = os.path.join(ROOT, "business", "agent.js")

CHILD_MARKER = "You are a subagent"
SEED_FINAL = "CHILD-SEED-FINAL-22"
SEED_PARENT_DONE = "PARENT-SEED-DONE"
BG_FINAL = "CHILD-BG-FINAL-22"
BG_LAUNCHED = "launched background subagent"
BG_PARENT_ACK = "PARENT-BG-ACK"
BG_PARENT_DONE = "PARENT-BG-DONE"

FAIL = 0
def check(cond, name):
    global FAIL
    print(("PASS " if cond else "FAIL ") + name)
    if not cond:
        FAIL += 1

def sse(event, data):
    return f"event: {event}\ndata: {json.dumps(data)}\n\n"

def message_start(msg_id, usage=None):
    u = usage or {"input_tokens": 10, "output_tokens": 1,
                  "cache_read_input_tokens": 50, "cache_creation_input_tokens": 10}
    return sse("message_start", {"type": "message_start",
                                 "message": {"id": msg_id, "usage": u}})

def text_sse(text, msg_id="msg_text"):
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

def tool_sse(msg_id, tool_id, name, args):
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

def system_text(body):
    blocks = body.get("system") or []
    if isinstance(blocks, str):
        return blocks
    return "".join(b.get("text", "") for b in blocks if isinstance(b, dict))

def tool_names(body):
    return [t.get("name") for t in (body.get("tools") or [])]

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

def tool_result_text(body):
    return "\n".join(str(b.get("content", "")) for b in tool_results(body))

def strip_cache_control(obj):
    if isinstance(obj, dict):
        return {k: strip_cache_control(v) for k, v in obj.items() if k != "cache_control"}
    if isinstance(obj, list):
        return [strip_cache_control(v) for v in obj]
    return obj

def is_child(body):
    return CHILD_MARKER in system_text(body)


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
            child = is_child(body)
            scenario = self.server.scenario
            if scenario == "seed":
                if not child:
                    if SEED_FINAL in tool_result_text(body):
                        self.send_sse(text_sse(SEED_PARENT_DONE, "p2"))
                    else:
                        self.send_sse(tool_sse("p1", "toolu_seed_task", "task", {
                            "prompt": "Continue from my history",
                            "inherit_history": True,
                        }))
                else:
                    self.send_sse(text_sse(SEED_FINAL, "c1"))
            else:  # background
                if child:
                    self.send_sse(text_sse(BG_FINAL, "cbg1"))
                    self.server.child_done.set()
                    return
                as_text = json.dumps(body)
                if BG_FINAL in as_text:
                    self.send_sse(text_sse(BG_PARENT_DONE, "pbg3"))
                elif BG_LAUNCHED in tool_result_text(body):
                    # 父第二次请求：等子完成，再留出 completion microtask 排队的余量，
                    # 让父在自然停止点看到 follow-up 通知。
                    self.server.child_done.wait(timeout=20)
                    time.sleep(0.4)
                    self.send_sse(text_sse(BG_PARENT_ACK, "pbg2"))
                else:
                    self.send_sse(tool_sse("pbg1", "toolu_bg_task", "task", {
                        "prompt": "Research in the background",
                        "background": True,
                    }))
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


def main():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.bodies = []
    server.scenario = "seed"
    server.child_done = threading.Event()
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()

    with tempfile.TemporaryDirectory() as tmp:
        env = dict(os.environ,
                   ANTHROPIC_BASE_URL=f"http://127.0.0.1:{port}",
                   ANTHROPIC_API_KEY="test-key",
                   ANTHROPIC_MODEL="claude-test",
                   HARNESS_SESSIONS=tmp,
                   HARNESS_MAX_RETRIES="0")

        def new_session():
            r = run(["new", "--cwd", tmp, "--dir", tmp], env)
            check(r.returncode == 0, "variants.new_exit")
            return json.loads(r.stdout.strip())["id"]

        # ---- 剧本一：history-seeded 共享父 messages 前缀 ----
        sid = new_session()
        server.scenario = "seed"
        server.bodies = []
        r = run(["prompt", sid, "Seed a child from my history", "--script", AGENT,
                 "--dir", tmp], env)
        check(r.returncode == 0, "variants.seed_exit")
        bodies = list(server.bodies)
        parents = [b for b in bodies if not is_child(b)]
        children = [b for b in bodies if is_child(b)]
        check(len(bodies) == 3 and len(parents) == 2 and len(children) == 1,
              "variants.seed_request_sequence")

        if len(parents) == 2 and len(children) == 1:
            p1, p2 = parents
            c1 = children[0]

            check(CHILD_MARKER not in system_text(p1)
                  and CHILD_MARKER in system_text(c1),
                  "variants.seed_child_marker")
            check("task" in tool_names(p1) and "task" not in tool_names(c1),
                  "variants.seed_child_tool_pool_excludes_task")

            task_results = [b for b in tool_results(p2)
                            if str(b.get("content", "")) == SEED_FINAL]
            check(len(task_results) == 1 and task_results[0].get("is_error") is not True,
                  "variants.seed_task_returns_child_final")

            p1_msgs = strip_cache_control(p1.get("messages") or [])
            c1_msgs = strip_cache_control(c1.get("messages") or [])
            check(len(p1_msgs) == 1 and len(c1_msgs) == 1,
                  "variants.seed_single_user_message")
            if len(p1_msgs) == 1 and len(c1_msgs) == 1:
                p_blocks = p1_msgs[0].get("content") or []
                c_blocks = c1_msgs[0].get("content") or []
                check(len(p_blocks) >= 1 and c_blocks[:len(p_blocks)] == p_blocks,
                      "variants.seed_child_shares_parent_message_prefix")
                check(len(c_blocks) == len(p_blocks) + 1
                      and c_blocks[-1].get("text") == "Continue from my history",
                      "variants.seed_task_prompt_appended_at_tail")
            check(SEED_FINAL not in tool_result_text(c1)
                  and "Continue from my history" in json.dumps(c1),
                  "variants.seed_prompt_in_child_not_in_parent_result")
            check(SEED_PARENT_DONE in r.stdout, "variants.seed_parent_finalized")

        # ---- 剧本二：background 立即返回 id + 完成通知再入父 loop ----
        sid2 = new_session()
        server.scenario = "background"
        server.bodies = []
        server.child_done.clear()
        r = run(["prompt", sid2, "Run this in the background", "--script", AGENT,
                 "--dir", tmp], env)
        check(r.returncode == 0, "variants.background_exit")
        bodies = list(server.bodies)
        parents = [b for b in bodies if not is_child(b)]
        children = [b for b in bodies if is_child(b)]
        check(len(bodies) == 4 and len(parents) == 3 and len(children) == 1,
              "variants.background_request_sequence")

        if len(parents) == 3 and len(children) == 1:
            p1, p2, p3 = parents
            c1 = children[0]

            check("task" in tool_names(p1)
                  and "task_output" in tool_names(p1)
                  and "task_stop" in tool_names(p1)
                  and "send_message" in tool_names(p1),
                  "variants.background_control_tools_on_parent")
            check(all(n not in tool_names(c1)
                      for n in ("task", "task_output", "task_stop", "send_message")),
                  "variants.background_control_tools_excluded_from_child")

            task_results = [b for b in tool_results(p2) if BG_LAUNCHED in str(b.get("content", ""))]
            check(len(task_results) == 1, "variants.background_launch_result_present")
            launch_text = str(task_results[0].get("content", "")) if task_results else ""
            match = re.search(r"subagent-\d+", launch_text)
            check(match is not None, "variants.background_launch_returns_id")
            task_id = match.group(0) if match else ""
            check(task_results and task_results[0].get("is_error") is not True,
                  "variants.background_launch_not_error")

            # 父第二次请求：task 结果已到，但子 final 尚未注入（后台不阻塞父 turn）。
            check(BG_FINAL not in json.dumps(p2),
                  "variants.background_child_not_blocking_parent_turn")

            # 父第三次请求：完成通知（user 消息，含 id + 子 final）进入父上下文。
            p3_text = json.dumps(p3)
            check(BG_FINAL in p3_text and task_id in p3_text
                  and "background subagent" in p3_text,
                  "variants.background_completion_notification_reentered")
            check(BG_FINAL not in tool_result_text(p3),
                  "variants.background_notification_is_user_message")
            check(BG_PARENT_DONE in r.stdout, "variants.background_parent_finalized")

            ends = [e.get("payload", {}) for e in events(r.stdout)
                    if e.get("type") == "subagent_background_end"]
            check(len(ends) == 1 and ends[0].get("id") == task_id
                  and ends[0].get("status") == "done"
                  and ends[0].get("isError") is False,
                  "variants.background_end_event_done")

    server.shutdown()
    print(f"\n{'ALL PASS' if FAIL == 0 else 'FAILED'} ({FAIL} failures)")
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    sys.exit(main())