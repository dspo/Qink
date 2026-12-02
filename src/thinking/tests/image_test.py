#!/usr/bin/env python3
"""M16-c 多模态端到端回归：mock Anthropic SSE + harness CLI（无需真实 API key）。

剧本一（read-image 工具 → rich tool_result → wire image source）：
  parent turn 1 → tool_use(read-image, path=<tmp>/tiny.png)
  parent turn 2 → tool_use(read-image, 同一文件)
  parent turn 3 → 最终文本
断言：
  - turn 2 的 tool_result 内容是块数组（text 摘要 + image 块），wire 上图像为 Anthropic
    image source（base64 / media_type image/png / data 与原文件 base64 一致）；
  - turn 3 的历史里图像块仍在（已提交内容稳定），messages 前缀与 turn 2 逐字节一致
    （cache_control 之外），system/tools 三段恒定；
  - 会话 JSONL 持久化的 toolResult message 携带同一 image 块（base64 原样，不重编码）。

剧本二（user message 携带 image block → wire image source + resume 前缀稳定）：
  - 手工构造含 image block 的 user message 会话文件；
  - 第一次 resume 请求的 user 内容包含 Anthropic image source；
  - 第二次 resume 从盘上重建上下文，图像块按原 base64 重放，第一次请求的 messages
    是第二次请求的字节一致前缀。
"""
import base64
import binascii
import json
import os
import struct
import subprocess
import sys
import tempfile
import threading
import time
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HARNESS = os.environ.get("HARNESS_BIN") or os.path.join(ROOT, "build", "harness")
AGENT = os.path.join(ROOT, "business", "agent.js")
PNG_NAME = "tiny.png"
USER_SID = "imguser01"

FAIL = 0
def check(cond, name):
    global FAIL
    print(("PASS " if cond else "FAIL ") + name)
    if not cond:
        FAIL += 1

def make_png():
    """生成真实可解码的 1x1 RGBA PNG（IHDR/IDAT/IEND + CRC）。"""
    def chunk(tag, data):
        return (struct.pack(">I", len(data)) + tag + data +
                struct.pack(">I", binascii.crc32(tag + data) & 0xffffffff))
    ihdr = struct.pack(">IIBBBBB", 1, 1, 8, 6, 0, 0, 0)
    raw = b"\x00\xff\x00\x00\xff"  # filter=0 + RGBA 红色像素
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) +
            chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))

def sse(event, data):
    return f"event: {event}\ndata: {json.dumps(data)}\n\n"

def message_start(msg_id):
    return sse("message_start", {"type": "message_start",
                                 "message": {"id": msg_id,
                                             "usage": {"input_tokens": 10,
                                                       "output_tokens": 1,
                                                       "cache_read_input_tokens": 50,
                                                       "cache_creation_input_tokens": 10}}})

def text_sse(text, msg_id="msg_text"):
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

def tool_sse(msg_id, tool_id, name, args):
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

def system_text(body):
    blocks = body.get("system") or []
    if isinstance(blocks, str):
        return blocks
    return "".join(b.get("text", "") for b in blocks if isinstance(b, dict))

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

def find_image_sources(obj):
    out = []
    if isinstance(obj, dict):
        if obj.get("type") == "image" and isinstance(obj.get("source"), dict):
            out.append(obj["source"])
        for value in obj.values():
            out.extend(find_image_sources(value))
    elif isinstance(obj, list):
        for value in obj:
            out.extend(find_image_sources(value))
    return out

def strip_cache_control(obj):
    if isinstance(obj, dict):
        return {k: strip_cache_control(v) for k, v in obj.items() if k != "cache_control"}
    if isinstance(obj, list):
        return [strip_cache_control(v) for v in obj]
    return obj

def stripped_messages(body):
    return strip_cache_control(body.get("messages") or [])

