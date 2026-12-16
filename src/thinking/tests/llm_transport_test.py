#!/usr/bin/env python3
"""engine:llm 传输/生命周期端到端（mock HTTP 端点 + harness CLI，零网络）。

覆盖：Abort 命令取消延迟 / cancel 后 next→done / timeoutMs / 双 next 拒绝 /
header CR/LF 与 URL scheme 校验 / 暂停-恢复式背压慢消费不丢事件 / 连接复用（单 curl multi
线程 + 连接缓存：连续两次 chat() 同一 TCP 连接）/ 禁重定向（302 归 HTTP 错误，x-api-key
不得到达重定向目标）。

mock 为 HTTP/1.1：带 Content-Length 的端点 keep-alive（连接复用前提）；流式 SSE 端点无
Content-Length，须显式 Connection: close 让 curl 据此判 EOF。
"""
import json
import os
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
from _harness_bin import HARNESS  # HARNESS_BIN env → monorepo build → 清晰报错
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
    protocol_version = "HTTP/1.1"  # keep-alive（带 Content-Length 的端点）；流式端点显式 Connection: close
    connections = 0  # 新建 TCP 连接数（setup 每连接只调一次）
    simple_ports = []  # 每个 /simple 请求的客户端 TCP 端口：同一连接上的请求端口相同
    _lock = threading.Lock()

    def log_message(self, *a):
        pass

    def setup(self):
        super().setup()
        with Handler._lock:
            Handler.connections += 1

    def start_sse(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        # 无 Content-Length：HTTP/1.1 下 curl 需据此判定响应体 EOF（否则等服务端关连接）。
        self.send_header("Connection", "close")
        self.close_connection = True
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
                self.close_connection = True
                time.sleep(5)
            elif self.path.startswith("/burst"):
                # 600 帧 × 4KiB ≈ 2.4MiB：events 满 256 帧后 loop 停止拉 raw，剩余 > 1MiB 必然
                # 触发 WriteCb PAUSE → 慢消费拉到低水位 RESume（暂停/恢复式背压路径）。
                self.start_sse()
                self.wfile.write((MSG_START + BLOCK_START).encode())
                for i in range(600):
                    self.wfile.write(text_delta("x" * 4096).encode())
                self.wfile.write((BLOCK_STOP + MSG_DELTA + MSG_STOP).encode())
                self.wfile.flush()
            elif self.path.startswith("/simple"):
                # 带 Content-Length 的完整 Anthropic SSE，不关连接：验证 curl 连接缓存复用。
                with Handler._lock:
                    Handler.simple_ports.append(self.client_address[1])
                body = (MSG_START + BLOCK_START + text_delta("ok") + BLOCK_STOP + MSG_DELTA + MSG_STOP).encode()
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                self.wfile.flush()
            elif self.path.startswith("/truncated"):
                self.start_sse()
                self.wfile.write((MSG_START + BLOCK_START + text_delta("part")).encode())
                self.wfile.flush()
                # 干净关闭连接：没有 message_delta / message_stop（截断流）
                self.close_connection = True
            elif self.path.startswith("/json200"):
                body = json.dumps({"type": "message", "content": [{"type": "text", "text": "hi"}]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            elif self.path.startswith("/http429_quota"):
                # 429 + insufficient_quota：仅靠 HTTP 状态会判 retryable，业务码必须把它拉回 fatal
                body = json.dumps({"error": {"code": "insufficient_quota",
                                            "message": "You exceeded your current quota"}}).encode()
                self.send_response(429)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            elif self.path.startswith("/http429"):
                # 含 provider 业务码（OpenAI 形状 error.code）：韧性层按业务码判可重试
                body = json.dumps({"error": {"code": "rate_limit_exceeded", "type": "rate_limit_error",
                                            "message": "rate limited"}}).encode()
                self.send_response(429)
                self.send_header("Content-Type", "application/json")
                self.send_header("Retry-After", "7")
                self.send_header("x-request-id", "req_abc")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            elif self.path.startswith("/http400_quota"):
                # 400 + insufficient_quota：业务码 fatal（HTTP 400 本就 fatal；用 429 更见业务码优先级，见下）
                body = json.dumps({"error": {"code": "insufficient_quota",
                                            "message": "You exceeded your current quota"}}).encode()
                self.send_response(400)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            elif self.path.startswith("/http400_ctx"):
                body = json.dumps({"error": {"code": "context_length_exceeded",
                                            "message": "This model's maximum context length is 128000 tokens"}}).encode()
                self.send_response(400)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            elif self.path.startswith("/provider_error"):
                self.start_sse()
                self.wfile.write(sse("error", {"type": "error", "error": {
                    "type": "overloaded_error", "message": "Overloaded"}}).encode())
                self.wfile.flush()
                self.close_connection = True
            elif self.path.startswith("/bad_sse"):
                self.start_sse()
                self.wfile.write(b"event: message_start\ndata: {bad json\n\n")
                self.wfile.flush()
                self.close_connection = True
            elif self.path.startswith("/redirect_other"):
                # 跨主机（第二 server）302：传输核不跟随重定向，且 x-api-key 不得泄露到目标。
                self.send_response(302)
                self.send_header("Location", f"http://127.0.0.1:{STOLEN_PORT[0]}/stolen")
                self.send_header("Content-Length", "0")
                self.end_headers()
            else:
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass


STOLEN_PORT = [0]  # 重定向目标 server 端口（main() 启动后回填）


class StolenHandler(BaseHTTPRequestHandler):
    """重定向目标：记录到达的请求与鉴权头（必须为 0 次）。"""
    requests = []  # (path, has_x_api_key)

    def log_message(self, *a):
        pass

    def do_GET(self):
        StolenHandler.requests.append((self.path, "x-api-key" in self.headers))
        body = b"stolen"
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_POST = do_GET


class Server(ThreadingHTTPServer):
    daemon_threads = True
    block_on_close = False
    allow_reuse_address = True


def main():
    server = Server(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()
    stolen = Server(("127.0.0.1", 0), StolenHandler)
    STOLEN_PORT[0] = stolen.server_address[1]
    threading.Thread(target=stolen.serve_forever, daemon=True).start()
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
            cancel_ms = out.get("cancelElapsedMs")
            check(out.get("cancelOk") is True and isinstance(cancel_ms, int) and cancel_ms < 500,
                  f"llm_transport.cancel_fast ({cancel_ms} ms < 500)")
            # 连接复用：reuseTest 最先连续两次 chat() 到 /simple，须走同一 TCP 连接（同客户端端口）。
            ports = Handler.simple_ports
            check(len(ports) >= 2 and ports[0] == ports[1],
                  f"llm_transport.connection_reuse (ports={ports[:2]}, total_conn={Handler.connections})")
            check(out.get("reuseOk") is True, "llm_transport.reuse_streams_complete")
            check(out.get("redirectOk") is True, "llm_transport.redirect_refused")
            check(len(StolenHandler.requests) == 0,
                  f"llm_transport.redirect_no_key_leak (stolen={StolenHandler.requests})")
            check(out.get("timeoutOk") is True, "llm_transport.timeout_ms")
            check(out.get("headerRejectOk") is True, "llm_transport.header_crlf_rejected")
            check(out.get("urlRejectOk") is True, "llm_transport.url_scheme_rejected")
            check(out.get("doubleNextOk") is True, "llm_transport.concurrent_next_rejected")
            check(out.get("burstOk") is True, "llm_transport.backpressure_no_loss")
            bp = out.get("burstBackpressureEvents")
            check(isinstance(bp, int) and bp >= 1,
                  f"llm_transport.backpressure_pause_resumed (events={bp})")
            check(out.get("truncatedOk") is True, "llm_transport.truncated_stream_error")
            check(out.get("json200Ok") is True, "llm_transport.non_sse_200_error")
            check(out.get("http429Ok") is True, "llm_transport.http_error_fields")
            check(out.get("providerErrorOk") is True, "llm_transport.provider_error_type")
            check(out.get("protocolErrorOk") is True, "llm_transport.protocol_error_type")
            check(out.get("errorBodyOk") is True, "llm_transport.error_body_structured")
            check(out.get("rawGatingOk") is True, "llm_transport.raw_only_when_include_raw")
            # 多流并发（单 curl 线程核心命题）：burst(PAUSE)/cancel/两条完整流交错互不干扰；
            # StreamBegin/End 配平由下方 process_exits_promptly（wall < 30s）证明。
            cc = out.get("concurrent") or {}
            check(out.get("concurrentOk") is True,
                  f"llm_transport.concurrent_streams_isolated ({json.dumps(cc, ensure_ascii=False)}, "
                  f"bp={out.get('concurrentBackpressureEvents')})")
            if out.get("ok") is not True:
                print("DEBUG " + json.dumps(out, ensure_ascii=False))
        check(wall < 30, "llm_transport.process_exits_promptly")
    finally:
        server.shutdown()
        server.server_close()
        stolen.shutdown()
        stolen.server_close()
    if FAIL:
        print(f"{FAIL} checks failed")
        sys.exit(1)
    print("ALL PASS")


if __name__ == "__main__":
    main()