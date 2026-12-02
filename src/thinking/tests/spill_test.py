#!/usr/bin/env python3
"""M19 spill / artifact store 端到端回归：mock Anthropic SSE + harness CLI（无需真实 API key）。

剧本：
  turn 1 模型 tool_use(Read, path=<tmp>/big.txt) —— 文件约 39KB，Read 输出超过 spill 内联预算；
  turn 2 工具结果进入 wire：断言 tool_result 只是 head/tail 预览 + `spill://<id>` locator，
         全文（含 MIDDLE-UNIQUE）不在上下文；模型随后 tool_use(spill_read, locator)；
  turn 3 spill_read 取回全文（输出预算更大，故完整），并核对与落盘 artifact 逐字节一致。

断言：
  - 持久化与该轮 wire 的 Read tool_result 都是截断预览 + locator，不含 MIDDLE-UNIQUE / 全文；
  - spill 目录恰好一个内容寻址文件，内容 = 完整 Read 输出（含 MIDDLE-UNIQUE / 末行）；
  - spill_read 返回全文（> 内联预算），不再次 spill（无新 marker）；
  - 已提交的 Read tool_result 在后续请求中逐字节不变（前缀 cache 稳定）；
  - system/tools 前缀跨请求恒定。
"""
import json
import os
import re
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

BIG_NAME = "big.txt"
SPILL_INLINE = 30000
OUTPUT_BUDGET = 100000
LAST_LINE = "line-0419-"
LOCATOR_RE = re.compile(r"spill://[0-9a-f]{64}")

FAIL = 0
def check(cond, name):
    global FAIL
    print(("PASS " if cond else "FAIL ") + name)
    if not cond:
        FAIL += 1

def sse(event, data):
    return f"event: {event}\ndata: {json.dumps(data)}\n\n"

def message_start(msg_id, input_tokens=30):
    return sse("message_start", {"type": "message_start", "message": {
        "id": msg_id,
        "usage": {"input_tokens": input_tokens, "output_tokens": 1,
                  "cache_read_input_tokens": 100, "cache_creation_input_tokens": 10}}})

def text_sse(text, msg_id="msg_spill_text"):
    return (
        message_start(msg_id)
        + sse("content_block_start", {"type": "content_block_start", "index": 0,
                                      "content_block": {"type": "text", "text": ""}})
        + sse("content_block_delta", {"type": "content_block_delta", "index": 0,
                                      "delta": {"type": "text_delta", "text": text}})
        + sse("content_block_stop", {"type": "content_block_stop", "index": 0})
        + sse("message_delta", {"type": "message_delta",
                                "delta": {"stop_reason": "end_turn"},
                                "usage": {"output_tokens": 12}})
        + sse("message_stop", {"type": "message_stop"})
    )

def tool_use_sse(tool_id, name, args, msg_id):
    partial = json.dumps(args)
    half = len(partial) // 2
    return (
        message_start(msg_id)
        + sse("content_block_start", {"type": "content_block_start", "index": 0,
                                      "content_block": {"type": "tool_use", "id": tool_id,
                                                        "name": name, "input": {}}})
        + sse("content_block_delta", {"type": "content_block_delta", "index": 0,
                                      "delta": {"type": "input_json_delta",
                                                "partial_json": partial[:half]}})
        + sse("content_block_delta", {"type": "content_block_delta", "index": 0,
                                      "delta": {"type": "input_json_delta",
                                                "partial_json": partial[half:]}})
        + sse("content_block_stop", {"type": "content_block_stop", "index": 0})
        + sse("message_delta", {"type": "message_delta",
                                "delta": {"stop_reason": "tool_use"},
                                "usage": {"output_tokens": 20}})
        + sse("message_stop", {"type": "message_stop"})
    )

def tool_results(body):
    out = []
    for message in body.get("messages") or []:
        content = message.get("content")
        if not isinstance(content, list):
            continue
        for block in content:
            if isinstance(block, dict) and block.get("type") == "tool_result":
                out.append(block)
    return out

