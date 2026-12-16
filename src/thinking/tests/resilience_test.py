#!/usr/bin/env python3
"""M11 LLM 韧性回归：mock Anthropic SSE + harness CLI（无需真实 API key）。

剧本一（retry）：首个请求返回 HTTP 503（overloaded），第二个请求返回最终文本。
断言：进程成功完成、至少 2 个请求体、**重试请求体与失败请求体逐字节一致**（§20.3
prompt-cache 前缀稳定）、发出 `retry` AgentEvent、失败尝试不产生重复 durable 内容。

剧本二（truncation）：首个响应带 tool_use(Write) 且 stop_reason=max_tokens。
断言：工具**未执行**（无真实副作用文件）、persist 的 tool_result 为合成失败结果
（is_error=true + 固定文案）、观察事件 tool_execution_start/end 为失败态、对话
well-formed（模型下一轮拿 tool_result 后正常收尾）。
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

TRUNCATED_OUTPUT = "tool call truncated by output limit; not executed"

FAIL = 0
def check(cond, name):
    global FAIL
    print(("PASS " if cond else "FAIL ") + name)
    if not cond:
        FAIL += 1

def sse(event, data):
    return f"event: {event}\ndata: {json.dumps(data)}\n\n"

TEXT_SSE = (
    sse("message_start", {"type":"message_start","message":{"id":"msg_r2","usage":{
        "input_tokens":50,"output_tokens":1}}})
    + sse("content_block_start", {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Recovered "}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"after retry."}})
    + sse("content_block_stop", {"type":"content_block_stop","index":0})
    + sse("message_delta", {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":15}})
    + sse("message_stop", {"type":"message_stop"})
)

# 截断响应：tool_use(Write) 参数完整（salvage 不保证；安全策略仍不执行），
# message_delta.stop_reason=max_tokens 表示输出触顶。
def truncated_sse(marker_path):
    args = json.dumps({"path": marker_path, "content": "SHOULD NOT BE WRITTEN"})
    return (
        sse("message_start", {"type":"message_start","message":{"id":"msg_t1","usage":{
            "input_tokens":25,"output_tokens":1}}})
        + sse("content_block_start", {"type":"content_block_start","index":0,"content_block":{
            "type":"tool_use","id":"toolu_trunc","name":"Write","input":{}}})
        + sse("content_block_delta", {"type":"content_block_delta","index":0,
            "delta":{"type":"input_json_delta","partial_json":args}})
        + sse("content_block_stop", {"type":"content_block_stop","index":0})
        + sse("message_delta", {"type":"message_delta","delta":{"stop_reason":"max_tokens"},
            "usage":{"output_tokens":40}})
        + sse("message_stop", {"type":"message_stop"})
    )


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send_json(self, obj, status=200):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def send_sse(self, payload):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for frame in payload.split("\n\n"):
            if not frame:
                continue
            self.wfile.write((frame + "\n\n").encode())
            self.wfile.flush()
            time.sleep(0.005)

    def do_POST(self):
        try:
            raw = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            self.server.raw_bodies.append(raw)  # 原始字节：逐字节重发断言
            try:
                body = json.loads(raw)
            except json.JSONDecodeError:
                body = {}
            self.server.bodies.append(body)
            mode = getattr(self.server, "mode", "default")
            if mode == "retry":
                if self.server.retry_hits == 0:
                    self.server.retry_hits += 1
                    self.send_json({"type": "error", "error": {
                        "type": "overloaded_error", "message": "Overloaded"}}, status=503)
                    return
                self.server.retry_hits += 1
                self.send_sse(TEXT_SSE)
                return
            if mode == "retry_after":
                if self.server.retry_hits == 0:
                    self.server.retry_hits += 1
                    body = json.dumps({"type": "error", "error": {
                        "type": "rate_limit_error", "message": "Rate limited"}}).encode()
                    self.send_response(429)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Retry-After", "2")
                    self.send_header("x-request-id", "req_429")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.server.retry_hits += 1
                self.send_sse(TEXT_SSE)
                return
            if mode == "truncate":
                has_tool_result = any(
                    isinstance(m.get("content"), list)
                    and any(b.get("type") == "tool_result" for b in m["content"])
                    for m in body.get("messages", [])
                )
                self.send_sse(TEXT_SSE if has_tool_result
                              else truncated_sse(self.server.trunc_marker))
                return
            self.send_json({"error": "unexpected mode"}, status=500)
        except (BrokenPipeError, ConnectionResetError):
            pass


def run(args, env, timeout=60):
    return subprocess.run([HARNESS] + args, capture_output=True, text=True, env=env, timeout=timeout, cwd=ROOT)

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

def session_messages(path):
    return [json.loads(l)["message"] for l in open(path) if l.strip()
            and json.loads(l).get("type") == "message"]

def pi_tool_result_text(msg):
    """pi toolResult entry 的文本面（content 为 [{type:"text",text:...}]）。"""
    return "".join(b.get("text", "") for b in (msg.get("content") or [])
                   if isinstance(b, dict) and b.get("type") == "text")


def main():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.bodies = []
    server.raw_bodies = []
    server.mode = "default"
    server.retry_hits = 0
    server.trunc_marker = ""
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()

    with tempfile.TemporaryDirectory() as tmp:
        env = dict(os.environ,
                   ANTHROPIC_BASE_URL=f"http://127.0.0.1:{port}",
                   ANTHROPIC_API_KEY="test-key",
                   ANTHROPIC_MODEL="claude-test",
                   HARNESS_SESSIONS=tmp)

        # ---- 剧本一：503 瞬态错误 → 有界重试 → 同一字节请求体重发 → 成功 ----
        r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], env)
        check(r.returncode == 0, "retry.new_exit")
        sid = json.loads(r.stdout.strip())["id"]
        path = os.path.join(tmp, sid + ".jsonl")

        server.mode = "retry"
        server.retry_hits = 0
        server.bodies = []
        server.raw_bodies = []
        r = run(["prompt", sid, "Say hello after the hiccup.", "--script", AGENT, "--dir", tmp], env)
        check(r.returncode == 0, "retry.prompt_exit")

        raws = list(server.raw_bodies)
        bodies = list(server.bodies)
        check(len(raws) >= 2 and len(bodies) >= 2, "retry.two_requests_captured")
        check(len(raws) == 2 and raws[0] == raws[1], "retry.body_byte_identical")
        check(len(bodies) == 2 and bodies[0] == bodies[1], "retry.body_structurally_identical")

        evs = events(r.stdout)
        types = [e["type"] for e in evs]
        check("agent_end" in types and "fatal" not in types, "retry.completes_without_fatal")
        retries = [e for e in evs if e["type"] == "retry"]
        check(len(retries) == 1, "retry.event_emitted_once")
        if retries:
            p = retries[0].get("payload", {})
            check(p.get("attempt") == 1, "retry.event_attempt_1")
            check(isinstance(p.get("delayMs"), int) and 500 <= p["delayMs"] <= 1000,
                  "retry.event_delay_jittered_base")
            check("overloaded" in (p.get("reason") or "").lower()
                  or "503" in (p.get("reason") or ""), "retry.event_reason")
        text = "".join(e["payload"].get("delta", "") for e in evs if e["type"] == "message_update")
        check("Recovered after retry." in text, "retry.final_text_streamed")
        # 失败尝试不落盘：仅一条 assistant 消息（重试前不持久化）
        msgs = session_messages(path)
        check(sum(1 for m in msgs if m["role"] == "assistant") == 1, "retry.single_durable_assistant")
        check(sum(1 for e in evs if e["type"] == "usage") == 1, "retry.failed_attempt_usage_discarded")

        # ---- 剧本一-b：429 + Retry-After 驱动退避下界（结构化错误字段传导）----
        r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], env)
        check(r.returncode == 0, "retry_after.new_exit")
        sid_ra = json.loads(r.stdout.strip())["id"]
        server.mode = "retry_after"
        server.retry_hits = 0
        server.bodies = []
        server.raw_bodies = []
        t0 = time.monotonic()
        r = run(["prompt", sid_ra, "Say hello after 429.", "--script", AGENT, "--dir", tmp], env)
        elapsed_ra = time.monotonic() - t0
        check(r.returncode == 0, "retry_after.prompt_exit")
        evs_ra = events(r.stdout)
        retries_ra = [e for e in evs_ra if e["type"] == "retry"]
        check(len(retries_ra) == 1, "retry_after.event_emitted_once")
        if retries_ra:
            p = retries_ra[0].get("payload", {})
            check(p.get("delayMs") == 2000, "retry_after.delay_honors_header")
            check("429" in (p.get("reason") or ""), "retry_after.reason_reports_429")
        check(elapsed_ra >= 1.8, "retry_after.slept_for_header_delay")
        check(any(e["type"] == "agent_end" for e in evs_ra), "retry_after.completes")

        # ---- 剧本二：max_tokens 截断 + tool_use → 不执行工具，合成失败 tool_result ----
        r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], env)
        check(r.returncode == 0, "trunc.new_exit")
        sid2 = json.loads(r.stdout.strip())["id"]
        path2 = os.path.join(tmp, sid2 + ".jsonl")
        marker = os.path.join(tmp, "truncated-side-effect.txt")
        if os.path.exists(marker):
            os.unlink(marker)

        server.mode = "truncate"
        server.trunc_marker = marker
        server.bodies = []
        server.raw_bodies = []
        r = run(["prompt", sid2, "Write the marker file.", "--script", AGENT, "--dir", tmp], env)
        check(r.returncode == 0, "trunc.prompt_exit")
        check(not os.path.exists(marker), "trunc.tool_not_executed_no_side_effect")

        evs2 = events(r.stdout)
        tstart = [e for e in evs2 if e["type"] == "tool_execution_start"
                  and e["payload"].get("toolName") == "Write"]
        tends = [e for e in evs2 if e["type"] == "tool_execution_end"
                 and e["payload"].get("toolName") == "Write"]
        check(len(tstart) == 1 and len(tends) == 1, "trunc.tool_events_reflect_skip")
        if tends:
            payload = tends[0].get("payload", {})
            check(payload.get("isError") is True
                  and (payload.get("result") or {}).get("output") == TRUNCATED_OUTPUT,
                  "trunc.tool_event_is_error_synthetic")
        check(all(e["payload"].get("isError") is not False for e in tends),
              "trunc.no_successful_tool_result")

        # 落盘面：assistant stopReason=max_tokens + tool_use；user tool_result 为合成失败结果
        msgs2 = session_messages(path2)
        asst = [m for m in msgs2 if m["role"] == "assistant" and m.get("stopReason") == "max_tokens"]
        check(len(asst) == 1, "trunc.assistant_stop_reason_persisted")
        if asst:
            tool_uses = [b for b in asst[0].get("content", []) if b.get("type") == "tool_use"]
            check(len(tool_uses) == 1 and tool_uses[0].get("name") == "Write"
                  and tool_uses[0].get("id") == "toolu_trunc", "trunc.assistant_tool_use_persisted")
        # pi 落盘将 tool_result 归一为 role="toolResult" entry（M10 保真形状）
        tr_users = [m for m in msgs2 if m.get("role") == "toolResult"
                    and m.get("toolCallId") == "toolu_trunc"
                    and m.get("isError") is True
                    and pi_tool_result_text(m) == TRUNCATED_OUTPUT]
        check(len(tr_users) == 1, "trunc.synthetic_tool_result_persisted")

        # wire 面：第二请求回填的 tool_result 即合成失败结果（模型可见错误面）
        last = server.bodies[-1] if server.bodies else {}
        wire_results = [b for m in last.get("messages", []) for b in (m.get("content") or [])
                        if isinstance(b, dict) and b.get("type") == "tool_result"]
        check(len(wire_results) == 1
              and wire_results[0].get("content") == TRUNCATED_OUTPUT
              and wire_results[0].get("is_error") is True,
              "trunc.synthetic_result_reaches_wire")
        # 对话继续：模型收到 tool_result 后正常收尾（2 个请求、最终文本落盘）
        check(len(server.bodies) == 2, "trunc.followup_turn_ran")
        final_text = "".join(e["payload"].get("delta", "") for e in evs2 if e["type"] == "message_update")
        check("Recovered after retry." in final_text, "trunc.final_text_after_failed_tool")
        check(sum(1 for m in msgs2 if m["role"] == "assistant") == 2,
              "trunc.conversation_well_formed_two_assistants")

    server.shutdown()
    print(f"\n{'ALL PASS' if FAIL == 0 else 'FAILED'} ({FAIL} failures)")
    return 0 if FAIL == 0 else 1

if __name__ == "__main__":
    sys.exit(main())
