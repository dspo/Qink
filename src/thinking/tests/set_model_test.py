#!/usr/bin/env python3
"""P3 泳道 K set_model 端到端回归：mock Anthropic SSE + harness CLI（零真实网络）。

剧本（set_model_probe.js；probe 把 pi-config 四文件 fixture 写到临时目录并设
cfg.piAgentDir → bootstrap 经 engine:granted 读取 → interactive 入口）：
  turn 1（wire model=alpha-a, x-api-key=k-alpha）
    边界 set_model beta/beta-b（router-state custom entry 落盘）+ follow_up
  turn 2（wire model 仍 alpha-a：切换本 run 不生效——sanctioned restore 语义）
  close 落定 → 第二阶段 resume 同会话：restore → wire model=beta-b, x-api-key=k-beta

断言：model_source/model_switched 事件、三请求 model 与鉴权头、router-state 落盘、
无 model_fallback / fatal、退出码 0。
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
PROBE = os.path.join(ROOT, "business", "set_model_probe.js")

FOLLOWUP_TEXT = "SET-MODEL-FOLLOWUP: second turn."
TURN1_TEXT = "SET-MODEL-TURN-ONE: hello."
RESUME_TEXT = "SET-MODEL-RESUME: after switch."

FAIL = 0
def check(cond, name):
    global FAIL
    print(("PASS " if cond else "FAIL ") + name)
    if not cond:
        FAIL += 1

def sse(event, data):
    return f"event: {event}\ndata: {json.dumps(data)}\n\n"

def text_sse(msg_id, text):
    return (
        sse("message_start", {"type": "message_start", "message": {"id": msg_id, "usage": {
            "input_tokens": 40, "output_tokens": 1,
            "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}}})
        + sse("content_block_start", {"type": "content_block_start", "index": 0,
            "content_block": {"type": "text", "text": ""}})
        + sse("content_block_delta", {"type": "content_block_delta", "index": 0,
            "delta": {"type": "text_delta", "text": text}})
        + sse("content_block_stop", {"type": "content_block_stop", "index": 0})
        + sse("message_delta", {"type": "message_delta", "delta": {"stop_reason": "end_turn"},
            "usage": {"output_tokens": 15}})
        + sse("message_stop", {"type": "message_stop"})
    )

class Handler(BaseHTTPRequestHandler):
    log_message = lambda self, *a: None

    def do_POST(self):
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
            self.server.bodies.append({"model": body.get("model"), "key": self.headers.get("x-api-key")})
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            n = len(self.server.bodies)
            self.wfile.write(text_sse(f"msg_{n}", f"ANSWER-{n}").encode())
            self.wfile.flush()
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

def main():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.bodies = []
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()

    with tempfile.TemporaryDirectory() as tmp:
        base_env = dict(os.environ,
                        ANTHROPIC_BASE_URL=f"http://127.0.0.1:{port}",
                        ANTHROPIC_API_KEY="unused-env-key",
                        ANTHROPIC_MODEL="unused-env-model",
                        HARNESS_SESSIONS=tmp)
        # 阶段一 interactive=1（长活入口）；阶段二 resume 单 run（restore 面验证）。
        env = dict(base_env, HARNESS_INTERACTIVE="1")
        env2 = dict(base_env)

        r, sid = None, None
        run_new = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], env)
        check(run_new.returncode == 0, "setmodel.new_exit")
        sid = json.loads(run_new.stdout.strip())["id"]

        # ---- 阶段一：interactive 会话（fixture 注入 + set_model + follow_up + close）----
        r = run(["prompt", sid, TURN1_TEXT, "--script", PROBE, "--dir", tmp], env)
        check(r.returncode == 0, "setmodel.prompt_exit")

        bodies = list(server.bodies)
        check(len(bodies) == 2, f"setmodel.two_requests_phase1({len(bodies)})")
        if len(bodies) >= 2:
            check(bodies[0]["model"] == "alpha-a", "setmodel.req1_model_from_pi_default")
            check(bodies[0]["key"] == "k-alpha", "setmodel.req1_key_from_pi_auth")
            check(bodies[1]["model"] == "alpha-a", "setmodel.req2_switch_not_midrun")
        evs = events(r.stdout)
        types = [e["type"] for e in evs]
        check("model_source" in types, "setmodel.model_source_event")
        source = next((e for e in evs if e["type"] == "model_source"), None)
        check(source is not None and source["payload"].get("ok") is True
              and source["payload"].get("selected") == "alpha/alpha-a",
              "setmodel.model_source_selected")
        check("model_switched" in types, "setmodel.model_switched_event")
        switched = next((e for e in evs if e["type"] == "model_switched"), None)
        check(switched is not None and switched["payload"].get("from") == "alpha/alpha-a"
              and switched["payload"].get("to") == "beta/beta-b",
              "setmodel.model_switched_payload")
        check("model_fallback" not in types, "setmodel.no_model_fallback")
        check("fatal" not in types, "setmodel.no_fatal")
        probe = next((e["payload"] for e in evs if e["type"] == "set_model_probe"), None)
        check(probe is not None and probe.get("bootstrapped") is True
              and probe.get("switched") is True and probe.get("switchedTo") == "beta/beta-b"
              and probe.get("followQueued") is True and probe.get("closed") is True,
              "setmodel.probe_summary")

        # router-state custom entry 落盘（beta/beta-b）。
        path = os.path.join(tmp, sid + ".jsonl")
        records = [json.loads(line) for line in open(path) if line.strip()]
        state = next((e for e in records
                      if e.get("type") == "custom" and e.get("customType") == "router-state"), None)
        check(state is not None and (state.get("data") or {}).get("model") == "beta/beta-b",
              "setmodel.router_state_persisted")

        # ---- 阶段二：resume 同会话（restore → beta/beta-b + k-beta）----
        # CLI 无宿主 cfg.piAgentDir 注入面（phase 1 由 probe 自己写 fixture 目录）；
        # 真宿主重开时 ThinkingLink 注入 piAgentDir + 授予四文件 → bootstrap 得到同一
        # routes——CLI 等价面直接注入同一份 routes JSON + 初始模型（restore 覆盖之）。
        mock = f"http://127.0.0.1:{port}"
        routes = {
            "alpha/alpha-a": {"model": "alpha-a", "baseUrl": mock, "apiKey": "k-alpha",
                              "wire": "anthropic-messages"},
            "beta/beta-b": {"model": "beta-b", "baseUrl": mock, "apiKey": "k-beta",
                            "wire": "anthropic-messages"},
        }
        server.bodies = []
        r2 = run(["resume", sid, RESUME_TEXT, "--dir", tmp,
                  "--virtual-models", json.dumps(routes),
                  "--model", "alpha/alpha-a",
                  "--apikey", "k-alpha",
                  "--endpoint", mock], env2)
        check(r2.returncode == 0, "setmodel.resume_exit")
        bodies2 = list(server.bodies)
        check(len(bodies2) == 1, f"setmodel.one_request_phase2({len(bodies2)})")
        if len(bodies2) == 1:
            check(bodies2[0]["model"] == "beta-b", "setmodel.resume_model_switched")
            check(bodies2[0]["key"] == "k-beta", "setmodel.resume_key_switched")
        evs2 = events(r2.stdout)
        types2 = [e["type"] for e in evs2]
        check("model_fallback" not in types2, "setmodel.resume_no_fallback")
        check("fatal" not in types2, "setmodel.resume_no_fatal")

    server.shutdown()
    print(f"\n{'ALL PASS' if FAIL == 0 else 'FAILED'} ({FAIL} failures)")
    sys.exit(0 if FAIL == 0 else 1)

if __name__ == "__main__":
    main()
