#!/usr/bin/env python3
"""OpenAI wire 接入 agent 业务端到端（mock OpenAI Chat/Responses SSE + harness CLI，零网络）。

验证：
  1. openai-completions：endpoint /v1/chat/completions、authorization Bearer 头（无 x-api-key）、
     请求体（model/stream/stream_options include_usage/reasoning_effort/max_completion_tokens/tools）、
     工具调用 → 工具执行 → tool_result 回填 → 最终文本、session JSONL neutral 块落盘；
  2. resume 同一会话（无 --reasoning-effort）：历史 tool_calls/tool 消息回放正确、
     缺省 max_completion_tokens 8192、无 reasoning_effort；
  3. openai-responses：endpoint /v1/responses、store:false、input items（system/function_call/
     function_call_output）、tools flat shape、reasoning {effort,summary:"auto"}、max_output_tokens；
     工具循环与 reasoning summary 事件（reasoning_update）显示。
"""
import json
import os
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
from _harness_bin import HARNESS  # HARNESS_BIN env → monorepo build → 清晰报错
AGENT = os.path.join(ROOT, "business", "agent.js")

FAIL = 0


def check(cond, name):
    global FAIL
    print(("PASS " if cond else "FAIL ") + name)
    if not cond:
        FAIL += 1


def oai_data(obj):
    return "data: " + json.dumps(obj) + "\n\n"


def oai_event(name, obj):
    return "event: " + name + "\ndata: " + json.dumps(obj) + "\n\n"


