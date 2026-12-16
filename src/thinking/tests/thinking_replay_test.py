#!/usr/bin/env python3
"""Anthropic extended thinking 回放端到端（mock Anthropic SSE + harness CLI，零网络）。

覆盖：
  1. 首次响应含 thinking 块 + signature + text + tool_use → 工具循环下一请求的 assistant
     内容按序回传 thinking(thinking+signature)/text/tool_use；
  2. 会话 JSONL assistant entry 持久化 thinking 块（含 signature）；
  3. resume（新进程同一 session 再 prompt）仍能从盘上重建历史并在请求中回传 thinking；
  4. thinking 关闭的请求（无 --reasoning-effort）：不带 thinking 参数，且历史中的
     thinking/redacted_thinking 块被剥离（不会把 thinking 块发给关闭 thinking 的 API）。
"""
import json
import os
import subprocess
import sys
import tempfile
import threading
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


THINKING_TOOL_SSE = (
    sse("message_start", {"type": "message_start", "message": {"id": "msg_th1", "usage": {"input_tokens": 40}}})
    + sse("content_block_start", {"type": "content_block_start", "index": 0,
                                  "content_block": {"type": "thinking", "thinking": "", "signature": ""}})
    + sse("content_block_delta", {"type": "content_block_delta", "index": 0,
                                  "delta": {"type": "thinking_delta", "thinking": "Let me "}})
    + sse("content_block_delta", {"type": "content_block_delta", "index": 0,
                                  "delta": {"type": "thinking_delta", "thinking": "think."}})
    + sse("content_block_delta", {"type": "content_block_delta", "index": 0,
                                  "delta": {"type": "signature_delta", "signature": "sig_abc"}})
    + sse("content_block_stop", {"type": "content_block_stop", "index": 0})
    + sse("content_block_start", {"type": "content_block_start", "index": 1,
                                  "content_block": {"type": "text", "text": ""}})
    + sse("content_block_delta", {"type": "content_block_delta", "index": 1,
                                  "delta": {"type": "text_delta", "text": "Checking weather."}})
    + sse("content_block_stop", {"type": "content_block_stop", "index": 1})
    + sse("content_block_start", {"type": "content_block_start", "index": 2,
                                  "content_block": {"type": "tool_use", "id": "toolu_think",
                                                    "name": "get_weather", "input": {}}})
    + sse("content_block_delta", {"type": "content_block_delta", "index": 2,
                                  "delta": {"type": "input_json_delta", "partial_json": "{\"city\":\"Paris\"}"}})
    + sse("content_block_stop", {"type": "content_block_stop", "index": 2})
    + sse("message_delta", {"type": "message_delta", "delta": {"stop_reason": "tool_use"},
                            "usage": {"output_tokens": 30}})
    + sse("message_stop", {"type": "message_stop"})
)

TEXT_SSE = (
    sse("message_start", {"type": "message_start", "message": {"id": "msg_th2", "usage": {"input_tokens": 50}}})
    + sse("content_block_start", {"type": "content_block_start", "index": 0,
                                  "content_block": {"type": "text", "text": ""}})
    + sse("content_block_delta", {"type": "content_block_delta", "index": 0,
                                  "delta": {"type": "text_delta", "text": "It's 21°C and sunny in Paris."}})
    + sse("content_block_stop", {"type": "content_block_stop", "index": 0})
    + sse("message_delta", {"type": "message_delta", "delta": {"stop_reason": "end_turn"},
                            "usage": {"output_tokens": 12}})
    + sse("message_stop", {"type": "message_stop"})
)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_POST(self):
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
            self.server.bodies.append(body)
            has_tool_result = any(
                isinstance(m.get("content"), list)
                and any(b.get("type") == "tool_result" for b in m["content"])
                for m in body.get("messages", [])
            )
            payload = TEXT_SSE if has_tool_result else THINKING_TOOL_SSE
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for frame in payload.split("\n\n"):
                if frame:
                    self.wfile.write((frame + "\n\n").encode())
                    self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass


class Server(ThreadingHTTPServer):
    daemon_threads = True
    block_on_close = False
    allow_reuse_address = True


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


def assistant_blocks_with_tool_use(messages):
    out = []
    for m in messages:
        if m.get("role") != "assistant" or not isinstance(m.get("content"), list):
            continue
        if any(b.get("type") == "tool_use" for b in m["content"]):
            out.append(m["content"])
    return out


