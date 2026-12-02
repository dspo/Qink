#!/usr/bin/env python3
"""M15-b MCP 端到端验收：stdio（独立 Python MCP server 子进程）+ HTTP（JSON 与 SSE
响应体）两条传输的真实 agent 全链路。mock Anthropic SSE 提供模型剧本（tool_use →
本地 MCP 工具 → tool_result → 最终文本），无需真实 key。

断言：
  - stdio：坏 server（不存在命令）被隔离，好 server 的工具 mcp__test__echo 被发现并在
    wire tools 清单可见（description/input_schema 来自 server）、可调用、结果回填 wire；
  - HTTP JSON：mcp__web__echo 发现 + 调用（含 Mcp-Session-Id 回带）；
  - HTTP SSE：响应体为 text/event-stream 时同样可发现 + 调用；
  - 超时：server 不响应时 per-request timeout 生效（工具结果 isError 且带 timed out）；
  - 无 MCP 配置：wire tools 清单不含任何 mcp__ 工具（既有行为不变）。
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


def tool_use_sse(tool_name, args_json, tool_id):
    return (
        sse("message_start", {"type": "message_start", "message": {
            "id": "msg_mcp", "usage": {"input_tokens": 30, "output_tokens": 1}}})
        + sse("content_block_start", {"type": "content_block_start", "index": 0,
                                      "content_block": {"type": "tool_use", "id": tool_id,
                                                        "name": tool_name, "input": {}}})
        + sse("content_block_delta", {"type": "content_block_delta", "index": 0,
                                      "delta": {"type": "input_json_delta", "partial_json": ""}})
        + sse("content_block_delta", {"type": "content_block_delta", "index": 0,
                                      "delta": {"type": "input_json_delta",
                                                "partial_json": args_json}})
        + sse("content_block_stop", {"type": "content_block_stop", "index": 0})
        + sse("message_delta", {"type": "message_delta", "delta": {"stop_reason": "tool_use"},
                                "usage": {"output_tokens": 40}})
        + sse("message_stop", {"type": "message_stop"})
    )


TEXT_SSE = (
    sse("message_start", {"type": "message_start", "message": {
        "id": "msg_mcp_text", "usage": {"input_tokens": 50, "output_tokens": 1}}})
    + sse("content_block_start", {"type": "content_block_start", "index": 0,
                                  "content_block": {"type": "text", "text": ""}})
    + sse("content_block_delta", {"type": "content_block_delta", "index": 0,
                                  "delta": {"type": "text_delta", "text": "done."}})
    + sse("content_block_stop", {"type": "content_block_stop", "index": 0})
    + sse("message_delta", {"type": "message_delta", "delta": {"stop_reason": "end_turn"},
                            "usage": {"output_tokens": 5}})
    + sse("message_stop", {"type": "message_stop"})
)


# ---- 独立 stdio MCP server（真实子进程；echo 回显、hang 永不响应）----
MCP_STDIO_SERVER = r'''#!/usr/bin/env python3
import json
import sys
import time

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        msg = json.loads(line)
    except Exception:
        continue
    method = msg.get("method")
    mid = msg.get("id")

    def reply(result=None, error=None):
        out = {"jsonrpc": "2.0", "id": mid}
        if error is not None:
            out["error"] = error
        else:
            out["result"] = result
        sys.stdout.write(json.dumps(out) + "\n")
        sys.stdout.flush()

    if method is None:
        continue
    if mid is None:  # notification
        continue
    if method == "initialize":
        reply({"protocolVersion": "2024-11-05", "capabilities": {"tools": {}},
               "serverInfo": {"name": "stdio-test", "version": "1.0"}})
    elif method == "tools/list":
        reply({"tools": [
            {"name": "echo", "description": "Echo text",
             "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}},
                             "required": ["text"]},
             "annotations": {"readOnlyHint": True}},
            {"name": "hang", "description": "Never responds",
             "inputSchema": {"type": "object", "properties": {}}},
        ]})
    elif method == "tools/call":
        params = msg.get("params") or {}
        if params.get("name") == "hang":
            time.sleep(60)  # 超时后由 harness 回收整组
            continue
        text = ((params.get("arguments") or {}).get("text") or "")
        reply({"content": [{"type": "text", "text": "echo:" + str(text)}]})
    else:
        reply(error={"code": -32601, "message": "method not found"})
'''


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send_json(self, obj, status=200, headers=None):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def send_sse_body(self, obj):
        payload = "data: " + json.dumps(obj) + "\n\n"
        body = payload.encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
        self.wfile.flush()

    # ---- mock MCP HTTP server：/mcp = JSON 响应；/mcp-sse = SSE 响应 ----
    def handle_mcp(self, msg):
        self.server.mcp_requests.append({"path": self.path, "message": msg,
                                         "headers": {k.lower(): v for k, v in self.headers.items()}})
        method = msg.get("method")
        mid = msg.get("id")
        if method is None:
            self.send_json({"jsonrpc": "2.0", "id": None,
                            "error": {"code": -32600, "message": "invalid request"}}, status=400)
            return
        if mid is None:  # notification：202 No Content
            self.send_response(202)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if method == "initialize":
            result = {"protocolVersion": "2024-11-05",
                      "capabilities": {"tools": {}},
                      "serverInfo": {"name": "http-test", "version": "1.0"}}
            if self.path.startswith("/mcp-sse"):
                self.send_sse_body({"jsonrpc": "2.0", "id": mid, "result": result})
            else:
                self.send_json({"jsonrpc": "2.0", "id": mid, "result": result},
                               headers={"Mcp-Session-Id": "test-session"})
            return
        if method == "tools/list":
            result = {"tools": [{
                "name": "echo", "description": "Echo text",
                "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}},
                                "required": ["text"]},
                "annotations": {"readOnlyHint": True},
            }]}
        elif method == "tools/call":
            params = msg.get("params") or {}
            text = ((params.get("arguments") or {}).get("text") or "")
            if self.path.startswith("/mcp-hang"):
                time.sleep(60)  # 永不响应：客户端 per-request timeout + abort 必须回收
            prefix = "sse:" if self.path.startswith("/mcp-sse") else "http:"
            result = {"content": [{"type": "text", "text": prefix + str(text)}]}
        else:
            result = None
        if result is None:
            response = {"jsonrpc": "2.0", "id": mid,
                        "error": {"code": -32601, "message": "method not found"}}
        else:
            response = {"jsonrpc": "2.0", "id": mid, "result": result}
        if self.path.startswith("/mcp-sse"):
            self.send_sse_body(response)
        else:
            self.send_json(response)

    def do_POST(self):
        try:
            raw = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            if self.path.startswith("/mcp"):
                self.handle_mcp(json.loads(raw))
                return
            body = json.loads(raw)
            self.server.bodies.append(body)
            self.server.last_body = body
            has_tool_result = any(
                isinstance(m.get("content"), list)
                and any(b.get("type") == "tool_result" for b in m["content"])
                for m in body.get("messages", [])
            )
            if has_tool_result:
                self.send_sse(TEXT_SSE)
            else:
                self.send_sse(tool_use_sse(self.server.tool_name,
                                           self.server.tool_args_json, "toolu_mcp"))
        except (BrokenPipeError, ConnectionResetError):
            pass

    def send_sse(self, payload):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for frame in payload.split("\n\n"):
            if frame:
                self.wfile.write((frame + "\n\n").encode())
                self.wfile.flush()
                time.sleep(0.002)


def run(args, env, timeout=90):
    return subprocess.run([HARNESS] + args, capture_output=True, text=True,
                          env=env, timeout=timeout, cwd=ROOT)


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


def new_session(env, tmp):
    r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], env)
    return json.loads(r.stdout.strip())["id"]


def tool_events(evs, name):
    starts = [e for e in evs if e["type"] == "tool_execution_start"
              and e["payload"].get("toolName") == name]
    ends = [e for e in evs if e["type"] == "tool_execution_end"
            and e["payload"].get("toolName") == name]
    return starts, ends


def tool_results_on_wire(body):
    return [b for m in body.get("messages", []) for b in (m.get("content") or [])
            if isinstance(b, dict) and b.get("type") == "tool_result"]


def mcp_names(body):
    return {t.get("name") for t in body.get("tools", []) if t.get("name", "").startswith("mcp__")}


def main():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True  # /mcp-hang 处理线程 sleep 60s 不得拖住测试进程退出
    server.bodies = []
    server.last_body = {}
    server.mcp_requests = []
    server.tool_name = "get_weather"
    server.tool_args_json = '{"city":"Paris"}'
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()

    with tempfile.TemporaryDirectory() as tmp:
        env = dict(os.environ,
                   ANTHROPIC_BASE_URL=f"http://127.0.0.1:{port}",
                   ANTHROPIC_API_KEY="test-key",
                   ANTHROPIC_MODEL="claude-test",
                   HARNESS_SESSIONS=tmp)
        script = os.path.join(tmp, "mcp_stdio_server.py")
        with open(script, "w") as f:
            f.write(MCP_STDIO_SERVER)

        # ---- 1) stdio：坏 server 隔离 + 好 server 发现/调用 ----
        server.bodies = []
        server.mcp_requests = []
        server.tool_name = "mcp__test__echo"
        server.tool_args_json = json.dumps({"text": "hello"})
        sid = new_session(env, tmp)
        stdio_cfg = json.dumps([
            {"name": "bad", "command": "/no/such/mcp-server-xyz"},
            {"name": "test", "command": sys.executable or "python3", "args": [script]},
        ])
        r = run(["prompt", sid, "Echo hello via MCP", "--script", AGENT,
                 "--dir", tmp, "--mcp-servers", stdio_cfg], env)
        check(r.returncode == 0, "mcp_stdio.exit")
        evs = events(r.stdout)
        check(any(e["type"] == "agent_end" for e in evs), "mcp_stdio.agent_end")
        connected = [e["payload"] for e in evs if e["type"] == "mcp_server_connected"]
        errors = [e["payload"] for e in evs if e["type"] == "mcp_server_error"]
        check(any(p.get("server") == "test" and "echo" in p.get("tools", []) for p in connected),
              "mcp_stdio.connected_event")
        check(any(p.get("server") == "bad" for p in errors), "mcp_stdio.bad_server_isolated")
        starts, ends = tool_events(evs, "mcp__test__echo")
        check(len(starts) == 1 and starts[0]["payload"].get("args", {}).get("text") == "hello",
              "mcp_stdio.tool_started_with_args")
        check(len(ends) == 1 and ends[0]["payload"].get("isError") is False
              and ends[0]["payload"].get("result", {}).get("output") == "echo:hello",
              "mcp_stdio.tool_result_from_server")
        first = server.bodies[0] if server.bodies else {}
        wtools = {t.get("name"): t for t in first.get("tools", [])}
        check("mcp__test__echo" in wtools, "mcp_stdio.tool_in_request")
        if "mcp__test__echo" in wtools:
            wt = wtools["mcp__test__echo"]
            check(wt.get("description") == "Echo text"
                  and wt.get("input_schema", {}).get("required") == ["text"],
                  "mcp_stdio.tool_schema_from_server")
        check("mcp__bad__echo" not in wtools, "mcp_stdio.bad_tool_absent")
        last = server.bodies[-1] if server.bodies else {}
        trs = tool_results_on_wire(last)
        check(any(t.get("content") == "echo:hello" and t.get("is_error") is False
                  for t in trs), "mcp_stdio.tool_result_reaches_wire")

        # ---- 2) HTTP（JSON 响应）：发现 + 调用 + Mcp-Session-Id 回带 ----
        server.bodies = []
        server.mcp_requests = []
        server.tool_name = "mcp__web__echo"
        server.tool_args_json = json.dumps({"text": "hi"})
        sid = new_session(env, tmp)
        http_cfg = json.dumps([{"name": "web", "url": f"http://127.0.0.1:{port}/mcp"}])
        r = run(["prompt", sid, "Echo hi over HTTP", "--script", AGENT,
                 "--dir", tmp, "--mcp-servers", http_cfg], env)
        check(r.returncode == 0, "mcp_http.exit")
        evs = events(r.stdout)
        starts, ends = tool_events(evs, "mcp__web__echo")
        check(len(starts) == 1 and len(ends) == 1
              and ends[0]["payload"].get("result", {}).get("output") == "http:hi",
              "mcp_http.tool_call")
        first = server.bodies[0] if server.bodies else {}
        check("mcp__web__echo" in mcp_names(first), "mcp_http.tool_in_request")
        # initialize 之后（tools/list、tools/call）须回带服务端下发的 session id
        later = [q["headers"].get("mcp-session-id") for q in server.mcp_requests
                 if (q["message"].get("method") or "") != "initialize"]
        check(bool(later) and all(v == "test-session" for v in later),
              "mcp_http.session_id_echoed")

        # ---- 3) HTTP（SSE 响应体）：同样发现 + 调用 ----
        server.bodies = []
        server.mcp_requests = []
        server.tool_name = "mcp__websse__echo"
        server.tool_args_json = json.dumps({"text": "sse"})
        sid = new_session(env, tmp)
        sse_cfg = json.dumps([{"name": "websse",
                               "url": f"http://127.0.0.1:{port}/mcp-sse"}])
        r = run(["prompt", sid, "Echo sse over SSE", "--script", AGENT,
                 "--dir", tmp, "--mcp-servers", sse_cfg], env)
        check(r.returncode == 0, "mcp_http_sse.exit")
        evs = events(r.stdout)
        starts, ends = tool_events(evs, "mcp__websse__echo")
        check(len(starts) == 1 and len(ends) == 1
              and ends[0]["payload"].get("result", {}).get("output") == "sse:sse",
              "mcp_http_sse.tool_call")
        first = server.bodies[0] if server.bodies else {}
        check("mcp__websse__echo" in mcp_names(first), "mcp_http_sse.tool_in_request")

        # ---- 4) per-request timeout：server 不响应 → isError 且带 timed out ----
        server.bodies = []
        server.mcp_requests = []
        server.tool_name = "mcp__slow__hang"
        server.tool_args_json = "{}"
        sid = new_session(env, tmp)
        slow_cfg = json.dumps([{"name": "slow", "command": sys.executable or "python3",
                                "args": [script], "timeoutMs": 200}])
        t0 = time.time()
        r = run(["prompt", sid, "Hang forever", "--script", AGENT,
                 "--dir", tmp, "--mcp-servers", slow_cfg], env, timeout=60)
        dt = time.time() - t0
        check(r.returncode == 0, "mcp_timeout.exit")
        evs = events(r.stdout)
        starts, ends = tool_events(evs, "mcp__slow__hang")
        check(len(ends) == 1, "mcp_timeout.tool_end")
        if ends:
            payload = ends[0]["payload"]
            output = payload.get("result", {}).get("output", "")
            check(payload.get("isError") is True
                  and "McpTimeoutError" in output and "timed out" in output,
                  "mcp_timeout.typed_error_surfaced")
        check(dt < 15, "mcp_timeout.fast")

        # ---- 4b) HTTP per-request timeout：abort 中断在途 fetch，进程快速退出 ----
        server.bodies = []
        server.mcp_requests = []
        server.tool_name = "mcp__hang__echo"
        server.tool_args_json = json.dumps({"text": "hang"})
        sid = new_session(env, tmp)
        hang_cfg = json.dumps([{"name": "hang",
                                "url": f"http://127.0.0.1:{port}/mcp-hang",
                                "timeoutMs": 200}])
        t0 = time.time()
        r = run(["prompt", sid, "Hang over HTTP", "--script", AGENT,
                 "--dir", tmp, "--mcp-servers", hang_cfg], env, timeout=30)
        dt = time.time() - t0
        check(r.returncode == 0, "mcp_http_timeout.exit")
        evs = events(r.stdout)
        starts, ends = tool_events(evs, "mcp__hang__echo")
        check(len(ends) == 1, "mcp_http_timeout.tool_end")
        if ends:
            payload = ends[0]["payload"]
            output = payload.get("result", {}).get("output", "")
            check(payload.get("isError") is True
                  and "McpTimeoutError" in output and "timed out" in output,
                  "mcp_http_timeout.typed_error_surfaced")
        check(dt < 10, "mcp_http_timeout.fast_no_inflight_fetch")

        # ---- 5) 无 MCP 配置：wire tools 不含 mcp__ 工具（既有行为不变）----
        server.bodies = []
        server.mcp_requests = []
        server.tool_name = "get_weather"
        server.tool_args_json = json.dumps({"city": "Paris"})
        sid = new_session(env, tmp)
        r = run(["prompt", sid, "What's the weather?", "--script", AGENT, "--dir", tmp], env)
        check(r.returncode == 0, "mcp_default.exit")
        first = server.bodies[0] if server.bodies else {}
        check(mcp_names(first) == set(), "mcp_default.no_mcp_tools")
        check("get_weather" in {t.get("name") for t in first.get("tools", [])},
              "mcp_default.builtin_tools_intact")

    server.shutdown()
    print(f"\n{'ALL PASS' if FAIL == 0 else 'FAILED'} ({FAIL} failures)")
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
