#!/usr/bin/env python3
"""MVP 端到端验收：内嵌 mock Anthropic SSE 服务器 + 驱动 harness CLI。
验证：真实流式 agent 循环 / 工具调用 / pi 格式落盘 / resume / cancel。architecture.md §18.4。
无需真实 API key（mock 服务器）；真实端点只需改 ANTHROPIC_BASE_URL/KEY。
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
from _harness_bin import HARNESS  # HARNESS_BIN env → monorepo build → 清晰报错
AGENT = os.path.join(ROOT, "business", "agent.js")
PROBE = os.path.join(ROOT, "business", "cancel_probe.js")
LIFECYCLE = os.path.join(ROOT, "business", "lifecycle_probe.js")
# M7-c：第三方插件 fixture（工具桥把 get_weather 暴露为 weather__get_weather）。
PLUGIN_MANIFEST = os.path.join(ROOT, "tests", "plugins", "weather", "plugin.json")
PLUGIN_TOOL = "weather__get_weather"
LIFECYCLE_MARKER = "[lifecycle:prestep]"  # 与 business/src/lifecycle_probe.ts 保持一致

FAIL = 0
def check(cond, name):
    global FAIL
    print(("PASS " if cond else "FAIL ") + name)
    if not cond:
        FAIL += 1

def sse(event, data):
    return f"event: {event}\ndata: {json.dumps(data)}\n\n"

TOOL_SSE = (
    sse("message_start", {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":25,"output_tokens":1}}})
    + sse("content_block_start", {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_01","name":"get_weather","input":{}}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":""}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"city\":"}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"\"Paris\"}"}})
    + sse("content_block_stop", {"type":"content_block_stop","index":0})
    + sse("message_delta", {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":40}})
    + sse("message_stop", {"type":"message_stop"})
)
# codemode turn：模型 tool_use codemode（code 内嵌套调 get_weather，仅 text()/return 出沙箱）
CODEMODE_CODE = ("const w = await tools.get_weather({city:'Paris'}); "
                 "text('temp='+JSON.parse(w.output).tempC); return 42;")
CODEMODE_SSE = (
    sse("message_start", {"type":"message_start","message":{"id":"msg_3","usage":{"input_tokens":30,"output_tokens":1}}})
    + sse("content_block_start", {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_03","name":"codemode","input":{}}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":""}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":json.dumps({"code": CODEMODE_CODE})}})
    + sse("content_block_stop", {"type":"content_block_stop","index":0})
    + sse("message_delta", {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":45}})
    + sse("message_stop", {"type":"message_stop"})
)
# 插件工具回合（M7-c）：模型 tool_use 第三方插件导出的函数（工具名由 loadPluginTools
# 净化为 wire 安全名 weather__get_weather）→ engine:plugin.callPlugin → 子进程执行。
PLUGIN_TOOL_SSE = (
    sse("message_start", {"type":"message_start","message":{"id":"msg_4","usage":{"input_tokens":35,"output_tokens":1}}})
    + sse("content_block_start", {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_04","name":PLUGIN_TOOL,"input":{}}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":""}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"city\":"}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"\"Paris\"}"}})
    + sse("content_block_stop", {"type":"content_block_stop","index":0})
    + sse("message_delta", {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":40}})
    + sse("message_stop", {"type":"message_stop"})
)
TEXT_SSE = (
    sse("message_start", {"type":"message_start","message":{"id":"msg_2","usage":{"input_tokens":50,"output_tokens":1}}})
    + sse("content_block_start", {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"It's 21°C "}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"and sunny in Paris."}})
    + sse("content_block_stop", {"type":"content_block_stop","index":0})
    + sse("message_delta", {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":15}})
    + sse("message_stop", {"type":"message_stop"})
)

# ---- M5-b：OpenAI wire 剧本（Chat Completions 仅 data: 行；Responses 语义化 event: 行）----
def oai_data(obj):
    return "data: " + json.dumps(obj) + "\n\n"

def oai_event(name, obj):
    return "event: " + name + "\ndata: " + json.dumps(obj) + "\n\n"

CHAT_TOOL_SSE = (
    oai_data({"id":"chatcmpl-mock","object":"chat.completion.chunk","model":"mock-model",
              "choices":[{"index":0,"delta":{"role":"assistant","content":None},"finish_reason":None}]})
    + oai_data({"id":"chatcmpl-mock","choices":[{"index":0,"delta":{"tool_calls":[
        {"index":0,"id":"call_abc","type":"function","function":{"name":"get_weather","arguments":""}}]},
        "finish_reason":None}]})
    + oai_data({"id":"chatcmpl-mock","choices":[{"index":0,"delta":{"tool_calls":[
        {"index":0,"function":{"arguments":"{\"city\":"}}]},"finish_reason":None}]})
    + oai_data({"id":"chatcmpl-mock","choices":[{"index":0,"delta":{"tool_calls":[
        {"index":0,"function":{"arguments":"\"Paris\"}"}}]},"finish_reason":None}]})
    + oai_data({"id":"chatcmpl-mock","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]})
    + oai_data({"id":"chatcmpl-mock","choices":[],"usage":{
        "prompt_tokens":21,"completion_tokens":13,"total_tokens":34}})
    + "data: [DONE]\n\n"
)
CHAT_TEXT_SSE = (
    oai_data({"choices":[{"index":0,"delta":{"role":"assistant","content":None},"finish_reason":None}]})
    + oai_data({"choices":[{"index":0,"delta":{"content":"It's 21°C "},"finish_reason":None}]})
    + oai_data({"choices":[{"index":0,"delta":{"content":"and sunny in Paris."},"finish_reason":None}]})
    + oai_data({"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],
                "usage":{"prompt_tokens":50,"completion_tokens":15,"total_tokens":65}})
    + "data: [DONE]\n\n"
)
RESP_TOOL_SSE = (
    oai_event("response.created", {"type":"response.created","response":{"id":"resp_1","status":"in_progress"}})
    + oai_event("response.output_item.added", {"type":"response.output_item.added","output_index":0,
        "item":{"id":"rs_1","type":"reasoning","summary":[]}})
    + oai_event("response.reasoning_summary_text.delta", {"type":"response.reasoning_summary_text.delta",
        "output_index":0,"summary_index":0,"delta":"Checking the weather."})
    + oai_event("response.reasoning_summary_part.done", {"type":"response.reasoning_summary_part.done",
        "output_index":0,"summary_index":0})
    + oai_event("response.output_item.done", {"type":"response.output_item.done","output_index":0,
        "item":{"id":"rs_1","type":"reasoning","summary":[{"type":"summary_text","text":"Checking the weather."}]}})
    + oai_event("response.output_item.added", {"type":"response.output_item.added","output_index":1,
        "item":{"id":"fc_1","type":"function_call","call_id":"call_xyz","name":"get_weather","arguments":""}})
    + oai_event("response.function_call_arguments.delta", {"type":"response.function_call_arguments.delta",
        "output_index":1,"item_id":"fc_1","delta":"{\"city\":"})
    + oai_event("response.function_call_arguments.delta", {"type":"response.function_call_arguments.delta",
        "output_index":1,"item_id":"fc_1","delta":"\"Paris\"}"})
    + oai_event("response.function_call_arguments.done", {"type":"response.function_call_arguments.done",
        "output_index":1,"item_id":"fc_1","arguments":"{\"city\":\"Paris\"}"})
    + oai_event("response.output_item.done", {"type":"response.output_item.done","output_index":1,
        "item":{"id":"fc_1","type":"function_call","call_id":"call_xyz","name":"get_weather",
                "arguments":"{\"city\":\"Paris\"}"}})
    + oai_event("response.completed", {"type":"response.completed","response":{"id":"resp_1","status":"completed",
        "usage":{"input_tokens":30,"output_tokens":12,"total_tokens":42}}})
)
RESP_TEXT_SSE = (
    oai_event("response.created", {"type":"response.created","response":{"id":"resp_2","status":"in_progress"}})
    + oai_event("response.output_item.added", {"type":"response.output_item.added","output_index":0,
        "item":{"id":"msg_2","type":"message","role":"assistant","content":[]}})
    + oai_event("response.output_text.delta", {"type":"response.output_text.delta","output_index":0,
        "item_id":"msg_2","delta":"It's 21°C "})
    + oai_event("response.output_text.delta", {"type":"response.output_text.delta","output_index":0,
        "item_id":"msg_2","delta":"and sunny in Paris."})
    + oai_event("response.output_item.done", {"type":"response.output_item.done","output_index":0,
        "item":{"id":"msg_2","type":"message","role":"assistant",
                "content":[{"type":"output_text","text":"It's 21°C and sunny in Paris."}]}})
    + oai_event("response.completed", {"type":"response.completed","response":{"id":"resp_2","status":"completed",
        "usage":{"input_tokens":50,"output_tokens":15,"total_tokens":65}}})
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

    # SSE 逐帧写出（帧间小停顿，模拟真实流式到达 / 粘包边界）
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

    # M5-a：engine:net 自测端点——/echo 回显（method/query/header/body），/sse 通用
    # 原始帧剧本（非 Anthropic 协议：自定义 event 名 / 多行 data / 注释行）。
    def do_GET(self):
        try:
            if self.path.startswith("/echo"):
                from urllib.parse import parse_qs, urlparse
                q = parse_qs(urlparse(self.path).query)
                self.send_json({
                    "method": "GET",
                    "x": q.get("x", [""])[0],
                    "y": q.get("y", [""])[0],
                    "headers": {k.lower(): v for k, v in self.headers.items()},
                })
            elif self.path.startswith("/sse"):
                from urllib.parse import parse_qs, urlparse
                q = parse_qs(urlparse(self.path).query)
                n = int(q.get("n", ["3"])[0])
                slow = q.get("slow", ["0"])[0] == "1"
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                frames = [": ping\n\n", "event: alpha\ndata: 1\n\n",
                          "data: line1\ndata: line2\n\n"]
                for i in range(max(0, n - 2)):
                    frames.append(f"event: tick\ndata: t{i}\n\n")
                for f in frames:
                    self.wfile.write(f.encode())
                    self.wfile.flush()
                    time.sleep(0.2 if slow else 0.01)
            else:
                self.send_json({"error": "not found"}, status=404)
        except (BrokenPipeError, ConnectionResetError):
            pass  # sse cancel 探针中途断连，预期

    def do_POST(self):
        try:
            if self.path.startswith("/echo"):
                raw = self.rfile.read(int(self.headers.get("Content-Length", 0)))
                self.send_json({
                    "method": "POST",
                    "body": raw.decode(),
                    "headers": {k.lower(): v for k, v in self.headers.items()},
                })
                return
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
            # M5-b：OpenAI wire 端点（body 录制 + 按是否已有工具回合选剧本）
            if self.path.startswith("/v1/chat/completions"):
                self.server.openai_chat_bodies.append(body)
                self.server.openai_headers.append(dict(self.headers))
                has_tool_msg = any(m.get("role") == "tool" for m in body.get("messages", []))
                self.send_sse(CHAT_TEXT_SSE if has_tool_msg else CHAT_TOOL_SSE)
                return
            if self.path.startswith("/v1/responses"):
                self.server.openai_responses_bodies.append(body)
                self.server.openai_headers.append(dict(self.headers))
                has_output = any(i.get("type") == "function_call_output" for i in body.get("input", []))
                self.send_sse(RESP_TEXT_SSE if has_output else RESP_TOOL_SSE)
                return
            self.server.last_body = body
            self.server.bodies.append(body)  # 全量请求体（lifecycle 探针按序断言）
            has_tool_result = any(
                isinstance(m.get("content"), list) and any(b.get("type") == "tool_result" for b in m["content"])
                for m in body.get("messages", [])
            )
            mode = getattr(self.server, "mode", "default")
            if mode == "plugin" and not has_tool_result:
                payload = PLUGIN_TOOL_SSE  # 插件节：首请求发 tool_use 插件工具
            elif mode == "codemode" and not has_tool_result:
                payload = CODEMODE_SSE  # codemode 节：首请求发 tool_use codemode
            else:
                payload = TEXT_SSE if has_tool_result else TOOL_SSE
            self.send_sse(payload)
        except (BrokenPipeError, ConnectionResetError):
            pass  # cancel 探针中途断连，预期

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

def main():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.bodies = []  # mock 收到的全部 Anthropic 请求体（按序）
    server.openai_chat_bodies = []       # Chat Completions 请求体（M5-b）
    server.openai_responses_bodies = []  # Responses 请求体（M5-b）
    server.openai_headers = []           # 两种 OpenAI wire 的请求头（按序）
    server.mode = "default"  # SSE 剧本选择：default / codemode（tool_use codemode 节）
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()

    with tempfile.TemporaryDirectory() as tmp:
        env = dict(os.environ,
                   ANTHROPIC_BASE_URL=f"http://127.0.0.1:{port}",
                   ANTHROPIC_API_KEY="test-key",
                   ANTHROPIC_MODEL="claude-test",
                   HARNESS_SESSIONS=tmp)

        # new
        r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], env)
        check(r.returncode == 0, "e2e.new_exit")
        sid = json.loads(r.stdout.strip())["id"]
        path = os.path.join(tmp, sid + ".jsonl")
        check(os.path.exists(path), "e2e.session_file_created")

        # prompt：真实流式 → 工具 → 最终答复（同时验证 M8-a OTLP 会话结束自动导出）
        otel_file = os.path.join(tmp, "e2e-otel.jsonl")
        env_otel = dict(env, HARNESS_OTEL_FILE=otel_file)
        r = run(["prompt", sid, "What's the weather in Paris?", "--script", AGENT, "--dir", tmp], env_otel)
        check(r.returncode == 0, "e2e.prompt_exit")
        evs = events(r.stdout)
        types = [e["type"] for e in evs]
        check("tool_execution_end" in types, "e2e.tool_executed")
        check("agent_end" in types, "e2e.agent_end")
        check(any(e["type"] == "tool_execution_start" and e["payload"].get("args", {}).get("city") == "Paris"
                  for e in evs), "e2e.tool_start_carries_args")
        text = "".join(e["payload"].get("delta", "") for e in evs if e["type"] == "message_update")
        check("sunny in Paris" in text, "e2e.final_text_streamed")

        # M8-a observability：agent turn 产生 span 树（js.agentLoop → agent.turn →
        # tool.execute / llm.chat），TraceID 贯穿全会话，会话结束自动追加 OTLP 文档 +
        # 进程指标（tool.calls_total / llm.requests_total / session.active_count）。
        check(os.path.exists(otel_file), "obs.otel_file_created")
        otel_docs = []
        try:
            otel_docs = [json.loads(l) for l in open(otel_file) if l.strip()]
        except (OSError, json.JSONDecodeError):
            otel_docs = []
        check(len(otel_docs) >= 1, "obs.otel_docs_parse")
        span_names = set()
        span_traces = set()
        metric_names = set()
        for d in otel_docs:
            for rs in d.get("resourceSpans", []):
                for ss in rs.get("scopeSpans", []):
                    for sp in ss.get("spans", []):
                        span_names.add(sp.get("name"))
                        span_traces.add(sp.get("traceId"))
            for rm in d.get("resourceMetrics", []):
                for sm in rm.get("scopeMetrics", []):
                    for m in sm.get("metrics", []):
                        metric_names.add(m.get("name"))
        check({"session.create", "session.destroy", "js.agentLoop", "agent.turn",
               "tool.execute", "llm.chat"} <= span_names, "obs.agent_spans")
        check(len(span_traces) == 1 and all(len(t) == 32 for t in span_traces),
              "obs.trace_id_propagated")
        check({"tool.calls_total", "llm.requests_total", "session.active_count"} <= metric_names,
              "obs.metrics_exported")

        # pi 格式落盘校验
        lines = [json.loads(l) for l in open(path) if l.strip()]
        header = lines[0]
        check(header.get("type") == "session" and header.get("version") == 3, "e2e.pi_header_v3")
        entries = lines[1:]
        check(all("id" in e and "parentId" in e and "timestamp" in e for e in entries), "e2e.pi_entry_base")
        # 树链接有效
        ids = {e["id"] for e in entries}
        check(all(e["parentId"] is None or e["parentId"] in ids for e in entries), "e2e.pi_tree_links")
        roles = [e["message"]["role"] for e in entries if e.get("type") == "message"]
        check(roles.count("assistant") >= 2 and "user" in roles, "e2e.pi_messages_persisted")

        # M6-a 交付态字节码（§8.2）：business/*.qbc 由 HARNESS_DELIVERY=ON 构建产出。
        # 同一 mock 剧本下 .qbc 入口行为须与 .js 逐项一致（流文本 / 工具 / pi 落盘）。
        # 仅交付构建（HARNESS_DELIVERY_E2E=1）执行：开发构建不隐式依赖残留 .qbc 产物。
        agent_qbc = os.path.join(ROOT, "business", "agent.qbc")
        if os.environ.get("HARNESS_DELIVERY_E2E") == "1":
            check(os.path.exists(agent_qbc), "bytecode.bundle_present")
            r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], env)
            sid_bc = json.loads(r.stdout.strip())["id"]
            r = run(["prompt", sid_bc, "What's the weather in Paris?", "--script", agent_qbc,
                     "--dir", tmp], env)
            check(r.returncode == 0, "bytecode.prompt_exit")
            evs_bc = events(r.stdout)
            types_bc = [e["type"] for e in evs_bc]
            check("tool_execution_end" in types_bc, "bytecode.tool_executed")
            check("agent_end" in types_bc, "bytecode.agent_end")
            text_bc = "".join(e["payload"].get("delta", "") for e in evs_bc
                              if e["type"] == "message_update")
            check(text_bc == text, "bytecode.same_stream_text_as_js")
            path_bc = os.path.join(tmp, sid_bc + ".jsonl")
            lines_bc = [json.loads(l) for l in open(path_bc) if l.strip()]
            check(lines_bc[0].get("type") == "session" and lines_bc[0].get("version") == 3,
                  "bytecode.pi_header_v3")
            roles_bc = [e["message"]["role"] for e in lines_bc[1:] if e.get("type") == "message"]
            check(roles_bc.count("assistant") >= 2 and "user" in roles_bc,
                  "bytecode.pi_messages_persisted")
            check(len(lines_bc) == len(lines), "bytecode.same_entry_count_as_js")

        # resume：从盘恢复上下文续跑
        before = len(entries)
        r = run(["resume", sid, "再说一遍", "--script", AGENT, "--dir", tmp], env)
        check(r.returncode == 0, "e2e.resume_exit")
        after = len([json.loads(l) for l in open(path) if l.strip()]) - 1
        check(after > before, "e2e.resume_appended")
        revs = events(r.stdout)
        check(any(e["type"] == "agent_start" for e in revs), "e2e.resume_agent_start")

        # list
        r = run(["list", "--dir", tmp], env)
        check(sid in r.stdout, "e2e.list_shows_session")

        # cancel：中途 break，进程快速干净退出
        t0 = time.time()
        r = run(["prompt", sid, "x", "--script", PROBE, "--dir", tmp], env, timeout=15)
        dt = time.time() - t0
        check(r.returncode == 0, "e2e.cancel_exit")
        check(dt < 10, "e2e.cancel_fast")
        check(any(e["type"] == "cancelled_after" for e in events(r.stdout)), "e2e.cancel_marker")

        # CLI flags（替代环境变量）：--endpoint 含 /v1 智能拼接 + --model + --reasoning-effort
        r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], env)
        sid2 = json.loads(r.stdout.strip())["id"]
        flag_env = {k: v for k, v in os.environ.items() if not k.startswith("ANTHROPIC_")}
        flag_env["HARNESS_SESSIONS"] = tmp
        r = run(["prompt", sid2, "weather?", "--script", AGENT, "--dir", tmp,
                 "--wire-api", "anthropic-messages",
                 "--endpoint", f"http://127.0.0.1:{port}/v1",
                 "--apikey", "flag-key", "--model", "glm-5.3-flash",
                 "--reasoning-effort", "high"], flag_env)
        check(r.returncode == 0, "e2e.flags_prompt_exit")
        check("agent_end" in [e["type"] for e in events(r.stdout)], "e2e.flags_agent_end")
        lb = getattr(server, "last_body", {})
        check(lb.get("model") == "glm-5.3-flash", "e2e.flags_model_reaches_request")
        check(lb.get("thinking", {}).get("budget_tokens") == 16384, "e2e.flags_reasoning_effort_thinking")
        # LLM 请求携带 allTools() 全量工具（内置 FS + Bash + codemode + demo get_weather），
        # Anthropic tool 形状（M9-b 起末位 tool 额外承载 cache_control 缓存断点）
        req_tools = lb.get("tools")
        check(isinstance(req_tools, list) and {"get_weather", "Read", "Write", "Edit", "Ls", "Grep", "Glob", "codemode"} <= {t.get("name") for t in req_tools},
              "e2e.request_carries_builtin_tools")
        check(isinstance(req_tools, list) and bool(req_tools)
              and all(set(t.keys()) == {"name", "description", "input_schema"} for t in req_tools[:-1])
              and {"name", "description", "input_schema"} <= set(req_tools[-1].keys())
              and req_tools[-1].get("cache_control", {}).get("type") == "ephemeral",
              "e2e.request_tools_anthropic_shape")
        r = run(["prompt", sid2, "x", "--script", AGENT, "--dir", tmp, "--wire-api", "openai-chat"], flag_env)
        check(r.returncode != 0, "e2e.flags_reject_unsupported_wire")

        # lifecycle 生命周期钩子端到端（M3-b1）：探针先注册 agent/pre-step（turn 1 改写最后一条
        # user 文本消息：追加 MARKER）+ agent/turn-stopping（turn 2 首次自然停止点 steer 一次）
        # + agent/turn-start/turn-end（emit 观察），再动态 import agent.js 跑完整 loop。
        # 断言：① 改写到达 mock 请求体（bodies[0]）且 transcript 不回写；② steer 造成多跑一个
        # turn（3 次 LLM 请求，无 hooks 时同类输入为 2 次）；③ 观察事件计数吻合（[1,2,3]）。
        r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], env)
        sid3 = json.loads(r.stdout.strip())["id"]
        path3 = os.path.join(tmp, sid3 + ".jsonl")
        server.bodies = []  # 只统计本节请求
        r = run(["prompt", sid3, "What's the weather in Paris?", "--script", LIFECYCLE, "--dir", tmp], env)
        check(r.returncode == 0, "e2e.lifecycle_exit")
        check("agent_end" in [e["type"] for e in events(r.stdout)], "e2e.lifecycle_agent_end")
        probe = None
        for e in events(r.stdout):
            if e.get("type") == "lifecycle_probe":
                probe = e.get("payload")
        check(probe is not None, "e2e.lifecycle_probe_marker")
        if probe is not None:
            # pre-step 每 turn 恰一次（3 turns），turn 1 改写、turn 2/3 next() 直通
            check(probe.get("preStepFired") == 3 and probe.get("preStepRewrote") is True
                  and probe.get("preStepPassed") == 2, "e2e.lifecycle_prestep_rewrite_and_passthrough")
            # turn-stopping 恰 steer 一次（turn 2）
            check(probe.get("steerApplied") == 1, "e2e.lifecycle_steer_once")
            # turn-start/turn-end 观察计数吻合
            check(probe.get("turnStarts") == [1, 2, 3] and probe.get("turnEnds") == [1, 2, 3],
                  "e2e.lifecycle_turn_observers")
        # steer → 多跑一个 turn：mock 收到 3 个请求（turn1/2/3）
        check(len(server.bodies) == 3, "e2e.lifecycle_extra_turn_requests")

        def msg_text(m):
            # wire 上 string content 归一为 block 列表（normalizeMessages），取全部 text 拼接
            c = m.get("content")
            if isinstance(c, str):
                return c
            return "".join(b.get("text", "") for b in c if isinstance(b, dict) and b.get("type") == "text")

        if server.bodies:
            # ① 改写到达请求体：首个请求的 user 消息带 marker（mock 录制的 wire 事实）
            check(LIFECYCLE_MARKER in msg_text(server.bodies[0]["messages"][0]),
                  "e2e.lifecycle_rewrite_reaches_mock")
            # pre-step 决策的 messages 即 loop 活跃序列（in-memory，跨 turn 保持）：
            # turn 1 的一次性改写在此后每个请求可见
            check(all(LIFECYCLE_MARKER in msg_text(b["messages"][0]) for b in server.bodies),
                  "e2e.lifecycle_rewrite_carries_in_memory")
        # transcript 不回写：盘上 user 消息保持原文（改写只作用于请求面）
        lines3 = [json.loads(l) for l in open(path3) if l.strip()]
        user_texts = [e["message"]["content"] for e in lines3
                      if e.get("type") == "message" and e["message"]["role"] == "user"
                      and isinstance(e["message"]["content"], str)]
        check("What's the weather in Paris?" in user_texts
              and all(LIFECYCLE_MARKER not in t for t in user_texts), "e2e.lifecycle_transcript_clean")

        # mock 驱动的 codemode turn（M4-c）：模型 tool_use codemode → runBatch → dispatch →
        # 沙箱内 tools.get_weather 经宿主 dispatch 嵌套执行 → tool_result 仅 text()/return
        # 的渲染文本（嵌套原始结果不泄漏），第二请求带 tool_result 后 mock 回最终文本。
        r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], env)
        sid4 = json.loads(r.stdout.strip())["id"]
        server.bodies = []
        server.mode = "codemode"
        r = run(["prompt", sid4, "Orchestrate the weather tools via code.", "--script", AGENT, "--dir", tmp], env)
        server.mode = "default"
        check(r.returncode == 0, "e2e.codemode_turn_exit")
        evs = events(r.stdout)
        check("agent_end" in [e["type"] for e in evs], "e2e.codemode_agent_end")
        check(any(e["type"] == "tool_execution_start" and e["payload"].get("toolName") == "codemode"
                  for e in evs), "e2e.codemode_tool_started")
        cmend = None
        for e in evs:
            if e["type"] == "tool_execution_end" and e["payload"].get("toolName") == "codemode":
                cmend = e["payload"]
        check(cmend is not None, "e2e.codemode_tool_ended")
        if cmend is not None:
            cres = cmend.get("result", {})
            # output = 仅 text() 的渲染文本（精确等值：嵌套 get_weather 原始 JSON 不泄漏）
            check(cres.get("output") == "temp=21" and cmend.get("isError") is False,
                  "e2e.codemode_output_is_rendered_text_only")
            det = cres.get("details", {})
            check(det.get("value") == "42" and det.get("totalCalls") == 1
                  and det.get("error") is None, "e2e.codemode_details_value_and_calls")
        # wire/落盘面：第二个请求的 tool_result 即渲染文本、is_error=false
        last = server.bodies[-1] if server.bodies else {}
        trs = [b for m in last.get("messages", []) for b in (m.get("content") or [])
               if isinstance(b, dict) and b.get("type") == "tool_result"]
        check(any(t.get("content") == "temp=21" and t.get("is_error") is False for t in trs),
              "e2e.codemode_tool_result_reaches_wire")

        # mock 驱动的第三方插件工具回合（M7-c）：模型 tool_use 插件工具 → runBatch →
        # dispatch → engine:plugin.callPlugin（后台线程 RPC）→ 隔离子进程插件函数 →
        # tool_result 回填 → 第二请求 mock 回最终文本。同时断言 wire 工具清单带插件工具
        # （manifest tools 元数据的 description/input_schema 生效）。
        r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], env)
        sid5 = json.loads(r.stdout.strip())["id"]
        # 无插件会话（上一节 codemode turn）的工具清单：默认 agent 不得出现插件工具。
        default_tools = {t.get("name") for t in (server.last_body or {}).get("tools", [])}
        server.bodies = []
        server.mode = "plugin"
        r = run(["prompt", sid5, "Weather via the third-party plugin.", "--script", AGENT,
                 "--dir", tmp, "--plugins", PLUGIN_MANIFEST], env, timeout=60)
        server.mode = "default"
        check(r.returncode == 0, "e2e.plugin_turn_exit")
        evs = events(r.stdout)
        check("agent_end" in [e["type"] for e in evs], "e2e.plugin_agent_end")
        pstart = [e for e in evs if e["type"] == "tool_execution_start"]
        check(any(e["payload"].get("toolName") == PLUGIN_TOOL
                  and e["payload"].get("args", {}).get("city") == "Paris" for e in pstart),
              "e2e.plugin_tool_started_with_args")
        pend = None
        for e in evs:
            if e["type"] == "tool_execution_end" and e["payload"].get("toolName") == PLUGIN_TOOL:
                pend = e["payload"]
        check(pend is not None, "e2e.plugin_tool_ended")
        if pend is not None:
            pres = pend.get("result", {})
            pout = json.loads(pres.get("output", "{}"))
            check(pend.get("isError") is False and pout.get("city") == "Paris"
                  and pout.get("tempC") == 21 and pout.get("condition") == "sunny",
                  "e2e.plugin_tool_output_from_subprocess")
            check(pres.get("details", {}).get("plugin") == "weather"
                  and pres.get("details", {}).get("function") == "get_weather",
                  "e2e.plugin_tool_details")
        # wire 工具清单：插件工具在场，description/required 来自 manifest tools 元数据
        first = server.bodies[0] if server.bodies else {}
        wtools = {t.get("name"): t for t in first.get("tools", [])}
        check(PLUGIN_TOOL in wtools, "e2e.plugin_tool_in_request")
        if PLUGIN_TOOL in wtools:
            wt = wtools[PLUGIN_TOOL]
            check("Look up" in wt.get("description", "")
                  and wt.get("input_schema", {}).get("required") == ["city"],
                  "e2e.plugin_tool_schema_from_manifest")
        # tool_result 回填：插件子进程结果 JSON 原样成为模型可见 output、is_error=false
        last = server.bodies[-1] if server.bodies else {}
        ptrs = [b for m in last.get("messages", []) for b in (m.get("content") or [])
                if isinstance(b, dict) and b.get("type") == "tool_result"]
        check(any(t.get("is_error") is False and "sunny" in (t.get("content") or "")
                  for t in ptrs), "e2e.plugin_tool_result_reaches_wire")
        # 默认 agent（未传 --plugins）的工具清单不含插件工具：既有行为逐位一致。
        check(PLUGIN_TOOL not in default_tools, "e2e.plugin_absent_by_default")

        # engine:plugin 能力 + 工具桥 focused 自测（M7-c）：loadPlugin/list/exports/
        # callPlugin/事件/错误面/unloadPlugin + loadPluginTools → dispatch 端到端。
        r = run(["run", os.path.join(ROOT, "tests", "plugin_sdk_selftest.js"),
                 "--config", "pluginManifest=" + PLUGIN_MANIFEST], env, timeout=60)
        check(r.returncode == 0, "pluginsdk.selftest_exit")
        psres = None
        for line in r.stdout.splitlines():
            line = line.strip()
            if line.startswith("{"):
                try:
                    o = json.loads(line)
                    if o.get("kind") == "pluginsdkselftest":
                        psres = o
                except json.JSONDecodeError:
                    pass
        check(psres is not None, "pluginsdk.selftest_output")
        if psres is not None:
            check(psres.get("ok") is True, "pluginsdk.selftest_ok")
            check(psres.get("loadOk") is True and psres.get("listOk") is True
                  and psres.get("exportsOk") is True, "pluginsdk.load_list_exports")
            check(psres.get("callOk") is True and psres.get("pingOk") is True
                  and psres.get("eventsOk") is True, "pluginsdk.call_rpc_events")
            check(psres.get("errorOk") is True and psres.get("afterUnloadOk") is True,
                  "pluginsdk.error_faces")
            check(psres.get("unloadOk") is True and psres.get("cleanupOk") is True,
                  "pluginsdk.unload_cleanup")
            check(psres.get("toolsOk") is True and psres.get("registeredOk") is True
                  and psres.get("dispatchOk") is True and psres.get("dispatchPingOk") is True,
                  "pluginsdk.tool_bridge_dispatch")

        # engine:obs focused 自测（M8-a）：嵌套 span（隐式父/显式父兄弟）、endSpan 幂等、
        # metrics inc/gauge/observe 与 snapshot、OTLP 导出（span 树 traceId/parentSpanId/
        # timestamps/attributes/status + sum/gauge/histogram dataPoints）；HARNESS_OTEL_FILE
        # 配置时显式 exportTelemetry() 落盘，会话结束再自动追加一行（≥2 文档）。
        obs_file = os.path.join(tmp, "obs-selftest.jsonl")
        r = run(["run", os.path.join(ROOT, "tests", "obs_selftest.js")],
                dict(env, HARNESS_OTEL_FILE=obs_file))
        check(r.returncode == 0, "obs.selftest_exit")
        ores = None
        for line in r.stdout.splitlines():
            line = line.strip()
            if line.startswith("{"):
                try:
                    o = json.loads(line)
                    if o.get("kind") == "obsselftest":
                        ores = o
                except json.JSONDecodeError:
                    pass
        check(ores is not None, "obs.selftest_output")
        if ores is not None:
            check(ores.get("ok") is True, "obs.selftest_ok")
            check(ores.get("traceIdShape") is True and ores.get("sessionRoot") is True,
                  "obs.trace_and_session_root")
            check(ores.get("spanCount", 0) >= 7, "obs.span_tree_count")
            check({"test.outer", "test.inner", "test.sibling.a", "test.sibling.b",
                   "test.error", "session"} <= set(ores.get("spanNames") or []),
                  "obs.span_tree_names")
            check({"obs.test_counter", "obs.test_gauge", "obs.test_hist",
                   "worker.event_loop_lag_ms"} <= set(ores.get("metricNames") or []),
                  "obs.metric_names")
        obs_lines = []
        if os.path.exists(obs_file):
            try:
                obs_lines = [json.loads(l) for l in open(obs_file) if l.strip()]
            except (OSError, json.JSONDecodeError):
                obs_lines = []
        check(len(obs_lines) >= 2, "obs.otel_file_lines")
        if obs_lines:
            first_spans = obs_lines[0].get("resourceSpans", [{}])[0].get("scopeSpans", [{}])[0].get("spans", [])
            check(any(s.get("name") == "test.inner" for s in first_spans),
                  "obs.exported_span_tree")
            check(all(len(s.get("traceId", "")) == 32 for s in first_spans),
                  "obs.exported_trace_shape")
            last_spans = obs_lines[-1].get("resourceSpans", [{}])[0].get("scopeSpans", [{}])[0].get("spans", [])
            check(any(s.get("name") == "session.destroy" for s in last_spans),
                  "obs.auto_export_at_session_end")

        # JS 业务会话存储 focused 自测（M1-b）：pi header v3 / 树链 / 批量追加完整性
        r = run(["run", os.path.join(ROOT, "tests", "session_selftest.js")], env)
        check(r.returncode == 0, "jsstore.selftest_exit")
        res = None
        for line in r.stdout.splitlines():
            line = line.strip()
            if line.startswith("{"):
                try:
                    o = json.loads(line)
                    if o.get("kind") == "selftest":
                        res = o
                except json.JSONDecodeError:
                    pass
        check(res is not None, "jsstore.selftest_output")
        if res is not None:
            check(res.get("idOk") and res.get("isoOk"), "jsstore.id_iso_shapes")
            check(res.get("headerOk") and res.get("headerVersion") == 3, "jsstore.pi_header_v3")
            check(res.get("treeOk") is True, "jsstore.tree_links")
            check(res.get("contextRoles") == ["user", "assistant", "user"], "jsstore.context_order")
            check(res.get("metaOk") and res.get("listOk"), "jsstore.meta_list_roundtrip")
            check(res.get("batchOk") is True, "jsstore.batch_append_intact")
            check(res.get("normalizeOk") is True, "jsstore.normalize")
            check(res.get("idempotentOk") is True, "jsstore.create_idempotent")

        # engine:fs 文件操作原语自测（M2-a1）：读写回环 / 行式切片 / 元数据 / 目录枚举 /
        # 递归创建删除 / 绝对路径 / mkdir+readdir 向后兼容 / 缺文件可捕获错误
        r = run(["run", os.path.join(ROOT, "tests", "fs_selftest.js")], env)
        check(r.returncode == 0, "fs.selftest_exit")
        fres = None
        for line in r.stdout.splitlines():
            line = line.strip()
            if line.startswith("{"):
                try:
                    o = json.loads(line)
                    if o.get("kind") == "fsselftest":
                        fres = o
                except json.JSONDecodeError:
                    pass
        check(fres is not None, "fs.selftest_output")
        if fres is not None:
            check(fres.get("setupOk") is True, "fs.setup")
            check(fres.get("roundtripOk") is True, "fs.read_write_roundtrip")
            check(fres.get("overwriteOk") is True, "fs.overwrite")
            check(fres.get("sliceOk") is True, "fs.offset_limit_slicing")
            check(fres.get("infoOk") is True, "fs.file_info")
            check(fres.get("listDirOk") is True, "fs.list_dir")
            check(fres.get("createDirOk") is True, "fs.create_dir_recursive")
            check(fres.get("mkdirCompatOk") is True, "fs.mkdir_compat")
            check(fres.get("readdirCompatOk") is True, "fs.readdir_compat")
            check(fres.get("removeOk") is True, "fs.remove_recursive")
            check(fres.get("absNormOk") is True, "fs.abs_tilde_shape")
            check(fres.get("absRelOk") is True, "fs.abs_relative")
            check(fres.get("catchableOk") is True, "fs.missing_catchable")
            check(fres.get("cleanupOk") is True, "fs.cleanup")
            # 绝对路径精确比对：~ 展开 = HOME；相对解析 = 进程 cwd（harness 以 ROOT 为 cwd）
            check(fres.get("absTilde") == os.path.expanduser("~"), "fs.tilde_expansion_exact")
            check(fres.get("absRel") == os.path.realpath(os.path.join(ROOT, "rel.txt")),
                  "fs.relative_resolution_exact")

        # JS 工具框架 + 内置 FS 工具 focused 自测（M2-a2）：defineTool/allTools/getTool 形状、
        # dispatch（未知工具 / required+type 校验 / 异常收敛）、Write→Read（编号行 + offset/limit +
        # 截断续读）、Edit（精确唯一替换 + not found / not unique / no change）、Ls/Grep/Glob。
        # 全程经 dispatch 直驱（无 LLM），临时目录 + remove 清理。
        r = run(["run", os.path.join(ROOT, "tests", "tools_selftest.js")], env)
        check(r.returncode == 0, "tools.selftest_exit")
        tres = None
        for line in r.stdout.splitlines():
            line = line.strip()
            if line.startswith("{"):
                try:
                    o = json.loads(line)
                    if o.get("kind") == "toolselftest":
                        tres = o
                except json.JSONDecodeError:
                    pass
        check(tres is not None, "tools.selftest_output")
        if tres is not None:
            check(tres.get("ok") is True, "tools.selftest_ok")
            check(tres.get("frameworkOk") is True, "tools.framework_registry_shape")
            check(tres.get("dispatchOk") is True, "tools.dispatch_validation_convergence")
            check(tres.get("writeOk") is True, "tools.write_bytes_roundtrip")
            check(tres.get("readOk") is True, "tools.read_numbered_offset_limit")
            check(tres.get("truncOk") is True, "tools.read_truncation_next_offset")
            check(tres.get("editOk") is True, "tools.edit_exact_unique")
            check(tres.get("editErrorsOk") is True, "tools.edit_error_faces")
            check(tres.get("lsOk") is True, "tools.ls_long_columns")
            check(tres.get("grepOk") is True, "tools.grep_rows_case_limit_binary")
            check(tres.get("globOk") is True, "tools.glob_starstar_basename")
            check(tres.get("cleanupOk") is True, "tools.cleanup")

        # Hook 基底 + 工具拦截 focused 自测（M3-a）：HookBus 五种分发模式（emit 注册序+错误包含 /
        # waterfall next() 委托+值包装+短路 / serial 注册序+末胜 / bail 首胜 / parallel 真并发+
        # 错误包含）、scope 整组解绑；工具 pre-execute deny（execute 未跑——副作用旗标证明）+
        # 按名过滤直通、post-execute replace 改写、tools/result emit 全终态观察、
        # 解绑后行为还原（无 hooks 与 M2 契约一致）。
        r = run(["run", os.path.join(ROOT, "tests", "hook_selftest.js")], env)
        check(r.returncode == 0, "hook.selftest_exit")
        hres = None
        for line in r.stdout.splitlines():
            line = line.strip()
            if line.startswith("{"):
                try:
                    o = json.loads(line)
                    if o.get("kind") == "hookselftest":
                        hres = o
                except json.JSONDecodeError:
                    pass
        check(hres is not None, "hook.selftest_output")
        if hres is not None:
            check(hres.get("ok") is True, "hook.selftest_ok")
            check(hres.get("emitOk") is True, "hook.emit_order_error_containment")
            check(hres.get("waterfallOk") is True, "hook.waterfall_delegate_wrap_shortcircuit")
            check(hres.get("serialOk") is True, "hook.serial_order_last_wins")
            check(hres.get("bailOk") is True, "hook.bail_first_wins")
            check(hres.get("parallelOk") is True, "hook.parallel_concurrent_contained")
            check(hres.get("scopeOk") is True, "hook.scope_group_unregister")
            check(hres.get("baselineOk") is True, "hook.tool_baseline_no_hooks")
            check(hres.get("denyOk") is True, "hook.pre_deny_without_execute")
            check(hres.get("modifyOk") is True, "hook.post_modify_result")
            check(hres.get("resultEmitOk") is True, "hook.result_emit_observed")
            check(hres.get("unregisterOk") is True, "hook.unregister_restores")

        # 批次调度器 focused 自测（M3-b2）：runBatch DAG 调度——disjoint read-only 并发
        # 重叠（maxInFlight=2）、同路径写批内/跨批串行（per-file mutation lock）、
        # Sequential（Bash 形）屏障、乱序完成仍按调用序收敛、空批/单调用退化、
        # 错误收敛 + hooks 逐调用生效、内置工具 hints 形状。
        r = run(["run", os.path.join(ROOT, "tests", "scheduler_selftest.js")], env)
        check(r.returncode == 0, "sched.selftest_exit")
        sres = None
        for line in r.stdout.splitlines():
            line = line.strip()
            if line.startswith("{"):
                try:
                    o = json.loads(line)
                    if o.get("kind") == "schedulerselftest":
                        sres = o
                except json.JSONDecodeError:
                    pass
        check(sres is not None, "sched.selftest_output")
        if sres is not None:
            check(sres.get("ok") is True, "sched.selftest_ok")
            check(sres.get("hintsOk") is True, "sched.builtin_tool_hints")
            check(sres.get("concurrencyOk") is True, "sched.disjoint_read_concurrent_overlap")
            check(sres.get("writeSerializeOk") is True, "sched.same_path_write_serialized")
            check(sres.get("crossBatchLockOk") is True, "sched.per_file_lock_cross_batch")
            check(sres.get("barrierOk") is True, "sched.sequential_tool_barrier")
            check(sres.get("readWriteBarrierOk") is True, "sched.read_write_same_path_order")
            check(sres.get("orderOk") is True, "sched.results_model_order_out_of_order_completion")
            check(sres.get("emptyOk") is True, "sched.empty_batch")
            check(sres.get("singleOk") is True, "sched.single_call_degenerate")
            check(sres.get("errorConvergeOk") is True, "sched.error_convergence_hooks_alive")

        # engine:process 异步 shell exec + Bash 工具 focused 自测（M2-c）：stdout/stderr/
        # 退出码捕获、超时整组 SIGKILL（timedOut=true 且快速，孙进程一并被杀）、cwd 尊重、
        # spawn 错误面可捕获、大输出排空、Bash 工具注册/装配/isError/截断 footer。
        r = run(["run", os.path.join(ROOT, "tests", "bash_selftest.js")], env)
        check(r.returncode == 0, "bash.selftest_exit")
        bres = None
        for line in r.stdout.splitlines():
            line = line.strip()
            if line.startswith("{"):
                try:
                    o = json.loads(line)
                    if o.get("kind") == "bashselftest":
                        bres = o
                except json.JSONDecodeError:
                    pass
        check(bres is not None, "bash.selftest_output")
        if bres is not None:
            check(bres.get("stdoutOk") is True, "bash.stdout_capture")
            check(bres.get("exitCodeOk") is True, "bash.exit_code")
            check(bres.get("stderrOk") is True, "bash.stderr_capture")
            check(bres.get("timeoutOk") is True, "bash.timeout_kill_fast")
            check(bres.get("treeKillOk") is True, "bash.timeout_kills_process_group")
            check(bres.get("cwdOk") is True, "bash.cwd_respected")
            check(bres.get("spawnErrorOk") is True, "bash.spawn_error_catchable")
            check(bres.get("bigOutOk") is True, "bash.big_output_no_deadlock")
            check(bres.get("registeredOk") is True, "bash.tool_registered")
            check(bres.get("toolOk") is True, "bash.tool_output_assembly")
            check(bres.get("toolTimeoutOk") is True, "bash.tool_timeout_flagged")
            check(bres.get("truncOk") is True, "bash.tool_truncation_footer")
            check(bres.get("toolCwdOk") is True, "bash.tool_cwd_passthrough")
            check(bres.get("cleanupOk") is True, "bash.cleanup")

        # M8-b Sandbox 访问模式 focused 自测：同一脚本按两种模式各跑一次——
        #   Sandbox：Write/Edit out-of-root → isError 且不落盘（../、prefix 边界、符号链接
        #     逃逸同样拒绝）；in-root 写/编辑放行；Read 越界可读；Bash out-of-root 写被
        #     OS confinement 拒绝（macOS seatbelt / Linux landlock）。
        #   Full Access：越界写照常成功（缺省行为不变）。
        sandbox_base = tempfile.mkdtemp(prefix="tjs-sandbox-selftest-")
        try:
            sandbox_script = os.path.join(ROOT, "tests", "sandbox_selftest.js")
            r = run(["run", sandbox_script,
                     "--config", "accessMode=sandbox",
                     "--config", "writableRoots=" + os.path.join(sandbox_base, "root")],
                    env, timeout=60)
            check(r.returncode == 0, "sandbox.selftest_exit")
            sres = None
            for line in r.stdout.splitlines():
                line = line.strip()
                if line.startswith("{"):
                    try:
                        o = json.loads(line)
                        if o.get("kind") == "sandboxselftest":
                            sres = o
                    except json.JSONDecodeError:
                        pass
            check(sres is not None, "sandbox.selftest_output")
            if sres is not None:
                check(sres.get("ok") is True, "sandbox.selftest_ok")
                check(sres.get("mode") == "sandbox", "sandbox.mode_applied")
                check(sres.get("inRootWriteOk") is True, "sandbox.write_in_root_allowed")
                check(sres.get("inRootEditOk") is True, "sandbox.edit_in_root_allowed")
                check(sres.get("outOfRootWriteExpectedOk") is True,
                      "sandbox.write_out_of_root_denied")
                check(sres.get("outOfRootEditExpectedOk") is True,
                      "sandbox.edit_out_of_root_denied")
                check(sres.get("dotDotEscapeExpectedOk") is True, "sandbox.dotdot_escape_denied")
                check(sres.get("prefixBoundaryExpectedOk") is True,
                      "sandbox.prefix_boundary_denied")
                check(sres.get("symlinkEscapeExpectedOk") is True, "sandbox.symlink_escape_denied")
                check(sres.get("readOutOfRootOk") is True, "sandbox.read_out_of_root_allowed")
                check(sres.get("bashInRootOk") is True, "sandbox.bash_write_in_root_allowed")
                if sys.platform == "darwin":
                    check(sres.get("bashConfinementAvailable") is True,
                          "sandbox.bash_confinement_available")
                check(sres.get("bashOutOfRootExpectedOk") is True,
                      "sandbox.bash_write_out_of_root_denied")
                check(sres.get("cleanupOk") is True, "sandbox.cleanup_sandbox_run")

            # Full Access（缺省模式）：越界写照常成功（既有行为不变）。
            r = run(["run", sandbox_script,
                     "--config", "accessMode=full-access",
                     "--config", "writableRoots=" + os.path.join(sandbox_base, "root2")],
                    env, timeout=60)
            check(r.returncode == 0, "fullaccess.selftest_exit")
            fres2 = None
            for line in r.stdout.splitlines():
                line = line.strip()
                if line.startswith("{"):
                    try:
                        o = json.loads(line)
                        if o.get("kind") == "sandboxselftest":
                            fres2 = o
                    except json.JSONDecodeError:
                        pass
            check(fres2 is not None, "fullaccess.selftest_output")
            if fres2 is not None:
                check(fres2.get("ok") is True, "fullaccess.selftest_ok")
                check(fres2.get("mode") == "full-access", "fullaccess.mode_applied")
                check(fres2.get("outOfRootWriteExpectedOk") is True,
                      "fullaccess.write_out_of_root_allowed")
                check(fres2.get("outOfRootEditExpectedOk") is True,
                      "fullaccess.edit_out_of_root_allowed")
                check(fres2.get("bashOutOfRootExpectedOk") is True,
                      "fullaccess.bash_write_out_of_root_allowed")
        finally:
            shutil.rmtree(sandbox_base, ignore_errors=True)

        # engine:codemode 沙箱执行器 focused 自测（M4-a）：text/return/console/store/load
        # 结果契约、隔离面（无 fetch/require/process/timers、eval 中和、动态 import 被拒）、
        # hang 检测（await 永不落定 → Sandbox 且快速）、中断熔断（while(true){} 与
        # while(true) await null 快速死）、@options deadline（Timeout 分类）、options 参数
        # 覆盖、软截断（头尾 + omission marker）、tools stub 即刻 reject、脚本错误分类
        # （Script + partial output 保留）、store 超限 RangeError、exit()。
        r = run(["run", os.path.join(ROOT, "tests", "codemode_selftest.js")], env)
        check(r.returncode == 0, "codemode.selftest_exit")
        cres = None
        for line in r.stdout.splitlines():
            line = line.strip()
            if line.startswith("{"):
                try:
                    o = json.loads(line)
                    if o.get("kind") == "codemodeselftest":
                        cres = o
                except json.JSONDecodeError:
                    pass
        check(cres is not None, "codemode.selftest_output")
        if cres is not None:
            check(cres.get("ok") is True, "codemode.selftest_ok")
            check(cres.get("contractOk") is True, "codemode.text_return_console_store_contract")
            check(cres.get("isolationOk") is True, "codemode.isolation_bare_sandbox")
            check(cres.get("hangOk") is True, "codemode.hang_detection_fast")
            check(cres.get("interruptOk") is True, "codemode.sla_interrupt_while_true")
            check(cres.get("asyncInterruptOk") is True, "codemode.sla_interrupt_await_loop")
            check(cres.get("optTimeoutOk") is True, "codemode.options_deadline_timeout_kind")
            check(cres.get("optsArgOk") is True, "codemode.opts_arg_overrides_options_line")
            check(cres.get("scriptErrOk") is True, "codemode.script_error_partial_output")
            check(cres.get("syntaxOk") is True, "codemode.syntax_error_script_kind")
            check(cres.get("toolsStubOk") is True, "codemode.tools_stub_rejects")
            check(cres.get("storeCapOk") is True, "codemode.store_cap_range_error")
            check(cres.get("truncOk") is True, "codemode.soft_truncation_head_tail")
            check(cres.get("exitOk") is True, "codemode.exit_stops_execution")
            check(cres.get("asyncOk") is True, "codemode.await_promise_chain")
            check(cres.get("signalAbortOk") is True, "codemode.signal_abort_while_waiting_tool")
            check(cres.get("signalAbortLoopOk") is True, "codemode.signal_abort_tight_loop")
            check(cres.get("signalPreAbortedOk") is True, "codemode.signal_pre_aborted_is_aborted")
            check(cres.get("signalQueueAbortOk") is True, "codemode.signal_abort_while_queued")
            check(cres.get("signalTypeOk") is True, "codemode.signal_type_rejected")

        # engine:codemode 工具桥接 focused 自测（M4-b）：toolCallback 派发（mock 工具带
        # 延迟）、单调用结果契约（text/value/calls/totalCalls）、Promise.all 真并发扇出
        # （start/end 区间重叠）、嵌套工具结果不进模型上下文、错误面三向（回调抛错可
        # 捕获 / isError 记录 / 未知工具收敛）、per-script 在途上限（40 并发 8 拒绝）、
        # image() 输出变体（MIME 探测 + 远程/坏 base64 拒绝）、软截断 fullOutput、
        # hang 检测带桥接仍快速、toolCallback 位置简写。
        r = run(["run", os.path.join(ROOT, "tests", "codemode_bridge_selftest.js")], env)
        check(r.returncode == 0, "codemodebridge.selftest_exit")
        cres = None
        for line in r.stdout.splitlines():
            line = line.strip()
            if line.startswith("{"):
                try:
                    o = json.loads(line)
                    if o.get("kind") == "codemodebridgeselftest":
                        cres = o
                except json.JSONDecodeError:
                    pass
        check(cres is not None, "codemodebridge.selftest_output")
        if cres is not None:
            check(cres.get("ok") is True, "codemodebridge.selftest_ok")
            check(cres.get("singleOk") is True, "codemodebridge.single_call_result_and_record")
            check(cres.get("fanoutOk") is True, "codemodebridge.fanout_genuinely_concurrent")
            check(cres.get("nestedOk") is True, "codemodebridge.nested_results_stay_inside")
            check(cres.get("errorOk") is True, "codemodebridge.error_faces")
            check(cres.get("capOk") is True, "codemodebridge.in_flight_cap")
            check(cres.get("imageOk") is True, "codemodebridge.image_output_variant")
            check(cres.get("fullOutOk") is True, "codemodebridge.full_output_carried")
            check(cres.get("hangBridgeOk") is True, "codemodebridge.hang_detection_with_bridge")
            check(cres.get("cbThrowOk") is True, "codemodebridge.callback_throw_rejects_catchable")
            check(cres.get("shorthandOk") is True, "codemodebridge.callback_position_shorthand")
            check(cres.get("slotsOk") is True, "codemodebridge.concurrent_executions_slot_queue")

        # Codemode 工具 focused 自测（M4-c）：business/tools/codemode.js 经 dispatch 直驱——
        # 注册面 hints（sequential/非只读/无路径提取）、单嵌套调用（output 仅 text()/return
        # 渲染文本，嵌套原始结果不泄漏）、Promise.all 扇出真并发（宿主 dispatch 路径）、
        # Sequential sibling 脚本内串行（共享互斥槽）、递归守卫
        # （tools.codemode 被结构性排除）、脚本错误面（Script 分类 + 消息进 output）、
        # max_output_tokens 参数下传（软截断）。
        r = run(["run", os.path.join(ROOT, "tests", "codemode_tool_selftest.js")], env)
        check(r.returncode == 0, "codemodetool.selftest_exit")
        ctres = None
        for line in r.stdout.splitlines():
            line = line.strip()
            if line.startswith("{"):
                try:
                    o = json.loads(line)
                    if o.get("kind") == "codemodetoolselftest":
                        ctres = o
                except json.JSONDecodeError:
                    pass
        check(ctres is not None, "codemodetool.selftest_output")
        if ctres is not None:
            check(ctres.get("ok") is True, "codemodetool.selftest_ok")
            check(ctres.get("registeredOk") is True, "codemodetool.registration_and_hints")
            check(ctres.get("singleOk") is True, "codemodetool.single_nested_render_only")
            check(ctres.get("fanoutOk") is True, "codemodetool.fanout_concurrent_via_dispatch")
            check(ctres.get("serialOk") is True, "codemodetool.sequential_sibling_serialized")
            check(ctres.get("guardOk") is True, "codemodetool.recursion_guard")
        check(ctres.get("scriptErrOk") is True, "codemodetool.script_error_face")
        check(ctres.get("budgetOk") is True, "codemodetool.max_output_tokens_passthrough")
        check(ctres.get("abortOk") is True, "codemodetool.abort_cancels_script_and_reaches_nested")

        # engine:crypto 机制自测（M5-a）：sha256 黄金向量（string/bytes/视图/空串）、
        # RFC 4231 HMAC 向量（sha1/sha256/sha512/bytes 入参）、randomBytes 长度/
        # 非确定性/参数校验、错误面可捕获。
        r = run(["run", os.path.join(ROOT, "tests", "crypto_selftest.js")], env)
        check(r.returncode == 0, "crypto.selftest_exit")
        cres = None
        for line in r.stdout.splitlines():
            line = line.strip()
            if line.startswith("{"):
                try:
                    o = json.loads(line)
                    if o.get("kind") == "cryptoselftest":
                        cres = o
                except json.JSONDecodeError:
                    pass
        check(cres is not None, "crypto.selftest_output")
        if cres is not None:
            check(cres.get("ok") is True, "crypto.selftest_ok")
            check(cres.get("sha256Abc") is True and cres.get("sha256Empty") is True,
                  "crypto.sha256_golden_vectors")
            check(cres.get("sha256Bytes") is True and cres.get("sha256View") is True,
                  "crypto.sha256_bytes_and_view")
            check(cres.get("hmac256") is True and cres.get("hmac256Explicit") is True
                  and cres.get("hmac512") is True and cres.get("hmac1") is True,
                  "crypto.hmac_rfc4231_vectors")
            check(cres.get("hmacBytes") is True, "crypto.hmac_bytes_key")
            check(cres.get("rbLen") is True and cres.get("rbDiff") is True
                  and cres.get("rbZero") is True, "crypto.random_bytes_len_nondet")
            check(cres.get("rbErrNegative") is True and cres.get("rbErrFraction") is True
                  and cres.get("rbErrHuge") is True, "crypto.random_bytes_validation")
            check(cres.get("shaErrType") is True and cres.get("hmacErrAlg") is True
                  and cres.get("hmacErrArgs") is True, "crypto.error_faces_catchable")

        # engine:json 机制自测（M5-a）：simdjson DOM parse 句柄 + get JSONPointer
        # （嵌套/索引/标量类型/null）、extract 批量、materialize 与 JSON.parse 规范化
        # roundtrip 等值 + 类型正确、RFC 6901 转义、错误面可捕获。
        r = run(["run", os.path.join(ROOT, "tests", "json_selftest.js")], env)
        check(r.returncode == 0, "json.selftest_exit")
        jres = None
        for line in r.stdout.splitlines():
            line = line.strip()
            if line.startswith("{"):
                try:
                    o = json.loads(line)
                    if o.get("kind") == "jsonselftest":
                        jres = o
                except json.JSONDecodeError:
                    pass
        check(jres is not None, "json.selftest_output")
        if jres is not None:
            check(jres.get("ok") is True, "json.selftest_ok")
            check(jres.get("getStr") is True and jres.get("getNested") is True
                  and jres.get("getInt") is True and jres.get("getNeg") is True,
                  "json.get_pointer_values")
            check(jres.get("getDouble") is True and jres.get("getBool") is True
                  and jres.get("getNull") is True, "json.get_scalar_types")
            check(jres.get("getArr") is True and jres.get("getObj") is True,
                  "json.get_array_object")
            check(jres.get("extract") is True, "json.extract_batch")
            check(jres.get("roundtrip") is True and jres.get("roundtripTypes") is True,
                  "json.materialize_roundtrip")
            check(jres.get("escape") is True, "json.pointer_escapes")
            check(jres.get("parseErr") is True and jres.get("getErrMissing") is True
                  and jres.get("getErrRange") is True and jres.get("getErrType") is True
                  and jres.get("handleErr") is True and jres.get("pointerErr") is True
                  and jres.get("extractErr") is True, "json.error_faces_catchable")

        # engine:net 机制自测（M5-a）：fetch GET/POST 到达 mock（method/query/header/
        # body 回显）、404 resolve、transport 错误可捕获；sse 原始帧形状保真（自定义
        # event / 多行 data / 注释行忽略 / 缺省 message）+ HTTP 404 reject 可捕获 +
        # 中途 break 秒级断连。mock 复用同一 ThreadingHTTPServer（/echo /sse 端点），
        # 地址经 `harness run --config mockBase=...` 注入。
        r = run(["run", os.path.join(ROOT, "tests", "net_selftest.js"),
                 "--config", f"mockBase=http://127.0.0.1:{port}"], env, timeout=60)
        check(r.returncode == 0, "net.selftest_exit")
        nres = None
        for line in r.stdout.splitlines():
            line = line.strip()
            if line.startswith("{"):
                try:
                    o = json.loads(line)
                    if o.get("kind") == "netselftest":
                        nres = o
                except json.JSONDecodeError:
                    pass
        check(nres is not None, "net.selftest_output")
        if nres is not None:
            check(nres.get("ok") is True, "net.selftest_ok")
            check(nres.get("getStatus") is True and nres.get("getContentType") is True,
                  "net.fetch_get_status_and_headers")
            check(nres.get("getMethod") is True and nres.get("getQuery") is True,
                  "net.fetch_get_echo_roundtrip")
            check(nres.get("postStatus") is True and nres.get("postBody") is True
                  and nres.get("postHeader") is True, "net.fetch_post_reaches_mock")
            check(nres.get("notFoundResolved") is True, "net.fetch_404_resolved")
            check(nres.get("transportErrCatchable") is True, "net.transport_error_catchable")
            check(nres.get("sseCount") is True and nres.get("sseCustomEvent") is True
                  and nres.get("sseDefaultEventMultiline") is True
                  and nres.get("sseTail") is True, "net.sse_raw_frames_fidelity")
            check(nres.get("sseHttpErrCatchable") is True, "net.sse_http_error_rejects")
            check(nres.get("sseCancelFast") is True, "net.sse_cancel_closes_fast")

        # engine:llm OpenAI wire 端到端（M5-b）：TS provider 方言（buildOpenAI*Request）构造请求体
        # → engine:llm.chat wire=openai-completions / openai-responses → 统一 StreamEvent 聚合
        # （工具回合两轮：模型 toolcall → 本地执行 → tool_result 回填 → 最终文本）。
        # mock 端点 /v1/chat/completions 与 /v1/responses 提供真实 SSE 剧本；断言聚合结果
        # （text/thinking/toolcall/stop/done/usage）+ mock 录制的请求体形状（方言事实）。
        server.openai_chat_bodies = []
        server.openai_responses_bodies = []
        server.openai_headers = []
        r = run(["run", os.path.join(ROOT, "tests", "llm_wire_selftest.js"),
                 "--config", f"mockBase=http://127.0.0.1:{port}"], env, timeout=60)
        check(r.returncode == 0, "llmwire.selftest_exit")
        wres = None
        for line in r.stdout.splitlines():
            line = line.strip()
            if line.startswith("{"):
                try:
                    o = json.loads(line)
                    if o.get("kind") == "llmwiretest":
                        wres = o
                except json.JSONDecodeError:
                    pass
        check(wres is not None, "llmwire.selftest_output")
        if wres is not None:
            check(wres.get("ok") is True, "llmwire.selftest_ok")
            check(wres.get("chatToolOk") is True and wres.get("chatArgsOk") is True,
                  "llmwire.chat_toolcall_stream")
            check(wres.get("chatStopOk") is True and wres.get("chatDoneOk") is True
                  and wres.get("chatUsageOk") is True, "llmwire.chat_usage_done")
            check(wres.get("chatFinalOk") is True and wres.get("chatFinalStopOk") is True,
                  "llmwire.chat_tool_roundtrip_final_text")
            check(wres.get("responsesToolOk") is True and wres.get("responsesArgsOk") is True
                  and wres.get("responsesThinkingOk") is True,
                  "llmwire.responses_tool_thinking_stream")
            check(wres.get("responsesStopOk") is True and wres.get("responsesDoneOk") is True
                  and wres.get("responsesUsageOk") is True, "llmwire.responses_usage_done")
            check(wres.get("responsesFinalOk") is True and wres.get("responsesFinalStopOk") is True,
                  "llmwire.responses_roundtrip_final_text")
            check(wres.get("wireRejectOk") is True, "llmwire.unknown_wire_rejected")
        # 请求体形状：TS provider 方言 → wire 事实（mock 录制）
        check(len(server.openai_chat_bodies) == 2 and len(server.openai_responses_bodies) == 2,
              "llmwire.request_counts")
        if len(server.openai_chat_bodies) == 2:
            b0, b1 = server.openai_chat_bodies
            check(b0.get("model") == "mock-model" and b0.get("stream") is True
                  and b0.get("stream_options") == {"include_usage": True},
                  "llmwire.chat_body_shape")
            msgs0 = b0.get("messages") or []
            check(bool(msgs0) and msgs0[0].get("role") == "system", "llmwire.chat_system_first")
            ctools = b0.get("tools") or []
            fn0 = ctools[0].get("function", {}) if ctools else {}
            check(len(ctools) == 1 and ctools[0].get("type") == "function"
                  and fn0.get("name") == "get_weather"
                  and fn0.get("parameters", {}).get("type") == "object",
                  "llmwire.chat_tools_function_shape")
            msgs1 = b1.get("messages") or []
            calls = [m for m in msgs1 if m.get("role") == "assistant" and m.get("tool_calls")]
            tool_msgs = [m for m in msgs1 if m.get("role") == "tool"]
            check(len(calls) == 1
                  and calls[0]["tool_calls"][0]["function"]["name"] == "get_weather"
                  and json.loads(calls[0]["tool_calls"][0]["function"]["arguments"]) == {"city": "Paris"},
                  "llmwire.chat_assistant_tool_calls")
            check(len(tool_msgs) == 1 and tool_msgs[0].get("tool_call_id") == "call_abc"
                  and "sunny" in tool_msgs[0].get("content", ""),
                  "llmwire.chat_tool_result_message")
        if len(server.openai_responses_bodies) == 2:
            q0, q1 = server.openai_responses_bodies
            check(q0.get("store") is False and q0.get("stream") is True
                  and isinstance(q0.get("input"), list), "llmwire.responses_body_shape")
            qtools = q0.get("tools") or []
            check(len(qtools) == 1 and qtools[0].get("type") == "function"
                  and qtools[0].get("name") == "get_weather", "llmwire.responses_tools_shape")
            items = q1.get("input") or []
            fcall = [i for i in items if i.get("type") == "function_call"]
            fout = [i for i in items if i.get("type") == "function_call_output"]
            check(len(fcall) == 1 and fcall[0].get("call_id") == "call_xyz"
                  and json.loads(fcall[0].get("arguments", "{}")) == {"city": "Paris"},
                  "llmwire.responses_function_call_item")
            check(len(fout) == 1 and fout[0].get("call_id") == "call_xyz"
                  and "sunny" in fout[0].get("output", ""),
                  "llmwire.responses_function_call_output_item")
        check(any(k.lower() == "authorization" and v == "Bearer test-key"
                  for h in server.openai_headers for k, v in h.items()),
              "llmwire.authorization_header")

    server.shutdown()
    print(f"\n{'ALL PASS' if FAIL == 0 else 'FAILED'} ({FAIL} failures)")
    return 0 if FAIL == 0 else 1

if __name__ == "__main__":
    sys.exit(main())