def main():
    server = Server(("127.0.0.1", 0), Handler)
    server.bodies = []
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()
    with tempfile.TemporaryDirectory() as tmp:
        env = {k: v for k, v in os.environ.items() if not k.startswith("ANTHROPIC_")}
        env["HARNESS_SESSIONS"] = tmp
        base = [
            "prompt", "", "weather?", "--script", AGENT, "--dir", tmp,
            "--wire-api", "anthropic-messages",
            "--endpoint", f"http://127.0.0.1:{port}/v1",
            "--apikey", "test-key", "--model", "claude-test",
        ]

        r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], env)
        check(r.returncode == 0, "thinking.new_exit")
        sid = json.loads(r.stdout.strip())["id"]
        path = os.path.join(tmp, sid + ".jsonl")

        # 1) 工具循环：响应含 thinking + signature → 第二请求回传块序与签名
        args = list(base)
        args[1] = sid
        args += ["--reasoning-effort", "high"]
        r = run(args, env)
        check(r.returncode == 0, "thinking.prompt_exit")
        evs = events(r.stdout)
        check("agent_end" in [e["type"] for e in evs], "thinking.agent_end")
        check(any(e["type"] == "tool_execution_end" for e in evs), "thinking.tool_executed")
        check(len(server.bodies) >= 2, "thinking.two_requests")
        if len(server.bodies) >= 2:
            b0, b1 = server.bodies[0], server.bodies[1]
            check((b0.get("thinking") or {}).get("budget_tokens") == 16384,
                  "thinking.request_enables_thinking")
            blocks = assistant_blocks_with_tool_use(b1.get("messages", []))
            check(len(blocks) == 1, "thinking.second_request_has_assistant_tool_turn")
            if blocks:
                bl = blocks[0]
                types = [x.get("type") for x in bl]
                check(types == ["thinking", "text", "tool_use"], "thinking.replay_block_order")
                check(bl[0].get("thinking") == "Let me think.", "thinking.replay_thinking_text")
                check(bl[0].get("signature") == "sig_abc", "thinking.replay_signature")
                check(bl[1].get("text") == "Checking weather.", "thinking.replay_text")
                check(bl[2].get("id") == "toolu_think", "thinking.replay_tool_use")
            # 工具结果之后的最终文本
            text = "".join(e["payload"].get("delta", "") for e in evs if e["type"] == "message_update")
            check("sunny in Paris" in text, "thinking.final_text")

        # 2) JSONL 持久化 thinking 块（含 signature）
        entries = [json.loads(l) for l in open(path) if l.strip()]
        persisted_assistant = [
            e for e in entries
            if e.get("type") == "message" and e.get("message", {}).get("role") == "assistant"
            and any(b.get("type") == "tool_use" for b in e["message"].get("content", []))
        ]
        check(len(persisted_assistant) == 1, "thinking.persisted_assistant_entry")
        if persisted_assistant:
            content = persisted_assistant[0]["message"]["content"]
            types = [b.get("type") for b in content]
            check(types == ["thinking", "text", "tool_use"], "thinking.persisted_block_order")
            check(content[0].get("thinking") == "Let me think." and content[0].get("signature") == "sig_abc",
                  "thinking.persisted_signature")

        # 3) resume：新进程从盘上恢复历史，thinking 块仍随请求回传
        n_before = len(server.bodies)
        args = list(base)
        args[1] = sid
        args += ["--reasoning-effort", "high"]
        args[base.index("weather?")] = "again?"
        r = run(args, env)
        check(r.returncode == 0, "thinking.resume_exit")
        check(len(server.bodies) == n_before + 1, "thinking.resume_one_request")
        if server.bodies:
            resumed = server.bodies[-1]
            replayed_sig = any(
                isinstance(m.get("content"), list)
                and any(b.get("type") == "thinking" and b.get("signature") == "sig_abc" for b in m["content"])
                for m in resumed.get("messages", [])
            )
            check(replayed_sig, "thinking.resume_replays_signature")

        # 4) thinking 关闭（无 --reasoning-effort）：无 thinking 参数，历史 thinking 块剥离
        n_before = len(server.bodies)
        args = list(base)
        args[1] = sid
        args[base.index("weather?")] = "plain?"
        r = run(args, env)
        check(r.returncode == 0, "thinking.off_exit")
        check(len(server.bodies) == n_before + 1, "thinking.off_one_request")
        if server.bodies:
            off = server.bodies[-1]
            check("thinking" not in off, "thinking.off_no_thinking_param")
            has_thinking_block = any(
                isinstance(m.get("content"), list)
                and any(b.get("type") in ("thinking", "redacted_thinking") for b in m["content"])
                for m in off.get("messages", [])
            )
            check(not has_thinking_block, "thinking.off_strips_history_blocks")
            keep_tool = assistant_blocks_with_tool_use(off.get("messages", []))
            check(len(keep_tool) == 1 and [b.get("type") for b in keep_tool[0]] == ["text", "tool_use"],
                  "thinking.off_keeps_text_and_tool_use")

    server.shutdown()
    server.server_close()
    print(f"\n{'ALL PASS' if FAIL == 0 else 'FAILED'} ({FAIL} failures)")
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    sys.exit(main())