def block_text(block):
    """tool_result block 的文本面（string 或 text block 数组）。"""
    content = block.get("content") if isinstance(block, dict) else None
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(b.get("text", "") for b in content
                       if isinstance(b, dict) and b.get("type") == "text")
    return ""

def strip_cache_control(obj):
    if isinstance(obj, dict):
        return {k: strip_cache_control(v) for k, v in obj.items() if k != "cache_control"}
    if isinstance(obj, list):
        return [strip_cache_control(v) for v in obj]
    return obj

def system_text(body):
    blocks = body.get("system") or []
    if isinstance(blocks, str):
        return blocks
    return "".join(b.get("text", "") for b in blocks if isinstance(b, dict))

def persisted_tool_text(message):
    """会话里 toolResult message 的文本面（neutral 形状：content 为 text block 数组）。"""
    content = message.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(b.get("text", "") for b in content
                       if isinstance(b, dict) and b.get("type") == "text")
    return ""

def read_entries(path):
    entries = []
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                try:
                    entries.append(json.loads(line))
                except json.JSONDecodeError:
                    pass
    return entries


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send_sse(self, payload):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for frame in payload.split("\n\n"):
            if not frame:
                continue
            self.wfile.write((frame + "\n\n").encode())
            self.wfile.flush()
            time.sleep(0.002)

    def do_POST(self):
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
            self.server.bodies.append(body)
            results = tool_results(body)
            if len(results) == 0:
                self.send_sse(tool_use_sse(
                    "toolu_read1", "Read",
                    {"path": self.server.big_path}, "msg_spill_1"))
            elif len(results) == 1:
                text = block_text(results[0])
                match = LOCATOR_RE.search(text)
                self.server.locator = match.group(0) if match else None
                if match is None:
                    self.send_sse(text_sse("NO-LOCATOR-FOUND"))
                else:
                    self.send_sse(tool_use_sse(
                        "toolu_spill1", "spill_read",
                        {"locator": match.group(0)}, "msg_spill_2"))
            else:
                self.send_sse(text_sse("SPILL-DONE"))
        except (BrokenPipeError, ConnectionResetError):
            pass


def run(args, env, timeout=60):
    return subprocess.run([HARNESS] + args, capture_output=True, text=True,
                          env=env, timeout=timeout, cwd=ROOT)