def read_entries(path):
    entries = []
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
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
            png = os.path.join(self.server.tmpdir, PNG_NAME)
            if self.server.scenario == "tool":
                count = len(tool_results(body))
                if count == 0:
                    self.send_sse(tool_sse("p1", "toolu_img1", "read-image", {"path": png}))
                elif count == 1:
                    self.send_sse(tool_sse("p2", "toolu_img2", "read-image", {"path": png}))
                else:
                    self.send_sse(text_sse("IMAGE-DONE", "p3"))
            elif self.server.scenario == "resume":
                self.send_sse(text_sse("RESUME-DONE", "r" + str(len(self.server.bodies))))
            else:  # user：每次都直接文本收尾（两次 resume 各一次请求）
                self.send_sse(text_sse("USER-IMAGE-DONE", "u" + str(len(self.server.bodies))))
        except (BrokenPipeError, ConnectionResetError):
            pass


def run(args, env, timeout=60):
    return subprocess.run([HARNESS] + args, capture_output=True, text=True, env=env,
                          timeout=timeout, cwd=ROOT)


def main():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.bodies = []
    server.scenario = "tool"
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()

    png_bytes = make_png()
    png_b64 = base64.b64encode(png_bytes).decode()

    with tempfile.TemporaryDirectory() as tmp:
        server.tmpdir = tmp
        with open(os.path.join(tmp, PNG_NAME), "wb") as f:
            f.write(png_bytes)
        env = dict(os.environ,
                   ANTHROPIC_BASE_URL=f"http://127.0.0.1:{port}",
                   ANTHROPIC_API_KEY="test-key",
                   ANTHROPIC_MODEL="claude-test",
                   HARNESS_SESSIONS=tmp,
                   HARNESS_MAX_RETRIES="0")

        # ---- 剧本一：read-image → rich tool_result → wire image source + 前缀稳定 ----
        r = run(["new", "--cwd", tmp, "--dir", tmp], env)
        check(r.returncode == 0, "image.new_exit")
        sid = json.loads(r.stdout.strip())["id"]
        server.scenario = "tool"
        server.bodies = []
        r = run(["prompt", sid, "What is in the image?", "--script", AGENT, "--dir", tmp], env)
        check(r.returncode == 0, "image.tool_exit")
        bodies = list(server.bodies)
        check(len(bodies) == 3, "image.tool_request_sequence")

        if len(bodies) == 3:
            p1, p2, p3 = bodies

            # 首请求尚无图像；工具调用声明可用
            check(not find_image_sources(p1), "image.first_request_has_no_image")
            check("image" in system_text(p1) or "read-image" in json.dumps(p1.get("tools") or []),
                  "image.read_image_tool_advertised")

            # tool_result 是 rich 块数组：文本摘要 + image 块；wire 图像为 base64 source
            results2 = tool_results(p2)
            rich = results2[0].get("content") if results2 else None
            sources2 = find_image_sources(p2)
            check(len(results2) == 1 and isinstance(rich, list),
                  "image.tool_result_is_block_array")
            check(isinstance(rich, list)
                  and any(b.get("type") == "text" and str(b.get("text", "")).startswith("Image: 1x1 image/png")
                          for b in rich),
                  "image.tool_result_has_text_summary")
            check(len(sources2) == 1
                  and sources2[0].get("type") == "base64"
                  and sources2[0].get("media_type") == "image/png"
                  and sources2[0].get("data") == png_b64,
                  "image.tool_result_wire_image_source")

            # 第二张图提交后：本轮仍为 2 个图像块；历史前缀（含已提交图像）字节稳定
            sources3 = find_image_sources(p3)
            check(len(sources3) == 2 and all(s.get("data") == png_b64 for s in sources3),
                  "image.committed_images_replayed")
            m2 = stripped_messages(p2)
            m3 = stripped_messages(p3)
            check(len(m2) <= len(m3) and m2 == m3[:len(m2)],
                  "image.messages_prefix_stable_with_images")
            check(json.dumps(m2) == json.dumps(m3[:len(m2)]),
                  "image.messages_prefix_bytes_stable")
            check(system_text(p1) == system_text(p2) == system_text(p3),
                  "image.system_prefix_stable")
            check(p1.get("tools") == p2.get("tools") == p3.get("tools"),
                  "image.tools_prefix_stable")

            # 持久化：toolResult message 携带同一 image 块（neutral 形状，base64 原样）
            entries = read_entries(os.path.join(tmp, sid + ".jsonl"))
            persisted = []
            for entry in entries:
                msg = entry.get("message") or {}
                if entry.get("type") == "message" and msg.get("role") == "toolResult":
                    for block in msg.get("content") or []:
                        if isinstance(block, dict) and block.get("type") == "image":
                            persisted.append(block)
            check(len(persisted) == 2
                  and all(b.get("data") == png_b64 and b.get("mimeType") == "image/png"
                          for b in persisted),
                  "image.persisted_tool_result_image_blocks")

        # ---- 剧本一续：resume 从盘重建上下文，tool_result 图像块按原 base64 重放 ----
        server.scenario = "resume"
        server.bodies = []
        r = run(["prompt", sid, "--script", AGENT, "--dir", tmp], env)
        check(r.returncode == 0, "image.resume_exit")
        resumed = list(server.bodies)
        check(len(resumed) == 1, "image.resume_request_sequence")
        if len(resumed) == 1:
            sources = find_image_sources(resumed[0])
            check(len(sources) == 2
                  and all(s.get("type") == "base64"
                          and s.get("media_type") == "image/png"
                          and s.get("data") == png_b64 for s in sources),
                  "image.resume_replays_tool_result_images")
            rich = [b.get("content") for b in tool_results(resumed[0])]
            check(len(rich) == 2
                  and all(isinstance(c, list)
                          and any(x.get("type") == "text"
                                  and str(x.get("text", "")).startswith("Image: 1x1 image/png")
                                  for x in c)
                          for c in rich),
                  "image.resume_keeps_tool_result_text_summary")

        # ---- 剧本二：user message 携带 image block → wire image source + resume 重放 ----
        user_sid = USER_SID
        header = {"type": "session", "version": 3, "id": user_sid,
                  "timestamp": "2026-01-01T00:00:00.000Z", "cwd": tmp}
        user_entry = {
            "type": "message", "id": "a0000001", "parentId": None,
            "timestamp": "2026-01-01T00:00:00.000Z",
            "message": {"role": "user", "content": [
                {"type": "text", "text": "What is in this image?"},
                {"type": "image", "data": png_b64, "mimeType": "image/png"},
            ]},
        }
        with open(os.path.join(tmp, user_sid + ".jsonl"), "w", encoding="utf-8") as f:
            f.write(json.dumps(header) + "\n" + json.dumps(user_entry) + "\n")

        server.scenario = "user"
        server.bodies = []
        r1 = run(["prompt", user_sid, "--script", AGENT, "--dir", tmp], env)
        check(r1.returncode == 0, "image.user_exit")
        r2 = run(["prompt", user_sid, "And now?", "--script", AGENT, "--dir", tmp], env)
        check(r2.returncode == 0, "image.user_resume_exit")
        bodies = list(server.bodies)
        check(len(bodies) == 2, "image.user_request_sequence")

        if len(bodies) == 2:
            u1, u2 = bodies
            sources1 = find_image_sources(u1)
            check(len(sources1) == 1
                  and sources1[0].get("type") == "base64"
                  and sources1[0].get("media_type") == "image/png"
                  and sources1[0].get("data") == png_b64,
                  "image.user_message_wire_image_source")
            sources2 = find_image_sources(u2)
            check(len(sources2) == 1
                  and sources2[0].get("type") == "base64"
                  and sources2[0].get("media_type") == "image/png"
                  and sources2[0].get("data") == png_b64,
                  "image.user_resume_replays_image_block")
            check("USER-IMAGE-DONE" in json.dumps(u2.get("messages") or []),
                  "image.user_resume_keeps_history")
            check(system_text(u1) == system_text(u2), "image.user_system_prefix_stable")

    server.shutdown()
    print(f"\n{'ALL PASS' if FAIL == 0 else 'FAILED'} ({FAIL} failures)")
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
