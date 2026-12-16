#!/usr/bin/env python3
"""engine:llm 传输/生命周期端到端（mock HTTP 端点 + harness CLI，零网络）。

覆盖：curl_multi_wakeup 取消延迟 / cancel 后 next→done / timeoutMs / 双 next 拒绝 /
header CR/LF 与 URL scheme 校验 / 背压慢消费不丢事件。
"""
import json
import os
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HARNESS = os.environ.get("HARNESS_BIN") or os.path.join(ROOT, "build", "harness")
SELFTEST = os.path.join(ROOT, "tests", "llm_transport_selftest.js")

FAIL = 0


def check(cond, name):
    global FAIL
    print(("PASS " if cond else "FAIL ") + name)
    if not cond:
        FAIL += 1


def sse(event, data):
    return f"event: {event}\ndata: {json.dumps(data)}\n\n"


MSG_START = sse("message_start", {"type": "message_start", "message": {"id": "msg_t", "usage": {"input_tokens": 5}}})
BLOCK_START = sse("content_block_start", {"type": "content_block_start", "index": 0,
                                          "content_block": {"type": "text", "text": ""}})
BLOCK_STOP = sse("content_block_stop", {"type": "content_block_stop", "index": 0})
MSG_DELTA = sse("message_delta", {"type": "message_delta", "delta": {"stop_reason": "end_turn"},
                                  "usage": {"output_tokens": 3}})
MSG_STOP = sse("message_stop", {"type": "message_stop"})


def text_delta(t):
    return sse("content_block_delta", {"type": "content_block_delta", "index": 0,
                                       "delta": {"type": "text_delta", "text": t}})


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def start_sse(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

    def do_POST(self):
        try:
            self.rfile.read(int(self.headers.get("Content-Length", 0)))
            if self.path.startswith("/slow"):
                self.start_sse()
                self.wfile.write((MSG_START + BLOCK_START + text_delta("first")).encode())
                self.wfile.flush()
                # 后续每 250ms 一帧，持续 3s；客户端 cancel 后应立刻断连、不再收到这些帧。
                for i in range(12):
                    time.sleep(0.25)
                    self.wfile.write(text_delta(f"late{i}").encode())
                    self.wfile.flush()
                self.wfile.write((BLOCK_STOP + MSG_DELTA + MSG_STOP).encode())
                self.wfile.flush()
            elif self.path.startswith("/hang"):
                # 不回任何字节；用于 timeoutMs 与 cancel-while-pending 测试。
                time.sleep(5)
            elif self.path.startswith("/burst"):
                self.start_sse()
                self.wfile.write((MSG_START + BLOCK_START).encode())
                for i in range(300):
                    self.wfile.write(text_delta("x").encode())
                    if i % 20 == 0:
                        self.wfile.flush()
                self.wfile.write((BLOCK_STOP + MSG_DELTA + MSG_STOP).encode())
                self.wfile.flush()
            else:
                self.send_response(404)
                self.end_headers()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass


class Server(ThreadingHTTPServer):
    daemon_threads = True
    block_on_close = False
    allow_reuse_address = True


def main():
    server = Server(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()
    env = dict(os.environ)
    try:
        t0 = time.monotonic()
        r = subprocess.run(
            [HARNESS, "run", SELFTEST, "--config", f"baseUrl=http://127.0.0.1:{port}"],
            capture_output=True, text=True, env=env, timeout=45, cwd=ROOT,
        )
        wall = time.monotonic() - t0
        out = None
        for line in r.stdout.splitlines():
            line = line.strip()
            if not line.startswith("{"):
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                continue
            if obj.get("kind") == "llmtransporttest":
                out = obj
        check(r.returncode == 0, "llm_transport.exit")
        check(out is not None, "llm_transport.output")
        if out is not None:
            check(out.get("ok") is True, "llm_transport.ok")
            check(out.get("cancelOk") is True, "llm_transport.cancel_fast")
            check(out.get("timeoutOk") is True, "llm_transport.timeout_ms")
            check(out.get("headerRejectOk") is True, "llm_transport.header_crlf_rejected")
            check(out.get("urlRejectOk") is True, "llm_transport.url_scheme_rejected")
            check(out.get("doubleNextOk") is True, "llm_transport.concurrent_next_rejected")
            check(out.get("burstOk") is True, "llm_transport.backpressure_no_loss")
            if out.get("ok") is not True:
                print("DEBUG " + json.dumps(out, ensure_ascii=False))
        check(wall < 30, "llm_transport.process_exits_promptly")
    finally:
        server.shutdown()
        server.server_close()
    if FAIL:
        print(f"{FAIL} checks failed")
        sys.exit(1)
    print("ALL PASS")


if __name__ == "__main__":
    main()