def main():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.bodies = []
    server.locator = None
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()

    # 约 39KB 文件（420 行 × ~92 字节），中间行带唯一 marker；Read 不做自身截断。
    lines = []
    for i in range(420):
        if i == 210:
            lines.append("MIDDLE-UNIQUE-" + "m" * 80)
        else:
            lines.append("line-%04d-%s" % (i, "x" * 80))
    big_content = "\n".join(lines) + "\n"

    with tempfile.TemporaryDirectory() as tmp:
        big_path = os.path.join(tmp, BIG_NAME)
        with open(big_path, "w", encoding="utf-8") as f:
            f.write(big_content)
        server.big_path = big_path
        spill_dir = os.path.join(tmp, "spills")

        env = dict(os.environ,
                   ANTHROPIC_BASE_URL=f"http://127.0.0.1:{port}",
                   ANTHROPIC_API_KEY="test-key",
                   ANTHROPIC_MODEL="claude-test",
                   HARNESS_SESSIONS=tmp,
                   HARNESS_MAX_RETRIES="0")

        r = run(["new", "--cwd", tmp, "--dir", tmp], env)
        check(r.returncode == 0, "spill.new_exit")
        sid = json.loads(r.stdout.strip())["id"]

        r = run(["prompt", sid, "Read the big file", "--script", AGENT, "--dir", tmp,
                 "--spill-inline-chars", str(SPILL_INLINE),
                 "--tool-output-max-chars", str(OUTPUT_BUDGET),
                 "--spill-dir", spill_dir], env)
        check(r.returncode == 0, "spill.prompt_exit")

        bodies = list(server.bodies)
        check(len(bodies) == 3, "spill.three_requests")
        if len(bodies) != 3:
            server.shutdown()
            print(f"\nFAILED ({FAIL} failures)")
            return 1

        p1, p2, p3 = bodies
        results2 = tool_results(p2)
        results3 = tool_results(p3)
        spill_result = block_text(results2[0]) if results2 else ""
        locator = server.locator
        check(locator is not None, "spill.locator_present")
        check("spill://" in spill_result and locator in spill_result,
              "spill.inline_has_locator")
        check("MIDDLE-UNIQUE" not in spill_result, "spill.inline_omits_middle")
        check(len(spill_result) < len(big_content), "spill.inline_shorter_than_full")
        check("[... full output spilled:" in spill_result, "spill.inline_marker")
        check("line-0419-" in spill_result, "spill.inline_keeps_tail")

        # 落盘 artifact：恰好一个，内容 = 完整 Read 输出（含中间 marker / 末行 / header）。
        files = sorted(os.listdir(spill_dir)) if os.path.isdir(spill_dir) else []
        check(len(files) == 1 and files[0].endswith(".txt"), "spill.artifact_file")
        artifact = ""
        if len(files) == 1:
            with open(os.path.join(spill_dir, files[0]), encoding="utf-8") as f:
                artifact = f.read()
        check("MIDDLE-UNIQUE" in artifact and LAST_LINE in artifact,
              "spill.artifact_has_full_content")
        check(artifact.startswith("[") and artifact.count("\n") >= 420,
              "spill.artifact_is_read_output")
        check(locator is not None and locator.split("spill://", 1)[1] + ".txt" in files[0],
              "spill.artifact_content_addressed")

        # spill_read：第二次工具结果 = 全文（输出预算高于全文长度），且不二次 spill。
        spill_read_result = block_text(results3[1]) if len(results3) >= 2 else ""
        check(spill_read_result == artifact, "spill.read_returns_full_artifact")
        check("MIDDLE-UNIQUE" in spill_read_result and LAST_LINE in spill_read_result,
              "spill.read_full_markers")
        check(len(spill_read_result) > SPILL_INLINE, "spill.read_exceeds_inline_budget")
        check("full output spilled" not in spill_read_result, "spill.read_no_respill")

        # 已提交的 Read tool_result 在后续请求中逐字节不变（内联缓存稳定）。
        check(block_text(results3[0]) == spill_result, "spill.committed_inline_stable")
        m2 = strip_cache_control(p2.get("messages") or [])
        m3 = strip_cache_control(p3.get("messages") or [])
        check(len(m2) <= len(m3) and json.dumps(m2) == json.dumps(m3[:len(m2)]),
              "spill.messages_prefix_stable")
        check(system_text(p1) == system_text(p2) == system_text(p3),
              "spill.system_prefix_stable")
        check(p1.get("tools") == p2.get("tools") == p3.get("tools"),
              "spill.tools_prefix_stable")

        # 持久化：Read 的 toolResult 只有预览 + locator；spill_read 的 toolResult 是全文。
        entries = read_entries(os.path.join(tmp, sid + ".jsonl"))
        persisted = []
        for entry in entries:
            msg = entry.get("message") or {}
            if entry.get("type") == "message" and msg.get("role") == "toolResult":
                persisted.append(msg)
        check(len(persisted) == 2, "spill.persisted_two_tool_results")
        persisted_read = persisted_tool_text(persisted[0]) if len(persisted) > 0 else ""
        persisted_spill = persisted_tool_text(persisted[1]) if len(persisted) > 1 else ""
        check("spill://" in persisted_read and "MIDDLE-UNIQUE" not in persisted_read,
              "spill.persisted_inline_not_full")
        check(persisted_read == spill_result,
              "spill.persisted_inline_bytes")
        check(len(persisted) > 1 and persisted_spill == spill_read_result,
              "spill.persisted_read_full")

    server.shutdown()
    print(f"\n{'ALL PASS' if FAIL == 0 else 'FAILED'} ({FAIL} failures)")
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    sys.exit(main())