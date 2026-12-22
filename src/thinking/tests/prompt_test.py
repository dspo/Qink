#!/usr/bin/env python3
"""M14-b 上下文卫生回归：mock Anthropic SSE + harness CLI（无需真实 API key）。

剧本一（prompt/delta，prompt_probe.js）：
  - system-prompt/assemble 改写 sections → wire system 恒为 marker 文本，跨 turn 字节稳定；
  - 动态运行时上下文（日期/cwd）出现在尾部 meta-user 消息，**不进** system；
  - turn 1 工具批后探针增删工具 → 下一请求的 `/tools` 数组与首请求逐字节一致（缓存前缀
    存活），增删以 append-only `tool_removal`/`tool_addition` 块进入尾部 user 消息；
    落盘 system entry（toolsAdded/toolsRemoved）+ custom_message（tool_delta）；
  - llm/stream 变换 text_delta → 流式输出与落盘 assistant 文本均被改写。
剧本二（prompt/error，同一探针）：
  - mock 持续 HTTP 503；agent/request-error listener 返回 {action:"abort"} → 1 个请求后
    立即 aborted（默认 M11 会退避重试），探针观察到 {error, attempt, turn}。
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
PROBE = os.path.join(ROOT, "business", "prompt_probe.js")

# 与 business/src/prompt_probe.ts 保持一致的标记常量。
ASSEMBLED_MARKER = "ASSEMBLED-PROMPT-MARKER: probe system prompt."
STREAM_MARKER = "STREAM-HOOK:"
ADDED_TOOL = "probe_ping"
REMOVED_TOOL = "get_weather"
RUNTIME_TAG = "<runtime-context>"
# 专业化改造 commit 3/3 后的 preamble（与 business/src/prompt.ts PREAMBLE_TEXT 同源）。
DEFAULT_PREAMBLE = (
    "You are a thinking assistant working inside Steer, a desktop coding agent. "
    "Work with the user toward their goals in this workspace, using your own judgment along the way."
)

FAIL = 0
def check(cond, name):
    global FAIL
    print(("PASS " if cond else "FAIL ") + name)
    if not cond:
        FAIL += 1

def sse(event, data):
    return f"event: {event}\ndata: {json.dumps(data)}\n\n"

TOOL_SSE = (
    sse("message_start", {"type":"message_start","message":{"id":"msg_p1","usage":{
        "input_tokens":25,"output_tokens":1,
        "cache_read_input_tokens":100,"cache_creation_input_tokens":50}}})
    + sse("content_block_start", {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_p1","name":"get_weather","input":{}}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":""}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"city\":"}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"\"Paris\"}"}})
    + sse("content_block_stop", {"type":"content_block_stop","index":0})
    + sse("message_delta", {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":40}})
    + sse("message_stop", {"type":"message_stop"})
)

TEXT_SSE = (
    sse("message_start", {"type":"message_start","message":{"id":"msg_p2","usage":{
        "input_tokens":50,"output_tokens":1,
        "cache_read_input_tokens":100,"cache_creation_input_tokens":0}}})
    + sse("content_block_start", {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"It's 21C "}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"and sunny in Paris."}})
    + sse("content_block_stop", {"type":"content_block_stop","index":0})
    + sse("message_delta", {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":15}})
    + sse("message_stop", {"type":"message_stop"})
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

    def send_json(self, obj, status=200):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
            self.server.bodies.append(body)
            if self.server.mode == "error":
                self.send_json({"type": "error", "error": {
                    "type": "overloaded_error", "message": "Overloaded"}}, status=503)
                return
            if len(self.server.bodies) == 1:
                self.send_sse(TOOL_SSE)
            else:
                self.send_sse(TEXT_SSE)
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

def system_text(body):
    blocks = body.get("system") or []
    return "".join(b.get("text", "") for b in blocks if isinstance(b, dict))

def blocks_of(message):
    content = message.get("content")
    if isinstance(content, str):
        return [{"type": "text", "text": content}]
    return [b for b in (content or []) if isinstance(b, dict)]

def message_text(message):
    return "\n".join(b.get("text") or "" for b in blocks_of(message)
                     if b.get("type") == "text")

def tool_names(body):
    return [t.get("name") for t in (body.get("tools") or [])]

def block_types(messages):
    return [b.get("type") for m in messages for b in blocks_of(m)]

def chain_linear(records):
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
    server.mode = "delta"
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

        # ---------------- 剧本一：prompt 装配 + 运行时尾部 + 工具 delta ----------------
        r, sid = new_session()
        check(r.returncode == 0, "prompt.new_exit")
        path = os.path.join(tmp, sid + ".jsonl")
        server.mode = "delta"
        server.bodies = []
        r = run(["prompt", sid, "What's the weather in Paris?", "--script", PROBE,
                 "--dir", tmp], env)
        check(r.returncode == 0, "prompt.prompt_exit")

        bodies = list(server.bodies)
        check(len(bodies) == 2, "prompt.two_model_requests")
        if len(bodies) == 2:
            req1, req2 = bodies

            # ---- system：hook 改写生效；跨 turn 逐字节稳定；不含运行时动态内容 ----
            check(system_text(req1) == ASSEMBLED_MARKER,
                  "prompt.system_hook_rewrite_reaches_wire")
            check(system_text(req1) == system_text(req2),
                  "prompt.system_prefix_byte_stable")
            check(DEFAULT_PREAMBLE not in system_text(req1),
                  "prompt.system_default_preamble_replaced")
            check(RUNTIME_TAG not in system_text(req1) and RUNTIME_TAG not in system_text(req2),
                  "prompt.runtime_context_not_in_system")

            # ---- 运行时上下文：尾部 meta-user 消息（首请求即 user(input+runtime)）----
            msgs1 = req1.get("messages") or []
            check(bool(msgs1) and msgs1[0].get("role") == "user",
                  "prompt.runtime_first_message_user")
            first_text = message_text(msgs1[0])
            check(RUNTIME_TAG in first_text and "cwd: /tmp/proj" in first_text,
                  "prompt.runtime_context_at_tail_user_message")
            check("What's the weather in Paris?" in first_text,
                  "prompt.user_input_preserved_with_runtime")

            # ---- 工具 delta：INITIAL tools 数组逐字节固定（缓存前缀存活）----
            check(req1.get("tools") == req2.get("tools"),
                  "prompt.tools_array_byte_identical_across_change")
            names = tool_names(req1)
            check(REMOVED_TOOL in names and ADDED_TOOL not in names,
                  "prompt.tools_array_is_initial_loadout")
            check("tool_addition" not in block_types(msgs1) and
                  "tool_removal" not in block_types(msgs1),
                  "prompt.no_delta_blocks_in_first_request")

            # ---- 增删以 append-only 块进入尾部 user 消息（tool_result 之后）----
            msgs2 = req2.get("messages") or []
            tail = msgs2[-1] if msgs2 else {}
            types = [b.get("type") for b in blocks_of(tail)]
            check(tail.get("role") == "user" and "tool_result" in types,
                  "prompt.delta_tail_is_tool_result_user_message")
            check("tool_removal" in types and "tool_addition" in types,
                  "prompt.delta_blocks_present_in_tail")
            check(types.index("tool_removal") < types.index("tool_addition"),
                  "prompt.delta_removal_before_addition")
            removals = [b.get("name") for b in blocks_of(tail) if b.get("type") == "tool_removal"]
            additions = [b for b in blocks_of(tail) if b.get("type") == "tool_addition"]
            check(removals == [REMOVED_TOOL], "prompt.delta_removal_names")
            check(len(additions) == 1 and additions[0].get("name") == ADDED_TOOL,
                  "prompt.delta_addition_name")
            check(isinstance(additions[0].get("input_schema"), dict)
                  if additions else False, "prompt.delta_addition_carries_schema")

            # ---- 已缓存前缀不动：req1.messages 是 req2.messages 的 element-wise 前缀 ----
            me = strip_cache_control(msgs1)
            ml = strip_cache_control(msgs2)
            check(len(me) <= len(ml) and ml[:len(me)] == me,
                  "prompt.messages_append_only_prefix")

            # ---- llm/stream hook：text_delta 被变换（流式 + 落盘）----
            evs = events(r.stdout)
            streamed = "".join(e["payload"].get("delta", "")
                               for e in evs if e["type"] == "message_update")
            check(STREAM_MARKER in streamed, "prompt.llm_stream_hook_transforms_events")
            check("It's 21C" in streamed, "prompt.llm_stream_hook_keeps_payload")

            probe = next((e["payload"] for e in evs if e["type"] == "prompt_probe"), None)
            check(probe is not None, "prompt.probe_marker")
            if probe is not None:
                check(probe.get("assembleFired") == 1,
                      "prompt.assemble_hook_runs_once_per_run")
                check((probe.get("streamTransformed") or 0) >= 2,
                      "prompt.stream_hook_per_delta")
                check(probe.get("toolDeltaApplied") is True,
                      "prompt.probe_changed_tool_loadout")

        # ---- 落盘：custom_message(tool_delta) + system entry(toolsAdded/toolsRemoved) ----
        records = session_records(path)
        check(chain_linear(records), "prompt.session_linear_append_only")
        custom = [e for e in records if e.get("type") == "custom_message"
                  and e.get("customType") == "tool_delta"]
        check(len(custom) == 1, "prompt.tool_delta_custom_message_persisted")
        if custom:
            ctypes = [b.get("type") for b in (custom[0].get("content") or [])
                      if isinstance(b, dict)]
            check("tool_removal" in ctypes and "tool_addition" in ctypes,
                  "prompt.tool_delta_blocks_persisted")
        systems = [e.get("message") for e in records if e.get("type") == "message"
                   and (e.get("message") or {}).get("role") == "system"]
        check(len(systems) == 1, "prompt.tool_delta_system_entry_persisted")
        if systems:
            added = [t.get("name") for t in (systems[0].get("toolsAdded") or [])]
            removed = [t.get("name") for t in (systems[0].get("toolsRemoved") or [])]
            check(added == [ADDED_TOOL] and removed == [REMOVED_TOOL],
                  "prompt.system_entry_tools_added_removed")
        assistants = [e.get("message") for e in records if e.get("type") == "message"
                      and (e.get("message") or {}).get("role") == "assistant"]
        check(len(assistants) == 2, "prompt.two_assistants_persisted")
        if assistants:
            text = "".join(b.get("text") or "" for b in (assistants[-1].get("content") or [])
                           if isinstance(b, dict))
            check(STREAM_MARKER in text, "prompt.stream_transform_persisted")

        # ---------------- 剧本二：request-error hook 覆盖默认重试（强制 abort） ----------------
        r, sid = new_session()
        check(r.returncode == 0, "error.new_exit")
        path = os.path.join(tmp, sid + ".jsonl")
        server.mode = "error"
        server.bodies = []
        t0 = time.monotonic()
        r = run(["prompt", sid, "This request will fail.", "--script", PROBE, "--dir", tmp], env)
        elapsed = time.monotonic() - t0
        check(r.returncode == 0, "error.prompt_exit")
        check(len(server.bodies) == 1, "error.single_request_then_abort")
        check(elapsed < 3.0, "error.no_default_backoff_retry")

        evs = events(r.stdout)
        types = [e["type"] for e in evs]
        check("aborted" in types, "error.aborted_event")
        check(types.count("aborted") == 1, "error.aborted_exactly_once")
        check("retry" not in types, "error.no_retry_after_override")
        check("fatal" not in types, "error.no_fatal")
        check("agent_end" in types, "error.agent_end")
        probe = next((e["payload"] for e in evs if e["type"] == "prompt_probe"), None)
        check(probe is not None and probe.get("requestError") is not None,
              "error.probe_request_error_observed")
        if probe is not None and probe.get("requestError") is not None:
            err = probe["requestError"]
            check(err.get("attempt") == 1 and err.get("turn") == 1,
                  "error.request_error_payload_attempt_turn")
            check("503" in (err.get("error") or "") or
                  "overloaded" in (err.get("error") or "").lower(),
                  "error.request_error_payload_carries_message")
            check(err.get("action") == "abort", "error.request_error_action_abort")

        records = session_records(path)
        messages = [e.get("message") for e in records if e.get("type") == "message"]
        check(len(messages) == 1 and messages[0].get("role") == "user",
              "error.only_user_persisted")

    server.shutdown()
    print(f"\n{'ALL PASS' if FAIL == 0 else 'FAILED'} ({FAIL} failures)")
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
