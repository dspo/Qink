#!/usr/bin/env python3
"""M9-b 前缀缓存回归（architecture.md §20.2/§20.4）：mock Anthropic SSE + harness CLI。
无需真实 API key。

剧本：首请求模型 tool_use(get_weather)，本地执行后回填 tool_result，第二请求模型回最终文本
（共 2 个 wire 请求，mock 录制全部请求体）。断言：

1. 前缀内容稳定（核心不变量）：相邻请求去掉 cache_control 后，system 文本恒等、
   tools(name/description/input_schema) 恒等、较早请求的 messages 是较晚请求的
   element-wise 前缀（历史 append-only）。
2. 断点位置：每个请求的 cache_control 落在末位 system block、末位 tool、最后一条
   user 消息的末块；其余 tool 不带断点。
3. 核算：AgentEvent `usage` 带 cacheRead>0 且 hitRate 公式成立；engine:obs 指标
   （llm.cache_read_tokens counter / llm.cache_hit_rate gauge）随 OTLP 落盘可读。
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

FAIL = 0
def check(cond, name):
    global FAIL
    print(("PASS " if cond else "FAIL ") + name)
    if not cond:
        FAIL += 1

def sse(event, data):
    return f"event: {event}\ndata: {json.dumps(data)}\n\n"

# 首响应：tool_use(get_weather)；message_start.usage 带 prompt-cache 用量
# （cache_read=100 / cache_creation=50），message_delta 给最终 output_tokens。
TOOL_SSE = (
    sse("message_start", {"type":"message_start","message":{"id":"msg_c1","usage":{
        "input_tokens":25,"output_tokens":1,
        "cache_read_input_tokens":100,"cache_creation_input_tokens":50}}})
    + sse("content_block_start", {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_c1","name":"get_weather","input":{}}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":""}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"city\":"}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"\"Paris\"}"}})
    + sse("content_block_stop", {"type":"content_block_stop","index":0})
    + sse("message_delta", {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":40}})
    + sse("message_stop", {"type":"message_stop"})
)
# 第二响应：最终文本（续轮仍命中前缀缓存：cache_read=100、无新增 cache_creation）。
TEXT_SSE = (
    sse("message_start", {"type":"message_start","message":{"id":"msg_c2","usage":{
        "input_tokens":50,"output_tokens":1,
        "cache_read_input_tokens":100,"cache_creation_input_tokens":0}}})
    + sse("content_block_start", {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"It's 21°C "}})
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
            time.sleep(0.005)

    def do_POST(self):
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
            self.server.bodies.append(body)  # 按序录制的 wire 请求体
            has_tool_result = any(
                isinstance(m.get("content"), list) and any(b.get("type") == "tool_result" for b in m["content"])
                for m in body.get("messages", [])
            )
            self.send_sse(TEXT_SSE if has_tool_result else TOOL_SSE)
        except (BrokenPipeError, ConnectionResetError):
            pass


def run(args, env, timeout=30):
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


def strip_cache_control(obj):
    """递归剥掉 cache_control（断点标记不属于缓存内容，移动断点不改变前缀字节）。"""
    if isinstance(obj, dict):
        return {k: strip_cache_control(v) for k, v in obj.items() if k != "cache_control"}
    if isinstance(obj, list):
        return [strip_cache_control(v) for v in obj]
    return obj


def system_text(body):
    sys_blocks = body.get("system")
    if isinstance(sys_blocks, str):  # 兼容旧 string 布局（M9-b 起恒为数组）
        return sys_blocks
    return "".join(b.get("text", "") for b in (sys_blocks or []) if isinstance(b, dict))


def tool_defs(body):
    """tools 的语义恒定面：name/description/input_schema（忽略 cache_control）。"""
    return [
        (t.get("name"), t.get("description"), json.dumps(t.get("input_schema"), sort_keys=True))
        for t in (body.get("tools") or [])
    ]


def has_cache_control(block):
    cc = block.get("cache_control") if isinstance(block, dict) else None
    return isinstance(cc, dict) and cc.get("type") == "ephemeral"


def last_user_message(body):
    users = [m for m in (body.get("messages") or []) if m.get("role") == "user"]
    return users[-1] if users else None


def metric_value(metrics, name, kind):
    m = metrics.get(name)
    if not m:
        return None
    points = (m.get(kind) or {}).get("dataPoints") or []
    if not points:
        return None
    dp = points[0]
    if "asInt" in dp:
        return int(dp["asInt"])
    if "asDouble" in dp:
        return float(dp["asDouble"])
    return None


def main():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.bodies = []
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()

    with tempfile.TemporaryDirectory() as tmp:
        otel_file = os.path.join(tmp, "cache-otel.jsonl")
        env = dict(os.environ,
                   ANTHROPIC_BASE_URL=f"http://127.0.0.1:{port}",
                   ANTHROPIC_API_KEY="test-key",
                   ANTHROPIC_MODEL="claude-test",
                   HARNESS_SESSIONS=tmp,
                   HARNESS_OTEL_FILE=otel_file)

        r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], env)
        check(r.returncode == 0, "cache.new_exit")
        sid = json.loads(r.stdout.strip())["id"]

        r = run(["prompt", sid, "What's the weather in Paris?", "--script", AGENT, "--dir", tmp], env)
        check(r.returncode == 0, "cache.prompt_exit")

        bodies = list(server.bodies)
        check(len(bodies) >= 2, "cache.two_requests_captured")

        # ---- 1. 前缀内容稳定（strip cache_control 后逐段比对）----
        prefix_sys_ok = True
        prefix_tools_ok = True
        prefix_msgs_ok = True
        for early, later in zip(bodies, bodies[1:]):
            if system_text(early) != system_text(later):
                prefix_sys_ok = False
            if tool_defs(early) != tool_defs(later):
                prefix_tools_ok = False
            me = strip_cache_control(early.get("messages") or [])
            ml = strip_cache_control(later.get("messages") or [])
            if len(me) > len(ml) or me != ml[:len(me)]:
                prefix_msgs_ok = False
        check(prefix_sys_ok, "cache.system_prefix_stable")
        check(prefix_tools_ok, "cache.tools_prefix_stable")
        check(prefix_msgs_ok, "cache.messages_append_only_prefix")

        # ---- 2. 断点位置（末位 system block / 末位 tool / 最后 user 消息末块）----
        bp_system_ok = True
        bp_tools_ok = True
        bp_user_ok = True
        stream_ok = True
        for body in bodies:
            sys_blocks = body.get("system") or []
            if not (isinstance(sys_blocks, list) and sys_blocks and has_cache_control(sys_blocks[-1])):
                bp_system_ok = False
            tools = body.get("tools") or []
            if not (tools and has_cache_control(tools[-1])
                    and all("cache_control" not in t for t in tools[:-1])):
                bp_tools_ok = False
            um = last_user_message(body)
            blocks = (um.get("content") or []) if isinstance(um, dict) else []
            if not (blocks and has_cache_control(blocks[-1])):
                bp_user_ok = False
            if body.get("stream") is not True:
                stream_ok = False
        check(bp_system_ok, "cache.breakpoint_last_system_block")
        check(bp_tools_ok, "cache.breakpoint_last_tool")
        check(bp_user_ok, "cache.breakpoint_last_user_block")
        check(stream_ok, "cache.stream_true")

        # ---- 3. 核算：usage 事件 + obs 指标 ----
        uevs = [e.get("payload", {}) for e in events(r.stdout) if e.get("type") == "usage"]
        check(len(uevs) == len(bodies), "cache.usage_event_per_turn")
        check(bool(uevs) and all((u.get("cacheRead") or 0) > 0 for u in uevs),
              "cache.usage_cache_read_positive")
        hit_rate_ok = True
        for u in uevs:
            denom = (u.get("cacheRead") or 0) + (u.get("input") or 0) + (u.get("cacheWrite") or 0)
            expected = (u.get("cacheRead") or 0) / denom if denom > 0 else 0
            if abs((u.get("hitRate") or 0) - expected) > 1e-9:
                hit_rate_ok = False
        check(hit_rate_ok, "cache.usage_hit_rate_formula")
        if uevs:
            total = uevs[-1].get("total") or {}
            check(total.get("cacheRead") == 100 * len(uevs) and (total.get("output") or 0) > 0,
                  "cache.usage_session_total")

        metrics = {}
        if os.path.exists(otel_file):
            try:
                for line in open(otel_file):
                    if not line.strip():
                        continue
                    doc = json.loads(line)
                    for rm in doc.get("resourceMetrics", []):
                        for sm in rm.get("scopeMetrics", []):
                            for m in sm.get("metrics", []):
                                metrics[m.get("name")] = m
            except (OSError, json.JSONDecodeError):
                metrics = {}
        read_tokens = metric_value(metrics, "llm.cache_read_tokens", "sum")
        hit_rate = metric_value(metrics, "llm.cache_hit_rate", "gauge")
        write_tokens = metric_value(metrics, "llm.cache_write_tokens", "sum")
        check(read_tokens is not None and read_tokens >= 100 * len(bodies),
              "cache.metric_cache_read_tokens")
        check(hit_rate is not None and hit_rate > 0, "cache.metric_cache_hit_rate")
        check(write_tokens is not None and write_tokens >= 50, "cache.metric_cache_write_tokens")

        # ---- 4. retention 分级：none 全程无断点；long 断点带 1h TTL ----
        def no_cache_control(obj):
            if isinstance(obj, dict):
                return "cache_control" not in obj and all(no_cache_control(v) for v in obj.values())
            if isinstance(obj, list):
                return all(no_cache_control(v) for v in obj)
            return True

        def run_cycle(flags):
            r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], env)
            sid2 = json.loads(r.stdout.strip())["id"]
            server.bodies = []
            r = run(["prompt", sid2, "What's the weather in Paris?",
                     "--script", AGENT, "--dir", tmp] + flags, env)
            return r, list(server.bodies)

        r, none_bodies = run_cycle(["--cache-retention", "none"])
        check(r.returncode == 0 and len(none_bodies) >= 2, "cache.retention_none_cycle")
        check(bool(none_bodies) and all(no_cache_control(b) for b in none_bodies),
              "cache.retention_none_no_cache_control")

        r, long_bodies = run_cycle(["--cache-retention", "long"])
        check(r.returncode == 0 and len(long_bodies) >= 2, "cache.retention_long_cycle")
        ttl_ok = True
        for body in long_bodies:
            bp_blocks = []
            sys_blocks = body.get("system") or []
            if sys_blocks:
                bp_blocks.append(sys_blocks[-1])
            tools = body.get("tools") or []
            if tools:
                bp_blocks.append(tools[-1])
            um = last_user_message(body)
            if um and um.get("content"):
                bp_blocks.append(um["content"][-1])
            if not bp_blocks or any((b.get("cache_control") or {}).get("ttl") != "1h" for b in bp_blocks):
                ttl_ok = False
        check(ttl_ok, "cache.retention_long_ttl_1h")

    server.shutdown()
    print(f"\n{'ALL PASS' if FAIL == 0 else 'FAILED'} ({FAIL} failures)")
    return 0 if FAIL == 0 else 1

if __name__ == "__main__":
    sys.exit(main())
