#!/usr/bin/env python3
"""M23 MCP 深度端到端验收：stdio MCP server 暴露 resources，并在 resources/read 期间
发起 sampling/createMessage 请求；客户端把 sampling 桥到 engine:llm（mock Anthropic SSE），
把服务端响应回包，再把采样文本作为资源内容返回给模型的工具调用。

断言：
  - wire tools 包含资源工具 mcp__depth__list_resources / mcp__depth__read_resource
    （capability 门控 + 与 server 工具并列，既有 echo 工具仍在）；
  - 模型调用 read_resource 成功，输出 = 服务端基于 sampling 结果拼装的文本；
  - 服务端收到合法 sampling 响应（role/content/model/stopReason），请求参数
    （systemPrompt/maxTokens/messages）原样到达采样 LLM；
  - resources/read 与 sampling 请求/响应均经真实 JSON-RPC 往返（stdio 子进程）。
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
            "id": "msg_depth", "usage": {"input_tokens": 30, "output_tokens": 1}}})
        + sse("content_block_start", {"type": "content_block_start", "index": 0,
                                      "content_block": {"type": "tool_use", "id": tool_id,
                                                        "name": tool_name, "input": {}}})
        + sse("content_block_delta", {"type": "content_block_delta", "index": 0,
                                      "delta": {"type": "input_json_delta",
                                                "partial_json": args_json}})
        + sse("content_block_stop", {"type": "content_block_stop", "index": 0})
        + sse("message_delta", {"type": "message_delta", "delta": {"stop_reason": "tool_use"},
                                "usage": {"output_tokens": 40}})
        + sse("message_stop", {"type": "message_stop"})
    )


def text_sse(text, stop_reason="end_turn"):
    return (
        sse("message_start", {"type": "message_start", "message": {
            "id": "msg_depth_text", "usage": {"input_tokens": 50, "output_tokens": 1}}})
        + sse("content_block_start", {"type": "content_block_start", "index": 0,
                                      "content_block": {"type": "text", "text": ""}})
        + sse("content_block_delta", {"type": "content_block_delta", "index": 0,
                                      "delta": {"type": "text_delta", "text": text}})
        + sse("content_block_stop", {"type": "content_block_stop", "index": 0})
        + sse("message_delta", {"type": "message_delta",
                                "delta": {"stop_reason": stop_reason},
                                "usage": {"output_tokens": 5}})
        + sse("message_stop", {"type": "message_stop"})
    )


TEXT_SSE = text_sse("done.")
SAMPLING_SSE = text_sse("sampled-by-model")
SAMPLING_MARKER = "SAMPLING_TEST"

# ---- 独立 stdio MCP server：resources + 服务端发起的 sampling 请求 ----
# argv[1] = JSONL 观测日志路径；resources/read 到达时先发 sampling/createMessage，
# 等客户端响应后再用采样文本回 resources/read（单线程行循环，状态保存在模块级）。
MCP_DEPTH_SERVER = r'''#!/usr/bin/env python3
import json
import sys

log_path = sys.argv[1]
SAMPLING_ID = "srv-sampling-1"
pending = {"id": None, "uri": None}


def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def log(record):
    with open(log_path, "a") as f:
        f.write(json.dumps(record) + "\n")


def reply(mid, result=None, error=None):
    out = {"jsonrpc": "2.0", "id": mid}
    if error is not None:
        out["error"] = error
    else:
        out["result"] = result
    send(out)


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

    if method is None:
        # 对服务端 sampling 请求的响应。
        if mid == SAMPLING_ID:
            log({"kind": "sampling_response", "message": msg})
            result = msg.get("result") or {}
            content = result.get("content") or {}
            text = content.get("text") if isinstance(content, dict) else None
            model = result.get("model")
            read_id = pending["id"]
            if read_id is not None:
                reply(read_id, {"contents": [{
                    "uri": pending["uri"],
                    "mimeType": "text/plain",
                    "text": "sampled:" + str(text) + " model:" + str(model),
                }]})
                pending["id"] = None
                pending["uri"] = None
        continue
    if mid is None:  # notification
        continue

    params = msg.get("params") or {}
    if method == "initialize":
        reply(mid, {"protocolVersion": "2024-11-05",
                    "capabilities": {"tools": {}, "resources": {"listChanged": True}},
                    "serverInfo": {"name": "depth-test", "version": "1.0"}})
    elif method == "tools/list":
        reply(mid, {"tools": [{
            "name": "echo", "description": "Echo text",
            "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}},
                            "required": ["text"]},
            "annotations": {"readOnlyHint": True},
        }]})
    elif method == "resources/list":
        log({"kind": "resources_list"})
        reply(mid, {"resources": [{
            "uri": "demo://greeting", "name": "Greeting",
            "description": "A greeting resource", "mimeType": "text/plain",
        }]})
    elif method == "resources/read":
        uri = params.get("uri")
        log({"kind": "resources_read", "uri": uri})
        pending["id"] = mid
        pending["uri"] = uri
        sampling_params = {
            "messages": [{"role": "user",
                          "content": {"type": "text", "text": "Compose a greeting"}}],
            "systemPrompt": "SAMPLING_TEST",
            "maxTokens": 64,
            "modelPreferences": {"hints": [{"name": "claude-test"}]},
        }
        log({"kind": "sampling_request", "params": sampling_params})
        send({"jsonrpc": "2.0", "id": SAMPLING_ID,
              "method": "sampling/createMessage", "params": sampling_params})
    elif method == "tools/call":
        text = ((params.get("arguments") or {}).get("text") or "")
        reply(mid, {"content": [{"type": "text", "text": "echo:" + str(text)}]})
    else:
        reply(mid, error={"code": -32601, "message": "method not found"})
'''


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send_sse(self, payload):
        body = payload.encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
        self.wfile.flush()

    def do_POST(self):
        try:
            raw = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            body = json.loads(raw)
            self.server.bodies.append(body)
            system = body.get("system")
            is_sampling = isinstance(system, list) and any(
                isinstance(block, dict) and SAMPLING_MARKER in (block.get("text") or "")
                for block in system
            )
            if is_sampling:
                self.server.sampling_bodies.append(body)
                self.send_sse(SAMPLING_SSE)
                return
            has_tool_result = any(
                isinstance(m.get("content"), list)
                and any(b.get("type") == "tool_result" for b in m["content"])
                for m in body.get("messages", [])
            )
            if has_tool_result:
                self.send_sse(TEXT_SSE)
            else:
                self.send_sse(tool_use_sse(self.server.tool_name,
                                           self.server.tool_args_json, "toolu_depth"))
        except (BrokenPipeError, ConnectionResetError):
            pass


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


def main():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    server.bodies = []
    server.sampling_bodies = []
    server.tool_name = "mcp__depth__read_resource"
    server.tool_args_json = json.dumps({"uri": "demo://greeting"})
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()

    with tempfile.TemporaryDirectory() as tmp:
        env = dict(os.environ,
                   ANTHROPIC_BASE_URL=f"http://127.0.0.1:{port}",
                   ANTHROPIC_API_KEY="test-key",
                   ANTHROPIC_MODEL="claude-test",
                   HARNESS_SESSIONS=tmp)
        script = os.path.join(tmp, "mcp_depth_server.py")
        log_path = os.path.join(tmp, "mcp_depth_log.jsonl")
        with open(script, "w") as f:
            f.write(MCP_DEPTH_SERVER)

        sid = new_session(env, tmp)
        cfg = json.dumps([{"name": "depth", "command": sys.executable or "python3",
                           "args": [script, log_path]}])
        r = run(["prompt", sid, "Read the greeting resource", "--script", AGENT,
                 "--dir", tmp, "--mcp-servers", cfg], env)
        check(r.returncode == 0, "mcp_depth.exit")
        evs = events(r.stdout)
        check(any(e["type"] == "agent_end" for e in evs), "mcp_depth.agent_end")

        # ---- 资源工具进入 wire tools（与 server 工具并列）----
        first = server.bodies[0] if server.bodies else {}
        wire_tools = {t.get("name"): t for t in first.get("tools", [])}
        check("mcp__depth__echo" in wire_tools, "mcp_depth.server_tool_in_request")
        check("mcp__depth__list_resources" in wire_tools,
              "mcp_depth.list_resources_tool_in_request")
        check("mcp__depth__read_resource" in wire_tools,
              "mcp_depth.read_resource_tool_in_request")
        read_tool = wire_tools.get("mcp__depth__read_resource", {})
        check(read_tool.get("input_schema", {}).get("required") == ["uri"],
              "mcp_depth.read_resource_schema")

        # ---- 工具调用：read_resource 输出 = 服务端拼装的 sampling 结果 ----
        starts, ends = tool_events(evs, "mcp__depth__read_resource")
        check(len(starts) == 1
              and starts[0]["payload"].get("args", {}).get("uri") == "demo://greeting",
              "mcp_depth.tool_started_with_uri")
        check(len(ends) == 1 and ends[0]["payload"].get("isError") is False
              and ends[0]["payload"].get("result", {}).get("output")
              == "sampled:sampled-by-model model:claude-test",
              "mcp_depth.resource_content_from_sampling")

        # ---- sampling 桥：请求参数到达 LLM，无 tools（一次性的 server 请求）----
        check(len(server.sampling_bodies) == 1, "mcp_depth.sampling_llm_called")
        if server.sampling_bodies:
            sampled = server.sampling_bodies[0]
            check(sampled.get("model") == "claude-test", "mcp_depth.sampling_model")
            check(sampled.get("max_tokens") == 64, "mcp_depth.sampling_max_tokens")
            check("tools" not in sampled, "mcp_depth.sampling_no_tools")
            check(any(isinstance(b, dict) and b.get("text") == SAMPLING_MARKER
                      for b in sampled.get("system", [])),
                  "mcp_depth.sampling_system_prompt")
            check(any(isinstance(m.get("content"), list)
                      and any(b.get("type") == "text" and b.get("text") == "Compose a greeting"
                              for b in m["content"])
                      for m in sampled.get("messages", [])),
                  "mcp_depth.sampling_messages")

        # ---- 服务端观测：resources/read + 合法 sampling 响应回包 ----
        records = []
        if os.path.exists(log_path):
            with open(log_path) as f:
                for line in f:
                    line = line.strip()
                    if line:
                        records.append(json.loads(line))
        reads = [x for x in records if x.get("kind") == "resources_read"]
        responses = [x for x in records if x.get("kind") == "sampling_response"]
        check(len(reads) == 1 and reads[0].get("uri") == "demo://greeting",
              "mcp_depth.server_received_read")
        check(len(responses) == 1, "mcp_depth.server_received_sampling_response")
        if responses:
            message = responses[0].get("message", {})
            result = message.get("result") or {}
            check(message.get("id") == "srv-sampling-1", "mcp_depth.sampling_response_id")
            check(result.get("role") == "assistant", "mcp_depth.sampling_response_role")
            content = result.get("content") or {}
            check(content.get("type") == "text"
                  and content.get("text") == "sampled-by-model",
                  "mcp_depth.sampling_response_text")
            check(result.get("model") == "claude-test", "mcp_depth.sampling_response_model")
            check(result.get("stopReason") == "end_turn",
                  "mcp_depth.sampling_response_stop_reason")

    server.shutdown()
    print(f"\n{'ALL PASS' if FAIL == 0 else 'FAILED'} ({FAIL} failures)")
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    sys.exit(main())