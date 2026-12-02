#!/usr/bin/env python3
"""M15-c Provider 路由/降级回归：mock Anthropic SSE + harness CLI（无需真实 API key）。

剧本（全部经虚拟模型 → 物理 route 解析，mock 按请求体 model 分流）：

1. **fatal 降级**：primary 返回 401（不可重试）→ 切到 fallback 模型成功。断言：
   model_fallback 事件（from/to/reason）、降级请求只改 model（其余请求体逐字段一致 =
   sanctioned 缓存重置，§20.3）、assistant 落盘物理模型、router-state custom entry 落盘。
2. **retryable 耗尽降级**：primary 恒 503 + `--max-retries 0`（不重试）→ 立即降级成功；
   断言语义同上且无 retry 事件。
3. **降级有界**：primary + 两个 fallback 全部 fatal → 恰好 3 个请求（每模型一次）后
   fatal 收尾，2 个 model_fallback，无第 4 个请求（无死循环）。
4. **overflow 不降级**：primary 返回 400 + "prompt is too long"（compaction off）→
   context_overflow 致命收尾，仅 1 个请求、无 model_fallback（溢出归 M12）。
5. **无路由默认不变**：不配 virtual/fallback → identity 路由、1 个请求、无
   model_fallback、无 router-state entry。
6. **路由态恢复**：剧本 1 的会话再次 prompt → 首个请求直接使用上次降级后的模型
   （router-state latest 生效），不再触发 model_fallback。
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

MODEL_PRIMARY = "primary-physical"
MODEL_BACKUP = "backup-physical"
MODEL_SECOND = "second-physical"
VIRTUAL_PRIMARY = "virtual-primary"
VIRTUAL_BACKUP = "virtual-backup"
VIRTUAL_SECOND = "virtual-second"
VIRTUAL_MODELS = json.dumps({
    VIRTUAL_PRIMARY: {"model": MODEL_PRIMARY},
    VIRTUAL_BACKUP: {"model": MODEL_BACKUP},
    VIRTUAL_SECOND: {"model": MODEL_SECOND},
})

FAIL = 0
def check(cond, name):
    global FAIL
    print(("PASS " if cond else "FAIL ") + name)
    if not cond:
        FAIL += 1

def sse(event, data):
    return f"event: {event}\ndata: {json.dumps(data)}\n\n"

TEXT_SSE = (
    sse("message_start", {"type":"message_start","message":{"id":"msg_r1","usage":{
        "input_tokens":42,"output_tokens":1,"cache_read_input_tokens":80,
        "cache_creation_input_tokens":0}}})
    + sse("content_block_start", {"type":"content_block_start","index":0,
        "content_block":{"type":"text","text":""}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,
        "delta":{"type":"text_delta","text":"Routed "}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,
        "delta":{"type":"text_delta","text":"answer."}})
    + sse("content_block_stop", {"type":"content_block_stop","index":0})
    + sse("message_delta", {"type":"message_delta","delta":{"stop_reason":"end_turn"},
        "usage":{"output_tokens":12}})
    + sse("message_stop", {"type":"message_stop"})
)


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
            try:
                body = json.loads(raw)
            except json.JSONDecodeError:
                body = {}
            model = body.get("model")
            self.server.requests.append({"model": model, "body": body, "raw": raw})
            failure = self.server.failures.get(model)
            if failure is not None:
                status, message = failure
                self.send_json({"type": "error", "error": {
                    "type": "api_error", "message": message}}, status=status)
                return
            self.send_sse(TEXT_SSE)
        except (BrokenPipeError, ConnectionResetError):
            pass


def run(args, env, timeout=60):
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

def session_entries(path):
    return [json.loads(l) for l in open(path) if l.strip()]

def session_messages(path):
    return [e["message"] for e in session_entries(path) if e.get("type") == "message"]

def router_states(path):
    return [e for e in session_entries(path)
            if e.get("type") == "custom" and e.get("customType") == "router-state"]

def request_models(requests):
    return [r["model"] for r in requests]

def prompt_args(sid, text, tmp, model=None, fallbacks=None, extra=None):
    args = ["prompt", sid, text, "--script", AGENT, "--dir", tmp]
    if model is not None:
        args += ["--model", model]
    if fallbacks is not None:
        args += ["--virtual-models", VIRTUAL_MODELS, "--fallback-models", fallbacks]
    if extra:
        args += extra
    return args

def strip_model(body):
    return {k: v for k, v in body.items() if k != "model"}


def main():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.requests = []
    server.failures = {}
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()

    with tempfile.TemporaryDirectory() as tmp:
        env = dict(os.environ,
                   ANTHROPIC_BASE_URL=f"http://127.0.0.1:{port}",
                   ANTHROPIC_API_KEY="test-key",
                   HARNESS_SESSIONS=tmp)

        # ---- 剧本一：fatal 401 → 降级到 fallback 模型成功（虚拟模型解析）----
        r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], env)
        check(r.returncode == 0, "fallback.new_exit")
        sid = json.loads(r.stdout.strip())["id"]
        path = os.path.join(tmp, sid + ".jsonl")

        server.failures = {MODEL_PRIMARY: (401, "invalid x-api-key")}
        server.requests = []
        r = run(prompt_args(sid, "Answer after a provider outage.", tmp,
                            model=VIRTUAL_PRIMARY, fallbacks=VIRTUAL_BACKUP,
                            extra=["--max-retries", "0"]), env)
        check(r.returncode == 0, "fallback.prompt_exit")
        reqs = list(server.requests)
        check(len(reqs) == 2, "fallback.two_requests")
        check(request_models(reqs) == [MODEL_PRIMARY, MODEL_BACKUP],
              "fallback.wire_models_primary_then_backup")

        evs = events(r.stdout)
        types = [e["type"] for e in evs]
        check("agent_end" in types and "fatal" not in types, "fallback.completes_without_fatal")
        falls = [e for e in evs if e["type"] == "model_fallback"]
        check(len(falls) == 1, "fallback.event_emitted_once")
        if falls:
            payload = falls[0].get("payload", {})
            check(payload.get("from") == VIRTUAL_PRIMARY and payload.get("to") == VIRTUAL_BACKUP,
                  "fallback.event_from_to_virtual_models")
            check("401" in (payload.get("reason") or "")
                  or "x-api-key" in (payload.get("reason") or ""),
                  "fallback.event_reason")
        check(sum(1 for e in evs if e["type"] == "message_update") >= 2,
              "fallback.text_streamed_from_backup")

        # sanctioned 缓存重置（§20.3）：降级请求只改 model，system/tools/messages 逐字段一致。
        if len(reqs) == 2:
            check(strip_model(reqs[0]["body"]) == strip_model(reqs[1]["body"]),
                  "fallback.body_differs_only_by_model")

        # assistant 消息记录**物理**模型（虚拟名已解析）
        msgs = session_messages(path)
        assistants = [m for m in msgs if m.get("role") == "assistant"]
        check(len(assistants) == 1 and assistants[0].get("model") == MODEL_BACKUP,
              "fallback.assistant_records_physical_model")
        check(sum(1 for m in msgs if m.get("role") == "user") == 1,
              "fallback.single_user_message")

        # 路由态落盘：latest model = 降级后模型，tried 记录 primary
        states = router_states(path)
        check(len(states) == 1, "fallback.router_state_persisted")
        if states:
            data = states[0].get("data", {})
            check(data.get("model") == VIRTUAL_BACKUP, "fallback.router_state_active")
            check(data.get("tried") == [VIRTUAL_PRIMARY], "fallback.router_state_tried")

        # ---- 剧本六：同一会话续跑 → 路由态恢复，首个请求即 backup（不再降级）----
        server.failures = {}
        server.requests = []
        r = run(prompt_args(sid, "Continue with the restored route.", tmp,
                            model=VIRTUAL_PRIMARY, fallbacks=VIRTUAL_BACKUP,
                            extra=["--max-retries", "0"]), env)
        check(r.returncode == 0, "restore.prompt_exit")
        check(request_models(server.requests)[:1] == [MODEL_BACKUP],
              "restore.first_request_uses_persisted_model")
        evs6 = events(r.stdout)
        check(not any(e["type"] == "model_fallback" for e in evs6),
              "restore.no_new_fallback_event")
        check(len(router_states(path)) == 1, "restore.router_state_not_churned")

        # ---- 剧本二：503 重试耗尽（maxRetries=0）→ 降级 ----
        r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], env)
        sid2 = json.loads(r.stdout.strip())["id"]
        path2 = os.path.join(tmp, sid2 + ".jsonl")
        server.failures = {MODEL_PRIMARY: (503, "Overloaded")}
        server.requests = []
        r = run(prompt_args(sid2, "Recover from 503.", tmp,
                            model=VIRTUAL_PRIMARY, fallbacks=VIRTUAL_BACKUP,
                            extra=["--max-retries", "0"]), env)
        check(r.returncode == 0, "retryable.prompt_exit")
        check(request_models(server.requests) == [MODEL_PRIMARY, MODEL_BACKUP],
              "retryable.falls_back_after_exhaustion")
        evs2 = events(r.stdout)
        falls2 = [e for e in evs2 if e["type"] == "model_fallback"]
        check(len(falls2) == 1, "retryable.event_emitted")
        if falls2:
            reason = (falls2[0].get("payload", {}).get("reason") or "").lower()
            check("503" in reason or "overloaded" in reason, "retryable.event_reason")
        check(not any(e["type"] == "retry" for e in evs2),
              "retryable.no_retry_when_budget_zero")

        # ---- 剧本三：降级有界（primary + 2 fallbacks 全 fatal → 3 请求后停止）----
        r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], env)
        sid3 = json.loads(r.stdout.strip())["id"]
        path3 = os.path.join(tmp, sid3 + ".jsonl")
        server.failures = {MODEL_PRIMARY: (401, "no"), MODEL_BACKUP: (401, "no"),
                           MODEL_SECOND: (401, "no")}
        server.requests = []
        r = run(prompt_args(sid3, "All providers down.", tmp,
                            model=VIRTUAL_PRIMARY,
                            fallbacks=json.dumps([VIRTUAL_BACKUP, VIRTUAL_SECOND]),
                            extra=["--max-retries", "0"]), env)
        check(r.returncode != 0, "bounded.fatal_exit")
        check(request_models(server.requests) == [MODEL_PRIMARY, MODEL_BACKUP, MODEL_SECOND],
              "bounded.each_model_tried_once")
        evs3 = events(r.stdout)
        falls3 = [e for e in evs3 if e["type"] == "model_fallback"]
        check(len(falls3) == 2, "bounded.two_fallback_events")
        if len(falls3) == 2:
            check((falls3[0]["payload"].get("from"), falls3[0]["payload"].get("to"))
                  == (VIRTUAL_PRIMARY, VIRTUAL_BACKUP), "bounded.first_hop")
            check((falls3[1]["payload"].get("from"), falls3[1]["payload"].get("to"))
                  == (VIRTUAL_BACKUP, VIRTUAL_SECOND), "bounded.second_hop")
        check(any(e["type"] == "fatal" for e in evs3), "bounded.emits_fatal")
        check(len(router_states(path3)) == 2, "bounded.router_state_per_switch")

        # ---- 剧本四：overflow 不降级（归 compaction，此处关闭 compaction 走致命路径）----
        r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], env)
        sid4 = json.loads(r.stdout.strip())["id"]
        server.failures = {MODEL_PRIMARY: (400, "prompt is too long: 210000 tokens > 200000")}
        server.requests = []
        r = run(prompt_args(sid4, "Overflow the window.", tmp,
                            model=VIRTUAL_PRIMARY, fallbacks=VIRTUAL_BACKUP,
                            extra=["--max-retries", "0", "--compaction", "off"]), env)
        check(r.returncode != 0, "overflow.fatal_exit")
        check(len(server.requests) == 1 and server.requests[0]["model"] == MODEL_PRIMARY,
              "overflow.no_fallback_request")
        evs4 = events(r.stdout)
        check(not any(e["type"] == "model_fallback" for e in evs4),
              "overflow.no_fallback_event")
        check(any(e["type"] == "context_overflow" for e in evs4),
              "overflow.context_overflow_emitted")

        # ---- 剧本五：无路由配置 → identity、单请求、无 router-state（默认行为不变）----
        r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], env)
        sid5 = json.loads(r.stdout.strip())["id"]
        path5 = os.path.join(tmp, sid5 + ".jsonl")
        server.failures = {}
        server.requests = []
        r = run(["prompt", sid5, "Plain prompt.", "--script", AGENT, "--dir", tmp,
                 "--model", "solo-model", "--max-retries", "0"], env)
        check(r.returncode == 0, "default.prompt_exit")
        check(request_models(server.requests) == ["solo-model"], "default.identity_single_request")
        evs5 = events(r.stdout)
        check(not any(e["type"] == "model_fallback" for e in evs5),
              "default.no_fallback_event")
        check(router_states(path5) == [], "default.no_router_state_entry")
        assistants5 = [m for m in session_messages(path5) if m.get("role") == "assistant"]
        check(len(assistants5) == 1 and assistants5[0].get("model") == "solo-model",
              "default.assistant_model_unchanged")

    server.shutdown()
    print(f"\n{'ALL PASS' if FAIL == 0 else 'FAILED'} ({FAIL} failures)")
    return 0 if FAIL == 0 else 1

if __name__ == "__main__":
    sys.exit(main())
