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

# 首响应：tool_use(get_weather)，usage 记成「已计量前缀 950 tokens」（压缩阈值基）。
TOOL_SSE = (
    sse("message_start", {"type": "message_start", "message": {"id": "msg_t", "usage": {
        "input_tokens": 950, "output_tokens": 1,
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


def has_cache_control(obj):
    if isinstance(obj, dict):
        return "cache_control" in obj or any(has_cache_control(v) for v in obj.values())
    if isinstance(obj, list):
        return any(has_cache_control(v) for v in obj)
    return False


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
                self.send_sse(SUMMARY_SSE)
                return
            self.server.normal_requests += 1
            mode = self.server.mode
            if mode == "ok":
                self.send_sse(TEXT_SSE)
            elif mode == "threshold":
                self.send_sse(TOOL_SSE if self.server.normal_requests == 1 else TEXT_SSE)
            elif mode == "overflow":
                if self.server.normal_requests == 1:
                    self.send_json({"type": "error", "error": {
                        "type": "invalid_request_error",
                        "message": "prompt is too long: 250000 tokens > 200000 maximum"}},
                        status=400)
                else:
                    self.send_sse(TEXT_SSE)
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
        # 小窗口：阈值 1000−100；keepRecent 20 → 切点落在最近 user/assistant 边界。
        small_env = dict(base_env,
                         HARNESS_CONTEXT_WINDOW="1000",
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
            check(isinstance(comp.get("tokensBefore"), int) and comp["tokensBefore"] >= 900,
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

    server.shutdown()
    print(f"\n{'ALL PASS' if FAIL == 0 else 'FAILED'} ({FAIL} failures)")
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
