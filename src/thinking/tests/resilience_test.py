#!/usr/bin/env python3
"""M11 LLM 韧性回归：mock Anthropic SSE + harness CLI（无需真实 API key）。

剧本一（retry）：首个请求返回 HTTP 503（overloaded），第二个请求返回最终文本。
断言：进程成功完成、至少 2 个请求体、**重试请求体与失败请求体逐字节一致**（§20.3
prompt-cache 前缀稳定）、发出 `retry` AgentEvent、失败尝试不产生重复 durable 内容。

剧本二（truncation）：首个响应带 tool_use(Write) 且 stop_reason=max_tokens。
断言：工具**未执行**（无真实副作用文件）、persist 的 tool_result 为合成失败结果
（is_error=true + 固定文案）、观察事件 tool_execution_start/end 为失败态、对话
well-formed（模型下一轮拿 tool_result 后正常收尾）。

剧本三（committed boundary，§20.3 流级重试边界）：响应流出 text_delta "partial answer"
后直接断连（无终止事件 → 引擎合成 errorType:"stream"，属可重试类）。
断言：**不自动重试**（server 只收到 1 个请求、`retry` 事件 0 次）、`retry_suppressed`
事件 1 次且 payload.streamedOutput === true、进程退出码非 0、`fatal` 事件 message 含
"not retried"、半截内容不落盘（durable assistant 0 条，与既有 fatal 行为一致）。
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

# 已提交输出后截断：流出一段 text_delta 后直接断连（无 content_block_stop / message_delta /
# message_stop）→ 引擎终态校验合成 errorType:"stream"（可重试类）。用于剧本三：证明
# 流级重试边界生效（首个非空 delta 之后的可重试错误不自动重放）。
TRUNC_AFTER_TEXT_SSE = (
    sse("message_start", {"type":"message_start","message":{"id":"msg_c1","usage":{
        "input_tokens":50,"output_tokens":1}}})
    + sse("content_block_start", {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial answer"}})
)
PARTIAL_TEXT = "partial answer"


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
            if mode == "trunc_after_text":
                # 每次都断连（不区分 hits）：若业务层错误地重放，raw_bodies 会多于 1 条。
                self.send_sse(TRUNC_AFTER_TEXT_SSE)
                return
            if mode == "fatal_code":
                # 429 + invalid_api_key：仅看 HTTP 状态会判 retryable（应重试）；业务码表的 fatal 必须
                # 把它判成 fatal → 不重试。码与 message 都刻意不命中任何文案正则
                # （quota/rate limit/...）：只有业务码通道能得出 fatal——清空码表则落 429 → retryable。
                self.send_json({"error": {"code": "invalid_api_key",
                                          "message": "Request rejected for this account"}}, status=429)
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

        # ---- 剧本三：已提交输出后流截断（errorType:"stream"，可重试类）→ 不自动重试 ----
        r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], env)
        check(r.returncode == 0, "boundary.new_exit")
        sid3 = json.loads(r.stdout.strip())["id"]
        path3 = os.path.join(tmp, sid3 + ".jsonl")

        server.mode = "trunc_after_text"
        server.bodies = []
        server.raw_bodies = []
        # 配下降级链：已提交输出后的失败也不得切模型重放（streamTurnWithFallback 同受边界约束）
        r = run(["prompt", sid3, "Answer then get cut off.", "--script", AGENT, "--dir", tmp,
                 "--fallback-models", "fallback-model-a,fallback-model-b"], env)
        check(r.returncode != 0, "boundary.prompt_exit_nonzero")

        evs3 = events(r.stdout)
        types3 = [e["type"] for e in evs3]
        # 已流出非空 text_delta 是边界的前提（否则剧本退化为剧本一语义）
        text3 = "".join(e["payload"].get("delta", "") for e in evs3 if e["type"] == "message_update")
        check(PARTIAL_TEXT in text3, "boundary.partial_text_streamed")
        # 不重试、不降级：server 只收到 1 个请求；retry / model_fallback 事件 0 次；retry_suppressed 1 次且带标记
        check(len(server.raw_bodies) == 1, "boundary.single_request_no_replay")
        check(not any(e["type"] == "retry" for e in evs3), "boundary.no_retry_event")
        check(not any(e["type"] == "model_fallback" for e in evs3), "boundary.no_model_fallback_event")
        suppressed = [e for e in evs3 if e["type"] == "retry_suppressed"]
        check(len(suppressed) == 1, "boundary.retry_suppressed_once")
        if suppressed:
            p = suppressed[0].get("payload", {})
            check(p.get("streamedOutput") is True, "boundary.retry_suppressed_flagged")
            check(p.get("attempt") == 1, "boundary.retry_suppressed_attempt_1")
            check("stream ended" in (p.get("reason") or ""), "boundary.retry_suppressed_reason_keeps_original")
        # 以 fatal 终止（turn 失败），message 含边界文案与原始错误文案
        check("fatal" in types3 and "agent_end" not in types3, "boundary.fatal_terminates_run")
        fatals = [e for e in evs3 if e["type"] == "fatal"]
        if fatals:
            msg = fatals[0].get("payload", {}).get("message", "")
            check("not retried" in msg, "boundary.fatal_message_not_retried")
            check("stream ended" in msg, "boundary.fatal_message_keeps_original")
        # 半截内容不落盘（与既有 fatal 行为一致）：durable assistant 0 条
        msgs3 = session_messages(path3)
        check(sum(1 for m in msgs3 if m["role"] == "assistant") == 0, "boundary.no_durable_assistant")
        # 失败尝试的半截用量不计入（无 usage 事件）
        check(not any(e["type"] == "usage" for e in evs3), "boundary.usage_not_recorded")

        # 剧本一回归：边界不影响「未提交输出前」的重试行为（503 → retry → 成功 仍全绿）
        server.mode = "retry"
        server.retry_hits = 0
        server.bodies = []
        server.raw_bodies = []
        r = run(["prompt", sid3, "Say hello after the hiccup, again.", "--script", AGENT, "--dir", tmp], env)
        check(r.returncode == 0, "boundary.pre_commit_retry_still_works_exit")
        check(len(server.raw_bodies) == 2 and server.raw_bodies[0] == server.raw_bodies[1],
              "boundary.pre_commit_retry_still_replays_identical_body")
        evs3b = events(r.stdout)
        check(sum(1 for e in evs3b if e["type"] == "retry") == 1
              and not any(e["type"] == "retry_suppressed" for e in evs3b),
              "boundary.pre_commit_retry_event_once_no_suppress")
        check("fatal" not in [e["type"] for e in evs3b], "boundary.pre_commit_retry_completes")

        # ---- 剧本四：业务码优先于 HTTP 状态（429 + invalid_api_key → fatal，不重试）----
        # 只靠 HTTP 状态 429 会判 retryable（重试到 maxRetries=5）；业务码表把 invalid_api_key 判成
        # fatal → 只发 1 次。码与 message 均不命中任何文案正则 → 清空码表则本剧 FAIL（429→retryable）。
        # 不配降级链（fatal 按 M15-c 设计仍可降级；本剧只钉「不重试」）。
        r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], env)
        check(r.returncode == 0, "quota.new_exit")
        sid4 = json.loads(r.stdout.strip())["id"]
        server.mode = "fatal_code"
        server.bodies = []
        server.raw_bodies = []
        r = run(["prompt", sid4, "Answer if you can.", "--script", AGENT, "--dir", tmp], env)
        check(r.returncode != 0, "quota.prompt_exit_nonzero")
        evs4 = events(r.stdout)
        types4 = [e["type"] for e in evs4]
        check(len(server.raw_bodies) == 1, "quota.single_request_no_retry")
        check(not any(e["type"] == "retry" for e in evs4), "quota.no_retry_event")
        check(not any(e["type"] == "retry_suppressed" for e in evs4), "quota.no_retry_suppressed")
        check("fatal" in types4 and "agent_end" not in types4, "quota.fatal_terminates_run")
        fatals4 = [e for e in evs4 if e["type"] == "fatal"]
        if fatals4:
            msg4 = (fatals4[0].get("payload") or {}).get("message") or ""
            check("invalid_api_key" in msg4, "quota.fatal_message_has_code")
        # 反向对照：同一 429 若业务码是 rate_limit_exceeded（可重试码）→ 会重试。由剧本一-b 的
        # retry_after 场景覆盖（429 + rate_limit_error → 重试成功），两者并立证明业务码确实参与分类。

    server.shutdown()
    print(f"\n{'ALL PASS' if FAIL == 0 else 'FAILED'} ({FAIL} failures)")
    return 0 if FAIL == 0 else 1

if __name__ == "__main__":
    sys.exit(main())
