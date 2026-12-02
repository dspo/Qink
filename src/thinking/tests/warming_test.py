#!/usr/bin/env python3
"""M16-a prompt-cache warming 回归：mock Anthropic SSE + harness CLI（无需真实 API key）。

剧本（warming_probe.js：加载 agent 后显式 triggerCacheWarming）：

1. 开启 warming + 小 TTL + 高 cache-write 价格（经济学达标）：
   - 第三个请求是 warming 重放：max_tokens=1；
   - 其 system/tools/messages 与前一个（最后一次原请求）**逐字节一致**（不剥
     cache_control，断点与开头顺序原样保留）；
   - 落盘 usage entry（kind:"cache_warm"）+ emit `cache_warm` 事件（promptTokens /
     expectedSavings）；探针观测到 planned 且延迟 = TTL*90%（12s → 2s）。
2. 缺省（未开启）：trigger 返回 null，无额外请求 / usage entry / 事件——默认行为不变。
3. budget-based thinking（--reasoning-effort high）：不可重放（max_tokens=1 会改变
   派生预算与缓存键），trigger 返回 null，无额外请求。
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
PROBE = os.path.join(ROOT, "business", "warming_probe.js")

# 让 150 prompt tokens 的空闲 warming 明显划算（idle 期望收益 ≈ 0.21 > 0.05）。
PRICES = json.dumps({"input": 0.003, "output": 0.0001,
                     "cacheRead": 0.0001, "cacheWrite": 0.01})
WARMING_FLAGS = ["--cache-warming", "on", "--cache-ttl-ms", "12000",
                 "--cache-warming-prices", PRICES]
TTL_MS = 12000
EXPECTED_DELAY_MS = 2000  # max(1, min(12000*0.9, 12000-10000))

FAIL = 0
def check(cond, name):
    global FAIL
    print(("PASS " if cond else "FAIL ") + name)
    if not cond:
        FAIL += 1

def sse(event, data):
    return f"event: {event}\ndata: {json.dumps(data)}\n\n"

TOOL_SSE = (
    sse("message_start", {"type":"message_start","message":{"id":"msg_w1","usage":{
        "input_tokens":25,"output_tokens":1,
        "cache_read_input_tokens":100,"cache_creation_input_tokens":50}}})
    + sse("content_block_start", {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_w1","name":"get_weather","input":{}}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":""}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"city\":"}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"\"Paris\"}"}})
    + sse("content_block_stop", {"type":"content_block_stop","index":0})
    + sse("message_delta", {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":40}})
    + sse("message_stop", {"type":"message_stop"})
)

TEXT_SSE = (
    sse("message_start", {"type":"message_start","message":{"id":"msg_w2","usage":{
        "input_tokens":50,"output_tokens":1,
        "cache_read_input_tokens":100,"cache_creation_input_tokens":0}}})
    + sse("content_block_start", {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"It's 21C "}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"and sunny in Paris."}})
    + sse("content_block_stop", {"type":"content_block_stop","index":0})
    + sse("message_delta", {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":15}})
    + sse("message_stop", {"type":"message_stop"})
)

# warming 重放响应：用量可辨识（input=7 / cache_read=150 / output=1）。
WARM_SSE = (
    sse("message_start", {"type":"message_start","message":{"id":"msg_warm","usage":{
        "input_tokens":7,"output_tokens":1,
        "cache_read_input_tokens":150,"cache_creation_input_tokens":0}}})
    + sse("content_block_start", {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"warm"}})
    + sse("content_block_stop", {"type":"content_block_stop","index":0})
    + sse("message_delta", {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}})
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

    def do_POST(self):
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
            self.server.bodies.append(body)
            if body.get("max_tokens") == 1:
                self.send_sse(WARM_SSE)
            elif len(self.server.bodies) == 1:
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


def canonical(obj):
    """无空白、保序序列化：比对 wire 前缀字节（mock 收到的 JSON 已无空白）。"""
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


def usage_entries(records, kind):
    return [e for e in records if e.get("type") == "usage" and e.get("kind") == kind]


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


def new_session(run, env, tmp):
    r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], env)
    return r, json.loads(r.stdout.strip())["id"]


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
                   HARNESS_SESSIONS=tmp)

        # ---------------- 剧本一：开启 warming，探针触发一次重放 ----------------
        r, sid = new_session(run, env, tmp)
        check(r.returncode == 0, "warming.new_exit")
        path = os.path.join(tmp, sid + ".jsonl")
        server.bodies = []
        r = run(["prompt", sid, "What's the weather in Paris?", "--script", PROBE,
                 "--dir", tmp] + WARMING_FLAGS, env)
        check(r.returncode == 0, "warming.prompt_exit")

        bodies = list(server.bodies)
        check(len(bodies) == 3, "warming.three_requests_tool_text_warm")
        evs = events(r.stdout)
        types = [e["type"] for e in evs]
        probe = next((e["payload"] for e in evs if e["type"] == "warming_probe"), None)
        check(probe is not None, "warming.probe_event")

        if len(bodies) == 3:
            original = bodies[1]   # 最后一次原请求（文本 turn）
            warm = bodies[2]       # warming 重放
            check(warm.get("max_tokens") == 1, "warming.request_max_tokens_one")
            check(original.get("max_tokens") == 1024,
                  "warming.original_max_tokens_untouched")
            # 前缀逐字节一致：system / tools / messages（不剥 cache_control）。
            check(canonical(warm.get("system")) == canonical(original.get("system")),
                  "warming.system_prefix_byte_identical")
            check(canonical(warm.get("tools")) == canonical(original.get("tools")),
                  "warming.tools_prefix_byte_identical")
            check(canonical(warm.get("messages")) == canonical(original.get("messages")),
                  "warming.messages_prefix_byte_identical")
            check(warm.get("model") == original.get("model"),
                  "warming.model_kept")
            check(warm.get("stream") is True, "warming.stream_kept")
            check("thinking" not in warm, "warming.no_thinking_injected")
            # 断点仍在（deep-equal 已覆盖，这里显式断言 cache_control 存在）。
            sys_blocks = warm.get("system") or []
            tools = warm.get("tools") or []
            users = [m for m in (warm.get("messages") or []) if m.get("role") == "user"]
            check(bool(sys_blocks) and "cache_control" in (sys_blocks[-1] or {}),
                  "warming.system_breakpoint_kept")
            check(bool(tools) and "cache_control" in (tools[-1] or {}),
                  "warming.tools_breakpoint_kept")
            check(bool(users) and bool(users[-1].get("content")) and
                  "cache_control" in users[-1]["content"][-1],
                  "warming.messages_breakpoint_kept")

        # ---- usage entry（kind:"cache_warm"）+ 观察事件 ----
        records = session_records(path)
        check(chain_linear(records), "warming.session_linear_append_only")
        warm_usage = usage_entries(records, "cache_warm")
        check(len(warm_usage) == 1, "warming.cache_warm_usage_entry")
        if warm_usage:
            entry = warm_usage[0]
            u = entry.get("usage") or {}
            check(u.get("input") == 7 and u.get("cacheRead") == 150 and u.get("output") == 1,
                  "warming.cache_warm_usage_values")
            check(entry.get("provider") == "anthropic" and entry.get("model") == "claude-test",
                  "warming.cache_warm_usage_attribution")
        check(len(usage_entries(records, "turn")) == 0,
              "warming.no_turn_usage_entries_added")

        warm_events = [e["payload"] for e in evs if e["type"] == "cache_warm"]
        check(len(warm_events) == 1, "warming.cache_warm_event")
        if warm_events:
            payload = warm_events[0]
            check(payload.get("promptTokens") == 150,
                  "warming.cache_warm_event_prompt_tokens")
            check(isinstance(payload.get("expectedSavings"), (int, float)) and
                  payload["expectedSavings"] > 0,
                  "warming.cache_warm_event_expected_savings")
            check((payload.get("usage") or {}).get("cacheRead") == 150,
                  "warming.cache_warm_event_usage")
        check("cache_warm_error" not in types, "warming.no_cache_warm_error")

        if probe is not None:
            before = probe.get("before") or {}
            after = probe.get("after") or {}
            result = probe.get("result")
            check(before.get("enabled") is True, "warming.probe_enabled")
            check(before.get("replayable") is True, "warming.probe_replayable")
            check(before.get("planned") is True, "warming.probe_planned")
            # CLI 单 run 结束即 exit：定时器已被取消（不持 drain），计划保留供显式触发。
            check(before.get("timerArmed") is False, "warming.probe_timer_cancelled_on_exit")
            check(before.get("delayMs") == EXPECTED_DELAY_MS, "warming.probe_delay_90pct_ttl")
            check(before.get("promptTokens") == 150, "warming.probe_prompt_tokens")
            check(result is not None, "warming.probe_trigger_result")
            if result is not None:
                check(result.get("promptTokens") == 150, "warming.probe_result_prompt_tokens")
                check((result.get("usage") or {}).get("cacheRead") == 150,
                      "warming.probe_result_usage")
            check(after.get("timerArmed") is False, "warming.probe_no_reschedule_after_trigger")

        # ---------------- 剧本二：缺省关闭 → 不暖（默认行为不变） ----------------
        r, sid = new_session(run, env, tmp)
        check(r.returncode == 0, "default.new_exit")
        path = os.path.join(tmp, sid + ".jsonl")
        server.bodies = []
        r = run(["prompt", sid, "What's the weather in Paris?", "--script", PROBE,
                 "--dir", tmp], env)
        check(r.returncode == 0, "default.prompt_exit")
        check(len(server.bodies) == 2, "default.no_warming_request")
        evs = events(r.stdout)
        types = [e["type"] for e in evs]
        probe = next((e["payload"] for e in evs if e["type"] == "warming_probe"), None)
        check(probe is not None, "default.probe_event")
        if probe is not None:
            check((probe.get("before") or {}).get("enabled") is False,
                  "default.probe_disabled")
            check((probe.get("before") or {}).get("planned") is False,
                  "default.probe_not_planned")
            check(probe.get("result") is None, "default.probe_trigger_null")
        check("cache_warm" not in types and "cache_warm_error" not in types,
              "default.no_cache_warm_events")
        records = session_records(path)
        check(len(usage_entries(records, "cache_warm")) == 0,
              "default.no_cache_warm_usage_entry")

        # ---------------- 剧本三：budget-based thinking 不可重放 ----------------
        r, sid = new_session(run, env, tmp)
        check(r.returncode == 0, "thinking.new_exit")
        path = os.path.join(tmp, sid + ".jsonl")
        server.bodies = []
        r = run(["prompt", sid, "What's the weather in Paris?", "--script", PROBE,
                 "--dir", tmp, "--reasoning-effort", "high"] + WARMING_FLAGS, env)
        check(r.returncode == 0, "thinking.prompt_exit")
        check(len(server.bodies) == 2, "thinking.no_warming_request")
        thinking_bodies = all(
            (b.get("thinking") or {}).get("type") == "enabled" and
            isinstance((b.get("thinking") or {}).get("budget_tokens"), int)
            for b in server.bodies
        )
        check(bool(server.bodies) and thinking_bodies, "thinking.budget_thinking_sent")
        evs = events(r.stdout)
        types = [e["type"] for e in evs]
        probe = next((e["payload"] for e in evs if e["type"] == "warming_probe"), None)
        check(probe is not None, "thinking.probe_event")
        if probe is not None:
            check((probe.get("before") or {}).get("enabled") is True,
                  "thinking.probe_enabled")
            check((probe.get("before") or {}).get("replayable") is False,
                  "thinking.probe_not_replayable")
            check((probe.get("before") or {}).get("planned") is False,
                  "thinking.probe_not_planned")
            check(probe.get("result") is None, "thinking.probe_trigger_null")
        check("cache_warm" not in types and "cache_warm_error" not in types,
              "thinking.no_cache_warm_events")
        records = session_records(path)
        check(len(usage_entries(records, "cache_warm")) == 0,
              "thinking.no_cache_warm_usage_entry")

    server.shutdown()
    print(f"\n{'ALL PASS' if FAIL == 0 else 'FAILED'} ({FAIL} failures)")
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
