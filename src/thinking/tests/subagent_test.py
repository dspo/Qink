#!/usr/bin/env python3
"""M16-b subagent 委派端到端回归：mock Anthropic SSE + harness CLI（无需真实 API key）。

剧本一（general-purpose）：
  parent turn 1 → tool_use(task, subagent_type=general-purpose)
  child  turn 1 → tool_use(get_weather)              （子请求 system 带 subagent marker）
  child  turn 2 → 最终文本 CHILD-FINAL-RESULT-42
  parent turn 2 → 最终文本
断言：
  - task 工具的 tool_result 内容 = 子 agent 最终文本（无嵌套内容）；
  - 子 agent 的嵌套工具结果（weather JSON）只出现在子请求，**不进入父后续请求**；
  - 父前缀缓存稳定：system/tools 字节一致、messages 是 append-only 前缀；
  - 子 agent 自成前缀：child 请求 system/tools 稳定、messages append-only；
  - 子工具池含普通工具但排除 task（递归守卫）。
剧本二（explore）：
  parent turn 1 → tool_use(task, subagent_type=explore)
  child  turn 1 → tool_use(Write)（非白名单：只读池）
  child  turn 2 → 最终文本 EXPLORE-FINAL-RESULT-7
断言：
  - 子请求 tools 恰为只读工具集（无 Write/Edit/Bash/codemode/get_weather/task）；
  - 非白名单调用收敛为 "tool not available to this subagent"，Write 从未执行（文件不存在）；
  - 父请求仍拥有全量工具（限制只作用于子 agent），且父上下文无嵌套错误面泄漏。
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

CHILD_MARKER = "You are a subagent"
CHILD_FINAL = "CHILD-FINAL-RESULT-42"
EXPLORE_FINAL = "EXPLORE-FINAL-RESULT-7"
FORBIDDEN_FILE = "subagent-forbidden.txt"
READ_ONLY_TOOLS = {"Read", "Ls", "Grep", "Glob", "read-image", "spill_read"}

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

def has_tool_result(body):
    return bool(tool_results(body))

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
            if scenario == "general":
                if not child:
                    if CHILD_FINAL in tool_result_text(body):
                        self.send_sse(text_sse("PARENT-DONE", "p2"))
                    else:
                        self.send_sse(tool_sse("p1", "toolu_task1", "task", {
                            "prompt": "Investigate the weather in Paris",
                            "subagent_type": "general-purpose",
                            "description": "weather research",
                        }))
                elif has_tool_result(body):
                    self.send_sse(text_sse(CHILD_FINAL, "c2"))
                else:
                    self.send_sse(tool_sse("c1", "toolu_child1", "get_weather",
                                           {"city": "Paris"}))
            else:  # explore
                if not child:
                    if EXPLORE_FINAL in tool_result_text(body):
                        self.send_sse(text_sse("PARENT-EXPLORE-DONE", "p2x"))
                    else:
                        self.send_sse(tool_sse("p1x", "toolu_task2", "task", {
                            "prompt": "Survey the working tree",
                            "subagent_type": "explore",
                        }))
                elif has_tool_result(body):
                    self.send_sse(text_sse(EXPLORE_FINAL, "c2x"))
                else:
                    forbidden = os.path.join(self.server.tmpdir, FORBIDDEN_FILE)
                    self.send_sse(tool_sse("c1x", "toolu_child2", "Write",
                                           {"path": forbidden, "content": "should not exist"}))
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
    server.scenario = "general"
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()

    with tempfile.TemporaryDirectory() as tmp:
        server.tmpdir = tmp
        env = dict(os.environ,
                   ANTHROPIC_BASE_URL=f"http://127.0.0.1:{port}",
                   ANTHROPIC_API_KEY="test-key",
                   ANTHROPIC_MODEL="claude-test",
                   HARNESS_SESSIONS=tmp,
                   HARNESS_MAX_RETRIES="0")

        def new_session():
            r = run(["new", "--cwd", tmp, "--dir", tmp], env)
            check(r.returncode == 0, "subagent.new_exit")
            return json.loads(r.stdout.strip())["id"]

        # ---- 剧本一：general-purpose 委派 + 缓存不变量 ----
        sid = new_session()
        server.scenario = "general"
        server.bodies = []
        r = run(["prompt", sid, "What's the weather in Paris?", "--script", AGENT,
                 "--dir", tmp], env)
        check(r.returncode == 0, "subagent.general_exit")
        bodies = list(server.bodies)
        parents = [b for b in bodies if not is_child(b)]
        children = [b for b in bodies if is_child(b)]
        check(len(bodies) == 4 and len(parents) == 2 and len(children) == 2,
              "subagent.general_request_sequence")

        if len(parents) == 2 and len(children) == 2:
            p1, p2 = parents
            c1, c2 = children

            # ---- 父子请求可区分：子 system 带 marker，父不带 ----
            check(CHILD_MARKER not in system_text(p1)
                  and CHILD_MARKER in system_text(c1),
                  "subagent.child_system_marker")

            # ---- 工具池：父有 task；子排除 task（递归守卫）但保留普通工具 ----
            check("task" in tool_names(p1), "subagent.parent_has_task_tool")
            check("task" not in tool_names(c1)
                  and "get_weather" in tool_names(c1)
                  and "Write" in tool_names(c1),
                  "subagent.child_general_tool_pool")

            # ---- task 结果 = 子最终文本；嵌套工具结果只在子请求 ----
            task_results = [b for b in tool_results(p2)
                            if str(b.get("content", "")) == CHILD_FINAL]
            check(len(task_results) == 1 and task_results[0].get("is_error") is not True,
                  "subagent.task_returns_child_final_text")
            check("sunny" in tool_result_text(c2) and "tempC" in tool_result_text(c2),
                  "subagent.nested_result_stays_in_child_turn")
            check("sunny" not in json.dumps(p2) and "tempC" not in json.dumps(p2),
                  "subagent.nested_result_not_in_parent_context")

            # ---- 父前缀缓存稳定：system/tools 字节一致 + messages append-only ----
            check(system_text(p1) == system_text(p2),
                  "subagent.parent_system_prefix_stable")
            check(p1.get("tools") == p2.get("tools"),
                  "subagent.parent_tools_prefix_stable")
            m1 = strip_cache_control(p1.get("messages") or [])
            m2 = strip_cache_control(p2.get("messages") or [])
            check(len(m1) <= len(m2) and m1 == m2[:len(m1)],
                  "subagent.parent_messages_append_only")

            # ---- 子 agent 自成前缀（独立缓存）：system/tools 稳定 + messages append-only ----
            check(system_text(c1) == system_text(c2),
                  "subagent.child_system_prefix_stable")
            check(c1.get("tools") == c2.get("tools"),
                  "subagent.child_tools_prefix_stable")
            cm1 = strip_cache_control(c1.get("messages") or [])
            cm2 = strip_cache_control(c2.get("messages") or [])
            check(len(cm1) <= len(cm2) and cm1 == cm2[:len(cm1)],
                  "subagent.child_messages_append_only")

            # ---- 用量归因：subagent_end 带子 loop 独立用量 ----
            evs = events(r.stdout)
            ends = [e.get("payload", {}) for e in evs
                    if e.get("type") == "subagent_end"]
            check(len(ends) == 1 and ends[0].get("turns") == 2
                  and ends[0].get("isError") is False
                  and (ends[0].get("usage") or {}).get("output", 0) > 0,
                  "subagent.usage_event_attribution")

            # ---- P3-H 子会话事件面：start/progress/end 携同一 childSessionId 与摘要 ----
            starts = [e.get("payload", {}) for e in evs
                      if e.get("type") == "subagent_start"]
            progress = [e.get("payload", {}) for e in evs
                        if e.get("type") == "subagent_progress"]
            check(len(starts) == 1 and isinstance(starts[0].get("childSessionId"), str)
                  and starts[0]["childSessionId"] != ""
                  and starts[0].get("promptExcerpt") == "Investigate the weather in Paris",
                  "subagent.start_carries_child_session_id")
            check(len(progress) == 2
                  and progress[0].get("childSessionId") == starts[0].get("childSessionId")
                  and progress[0].get("turn") == 1
                  and progress[0].get("tools") == ["get_weather"]
                  and progress[1].get("turn") == 2 and progress[1].get("tools") == [],
                  "subagent.progress_per_turn_with_tools")
            check(len(ends) == 1
                  and ends[0].get("childSessionId") == starts[0].get("childSessionId")
                  and CHILD_FINAL in str(ends[0].get("summary", "")),
                  "subagent.end_pairs_child_session_id_with_summary")

        # ---- 剧本二：explore 只读工具池 + 非白名单调用被拒 ----
        sid2 = new_session()
        server.scenario = "explore"
        server.bodies = []
        r = run(["prompt", sid2, "Survey the tree", "--script", AGENT, "--dir", tmp], env)
        check(r.returncode == 0, "subagent.explore_exit")
        bodies = list(server.bodies)
        parents = [b for b in bodies if not is_child(b)]
        children = [b for b in bodies if is_child(b)]
        check(len(bodies) == 4 and len(parents) == 2 and len(children) == 2,
              "subagent.explore_request_sequence")

        if len(parents) == 2 and len(children) == 2:
            p1, p2 = parents
            c1, c2 = children

            check(set(tool_names(c1)) == READ_ONLY_TOOLS,
                  "subagent.explore_read_only_tool_pool")
            check("task" not in tool_names(c1), "subagent.explore_no_recursive_task")
            check("Write" in tool_names(p1), "subagent.parent_still_has_write")

            check("tool not available to this subagent" in tool_result_text(c2),
                  "subagent.explore_non_whitelisted_rejected")
            check(not os.path.exists(os.path.join(tmp, FORBIDDEN_FILE)),
                  "subagent.explore_write_not_executed")
            check(EXPLORE_FINAL in tool_result_text(p2)
                  and "tool not available" not in json.dumps(p2),
                  "subagent.explore_nested_error_not_leaked")

    server.shutdown()
    print(f"\n{'ALL PASS' if FAIL == 0 else 'FAILED'} ({FAIL} failures)")
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