CHAT_TOOL_SSE = (
    oai_data({"id": "chatcmpl-mock", "object": "chat.completion.chunk", "model": "mock-model",
              "choices": [{"index": 0, "delta": {"role": "assistant", "content": None}, "finish_reason": None}]})
    + oai_data({"id": "chatcmpl-mock", "choices": [{"index": 0, "delta": {"tool_calls": [
        {"index": 0, "id": "call_abc", "type": "function", "function": {"name": "get_weather", "arguments": ""}}]},
        "finish_reason": None}]})
    + oai_data({"id": "chatcmpl-mock", "choices": [{"index": 0, "delta": {"tool_calls": [
        {"index": 0, "function": {"arguments": "{\"city\":"}}]}, "finish_reason": None}]})
    + oai_data({"id": "chatcmpl-mock", "choices": [{"index": 0, "delta": {"tool_calls": [
        {"index": 0, "function": {"arguments": "\"Paris\"}"}}]}, "finish_reason": None}]})
    + oai_data({"id": "chatcmpl-mock", "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]})
    + oai_data({"id": "chatcmpl-mock", "choices": [], "usage": {"prompt_tokens": 21, "completion_tokens": 13, "total_tokens": 34,
                                                             "completion_tokens_details": {"reasoning_tokens": 7}}})
    + "data: [DONE]\n\n"
)
CHAT_TEXT_SSE = (
    oai_data({"choices": [{"index": 0, "delta": {"role": "assistant", "content": None}, "finish_reason": None}]})
    + oai_data({"choices": [{"index": 0, "delta": {"content": "It's 21°C "}, "finish_reason": None}]})
    + oai_data({"choices": [{"index": 0, "delta": {"content": "and sunny in Paris."}, "finish_reason": None}]})
    + oai_data({"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 50, "completion_tokens": 15, "total_tokens": 65}})
    + "data: [DONE]\n\n"
)
RESP_TOOL_SSE = (
    oai_event("response.created", {"type": "response.created", "response": {"id": "resp_1", "status": "in_progress"}})
    + oai_event("response.output_item.added", {"type": "response.output_item.added", "output_index": 0,
                                               "item": {"id": "rs_1", "type": "reasoning", "summary": []}})
    + oai_event("response.reasoning_summary_text.delta", {"type": "response.reasoning_summary_text.delta",
                                                          "output_index": 0, "summary_index": 0,
                                                          "delta": "Thinking."})
    + oai_event("response.output_item.done", {"type": "response.output_item.done", "output_index": 0,
                                              "item": {"id": "rs_1", "type": "reasoning",
                                                       "summary": [{"type": "summary_text", "text": "Thinking."}]}})
    + oai_event("response.output_item.added", {"type": "response.output_item.added", "output_index": 1,
                                               "item": {"id": "fc_1", "type": "function_call",
                                                        "call_id": "call_xyz", "name": "get_weather", "arguments": ""}})
    + oai_event("response.function_call_arguments.delta", {"type": "response.function_call_arguments.delta",
                                                           "output_index": 1, "item_id": "fc_1", "delta": "{\"city\":"})
    + oai_event("response.function_call_arguments.delta", {"type": "response.function_call_arguments.delta",
                                                           "output_index": 1, "item_id": "fc_1", "delta": "\"Paris\"}"})
    + oai_event("response.function_call_arguments.done", {"type": "response.function_call_arguments.done",
                                                          "output_index": 1, "item_id": "fc_1",
                                                          "arguments": "{\"city\":\"Paris\"}"})
    + oai_event("response.output_item.done", {"type": "response.output_item.done", "output_index": 1,
                                              "item": {"id": "fc_1", "type": "function_call", "call_id": "call_xyz",
                                                       "name": "get_weather", "arguments": "{\"city\":\"Paris\"}"}})
    + oai_event("response.completed", {"type": "response.completed", "response": {
        "id": "resp_1", "status": "completed",
        "usage": {"input_tokens": 30, "output_tokens": 12, "total_tokens": 42,
                 "output_tokens_details": {"reasoning_tokens": 5}},
        "output": [
            {"id": "rs_1", "type": "reasoning",
             "summary": [{"type": "summary_text", "text": "Thinking."}],
             "encrypted_content": "enc_1"},
            {"id": "fc_1", "type": "function_call", "call_id": "call_xyz",
             "name": "get_weather", "arguments": "{\"city\":\"Paris\"}", "status": "completed"},
        ]}})
)
RESP_TEXT_SSE = (
    oai_event("response.created", {"type": "response.created", "response": {"id": "resp_2", "status": "in_progress"}})
    + oai_event("response.output_text.delta", {"type": "response.output_text.delta", "output_index": 0,
                                               "delta": "It's 21°C "})
    + oai_event("response.output_text.delta", {"type": "response.output_text.delta", "output_index": 0,
                                               "delta": "and sunny in Paris."})
    + oai_event("response.completed", {"type": "response.completed", "response": {
        "id": "resp_2", "status": "completed",
        "usage": {"input_tokens": 50, "output_tokens": 15, "total_tokens": 65}}})
)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send_sse(self, payload):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for frame in payload.split("\n\n"):
            if frame:
                self.wfile.write((frame + "\n\n").encode())
                self.wfile.flush()

    def do_POST(self):
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
            headers = {k.lower(): v for k, v in self.headers.items()}
            if self.path.startswith("/v1/chat/completions"):
                self.server.chat_requests.append({"path": self.path, "headers": headers, "body": body})
                has_tool = any(m.get("role") == "tool" for m in body.get("messages", []))
                self.send_sse(CHAT_TEXT_SSE if has_tool else CHAT_TOOL_SSE)
                return
            if self.path.startswith("/v1/responses"):
                self.server.resp_requests.append({"path": self.path, "headers": headers, "body": body})
                has_out = any(i.get("type") == "function_call_output" for i in body.get("input", []))
                self.send_sse(RESP_TEXT_SSE if has_out else RESP_TOOL_SSE)
                return
            self.send_response(404)
            self.end_headers()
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


def has_bearer(rec):
    return rec["headers"].get("authorization") == "Bearer test-key" and "x-api-key" not in rec["headers"]


def main():
    server = Server(("127.0.0.1", 0), Handler)
    server.chat_requests = []
    server.resp_requests = []
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()
    with tempfile.TemporaryDirectory() as tmp:
        env = {k: v for k, v in os.environ.items() if not k.startswith("ANTHROPIC_")}
        env["HARNESS_SESSIONS"] = tmp
        endpoint = f"http://127.0.0.1:{port}/v1"

        # ---- 1. openai-completions：工具循环 ----
        r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], env)
        check(r.returncode == 0, "oaiagent.chat.new_exit")
        sid = json.loads(r.stdout.strip())["id"]
        r = run(["prompt", sid, "weather?", "--script", AGENT, "--dir", tmp,
                 "--wire-api", "openai-completions", "--endpoint", endpoint,
                 "--apikey", "test-key", "--model", "mock-model",
                 "--reasoning-effort", "high"], env)
        check(r.returncode == 0, "oaiagent.chat.prompt_exit")
        evs = events(r.stdout)
        check("agent_end" in [e["type"] for e in evs], "oaiagent.chat.agent_end")
        check(any(e["type"] == "tool_execution_end" for e in evs), "oaiagent.chat.tool_executed")
        text = "".join(e["payload"].get("delta", "") for e in evs if e["type"] == "message_update")
        check("sunny in Paris" in text, "oaiagent.chat.final_text")
        check(len(server.chat_requests) == 2, "oaiagent.chat.two_requests")
        # usage.completion_tokens_details.reasoning_tokens → Usage.reasoningTokens → usage AgentEvent（C++→JS 全链）
        chat_usage = [e["payload"] for e in evs if e["type"] == "usage"]
        check(len(chat_usage) == 2 and chat_usage[0].get("reasoningTokens") == 7
              and chat_usage[1].get("reasoningTokens", 0) == 0, "oaiagent.chat.reasoning_tokens_streamed")
        if len(server.chat_requests) == 2:
            r0, r1 = server.chat_requests
            check(all(x["path"] == "/v1/chat/completions" for x in server.chat_requests),
                  "oaiagent.chat.endpoint_path")
            check(all(has_bearer(x) for x in server.chat_requests), "oaiagent.chat.headers")
            b0, b1 = r0["body"], r1["body"]
            check(b0.get("model") == "mock-model" and b0.get("stream") is True
                  and b0.get("stream_options") == {"include_usage": True},
                  "oaiagent.chat.body_shape")
            check(b0.get("reasoning_effort") == "high", "oaiagent.chat.reasoning_effort")
            check(b0.get("max_completion_tokens") == 16384 + 4096, "oaiagent.chat.max_tokens")
            check("thinking" not in b0 and "system" not in b0, "oaiagent.chat.no_anthropic_fields")
            msgs0 = b0.get("messages", [])
            check(bool(msgs0) and msgs0[0].get("role") == "system", "oaiagent.chat.system_first")
            ctools = b0.get("tools") or []
            check(len(ctools) > 0 and all(t.get("type") == "function" for t in ctools)
                  and any(t.get("function", {}).get("name") == "get_weather" for t in ctools),
                  "oaiagent.chat.tools_shape")
            msgs1 = b1.get("messages", [])
            calls = [m for m in msgs1 if m.get("role") == "assistant" and m.get("tool_calls")]
            tool_msgs = [m for m in msgs1 if m.get("role") == "tool"]
            check(len(calls) == 1 and calls[0]["tool_calls"][0]["function"]["name"] == "get_weather"
                  and json.loads(calls[0]["tool_calls"][0]["function"]["arguments"]) == {"city": "Paris"},
                  "oaiagent.chat.assistant_tool_calls")
            check(len(tool_msgs) == 1 and tool_msgs[0].get("tool_call_id") == "call_abc"
                  and bool(tool_msgs[0].get("content")), "oaiagent.chat.tool_result_message")
        # JSONL neutral 块落盘
        path = os.path.join(tmp, sid + ".jsonl")
        entries = [json.loads(l) for l in open(path) if l.strip()]
        persisted = [e for e in entries if e.get("type") == "message"
                     and e.get("message", {}).get("role") == "assistant"
                     and any(b.get("type") == "tool_use" for b in e["message"].get("content", []))]
        check(len(persisted) == 1 and persisted[0]["message"]["content"][0]["id"] == "call_abc",
              "oaiagent.chat.persisted_neutral_tool_use")

        # ---- 2. resume：无 effort → 缺省 max tokens 8192；历史回放正确 ----
        r = run(["prompt", sid, "again?", "--script", AGENT, "--dir", tmp,
                 "--wire-api", "openai-completions", "--endpoint", endpoint,
                 "--apikey", "test-key", "--model", "mock-model"], env)
        check(r.returncode == 0, "oaiagent.chat.resume_exit")
        check(len(server.chat_requests) == 3, "oaiagent.chat.resume_request")
        if len(server.chat_requests) == 3:
            b2 = server.chat_requests[2]["body"]
            check("reasoning_effort" not in b2, "oaiagent.chat.resume_no_effort")
            check(b2.get("max_completion_tokens") == 8192, "oaiagent.chat.resume_default_max_tokens")
            msgs2 = b2.get("messages", [])
            check(any(m.get("role") == "assistant" and m.get("tool_calls") for m in msgs2)
                  and any(m.get("role") == "tool" and m.get("tool_call_id") == "call_abc" for m in msgs2),
                  "oaiagent.chat.resume_history_replayed")

        # ---- 3. openai-responses：工具循环 + reasoning summary 事件 ----
        r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], env)
        check(r.returncode == 0, "oaiagent.resp.new_exit")
        sid2 = json.loads(r.stdout.strip())["id"]
        r = run(["prompt", sid2, "weather?", "--script", AGENT, "--dir", tmp,
                 "--wire-api", "openai-responses", "--endpoint", endpoint,
                 "--apikey", "test-key", "--model", "mock-model",
                 "--reasoning-effort", "low"], env)
        check(r.returncode == 0, "oaiagent.resp.prompt_exit")
        evs2 = events(r.stdout)
        check("agent_end" in [e["type"] for e in evs2], "oaiagent.resp.agent_end")
        check(any(e["type"] == "tool_execution_end" for e in evs2), "oaiagent.resp.tool_executed")
        reasoning = "".join(e["payload"].get("delta", "") for e in evs2 if e["type"] == "reasoning_update")
        check("Thinking." in reasoning, "oaiagent.resp.reasoning_summary_streamed")
        text2 = "".join(e["payload"].get("delta", "") for e in evs2 if e["type"] == "message_update")
        check("sunny in Paris" in text2, "oaiagent.resp.final_text")
        check(len(server.resp_requests) == 2, "oaiagent.resp.two_requests")
        # response.completed.usage.output_tokens_details.reasoning_tokens → Usage.reasoningTokens
        resp_usage = [e["payload"] for e in evs2 if e["type"] == "usage"]
        check(len(resp_usage) == 2 and resp_usage[0].get("reasoningTokens") == 5, "oaiagent.resp.reasoning_tokens_streamed")
        if len(server.resp_requests) == 2:
            q0, q1 = server.resp_requests
            check(all(x["path"] == "/v1/responses" for x in server.resp_requests),
                  "oaiagent.resp.endpoint_path")
            check(all(has_bearer(x) for x in server.resp_requests), "oaiagent.resp.headers")
            b0, b1 = q0["body"], q1["body"]
            check(b0.get("model") == "mock-model" and b0.get("stream") is True
                  and b0.get("store") is False and isinstance(b0.get("input"), list),
                  "oaiagent.resp.body_shape")
            check(b0.get("reasoning") == {"effort": "low", "summary": "auto"},
                  "oaiagent.resp.reasoning_shape")
            check(b0.get("max_output_tokens") == 2048 + 4096, "oaiagent.resp.max_tokens")
            check("thinking" not in b0, "oaiagent.resp.no_anthropic_fields")
            inp0 = b0.get("input", [])
            check(bool(inp0) and inp0[0].get("role") == "system", "oaiagent.resp.system_first")
            rtools = b0.get("tools") or []
            check(len(rtools) > 0 and all(t.get("type") == "function" for t in rtools)
                  and any(t.get("name") == "get_weather" for t in rtools),
                  "oaiagent.resp.tools_flat_shape")
            items1 = b1.get("input", [])
            fcall = [i for i in items1 if i.get("type") == "function_call"]
            fout = [i for i in items1 if i.get("type") == "function_call_output"]
            check(len(fcall) == 1 and fcall[0].get("call_id") == "call_xyz"
                  and fcall[0].get("id") == "fc_1"
                  and fcall[0].get("name") == "get_weather"
                  and json.loads(fcall[0].get("arguments", "{}")) == {"city": "Paris"},
                  "oaiagent.resp.function_call_item")
            check(len(fout) == 1 and fout[0].get("call_id") == "call_xyz"
                  and bool(fout[0].get("output")), "oaiagent.resp.function_call_output_item")
            reasoning_items = [i for i in items1 if i.get("type") == "reasoning"]
            check(len(reasoning_items) == 1 and reasoning_items[0].get("encrypted_content") == "enc_1"
                  and reasoning_items[0].get("id") == "rs_1",
                  "oaiagent.resp.provider_state_reasoning_replayed")
            r_idx = next((i for i, item in enumerate(items1) if item.get("type") == "reasoning"), -1)
            c_idx = next((i for i, item in enumerate(items1) if item.get("type") == "function_call"), -1)
            check(r_idx >= 0 and c_idx >= 0 and r_idx < c_idx,
                  "oaiagent.resp.provider_state_order")
            # 会话 JSONL 持久化 provider_state（items 含 reasoning/encrypted_content）
            path2 = os.path.join(tmp, sid2 + ".jsonl")
            entries2 = [json.loads(l) for l in open(path2) if l.strip()]
            persisted_state = [
                b for e in entries2 if e.get("type") == "message"
                and e.get("message", {}).get("role") == "assistant"
                for b in e["message"].get("content", [])
                if isinstance(b, dict) and b.get("type") == "provider_state"
            ]
            check(len(persisted_state) == 1
                  and persisted_state[0].get("provider") == "openai-responses"
                  and any(i.get("type") == "reasoning" and i.get("encrypted_content") == "enc_1"
                          for i in persisted_state[0].get("items", [])),
                  "oaiagent.resp.provider_state_persisted")

        # ---- 4. Responses resume：持久化的 provider_state 继续随请求重放 ----
        r = run(["prompt", sid2, "again?", "--script", AGENT, "--dir", tmp,
                 "--wire-api", "openai-responses", "--endpoint", endpoint,
                 "--apikey", "test-key", "--model", "mock-model",
                 "--reasoning-effort", "low"], env)
        check(r.returncode == 0, "oaiagent.resp.resume_exit")
        check(len(server.resp_requests) == 3, "oaiagent.resp.resume_request")
        if len(server.resp_requests) == 3:
            items2 = server.resp_requests[2]["body"].get("input", [])
            check(any(i.get("type") == "reasoning" and i.get("encrypted_content") == "enc_1"
                      for i in items2),
                  "oaiagent.resp.resume_replays_reasoning")
            check(any(i.get("type") == "function_call" and i.get("id") == "fc_1" for i in items2)
                  and any(i.get("type") == "function_call_output" and i.get("call_id") == "call_xyz"
                          for i in items2),
                  "oaiagent.resp.resume_replays_call_pair")

    server.shutdown()
    server.server_close()
    print(f"\n{'ALL PASS' if FAIL == 0 else 'FAILED'} ({FAIL} failures)")
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    sys.exit(main())