#!/usr/bin/env python3
"""M12 上下文管理回归：mock Anthropic SSE + harness CLI（无需真实 API key）。

剧本一（threshold compaction）：小 contextWindow 配置下，首 turn 模型 tool_use →
工具结果落盘后上下文越过阈值 → 下一 turn 请求前触发 compaction。断言：
  - 落盘 `compaction` entry（summary + firstKeptEntryId 指向真实 entry + tokensBefore）；
  - 摘要请求**无任何 cache_control**（cacheRetention none，不污染 prompt cache）；
  - 压缩后请求体 = summary + 保留段（不含被摘要掉的原历史），且正常断点恢复；
  - 发出 `compaction` AgentEvent（reason=threshold）。

剧本二（overflow recovery）：首请求返回 context overflow（prompt too long），
触发一次 compact-and-retry。断言：一次恢复即收敛（2 个正常请求 + 1 个摘要请求）、
compaction entry 落盘、事件 reason=overflow、无 fatal。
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

SUMMARY_TEXT = "SUMMARY-OK: goal, progress, and next steps were compacted."
FINAL_TEXT = "Final answer after compaction."

FAIL = 0
def check(cond, name):
    global FAIL
    print(("PASS " if cond else "FAIL ") + name)
    if not cond:
        FAIL += 1

def sse(event, data):
    return f"event: {event}\ndata: {json.dumps(data)}\n\n"

# 首响应：tool_use(get_weather)，usage 记成「已计量前缀 6100 tokens」（压缩阈值基）。
# 阈值口径（M12+）：window 40000 − reserve(max(100, 21K)=21K) − buffer 13K = 6000。

# 剧本八专用：city 填 8000 字符（tool_use 参数 + tool_result 回显都计入 tokenmeter 的
# blocksTokens 口径）→ 该工具批 ≈4K tokens。公告（custom_message）与 compaction entry 在
# estimateEntryTokens 里计 0，切点窗口由「公告前最近边界（Paris tool_use）」与「公告后
# 累计」之差撑宽，8b 的 keepRecent 不必贴边。
TOOL_SSE = (
    sse("message_start", {"type": "message_start", "message": {"id": "msg_t", "usage": {
        "input_tokens": 6100, "output_tokens": 1,
        "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}}})
    + sse("content_block_start", {"type": "content_block_start", "index": 0,
        "content_block": {"type": "tool_use", "id": "toolu_c1", "name": "get_weather", "input": {}}})
    + sse("content_block_delta", {"type": "content_block_delta", "index": 0,
        "delta": {"type": "input_json_delta", "partial_json": "{\"city\":\"Paris\"}"}})
    + sse("content_block_stop", {"type": "content_block_stop", "index": 0})
    + sse("message_delta", {"type": "message_delta", "delta": {"stop_reason": "tool_use"},
        "usage": {"output_tokens": 40}})
    + sse("message_stop", {"type": "message_stop"})
)
BIG_TOOL_SSE = (
    sse("message_start", {"type": "message_start", "message": {"id": "msg_b", "usage": {
        "input_tokens": 6100, "output_tokens": 1,
        "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}}})
    + sse("content_block_start", {"type": "content_block_start", "index": 0,
        "content_block": {"type": "tool_use", "id": "toolu_b1", "name": "get_weather", "input": {}}})
    + sse("content_block_delta", {"type": "content_block_delta", "index": 0,
        "delta": {"type": "input_json_delta", "partial_json": "{\"city\":\"P" + "p" * 8000 + "\"}"}})
    + sse("content_block_stop", {"type": "content_block_stop", "index": 0})
    + sse("message_delta", {"type": "message_delta", "delta": {"stop_reason": "tool_use"},
        "usage": {"output_tokens": 40}})
    + sse("message_stop", {"type": "message_stop"})
)
TEXT_SSE = (
    sse("message_start", {"type": "message_start", "message": {"id": "msg_x", "usage": {
        "input_tokens": 500, "output_tokens": 1}}})
    + sse("content_block_start", {"type": "content_block_start", "index": 0,
        "content_block": {"type": "text", "text": ""}})
    + sse("content_block_delta", {"type": "content_block_delta", "index": 0,
        "delta": {"type": "text_delta", "text": FINAL_TEXT}})
    + sse("content_block_stop", {"type": "content_block_stop", "index": 0})
    + sse("message_delta", {"type": "message_delta", "delta": {"stop_reason": "end_turn"},
        "usage": {"output_tokens": 20}})
    + sse("message_stop", {"type": "message_stop"})
)
# 溢出在已流出部分文本之后才以 error 帧到达（流级重试边界的溢出例外：仍走 compact-and-retry）。
OVERFLOW_AFTER_TEXT_SSE = (
    sse("message_start", {"type": "message_start", "message": {"id": "msg_o", "usage": {
        "input_tokens": 500, "output_tokens": 1}}})
    + sse("content_block_start", {"type": "content_block_start", "index": 0,
        "content_block": {"type": "text", "text": ""}})
    + sse("content_block_delta", {"type": "content_block_delta", "index": 0,
        "delta": {"type": "text_delta", "text": "partial before overflow"}})
    + sse("error", {"type": "error", "error": {
        "type": "invalid_request_error",
        "message": "prompt is too long: 250000 tokens > 200000 maximum"}})
)
SUMMARY_SSE = (
    sse("message_start", {"type": "message_start", "message": {"id": "msg_s", "usage": {
        "input_tokens": 60, "output_tokens": 1}}})
    + sse("content_block_start", {"type": "content_block_start", "index": 0,
        "content_block": {"type": "text", "text": ""}})
    + sse("content_block_delta", {"type": "content_block_delta", "index": 0,
        "delta": {"type": "text_delta", "text": SUMMARY_TEXT}})
    + sse("content_block_stop", {"type": "content_block_stop", "index": 0})
    + sse("message_delta", {"type": "message_delta", "delta": {"stop_reason": "end_turn"},
        "usage": {"output_tokens": 25}})
    + sse("message_stop", {"type": "message_stop"})
)


def tool_sse(city, with_usage=True):
    """tool_use 响应（input 约 5K chars：每 turn 约 2.5K token 增量，避免薄边际估算；
    且消息对远小于阈值，压缩后保留段不会单独越阈）。with_usage=False 模拟不回传
    usage 的 wire（bailian/deepseek 事故面）。"""
    big_input = json.dumps({"city": city + "-" + "x" * 5000})
    start_usage = (
        {"usage": {"input_tokens": 100, "output_tokens": 1}} if with_usage else {}
    )
    return (
        sse("message_start", {"type": "message_start", "message": dict({"id": "msg_n"}, **start_usage)})
        + sse("content_block_start", {"type": "content_block_start", "index": 0,
            "content_block": {"type": "tool_use", "id": "toolu_n", "name": "get_weather", "input": {}}})
        + sse("content_block_delta", {"type": "content_block_delta", "index": 0,
            "delta": {"type": "input_json_delta", "partial_json": big_input}})
        + sse("content_block_stop", {"type": "content_block_stop", "index": 0})
        + sse("message_delta", {"type": "message_delta", "delta": {"stop_reason": "tool_use"}},)
        + sse("message_stop", {"type": "message_stop"})
    )


def text_sse(with_usage=True):
    start_usage = (
        {"usage": {"input_tokens": 100, "output_tokens": 1}} if with_usage else {}
    )
    delta_usage = {"usage": {"output_tokens": 20}} if with_usage else {}
    return (
        sse("message_start", {"type": "message_start", "message": dict({"id": "msg_x"}, **start_usage)})
        + sse("content_block_start", {"type": "content_block_start", "index": 0,
            "content_block": {"type": "text", "text": ""}})
        + sse("content_block_delta", {"type": "content_block_delta", "index": 0,
            "delta": {"type": "text_delta", "text": FINAL_TEXT}})
        + sse("content_block_stop", {"type": "content_block_stop", "index": 0})
        + sse("message_delta", {"type": "message_delta", "delta": {"stop_reason": "end_turn"},
            **delta_usage})
        + sse("message_stop", {"type": "message_stop"})
    )


def has_cache_control(obj):
    if isinstance(obj, dict):
        return "cache_control" in obj or any(has_cache_control(v) for v in obj.values())
    if isinstance(obj, list):
        return any(has_cache_control(v) for v in obj)
    return False


def system_texts(body):
    """wire system 的全部文本面（block 数组与字符串两种承载）。"""
    s = body.get("system")
    if isinstance(s, str):
        return s
    if isinstance(s, list):
        return "".join(b.get("text", "") for b in s if isinstance(b, dict) and b.get("type") == "text")
    return ""


def message_texts(body):
    """wire messages 的全部 text 面（block 数组与字符串两种承载）。"""
    out = []
    for message in body.get("messages") or []:
        content = message.get("content")
        if isinstance(content, str):
            out.append(content)
        elif isinstance(content, list):
            for block in content:
                if isinstance(block, dict) and block.get("type") == "text":
                    out.append(block.get("text") or "")
    return out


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
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
            self.server.bodies.append(body)
            # 摘要请求由布局识别：cacheRetention=none → 全请求体无 cache_control。
            if not has_cache_control(body):
                self.server.summary_requests += 1
                if self.server.mode == "compact_fail":
                    self.send_json({"type": "error", "error": {
                        "type": "overloaded_error", "message": "summary backend down"}},
                        status=500)
                    return
                self.send_sse(SUMMARY_SSE)
                return
            self.server.normal_requests += 1
            mode = self.server.mode
            if mode == "ok":
                self.send_sse(TEXT_SSE)
            elif mode == "threshold":
                self.send_sse(TOOL_SSE if self.server.normal_requests == 1 else TEXT_SSE)
            elif mode == "no_usage":
                # 全程不回传 usage（bailian/deepseek 事故面）；tool_use 增量每次约 2.5K token，
                # 第 4 次普通请求前跨阈压缩一次，随后 TEXT 收尾。
                n = self.server.normal_requests
                self.send_sse(text_sse(with_usage=False) if n >= 4
                              else tool_sse(f"Paris-{n}", with_usage=False))
            elif mode == "compact_fail":
                # 摘要请求恒 500 → 连续失败熔断面；第 3 次失败后不再有摘要请求。
                n = self.server.normal_requests
                self.send_sse(text_sse(with_usage=False) if n >= 3
                              else tool_sse(f"Berlin-{n}", with_usage=False))
            elif mode == "rapid_refill":
                # 每次压缩后上下文需两个工具轮重新跨阈（仍 <3 → 计 refill）；
                # 第 4 次触发（即连续第 3 次 refill）被熔断拦下，其后普通请求给 TEXT 收尾。
                n = self.server.normal_requests
                self.send_sse(text_sse(with_usage=False) if n >= 8
                              else tool_sse(f"Lyon-{n}", with_usage=False))
            elif mode == "overflow":
                if self.server.normal_requests == 1:
                    self.send_json({"type": "error", "error": {
                        "type": "invalid_request_error",
                        "message": "prompt is too long: 250000 tokens > 200000 maximum"}},
                        status=400)
                else:
                    self.send_sse(TEXT_SSE)
            elif mode == "reannounce_a":
                # 首轮大 city TOOL（usage 计量基线 6100 tokens + 大工具批 > 阈值 6000）→
                # 压缩①注入公告；其后普通请求 TEXT 收尾。
                self.send_sse(BIG_TOOL_SSE if self.server.normal_requests == 1 else text_sse())
            elif mode == "reannounce_b":
                # resume 后第二次压缩：首轮 TOOL（制造工具批后的检查点），其后 TEXT 收尾。
                n = self.server.normal_requests
                self.send_sse(tool_sse("RB") if n == 1 else text_sse())
            elif mode == "overflow_after_text":
                if self.server.normal_requests == 1:
                    self.send_sse(OVERFLOW_AFTER_TEXT_SSE)
                else:
                    self.send_sse(TEXT_SSE)
            else:
                self.send_json({"error": "unexpected mode"}, status=500)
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

def message_text(message):
    content = message.get("content")
    if isinstance(content, str):
        return content
    return "".join(b.get("text", "") for b in (content or [])
                   if isinstance(b, dict) and b.get("type") == "text")


def main():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.bodies = []
    server.mode = "ok"
    server.normal_requests = 0
    server.summary_requests = 0
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()

    with tempfile.TemporaryDirectory() as tmp:
        base_env = dict(os.environ,
                        ANTHROPIC_BASE_URL=f"http://127.0.0.1:{port}",
                        ANTHROPIC_API_KEY="test-key",
                        ANTHROPIC_MODEL="claude-test",
                        HARNESS_SESSIONS=tmp)
        # 小窗口：阈值 = 40000 − max(100, outputReserve=21K) − buffer 13K = 6000；
        # keepRecent 20 → 切点落在最近 user/assistant 边界。
        small_env = dict(base_env,
                         HARNESS_CONTEXT_WINDOW="40000",
                         HARNESS_RESERVE_TOKENS="100",
                         HARNESS_KEEP_RECENT_TOKENS="20")

        # ---------------- 剧本一：阈值 compaction ----------------
        r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], base_env)
        check(r.returncode == 0, "threshold.new_exit")
        sid = json.loads(r.stdout.strip())["id"]
        path = os.path.join(tmp, sid + ".jsonl")

        question = "ORIGINAL-HISTORY-MARKER What's the weather in Paris?"
        server.mode = "threshold"
        server.bodies = []
        server.normal_requests = 0
        server.summary_requests = 0
        r = run(["prompt", sid, question, "--script", AGENT, "--dir", tmp], small_env)
        check(r.returncode == 0, "threshold.prompt_exit")

        bodies = list(server.bodies)
        check(server.normal_requests == 2, "threshold.two_normal_requests")
        check(server.summary_requests == 1, "threshold.one_summary_request")
        check(len(bodies) == 3, "threshold.three_total_requests")

        # 摘要请求：无任何 cache_control（不污染 prompt cache），且确实在总结原历史。
        if len(bodies) >= 3:
            summary_body = bodies[1]
            post_body = bodies[2]
            check(not has_cache_control(summary_body), "threshold.summary_request_no_cache_control")
            check("".join(message_texts(summary_body)).find("ORIGINAL-HISTORY-MARKER") >= 0,
                  "threshold.summary_sees_original_history")
            # 压缩后请求：summary + 保留段，不含被摘要掉的原问题。
            post_text = "\n".join(message_texts(post_body))
            check(SUMMARY_TEXT in post_text, "threshold.post_request_has_summary")
            check("ORIGINAL-HISTORY-MARKER" not in post_text,
                  "threshold.post_request_drops_summarized_prefix")
            check(has_cache_control(post_body), "threshold.post_request_cache_control_restored")
            check(has_cache_control(bodies[0]), "threshold.first_request_cache_control")

        # 落盘：compaction entry（summary/firstKeptEntryId/tokensBefore/details）。
        records = session_records(path)
        compactions = [e for e in records if e.get("type") == "compaction"]
        check(len(compactions) == 1, "threshold.compaction_entry_persisted")
        ids = {e.get("id") for e in records if e.get("type") != "session"}
        if compactions:
            comp = compactions[0]
            check(comp.get("summary") == SUMMARY_TEXT, "threshold.compaction_summary")
            check(comp.get("firstKeptEntryId") in ids,
                  "threshold.compaction_first_kept_entry_exists")
            check(isinstance(comp.get("tokensBefore"), int) and comp["tokensBefore"] >= 6000,
                  "threshold.compaction_tokens_before_usage_based")
            check(isinstance(comp.get("details"), dict)
                  and "readFiles" in comp["details"] and "modifiedFiles" in comp["details"],
                  "threshold.compaction_details_files")
            # 保留段起点是消息边界（assistant 或 user），不是 toolResult。
            kept = next((e for e in records if e.get("id") == comp.get("firstKeptEntryId")), None)
            check(kept is not None and kept.get("type") == "message"
                  and kept["message"].get("role") in ("user", "assistant"),
                  "threshold.first_kept_is_message_boundary")

        evs = events(r.stdout)
        types = [e["type"] for e in evs]
        check("fatal" not in types, "threshold.no_fatal")
        comp_events = [e for e in evs if e["type"] == "compaction"]
        check(len(comp_events) == 1, "threshold.compaction_event_once")
        if comp_events:
            payload = comp_events[0].get("payload", {})
            check(payload.get("reason") == "threshold", "threshold.event_reason")
            check(isinstance(payload.get("tokensBefore"), int), "threshold.event_tokens_before")
            check(payload.get("firstKeptEntryId") in ids, "threshold.event_first_kept_entry")
        streamed = "".join(e["payload"].get("delta", "") for e in evs if e["type"] == "message_update")
        check(FINAL_TEXT in streamed, "threshold.final_text_after_compaction")

        # ---------------- 剧本二：overflow compact-and-retry（一次为限） ----------------
        r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], base_env)
        check(r.returncode == 0, "overflow.new_exit")
        sid2 = json.loads(r.stdout.strip())["id"]
        path2 = os.path.join(tmp, sid2 + ".jsonl")

        seed = "SEED-QUESTION what is the project about?"
        server.mode = "ok"
        r = run(["prompt", sid2, seed, "--script", AGENT, "--dir", tmp], small_env)
        check(r.returncode == 0, "overflow.seed_exit")

        long_prompt = "Continue the work after the overflow. " * 10
        server.mode = "overflow"
        server.bodies = []
        server.normal_requests = 0
        server.summary_requests = 0
        r = run(["prompt", sid2, long_prompt, "--script", AGENT, "--dir", tmp], small_env)
        check(r.returncode == 0, "overflow.prompt_exit")

        bodies = list(server.bodies)
        check(server.normal_requests == 2, "overflow.one_recovery_two_normal_requests")
        check(server.summary_requests == 1, "overflow.one_summary_request")
        check(len(bodies) == 3, "overflow.three_total_requests")
        if len(bodies) >= 3:
            check(has_cache_control(bodies[0]), "overflow.first_request_cache_control")
            check(not has_cache_control(bodies[1]), "overflow.summary_request_no_cache_control")
            check(has_cache_control(bodies[2]), "overflow.retry_request_cache_control")
            summary_text = "\n".join(message_texts(bodies[1]))
            check("SEED-QUESTION" in summary_text, "overflow.summary_sees_pre_cut_history")
            retry_text = "\n".join(message_texts(bodies[2]))
            check(SUMMARY_TEXT in retry_text, "overflow.retry_request_has_summary")
            check(long_prompt in retry_text, "overflow.retry_request_keeps_recent_user")
            check("SEED-QUESTION" not in retry_text, "overflow.retry_request_drops_summarized_prefix")

        records2 = session_records(path2)
        compactions2 = [e for e in records2 if e.get("type") == "compaction"]
        check(len(compactions2) == 1, "overflow.compaction_entry_persisted")
        ids2 = {e.get("id") for e in records2 if e.get("type") != "session"}
        long_entry = next((e for e in records2
                           if e.get("type") == "message"
                           and message_text(e.get("message") or {}) == long_prompt), None)
        if compactions2:
            comp2 = compactions2[0]
            check(comp2.get("summary") == SUMMARY_TEXT, "overflow.compaction_summary")
            check(comp2.get("firstKeptEntryId") in ids2, "overflow.first_kept_entry_exists")
            if long_entry is not None:
                check(comp2.get("firstKeptEntryId") == long_entry.get("id"),
                      "overflow.first_kept_is_recent_user")

        evs2 = events(r.stdout)
        types2 = [e["type"] for e in evs2]
        check("fatal" not in types2, "overflow.no_fatal")
        check("context_overflow" in types2, "overflow.overflow_event_emitted")
        comp_events2 = [e for e in evs2 if e["type"] == "compaction"]
        check(len(comp_events2) == 1, "overflow.compaction_event_once")
        if comp_events2:
            check(comp_events2[0].get("payload", {}).get("reason") == "overflow",
                  "overflow.event_reason")
        streamed2 = "".join(e["payload"].get("delta", "") for e in evs2 if e["type"] == "message_update")
        check(FINAL_TEXT in streamed2, "overflow.final_text_after_recovery")

        # ---------------- 剧本四：已提交输出后溢出 → 溢出例外（仍 compact-and-retry，保留 streamedOutput 标记） ----------------
        # 流级重试边界（§20.3）对 overflow 明文豁免：compaction 改变上下文而非盲重放，是溢出后唯一
        # 有意义的恢复路径。本剧本钉住：已流出 text 后收到 overflow error 帧 → 不走 retry_suppressed /
        # fatal，仍压缩重放成功；context_overflow 事件携 streamedOutput=true 供观测辨识。
        r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], base_env)
        check(r.returncode == 0, "overflow_late.new_exit")
        sid4 = json.loads(r.stdout.strip())["id"]
        path4 = os.path.join(tmp, sid4 + ".jsonl")

        server.mode = "ok"
        r = run(["prompt", sid4, "SEED-QUESTION late overflow scenario?", "--script", AGENT, "--dir", tmp], small_env)
        check(r.returncode == 0, "overflow_late.seed_exit")

        server.mode = "overflow_after_text"
        server.bodies = []
        server.normal_requests = 0
        server.summary_requests = 0
        r = run(["prompt", sid4, "Continue after a late overflow.", "--script", AGENT, "--dir", tmp], small_env)
        check(r.returncode == 0, "overflow_late.prompt_exit")
        check(server.normal_requests == 2 and server.summary_requests == 1,
              "overflow_late.one_recovery_two_normal_one_summary")

        evs4 = events(r.stdout)
        types4 = [e["type"] for e in evs4]
        check("partial before overflow" in "".join(e["payload"].get("delta", "") for e in evs4
                                                     if e["type"] == "message_update"),
              "overflow_late.partial_text_streamed_before_overflow")
        check("fatal" not in types4, "overflow_late.no_fatal")
        check("retry_suppressed" not in types4, "overflow_late.no_retry_suppressed")
        check(not any(e["type"] == "retry" for e in evs4), "overflow_late.no_retry_event")
        co_events = [e for e in evs4 if e["type"] == "context_overflow"]
        check(len(co_events) == 1 and co_events[0].get("payload", {}).get("streamedOutput") is True,
              "overflow_late.context_overflow_event_flagged_streamed_output")
        # 溢出例外的文案保持原始溢出原因：不带「not retried」前缀（它确实会被 compaction 重放）
        if co_events:
            co_msg = co_events[0].get("payload", {}).get("message", "")
            check("prompt is too long" in co_msg and "not retried" not in co_msg,
                  "overflow_late.context_overflow_message_original_no_not_retried_prefix")
        check(sum(1 for e in evs4 if e["type"] == "compaction") == 1, "overflow_late.compaction_event_once")
        streamed4 = "".join(e["payload"].get("delta", "") for e in evs4 if e["type"] == "message_update")
        check(FINAL_TEXT in streamed4, "overflow_late.final_text_after_recovery")
        records4 = session_records(path4)
        check(sum(1 for e in records4 if e.get("type") == "compaction") == 1, "overflow_late.compaction_entry_persisted")
        # 半截内容不落盘（与 fatal/重放行为一致）：只有 seed 与恢复后的完整 assistant 两条。
        assistants4 = [e for e in records4 if e.get("type") == "message" and (e.get("message") or {}).get("role") == "assistant"]
        check(len(assistants4) == 2, "overflow_late.partial_not_persisted")

        # ---------------- 剧本五：无 usage 长会话仍能触发压缩（真实事故回归） ----------------
        # bailian/deepseek 类 wire 不回传 usage → 旧门控下 lastTurnUsage 恒为零值对象，
        # 估算基线归零，compaction 从未触发（67 分钟 / 3.1MB transcript 全量重发）。
        # 新口径：无有效 usage → 全量 chars/4 估算，阈值照常判定。剧本：前两次 tool_use
        # 大 input（每 turn 约 5K token 增量）把全量估算推过阈值 6000 → 第三次请求前压缩。
        r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], base_env)
        check(r.returncode == 0, "no_usage.new_exit")
        sid5 = json.loads(r.stdout.strip())["id"]
        path5 = os.path.join(tmp, sid5 + ".jsonl")

        server.mode = "no_usage"
        server.bodies = []
        server.normal_requests = 0
        server.summary_requests = 0
        marker = "NO-USAGE-SCENARIO-MARKER"
        r = run(["prompt", sid5, marker + " What's the weather? " + "y" * 400,
                 "--script", AGENT, "--dir", tmp], small_env)
        check(r.returncode == 0, "no_usage.prompt_exit")

        bodies5 = list(server.bodies)
        # 旧代码在本剧本下永无摘要请求（零 usage 基线 + 尾部增量 < 阈值）；
        # 新代码全量估算 > 阈值 → 恰 1 次摘要 + 4 次普通请求（3 TOOL + 1 TEXT）。
        check(server.summary_requests == 1, "no_usage.one_summary_request_despite_zero_usage")
        check(server.normal_requests == 4, "no_usage.four_normal_requests")
        check(len(bodies5) == 5, "no_usage.five_total_requests")
        if len(bodies5) >= 5:
            check(not has_cache_control(bodies5[3]), "no_usage.summary_request_no_cache_control")
            check("".join(message_texts(bodies5[3])).find("get_weather") >= 0,
                  "no_usage.summary_sees_original_history")
            post_text5 = "\n".join(message_texts(bodies5[4]))
            check(SUMMARY_TEXT in post_text5, "no_usage.post_request_has_summary")
            check(marker not in post_text5, "no_usage.post_request_drops_summarized_prefix")
            check(has_cache_control(bodies5[4]), "no_usage.post_request_cache_control_restored")

        records5 = session_records(path5)
        compactions5 = [e for e in records5 if e.get("type") == "compaction"]
        check(len(compactions5) == 1, "no_usage.compaction_entry_persisted")
        if compactions5:
            check(compactions5[0].get("summary") == SUMMARY_TEXT, "no_usage.compaction_summary")
            check(isinstance(compactions5[0].get("tokensBefore"), int)
                  and compactions5[0]["tokensBefore"] > 6000,
                  "no_usage.tokens_before_full_estimate")

        evs5 = events(r.stdout)
        types5 = [e["type"] for e in evs5]
        check("fatal" not in types5, "no_usage.no_fatal")
        comp5 = [e for e in evs5 if e["type"] == "compaction"]
        check(len(comp5) == 1 and comp5[0].get("payload", {}).get("reason") == "threshold",
              "no_usage.compaction_event_threshold")
        streamed5 = "".join(e["payload"].get("delta", "") for e in evs5 if e["type"] == "message_update")
        check(FINAL_TEXT in streamed5, "no_usage.final_text_after_compaction")

        # ---------------- 剧本六：连续失败熔断（3 次后本 run 停用压缩 + 事件） ----------------
        # 摘要请求恒 500：前三次触发各失败一次（compaction_error），第三次后置
        # compaction_disabled（reason=consecutive_failures），后续不再尝试压缩，
        # 会话照常收尾（thinking 交互场景：压缩异常降级，不杀会话）。
        r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], base_env)
        check(r.returncode == 0, "compact_fail.new_exit")
        sid6 = json.loads(r.stdout.strip())["id"]
        path6 = os.path.join(tmp, sid6 + ".jsonl")

        server.mode = "ok"
        r = run(["prompt", sid6, "CF-SEED question?", "--script", AGENT, "--dir", tmp], small_env)
        check(r.returncode == 0, "compact_fail.seed_exit")

        server.mode = "compact_fail"
        server.bodies = []
        server.normal_requests = 0
        server.summary_requests = 0
        r = run(["prompt", sid6, "CF-BIG " + "z" * 24400, "--script", AGENT, "--dir", tmp], small_env)
        check(r.returncode == 0, "compact_fail.prompt_exit")

        # seed(≈6.1K) 首查即越阈 → 压缩尝试 ×3 全失败 → 熔断 → 普通请求 TOOL×2 + TEXT×1。
        check(server.summary_requests == 3, "compact_fail.exactly_three_summary_attempts")
        check(server.normal_requests == 3, "compact_fail.three_normal_requests")

        evs6 = events(r.stdout)
        types6 = [e["type"] for e in evs6]
        check("fatal" not in types6, "compact_fail.no_fatal")
        comp_errors6 = [e for e in evs6 if e["type"] == "compaction_error"]
        check(len(comp_errors6) == 3, "compact_fail.three_compaction_errors")
        disabled6 = [e for e in evs6 if e["type"] == "compaction_disabled"]
        check(len(disabled6) == 1, "compact_fail.compaction_disabled_once")
        if disabled6:
            check(disabled6[0].get("payload", {}).get("reason") == "consecutive_failures",
                  "compact_fail.disabled_reason_consecutive_failures")
        streamed6 = "".join(e["payload"].get("delta", "") for e in evs6 if e["type"] == "message_update")
        check(FINAL_TEXT in streamed6, "compact_fail.final_text_still_streamed")

        # ---------------- 剧本七：rapid-refill 熔断（压缩后不足 3 工具轮再触发 ×3 → 停用） ----------------
        # keepRecent 2000 + 每工具轮增约 2.5K：每次压缩后剩保留段（≈2.5K），恰好 2 个工具轮
        # 重新跨阈（<3 → 计入 refill）。连续 3 次 refill 后第 4 次触发被拦
        #（compaction_disabled reason=rapid_refill），本 run 不再压缩，会话照常收尾
        #（ZCode 拋错终止 run 在此收敛为降级 + 事件）。
        r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], base_env)
        check(r.returncode == 0, "rapid_refill.new_exit")
        sid7 = json.loads(r.stdout.strip())["id"]

        server.mode = "ok"
        r = run(["prompt", sid7, "RR-SEED question?", "--script", AGENT, "--dir", tmp], small_env)
        check(r.returncode == 0, "rapid_refill.seed_exit")

        refill_env = dict(small_env, HARNESS_KEEP_RECENT_TOKENS="2000")
        server.mode = "rapid_refill"
        server.bodies = []
        server.normal_requests = 0
        server.summary_requests = 0
        r = run(["prompt", sid7, "RR-BIG " + "w" * 16000, "--script", AGENT, "--dir", tmp], refill_env)
        check(r.returncode == 0, "rapid_refill.prompt_exit")

        # 触发链（阈值 6000、keepRecent 2000、每工具轮增约 2.5K）：T1（首次，不计 refill）→
        # 2 个工具轮后跨阈 → T2（refill#1）→ T3（refill#2）→ 第 4 次触发（refill#3）被拦。
        # 恰 3 次成功压缩 + 3 次摘要 + 8 次普通请求（7 TOOL + 1 TEXT）。
        check(server.summary_requests == 3, "rapid_refill.three_successful_compactions")
        check(server.normal_requests == 8, "rapid_refill.eight_normal_requests")

        evs7 = events(r.stdout)
        types7 = [e["type"] for e in evs7]
        check("fatal" not in types7, "rapid_refill.no_fatal")
        check("doom_loop" not in types7, "rapid_refill.no_doom_loop")
        comp_events7 = [e for e in evs7 if e["type"] == "compaction"]
        check(len(comp_events7) == 3, "rapid_refill.three_compaction_events")
        disabled7 = [e for e in evs7 if e["type"] == "compaction_disabled"]
        check(len(disabled7) == 1, "rapid_refill.compaction_disabled_once")
        if disabled7:
            check(disabled7[0].get("payload", {}).get("reason") == "rapid_refill",
                  "rapid_refill.disabled_reason_rapid_refill")
        streamed7 = "".join(e["payload"].get("delta", "") for e in evs7 if e["type"] == "message_update")
        check(FINAL_TEXT in streamed7, "rapid_refill.final_text_still_streamed")

        # ---------------- 剧本八：project instructions 压缩重注入（commit 3/3） ----------------
        # AGENTS*.md 进 system project_context 段（字节稳定、缓存前缀成员）；压缩重建活序列后
        # 指令全文以尾部 meta-user 消息（<harness type="project_instructions">）重新公告，落盘
        # custom_message（append-only）。8a：首压缩注入恰一次；8b：resume 后二次压缩，公告所在
        # 保留段仍在 → 同字节去重不重复注入/落盘。
        agents_fx = os.path.join(tmp, "agents_fx")
        os.makedirs(os.path.join(agents_fx, "root"), exist_ok=True)
        os.makedirs(os.path.join(agents_fx, "branch"), exist_ok=True)
        with open(os.path.join(agents_fx, "root", "AGENTS.md"), "w") as f:
            f.write("REANNOUNCE-MARKER instruction A\n")
        with open(os.path.join(agents_fx, "branch", "AGENTS.local.md"), "w") as f:
            f.write("REANNOUNCE-MARKER instruction B\n")
        fx_env = dict(small_env,
                      HARNESS_PROJECT_ROOT=os.path.join(agents_fx, "root"),
                      HARNESS_PROJECT_DIRS=os.path.join(agents_fx, "branch"))

        r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], base_env)
        check(r.returncode == 0, "reannounce.new_exit")
        sid8 = json.loads(r.stdout.strip())["id"]
        path8 = os.path.join(tmp, sid8 + ".jsonl")

        # ---- 8a：首压缩注入 ----
        server.mode = "reannounce_a"
        server.bodies = []
        server.normal_requests = 0
        server.summary_requests = 0
        r = run(["prompt", sid8, "PI-SEED What's the weather?", "--script", AGENT, "--dir", tmp], fx_env)
        check(r.returncode == 0, "reannounce_a.prompt_exit")

        bodies8 = list(server.bodies)
        check(server.normal_requests == 2, "reannounce_a.two_normal_requests")
        check(server.summary_requests == 1, "reannounce_a.one_summary_request")
        check(len(bodies8) == 3, "reannounce_a.three_total_requests")
        if len(bodies8) == 3:
            # system：project_context 段恒载指令（压缩前后不变——缓存前缀成员），OVERRIDE 声明在前。
            sys0, sys2 = system_texts(bodies8[0]), system_texts(bodies8[2])
            check("REANNOUNCE-MARKER instruction A" in sys0 and "REANNOUNCE-MARKER instruction B" in sys0,
                  "reannounce_a.system_carries_instructions")
            check("take precedence" in sys0, "reannounce_a.system_override_preamble")
            check(sys0 == sys2, "reannounce_a.system_byte_stable_across_compaction")
            # 压缩前消息无公告；压缩后消息公告恰一次、居尾部、携全文块。
            check('<harness type="project_instructions">' not in "\n".join(message_texts(bodies8[0])),
                  "reannounce_a.no_announcement_before_first_compaction")
            post_texts = message_texts(bodies8[2])
            post_ann = [t for t in post_texts if '<harness type="project_instructions">' in t]
            check(len(post_ann) == 1, "reannounce_a.announcement_exactly_once_after_compaction")
            if post_ann:
                check("REANNOUNCE-MARKER instruction A" in post_ann[0]
                      and "REANNOUNCE-MARKER instruction B" in post_ann[0]
                      and "re-read them here" in post_ann[0],
                      "reannounce_a.announcement_carries_full_blocks")
                check(post_ann[0] == message_texts(bodies8[2])[-1].strip() or post_ann[0] in post_texts[-1],
                      "reannounce_a.announcement_at_tail")
        records8 = session_records(path8)
        announcements8 = [e for e in records8
                          if e.get("type") == "custom_message" and e.get("customType") == "project_instructions"]
        check(len(announcements8) == 1, "reannounce_a.announcement_persisted_once")
        if announcements8:
            check("REANNOUNCE-MARKER instruction A" in announcements8[0].get("content", ""),
                  "reannounce_a.persisted_announcement_content")

        # ---- 8b：resume 后二次压缩 → 同字节公告在保留段 → 去重不再注入/落盘 ----
        # ---- 8b：resume 后第二次压缩 → 公告在切点前段被摘要 → 重注入（v2 落盘）----
        # 估算口径（tokenmeter blocksTokens）：keepRecent=6003 恰等于尾部大输入（24000
        # chars ≈ 6003t）——回溯在 user 大输入处达到预算，切点对齐到它本身（合法边界），
        # 公告落在摘要段被一并归纳 → 压缩后活序列无公告 → 重新注入 v2 并落盘（模型可见
        # 面仍恰一条）。usage 基线（RB 响应报 100）使工具批后的检查点不再触发 → 恰一次。
        dedupe_env = dict(fx_env, HARNESS_KEEP_RECENT_TOKENS="6003")
        server.mode = "reannounce_b"
        server.bodies = []
        server.normal_requests = 0
        server.summary_requests = 0
        r = run(["prompt", sid8, "PI-RESUME " + "z" * 24000, "--script", AGENT, "--dir", tmp], dedupe_env)
        check(r.returncode == 0, "reannounce_b.prompt_exit")

        check(server.summary_requests == 1, "reannounce_b.second_compaction_ran")
        check(server.normal_requests == 2, "reannounce_b.two_normal_requests")
        bodies8b = list(server.bodies)
        check(len(bodies8b) == 3, "reannounce_b.three_total_requests")
        records8b = session_records(path8)
        announcements8b = [e for e in records8b
                           if e.get("type") == "custom_message" and e.get("customType") == "project_instructions"]
        compactions8b = [e for e in records8b if e.get("type") == "compaction"]
        check(len(compactions8b) == 2, "reannounce_b.second_compaction_entry_persisted")
        check(len(announcements8b) == 2, "reannounce_b.reannounce_persists_second_announcement")
        if len(announcements8b) == 2 and len(compactions8b) == 2:
            check(announcements8b[1].get("content") == announcements8b[0].get("content"),
                  "reannounce_b.reannounced_content_byte_identical")
        if len(bodies8b) == 3:
            final_text8b = "\n".join(message_texts(bodies8b[2]))
            check(final_text8b.count('<harness type="project_instructions">') == 1,
                  "reannounce_b.announcement_exactly_once_in_final_request")
            check("REANNOUNCE-MARKER instruction A" in final_text8b,
                  "reannounce_b.announcement_content_survives_resume")

        # 注：「同字节公告已在保留段 → 跳过注入」的去重分支，因公告紧邻 compaction entry
        # 注入（切点对齐后 pre 恰为 [compaction 占位]，conversationOf 设计性跳过 compaction
        # → noop），e2e 不可构造；去重的字节确定性由 prompt_selftest 钉住，注入面的行为
        # 不变量（每次压缩后模型可见公告恒恰一条）由 8a/8b 覆盖。
        #（8b 的 v2 注入即 dedup 未命中路径：v1 已随切点前段被摘要，活序列无同字节公告。）
        # captain 结论（评审拍板）：不采纳改 conversationOf 的修法、不动 compaction.ts——
        # 该去重分支在 unit 层已有断言覆盖，e2e 不可构造是「公告紧邻 compaction 注入」
        # 结构的必然结果而非缺陷；本剧本 8a/8b 已钉住真正要保的不变量。

    server.shutdown()
    print(f"\n{'ALL PASS' if FAIL == 0 else 'FAILED'} ({FAIL} failures)")
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
