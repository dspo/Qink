#!/usr/bin/env python3
"""M20 流式工具参数 JSON 容错回归：mock Anthropic SSE + harness CLI（无需真实 API key）。

剧本一（repairable）：首响应 tool_use(Write) 的 input_json_delta 在字符串/对象中途截断
（stop_reason=tool_use，不是输出触顶）。断言：参数经 repairPartialJson 补全后**按修复值
执行**写入副作用、tool_result 成功、assistant tool_use.input 落盘为修复后的对象，对话
well-formed（第二请求正常收尾）。

剧本二（malformed）：首响应 tool_use(Write) 的 input_json_delta 是不可修复垃圾
（stop_reason=tool_use）。断言：工具**未执行**（无副作用文件）、tool_execution_start/end
为 malformed 失败态、落盘 tool_result 为 is_error=true + 固定文案、assistant tool_use.input
仍为合法 JSON（{}）、第二请求 wire 携带该失败 tool_result、对话正常收尾。

剧本三（valid）：完整合法参数 → 行为与此前一致（工具执行、成功 tool_result）。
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

MALFORMED_OUTPUT = "malformed tool arguments"

FAIL = 0
def check(cond, name):
    global FAIL
    print(("PASS " if cond else "FAIL ") + name)
    if not cond:
        FAIL += 1

def sse(event, data):
    return f"event: {event}\ndata: {json.dumps(data)}\n\n"

TEXT_SSE = (
    sse("message_start", {"type":"message_start","message":{"id":"msg_m20t","usage":{
        "input_tokens":50,"output_tokens":1}}})
    + sse("content_block_start", {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}})
    + sse("content_block_delta", {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"M20 done."}})
    + sse("content_block_stop", {"type":"content_block_stop","index":0})
    + sse("message_delta", {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":15}})
    + sse("message_stop", {"type":"message_stop"})
)

def tool_use_sse(tool_id, deltas):
    """首响应：tool_use(Write) + 分片 input_json_delta（stop_reason=tool_use）。"""
    out = (
        sse("message_start", {"type":"message_start","message":{"id":"msg_m20a","usage":{
            "input_tokens":25,"output_tokens":1}}})
        + sse("content_block_start", {"type":"content_block_start","index":0,"content_block":{
            "type":"tool_use","id":tool_id,"name":"Write","input":{}}})
    )
    for delta in deltas:
        out += sse("content_block_delta", {"type":"content_block_delta","index":0,
                   "delta":{"type":"input_json_delta","partial_json":delta}})
    out += sse("content_block_stop", {"type":"content_block_stop","index":0})
    out += sse("message_delta", {"type":"message_delta","delta":{"stop_reason":"tool_use"},
                                 "usage":{"output_tokens":40}})
    out += sse("message_stop", {"type":"message_stop"})
    return out

def repairable_sse(marker):
    # 最后一片在字符串值中途结束且对象未闭合：修复应补引号 + 闭对象。
    return tool_use_sse("toolu_m20_repair", [
        '{"path":',
        " " + json.dumps(marker),
        ', "content": "M20-REPAIRED',
    ])

def malformed_sse():
    # 完整值与结构都不存在（顶层即垃圾）：修复层无法救回任何 JSON。
    return tool_use_sse("toolu_m20_bad", ["@@@ not-json @@@"])

def valid_sse(marker):
    return tool_use_sse("toolu_m20_valid", [
        '{"path":',
        " " + json.dumps(marker),
        ', "content": "M20-VALID"}',
    ])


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
            self.server.raw_bodies.append(raw)
            try:
                body = json.loads(raw)
            except json.JSONDecodeError:
                body = {}
            self.server.bodies.append(body)
            # 第二请求（已回填 tool_result）→ 最终文本；否则按剧本回 tool_use。
            has_tool_result = any(
                isinstance(m.get("content"), list)
                and any(b.get("type") == "tool_result" for b in m["content"])
                for m in body.get("messages", [])
            )
            if has_tool_result:
                self.send_sse(TEXT_SSE)
                return
            mode = getattr(self.server, "mode", "valid")
            if mode == "repairable":
                self.send_sse(repairable_sse(self.server.marker))
            elif mode == "malformed":
                self.send_sse(malformed_sse())
            else:
                self.send_sse(valid_sse(self.server.marker))
        except (BrokenPipeError, ConnectionResetError):
            pass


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

def session_messages(path):
    return [json.loads(l)["message"] for l in open(path) if l.strip()
            and json.loads(l).get("type") == "message"]

def pi_tool_result_text(msg):
    """pi toolResult entry 的文本面（content 为 [{type:"text",text:...}]）。"""
    return "".join(b.get("text", "") for b in (msg.get("content") or [])
                   if isinstance(b, dict) and b.get("type") == "text")

def tool_uses(msgs):
    return [(m, b) for m in msgs if m.get("role") == "assistant"
            for b in (m.get("content") or []) if b.get("type") == "tool_use"]

def tool_result_entries(msgs, tool_id):
    return [m for m in msgs if m.get("role") == "toolResult"
            and m.get("toolCallId") == tool_id]

def wire_tool_results(body):
    return [b for m in body.get("messages", []) for b in (m.get("content") or [])
            if isinstance(b, dict) and b.get("type") == "tool_result"]

def new_session(env, tmp):
    r = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], env)
    return json.loads(r.stdout.strip())["id"], r


def main():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.bodies = []
    server.raw_bodies = []
    server.mode = "valid"
    server.marker = ""
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()

    with tempfile.TemporaryDirectory() as tmp:
        env = dict(os.environ,
                   ANTHROPIC_BASE_URL=f"http://127.0.0.1:{port}",
                   ANTHROPIC_API_KEY="test-key",
                   ANTHROPIC_MODEL="claude-test",
                   HARNESS_SESSIONS=tmp)

        # ---- 剧本一：可修复的截断参数 → 按修复值执行 ----
        marker = os.path.join(tmp, "m20-repaired.txt")
        sid, r = new_session(env, tmp)
        check(r.returncode == 0, "repairable.new_exit")
        path = os.path.join(tmp, sid + ".jsonl")
        server.mode = "repairable"
        server.marker = marker
        server.bodies = []
        server.raw_bodies = []
        r = run(["prompt", sid, "Write the marker file.", "--script", AGENT, "--dir", tmp], env)
        check(r.returncode == 0, "repairable.prompt_exit")
        check(os.path.exists(marker), "repairable.tool_executed_side_effect")
        if os.path.exists(marker):
            check(open(marker).read() == "M20-REPAIRED", "repairable.repaired_content_written")

        evs = events(r.stdout)
        types = [e["type"] for e in evs]
        check("agent_end" in types and "fatal" not in types, "repairable.completes_without_fatal")
        tends = [e for e in evs if e["type"] == "tool_execution_end"
                 and e["payload"].get("toolName") == "Write"]
        check(len(tends) == 1, "repairable.single_tool_end")
        if tends:
            check(tends[0]["payload"].get("isError") is not True, "repairable.tool_result_success")

        msgs = session_messages(path)
        uses = tool_uses(msgs)
        check(len(uses) == 1 and uses[0][1].get("id") == "toolu_m20_repair",
              "repairable.assistant_tool_use_persisted")
        if uses:
            inp = uses[0][1].get("input") or {}
            check(inp.get("path") == marker and inp.get("content") == "M20-REPAIRED",
                  "repairable.assistant_input_repaired")
        entries = tool_result_entries(msgs, "toolu_m20_repair")
        check(len(entries) == 1 and entries[0].get("isError") is False,
              "repairable.succeeded_tool_result_persisted")
        check(len(server.bodies) == 2, "repairable.followup_turn_ran")
        final_text = "".join(e["payload"].get("delta", "") for e in evs if e["type"] == "message_update")
        check("M20 done." in final_text, "repairable.final_text_after_tool")

        # ---- 剧本二：不可修复参数 → 不执行 + 失败 tool_result，对话仍 well-formed ----
        bad_marker = os.path.join(tmp, "m20-malformed-side-effect.txt")
        if os.path.exists(bad_marker):
            os.unlink(bad_marker)
        sid2, r = new_session(env, tmp)
        check(r.returncode == 0, "malformed.new_exit")
        path2 = os.path.join(tmp, sid2 + ".jsonl")
        server.mode = "malformed"
        server.marker = bad_marker
        server.bodies = []
        server.raw_bodies = []
        r = run(["prompt", sid2, "Write the marker file.", "--script", AGENT, "--dir", tmp], env)
        check(r.returncode == 0, "malformed.prompt_exit")
        check(not os.path.exists(bad_marker), "malformed.tool_not_executed_no_side_effect")

        evs2 = events(r.stdout)
        types2 = [e["type"] for e in evs2]
        check("agent_end" in types2 and "fatal" not in types2, "malformed.completes_without_fatal")
        starts2 = [e for e in evs2 if e["type"] == "tool_execution_start"
                   and e["payload"].get("toolName") == "Write"]
        ends2 = [e for e in evs2 if e["type"] == "tool_execution_end"
                 and e["payload"].get("toolName") == "Write"]
        check(len(starts2) == 1 and len(ends2) == 1, "malformed.tool_events_paired")
        if starts2:
            check(starts2[0]["payload"].get("args") == {}, "malformed.start_args_empty_object")
        if ends2:
            payload = ends2[0]["payload"]
            check(payload.get("isError") is True
                  and (payload.get("result") or {}).get("output") == MALFORMED_OUTPUT,
                  "malformed.tool_event_is_error_synthetic")

        msgs2 = session_messages(path2)
        uses2 = tool_uses(msgs2)
        check(len(uses2) == 1 and uses2[0][1].get("id") == "toolu_m20_bad",
              "malformed.assistant_tool_use_persisted")
        if uses2:
            check(uses2[0][1].get("input") == {}, "malformed.assistant_input_well_formed")
        entries2 = tool_result_entries(msgs2, "toolu_m20_bad")
        check(len(entries2) == 1 and entries2[0].get("isError") is True
              and pi_tool_result_text(entries2[0]) == MALFORMED_OUTPUT,
              "malformed.failed_tool_result_persisted")
        check(len(server.bodies) == 2, "malformed.followup_turn_ran")
        last = server.bodies[-1] if server.bodies else {}
        wire_results = wire_tool_results(last)
        check(len(wire_results) == 1
              and wire_results[0].get("content") == MALFORMED_OUTPUT
              and wire_results[0].get("is_error") is True,
              "malformed.result_reaches_wire")
        wire_uses = [b for m in last.get("messages", []) for b in (m.get("content") or [])
                     if isinstance(b, dict) and b.get("type") == "tool_use"]
        check(len(wire_uses) == 1 and wire_uses[0].get("input") == {},
              "malformed.assistant_input_well_formed_on_wire")
        final_text2 = "".join(e["payload"].get("delta", "") for e in evs2 if e["type"] == "message_update")
        check("M20 done." in final_text2, "malformed.final_text_after_failed_tool")
        check(sum(1 for m in msgs2 if m["role"] == "assistant") == 2,
              "malformed.conversation_well_formed_two_assistants")

        # ---- 剧本三：合法参数行为不变 ----
        valid_marker = os.path.join(tmp, "m20-valid.txt")
        sid3, r = new_session(env, tmp)
        check(r.returncode == 0, "valid.new_exit")
        path3 = os.path.join(tmp, sid3 + ".jsonl")
        server.mode = "valid"
        server.marker = valid_marker
        server.bodies = []
        server.raw_bodies = []
        r = run(["prompt", sid3, "Write the marker file.", "--script", AGENT, "--dir", tmp], env)
        check(r.returncode == 0, "valid.prompt_exit")
        check(os.path.exists(valid_marker)
              and open(valid_marker).read() == "M20-VALID",
              "valid.tool_executed_unchanged")
        msgs3 = session_messages(path3)
        entries3 = tool_result_entries(msgs3, "toolu_m20_valid")
        check(len(entries3) == 1 and entries3[0].get("isError") is False,
              "valid.succeeded_tool_result_persisted")
        check(len(server.bodies) == 2, "valid.followup_turn_ran")

    server.shutdown()
    print(f"\n{'ALL PASS' if FAIL == 0 else 'FAILED'} ({FAIL} failures)")
    return 0 if FAIL == 0 else 1

if __name__ == "__main__":
    sys.exit(main())