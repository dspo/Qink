#!/usr/bin/env python3
"""OpenCode（Go/Zen）provider 端到端回归：本地 mock console + 目录 + usage + Anthropic SSE
（零真实网络）。

剧本（opencode_probe.js；harness CLI interactive 入口，cfg.interactive=1）：
  seed opencode 凭证库（SQLite credential 表；无关集成行 other）+ HARNESS_GRANTED_STORE
  phase login（cfg.input 空）：login → 断言 form providers（Go/Zen 两家 authed=false）
    → get_usage（无凭证/非 go：ok:false）→ login_select opencode-go → mock device code
    → token 先 authorization_pending 再成功 → /api/user + /api/orgs（取字典序首组织 Alpha）
    → 凭证落库（oauth 行 + 无关行不动 + Zen key 行）→ login success → 目录刷新 + models 事件
    → login_api_key（Zen API key）落库 + models 事件 → get_models（缓存首发 + 刷新更新）
    → set_model opencode-go/glm-5.2 → set_effort low（glm-5.2 档位裁剪 high）→
    user_message + follow_up（两 turn，per-route contextWindow 不压缩）→ 部分失败/双失败
    目录保缓存 → get_usage 命令 → close。
  phase resume（同会话新进程，oauth 近过期）：main restore 命中缓存路由 → 请求前
    ensureFresh → 刷新 token 写回凭证库行（metadata 未知字段保留）→ 请求 Bearer 新
    token + 同会话稳定 session 头。
  phase 401（同会话新进程，oauth 未过期但 token 失效）：首请求 401 → 强制 refresh
    → 同 body 重试一次（Bearer 新 token）成功。
  phase 401-expired（refresh 后仍 401）：login expired 事件恰一次 + fatal 原路径。
  phase 401-refresh-fail（强制 refresh 本身失败）：login expired 恰一次、不重试。

断言：事件面 / auth.json / 目录缓存 / 请求头与 URL / 用量事件 / 跨进程 refresh；
stdout 绝不出现 token 材料。
"""
import hashlib
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
from _harness_bin import HARNESS  # HARNESS_BIN env → monorepo build → 清晰报错
PROBE = os.path.join(ROOT, "business", "opencode_probe.js")

TURN_TEXT = "OPENCODE-TURN-ONE: hello."
RESUME_TEXT = "OPENCODE-RESUME: after refresh."

FAIL = 0


def check(cond, name):
    global FAIL
    print(("PASS " if cond else "FAIL ") + name)
    if not cond:
        FAIL += 1


def sse(event, data):
    return f"event: {event}\ndata: {json.dumps(data)}\n\n"


# ---- opencode 凭证库 fixture（与生产同构：SQLite credential 表；行模型与
# anomalyco/opencode v2 一致；value 为 opencode v2 形状 JSON）----

SCHEMA = """CREATE TABLE IF NOT EXISTS credential (
  id text PRIMARY KEY,
  integration_id text,
  label text NOT NULL,
  value text NOT NULL,
  connector_id text,
  method_id text,
  active integer,
  time_created integer NOT NULL,
  time_updated integer NOT NULL)"""


def opencode_db(db_path):
    conn = sqlite3.connect(db_path)
    conn.execute(SCHEMA)
    conn.commit()
    return conn


def db_upsert(conn, integration, value, label="fixture"):
    now = int(time.time() * 1000)
    conn.execute("UPDATE credential SET active = 0 WHERE integration_id = ?", (integration,))
    conn.execute(
        "INSERT INTO credential (id, integration_id, label, value, active, time_created,"
        " time_updated) VALUES (?, ?, ?, ?, 1, ?, ?)",
        (f"cred_py_{integration}_{now}_{time.time_ns()}", integration, label,
         json.dumps(value), now, now),
    )
    conn.commit()


def db_value(conn, integration):
    row = conn.execute(
        "SELECT value FROM credential WHERE integration_id = ?"
        " ORDER BY active DESC, time_created DESC, id DESC LIMIT 1",
        (integration,),
    ).fetchone()
    return None if row is None else json.loads(row[0])


# 模拟 thinkingjs 的 RMW 写（UPDATE 现有行 value；无行则 upsert）——python 侧以
# 同一真源改写 token 后再验业务读改回写。
def db_set_value(conn, integration, value):
    row = conn.execute(
        "SELECT id FROM credential WHERE integration_id = ?"
        " ORDER BY active DESC, time_created DESC, id DESC LIMIT 1",
        (integration,),
    ).fetchone()
    if row is None:
        db_upsert(conn, integration, value)
        return
    conn.execute("UPDATE credential SET value = ?, time_updated = ? WHERE id = ?",
                 (json.dumps(value), int(time.time() * 1000), row[0]))
    conn.commit()


def text_sse(msg_id, text):
    return (
        sse("message_start", {"type": "message_start", "message": {"id": msg_id, "usage": {
            "input_tokens": 40, "output_tokens": 1,
            "cache_read_input_tokens": 120, "cache_creation_input_tokens": 0}}})
        + sse("content_block_start", {"type": "content_block_start", "index": 0,
            "content_block": {"type": "text", "text": ""}})
        + sse("content_block_delta", {"type": "content_block_delta", "index": 0,
            "delta": {"type": "text_delta", "text": text}})
        + sse("content_block_stop", {"type": "content_block_stop", "index": 0})
        + sse("message_delta", {"type": "message_delta", "delta": {"stop_reason": "end_turn"},
            "usage": {"output_tokens": 15}})
        + sse("message_stop", {"type": "message_stop"})
    )


def model_def(mid, base, **kw):
    return {
        "id": mid,
        "name": kw.get("name", mid),
        "description": kw.get("description", ""),
        "type": kw.get("type", "chat"),
        "limit": {"context": kw.get("context", 128000), "output": kw.get("output", 8192)},
        "cost": {"text": {"input": {"price": kw.get("price", 1)},
                          "output": {"price": 1},
                          "cache": {"read": {"price": 0.1}}}},
        "capabilities": {
            "tools": {"supported": True},
            "reasoning": {"supported": kw.get("reasoning", True),
                          **({"effort": kw["effort"]} if "effort" in kw else {})},
        },
        "modalities": {"input": ["text"], "output": kw.get("output_modalities", ["text"])},
        "api": kw.get("api") or {"messages": {"base_url": kw.get("base_url", base + "/go/anthropic/v1"),
                                              "sdk": "anthropic"}},
    }


class Handler(BaseHTTPRequestHandler):
    log_message = lambda self, *a: None

    def _read_body(self):
        raw = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if not raw:
            return None
        try:
            return json.loads(raw)
        except json.JSONDecodeError:
            return None

    def _json(self, status, obj):
        data = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _headers(self):
        return {k.lower(): v for k, v in self.headers.items()}

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        headers = self._headers()
        auth = headers.get("authorization", "")
        base = self.server.base_url
        if path == "/go/v1/models":
            data = [
                model_def("glm-5.2", base, context=200000, output=16384,
                          reasoning=True, effort=["low", "medium", "high"],
                          api={
                              "messages": {"base_url": base + "/go/anthropic/v1", "sdk": "anthropic"},
                              "chat-completions": {"base_url": base + "/go/openai/v1", "sdk": "openai"},
                          }),
                model_def("qwen3.5-plus", base, context=128000, output=8192, reasoning=True,
                          api={"messages": {"base_url": base + "/go/anthropic/v1", "sdk": "anthropic"}}),
                model_def("claude-sonnet-4-5", base, context=500000, output=32000, reasoning=True),
                model_def("kimi-k2.6", base, context=200000, output=32000, reasoning=True),
                model_def("gpt-5.4", base, context=500000, output=8192, reasoning=True),
                model_def("gpt-5.3-codex-spark", base),
                model_def("image-only", base, output_modalities=["image"]),
                model_def("no-protocol", base, api={"embeddings": {"base_url": base + "/emb"}}),
            ]
            self._json(200, {"object": "list", "data": data})
            return
        if path == "/zen/v1/models":
            data = [
                model_def("grok-build-0.1", base, price=0, reasoning=True,
                          base_url=base + "/zen/anthropic/v1"),
                model_def("claude-sonnet-4", base, context=500000, price=1,
                          base_url=base + "/zen/anthropic/v1"),
            ]
            self._json(200, {"object": "list", "data": data})
            return
        if path == "/api/user":
            self.server.user_calls.append({"auth": auth})
            if auth not in ("Bearer access-token-1", "Bearer access-refreshed"):
                self._json(401, {"error": "unauthorized"})
                return
            self._json(200, {"id": "user-1", "email": "user@example.com"})
            return
        if path == "/api/orgs":
            self.server.org_calls.append({"auth": auth})
            if auth not in ("Bearer access-token-1", "Bearer access-refreshed"):
                self._json(401, {"error": "unauthorized"})
                return
            self._json(200, [{"id": "org-b", "name": "Beta"}, {"id": "org-a", "name": "Alpha"}])
            return
        if path == "/api/config":
            self.server.config_calls.append({"auth": auth, "org": headers.get("x-org-id")})
            if not auth.startswith("Bearer "):
                self._json(404, {"error": "not_found"})
                return
            self._json(200, {"config": {"theme": "dark"}})
            return
        if path == "/zen/go/v1/usage":
            # Go 用量端点（上游 UsageLimits.readGo）：x-opencode-org-id 必带。
            self.server.usage_calls.append({"auth": auth,
                                            "org": headers.get("x-opencode-org-id")})
            if auth not in ("Bearer access-token-1", "Bearer access-refreshed"):
                self._json(401, {"error": "unauthorized"})
                return
            self._json(200, {"usage": {
                "rolling": {"status": "ok", "percent": 12.5, "resetsAt": "2026-12-16T01:00:00Z"},
                "weekly": {"status": "ok", "percent": 30, "resetsAt": "2026-12-22T00:00:00Z"},
                "monthly": {"status": "rate-limited", "percent": 55, "resetsAt": "2027-01-01T00:00:00Z"},
            }})
            return
        self._json(404, {"error": "not_found", "path": path})

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        headers = self._headers()
        body = self._read_body()
        try:
            if path == "/auth/device/code":
                self.server.device_code_calls.append(body)
                # 真实 console 返回相对路径形 verification_uri（RFC 8628 允许）；
                # 业务层把 /console/… 页路径对 web 源（opencode.ai）解析成完整 URL
                #（login.code_event 断言；对 API 别名解析会 301 后双路径 404）。
                self._json(200, {
                    "device_code": "dev-code-1",
                    "user_code": "ABCD-1234",
                    "verification_uri": "/console/device",
                    "verification_uri_complete": "/console/device?code=ABCD-1234",
                    "expires_in": 600,
                    "interval": 0,
                })
                return
            if path == "/auth/device/token":
                grant = (body or {}).get("grant_type")
                if grant == "urn:ietf:params:oauth:grant-type:device_code":
                    self.server.device_token_calls.append(body)
                    if len(self.server.device_token_calls) == 1:
                        self._json(400, {"error": "authorization_pending"})
                    else:
                        self._json(200, {
                            "access_token": "access-token-1",
                            "refresh_token": "refresh-token-1",
                            "expires_in": 3600,
                        })
                    return
                if grant == "refresh_token":
                    self.server.refresh_calls.append(body)
                    refresh_token = (body or {}).get("refresh_token")
                    if refresh_token == "refresh-fail":
                        self._json(400, {"error": "invalid_grant"})
                        return
                    if refresh_token == "refresh-token-dead":
                        self._json(200, {
                            "access_token": "access-still-stale",
                            "refresh_token": "refresh-token-dead-2",
                            "expires_in": 3600,
                        })
                        return
                    self._json(200, {
                        "access_token": "access-refreshed",
                        "refresh_token": "refresh-token-2",
                        "expires_in": 3600,
                    })
                    return
                self._json(400, {"error": "unsupported_grant_type"})
                return
            if path == "/go/anthropic/v1/messages":
                auth = headers.get("authorization", "")
                status = 401 if auth in ("Bearer stale-access", "Bearer access-still-stale") else 200
                self.server.llm_requests.append({
                    "path": path,
                    "headers": headers,
                    "body": body,
                    "status": status,
                })
                if status == 401:
                    self._json(401, {"type": "error", "error": {
                        "type": "authentication_error", "message": "invalid token"}})
                    return
                payload = text_sse(f"msg_{len(self.server.llm_requests)}", "OPENCODE-ANSWER")
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                self.wfile.write(payload.encode())
                self.wfile.flush()
                return
            self._json(404, {"error": "not_found", "path": path})
        except (BrokenPipeError, ConnectionResetError):
            pass


def run(args, env, timeout=90):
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


def payloads(evs, typ):
    return [e.get("payload") for e in evs if e.get("type") == typ]


def main():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.base_url = f"http://127.0.0.1:{server.server_address[1]}"
    server.device_code_calls = []
    server.device_token_calls = []
    server.refresh_calls = []
    server.user_calls = []
    server.org_calls = []
    server.config_calls = []
    server.llm_requests = []
    server.usage_calls = []
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = server.base_url

    with tempfile.TemporaryDirectory() as tmp:
        # opencode 凭证库 fixture（生产同路径模型：<dir>/opencode/opencode.db）。
        db_path = os.path.join(tmp, "opencode", "opencode.db")
        os.makedirs(os.path.dirname(db_path), exist_ok=True)
        conn = opencode_db(db_path)
        # 无关集成行：验 RMW 不触碰其它行（value 为库内 key 形状 + metadata 未知字段）。
        db_upsert(conn, "other", {"type": "key", "key": "other-secret",
                                  "metadata": {"note": "keep"}})
        cache_path = os.path.join(tmp, "opencode-models-cache.json")

        env = dict(os.environ,
                   HARNESS_SESSIONS=tmp,
                   HARNESS_INTERACTIVE="1",
                   HARNESS_GRANTED_STORE=f"opencode={db_path}",
                   ANTHROPIC_API_KEY="unused-env-key",
                   ANTHROPIC_MODEL="unused-env-model")

        run_new = run(["new", "--cwd", "/tmp/proj", "--dir", tmp], env)
        check(run_new.returncode == 0, "opencode.new_exit")
        sid = json.loads(run_new.stdout.strip())["id"]
        session_path = os.path.join(tmp, sid + ".jsonl")
        expected_session_id = hashlib.sha256(session_path.encode()).hexdigest()[:32]

        # ---- phase 1: login → models → set_model → turn → usage ----
        r = run(["prompt", sid, "--script", PROBE, "--dir", tmp,
                 "--endpoint", base, "--apikey", "unused", "--model", "ignored"], env)
        check(r.returncode == 0, "opencode.prompt_exit")
        evs = events(r.stdout)
        types = [e.get("type") for e in evs]
        check("fatal" not in types, "opencode.no_fatal")

        # 登录事件
        login_events = payloads(evs, "login")
        forms = [p for p in login_events if p.get("state") == "form"]
        check(len(forms) == 1, "login.form_once")
        if forms:
            providers = forms[0].get("providers") or []
            by_id = {p.get("id"): p for p in providers}
            check(len(providers) == 2
                  and by_id.get("opencode-go", {}).get("label") == "OpenCode Go"
                  and by_id.get("opencode-go", {}).get("authed") is False
                  and by_id.get("opencode", {}).get("label") == "OpenCode Zen"
                  and by_id.get("opencode", {}).get("authed") is False,
                  "login.form_providers_unauthed_go_zen")
        codes = [p for p in login_events if p.get("state") == "code"]
        check(len(codes) == 1 and codes[0].get("provider") == "opencode-go"
              and codes[0].get("userCode") == "ABCD-1234"
              and codes[0].get("verificationUri")
              == "https://opencode.ai/console/device?code=ABCD-1234"
              and isinstance(codes[0].get("expiresAt"), (int, float)),
              "login.code_event")
        successes = [p for p in login_events if p.get("state") == "success"]
        go_success = [p for p in successes if p.get("provider") == "opencode-go"]
        zen_success = [p for p in successes if p.get("provider") == "opencode"]
        check(len(go_success) == 1 and go_success[0].get("email") == "user@example.com"
              and go_success[0].get("orgName") == "Alpha",
              "login.success_event")
        check(len(zen_success) == 1, "login.api_key_zen_success_event")
        check(not any(p.get("state") == "error" for p in login_events), "login.no_error_event")
        check(not any(p.get("state") == "cancelled" for p in login_events), "login.no_cancel_event")

        # device flow 细节：pending 后成功；user/org 元数据；远端 config 带 x-org-id
        check(len(server.device_code_calls) == 1
              and server.device_code_calls[0].get("client_id") == "opencode-cli",
              "login.device_code_body")
        check(len(server.device_token_calls) >= 2
              and all(c.get("client_id") == "opencode-cli" for c in server.device_token_calls),
              "login.device_token_pending_then_success")
        check(len(server.user_calls) >= 1 and server.user_calls[0].get("auth") == "Bearer access-token-1",
              "login.user_bearer")
        check(len(server.org_calls) >= 1 and server.org_calls[0].get("auth") == "Bearer access-token-1",
              "login.orgs_bearer")
        check(len(server.config_calls) == 0, "login.remote_config_not_fetched")

        # 凭证库：RMW 逐行 upsert + 无关行不动 + oauth 落盘（opencode v2 形状）
        other = db_value(conn, "other")
        check(other == {"type": "key", "key": "other-secret", "metadata": {"note": "keep"}},
              "auth.other_rows_preserved")
        entry = db_value(conn, "opencode-go")
        check(entry.get("type") == "oauth" and entry.get("methodID") == "device"
              and entry.get("access") == "access-token-1"
              and entry.get("refresh") == "refresh-token-1"
              and isinstance(entry.get("expires"), (int, float))
              and entry.get("expires") > time.time() * 1000 + 30 * 60 * 1000
              and (entry.get("metadata") or {}).get("accountID") == "user-1"
              and (entry.get("metadata") or {}).get("email") == "user@example.com"
              and (entry.get("metadata") or {}).get("orgID") == "org-a"
              and (entry.get("metadata") or {}).get("orgName") == "Alpha"
              and (entry.get("metadata") or {}).get("server") == base,
              "auth.oauth_entry_and_metadata")
        check(db_value(conn, "opencode") == {"type": "key", "key": "zen-api-key-1"},
              "auth.zen_key_row")

        # 模型事件 / 缓存（登录成功 + api key 登录后各 emit 一次 models）
        models_events = payloads(evs, "models")
        thinking_models = [p for p in models_events
                           if p.get("source") == "thinking" and p.get("ok") is True
                           and p.get("items")]
        check(len(thinking_models) >= 4, f"models.events_login_and_refresh({len(thinking_models)})")
        # 登录成功事件之后应紧跟 models 事件（device flow 与 login_api_key 都要触发）。
        def event_index(etype, pred):
            for i, e in enumerate(evs):
                if e.get("type") == etype and pred(e.get("payload") or {}):
                    return i
            return -1
        go_login_idx = event_index("login", lambda p: p.get("state") == "success"
                                   and p.get("provider") == "opencode-go")
        zen_login_idx = event_index("login", lambda p: p.get("state") == "success"
                                    and p.get("provider") == "opencode")
        first_models_after_go = next(
            (i for i, e in enumerate(evs)
             if i > go_login_idx >= 0 and e.get("type") == "models"
             and (e.get("payload") or {}).get("source") == "thinking"
             and (e.get("payload") or {}).get("ok") is True
             and (e.get("payload") or {}).get("items")), -1)
        first_models_after_zen = next(
            (i for i, e in enumerate(evs)
             if i > zen_login_idx >= 0 and e.get("type") == "models"
             and (e.get("payload") or {}).get("source") == "thinking"
             and (e.get("payload") or {}).get("ok") is True
             and (e.get("payload") or {}).get("items")), -1)
        check(go_login_idx >= 0 and first_models_after_go > go_login_idx,
              "models.event_after_device_login")
        check(zen_login_idx >= 0 and first_models_after_zen > zen_login_idx,
              "models.event_after_api_key_login")
        # Zen 在 API key 登录前 hasKey=false，登录后 hasKey=true（credential=opencode）。
        if first_models_after_go > 0 and 0 <= go_login_idx < first_models_after_go < zen_login_idx:
            pre_items = evs[first_models_after_go]["payload"].get("items") or []
            pre_grok = next((i for i in pre_items if i.get("provider") == "opencode"
                             and i.get("id") == "grok-build-0.1"), None)
            check(pre_grok is not None and pre_grok.get("hasKey") is False,
                  "models.zen_haskey_false_before_api_key")
        if first_models_after_zen > 0:
            post_items = evs[first_models_after_zen]["payload"].get("items") or []
            post_grok = next((i for i in post_items if i.get("provider") == "opencode"
                              and i.get("id") == "grok-build-0.1"), None)
            check(post_grok is not None and post_grok.get("hasKey") is True,
                  "models.zen_haskey_true_after_api_key")
        all_items = thinking_models[-1].get("items") if thinking_models else []
        item_by_key = {(i.get("provider"), i.get("id")): i for i in all_items}
        glm_item = item_by_key.get(("opencode-go", "glm-5.2"))
        check(glm_item is not None and glm_item.get("contextWindow") == 200000
              and glm_item.get("reasoning") is True
              and glm_item.get("providerName") == "OpenCode Go"
              and (glm_item.get("meta") or {}).get("thinkingLevels") == ["high", "max"]
              and glm_item.get("hasKey") is True,
              "models.glm_item_quirk_and_authed")
        kimi_item = item_by_key.get(("opencode-go", "kimi-k2.6"))
        check(kimi_item is not None and kimi_item.get("reasoning") is False
              and kimi_item.get("providerName") == "OpenCode Go"
              and (kimi_item.get("meta") or {}).get("longCacheUnsupported") is True,
              "models.kimi_reasoning_suppressed")
        grok_item = item_by_key.get(("opencode", "grok-build-0.1"))
        check(grok_item is not None and grok_item.get("reasoning") is False
              and grok_item.get("providerName") == "OpenCode Zen"
              and (grok_item.get("meta") or {}).get("free") is True,
              "models.zen_free_grok")
        # 两端失败：保留上次目录并 emit ok:false（items 仍在）。
        both_fail_models = [p for p in models_events
                            if p.get("source") == "thinking" and p.get("ok") is False
                            and p.get("error") == "models_fetch_failed"]
        check(len(both_fail_models) >= 1, "models.both_fail_error_event")
        if both_fail_models:
            bf_items = both_fail_models[-1].get("items") or []
            bf_keys = {(i.get("provider"), i.get("id")) for i in bf_items}
            check(("opencode-go", "glm-5.2") in bf_keys
                  and ("opencode", "grok-build-0.1") in bf_keys,
                  "models.both_fail_items_preserved")
        check(("opencode-go", "gpt-5.3-codex-spark") not in item_by_key
              and ("opencode-go", "image-only") not in item_by_key
              and ("opencode-go", "no-protocol") not in item_by_key,
              "models.filtered_skipped")
        qwen_item = item_by_key.get(("opencode-go", "qwen3.5-plus"))
        check(qwen_item is not None and qwen_item.get("hasKey") is True, "models.qwen_present")

        check(os.path.isfile(cache_path), "cache.file_exists")
        cache_raw = open(cache_path).read()
        cache = json.loads(cache_raw)
        check(cache.get("version") == 1 and isinstance(cache.get("fetchedAt"), str)
              and isinstance(cache.get("items"), list) and isinstance(cache.get("routes"), dict),
              "cache.schema")
        routes = cache.get("routes", {})
        glm_route = routes.get("opencode-go/glm-5.2", {})
        check(glm_route.get("model") == "glm-5.2"
              and glm_route.get("baseUrl") == base + "/go/anthropic/v1"
              and glm_route.get("wire") == "anthropic-messages"
              and glm_route.get("auth") == "bearer"
              and glm_route.get("credential") == "opencode-go"
              and glm_route.get("sessionHeader") is True
              and glm_route.get("headers") == ["user-agent: thinkingjs/1.0"]
              and glm_route.get("contextWindow") == 200000,
              "cache.glm_route_fields")
        qwen_route = routes.get("opencode-go/qwen3.5-plus", {})
        check(qwen_route.get("wire") == "openai-completions"
              and qwen_route.get("baseUrl") == base + "/go/openai/v1",
              "cache.qwen_protocol_rewrite")
        check(routes.get("opencode-go/claude-sonnet-4-5", {}).get("contextWindow") == 200000
              and routes.get("opencode-go/gpt-5.4", {}).get("contextWindow") == 272000,
              "cache.quirk_context_windows")
        grok_route = routes.get("opencode/grok-build-0.1", {})
        check(grok_route.get("apiKey") == "public"
              and grok_route.get("credential") == "opencode"
              and grok_route.get("auth") == "bearer"
              and grok_route.get("sessionHeader") is True,
              "cache.zen_free_public_route")

        # 回合请求断言（两 turn；set_effort low → glm-5.2 档位裁剪 high；不触发压缩）
        check(len(server.llm_requests) == 2, f"turn.two_requests({len(server.llm_requests)})")
        check("compaction" not in types and "compaction_error" not in types,
              "turn.per_route_window_no_compaction")
        if len(server.llm_requests) >= 2:
            for idx, req in enumerate(server.llm_requests[:2]):
                h = req["headers"]
                check(req["path"] == "/go/anthropic/v1/messages", f"turn.request_url_{idx}")
                check(req["body"].get("model") == "glm-5.2", f"turn.request_model_{idx}")
                check(h.get("authorization") == "Bearer access-token-1", f"turn.auth_bearer_{idx}")
                check("x-api-key" not in h, f"turn.no_x_api_key_{idx}")
                check(h.get("x-opencode-session") == expected_session_id,
                      f"turn.session_header_{idx}")
                check(h.get("user-agent") == "thinkingjs/1.0", f"turn.user_agent_{idx}")
                thinking = req["body"].get("thinking") or {}
                check(thinking.get("type") == "enabled"
                      and thinking.get("budget_tokens") == 16384
                      and req["body"].get("max_tokens") == 20480,
                      f"turn.glm_thinking_clipped_high_{idx}")
            user_text = json.dumps(server.llm_requests[0]["body"].get("messages") or [])
            check(TURN_TEXT in user_text, "turn.user_message_present")
            user_text2 = json.dumps(server.llm_requests[1]["body"].get("messages") or [])
            check("OPENCODE-TURN-TWO: second turn." in user_text2,
                  "turn.follow_up_second_turn_present")

        # usage 事件（登录成功后自动一次 + agent_end 后一次 + 命令触发一次）与 context_usage
        usage_events = payloads(evs, "opencode_usage")
        usage_ok = [p for p in usage_events if p.get("ok") is True]
        check(len(usage_ok) >= 2, f"usage.events_ok({len(usage_ok)})")
        if usage_ok:
            usage = usage_ok[-1].get("usage") or {}
            rolling = usage.get("rolling") or {}
            check(rolling.get("status") == "ok" and rolling.get("percent") == 12.5
                  and rolling.get("resetsAt") == "2026-12-16T01:00:00Z"
                  and (usage.get("weekly") or {}).get("percent") == 30
                  and (usage.get("monthly") or {}).get("status") == "rate-limited",
                  "usage.payload_shape")
        check(len(server.usage_calls) >= 2
              and all(c.get("auth") == "Bearer access-token-1" for c in server.usage_calls),
              "usage.bearer_auth")
        check(all(c.get("org") == "org-a" for c in server.usage_calls),
              "usage.org_header_sent")
        ctx_events = payloads(evs, "context_usage")
        check(len(ctx_events) >= 1 and ctx_events[-1].get("used") == 160
              and ctx_events[-1].get("window") == 200000
              and ctx_events[-1].get("model") == "glm-5.2",
              "context_usage.payload")

        # probe 汇总
        probe = next((p for p in payloads(evs, "opencode_probe") if p is not None), None)
        check(probe is not None and probe.get("phase") == "login"
              and probe.get("login") is True
              and probe.get("loginSelect", {}).get("ok") is True
              and probe.get("authed") is True and probe.get("cacheReady") is True
              and probe.get("loginApiKey", {}).get("ok") is True
              and probe.get("zenAuthed") is True and probe.get("zenRefreshed") is True
              and probe.get("getModels") is True and probe.get("modelsRefreshed") is True
              and probe.get("setModel", {}).get("ok") is True
              and probe.get("setEffort", {}).get("ok") is True
              and probe.get("userMessage", {}).get("ok") is True
              and probe.get("followUp", {}).get("ok") is True
              and probe.get("partialRefreshed") is True
              and probe.get("partialGoRoute") is True and probe.get("partialZenRoute") is True
              and probe.get("bothFailCacheUnchanged") is True
              and probe.get("bothFailGoRoute") is True and probe.get("bothFailZenRoute") is True
              and probe.get("turnCompleted") is True and probe.get("idle") is True
              and probe.get("getUsage", {}).get("ok") is True
              and probe.get("closed") is True,
              "probe.phase_login_summary")
        if probe is not None:
            before = probe.get("usageBeforeLogin") or {}
            check(before.get("ok") is False and before.get("error") in ("no_credential", "not_go_model"),
                  "probe.get_usage_before_login_rejected")

        # 密钥材料绝不出现在事件流/缓存
        check("access-token-1" not in r.stdout and "refresh-token-1" not in r.stdout,
              "secrets.not_in_events")
        check("access-token-1" not in cache_raw and "refresh-token-1" not in cache_raw
              and "other-secret" not in cache_raw and "zen-api-key-1" not in cache_raw,
              "secrets.not_in_cache")
        check("zen-api-key-1" not in r.stdout, "secrets.api_key_not_in_events")

        # ---- phase 2: resume（oauth 近过期 → ensureFresh 刷新 + 稳定 session 头）----
        go_value = db_value(conn, "opencode-go")
        go_value["access"] = "old-access"
        go_value["refresh"] = "refresh-token-1"
        go_value["expires"] = int(time.time() * 1000) + 30_000
        go_value["metadata"]["keepMe"] = "yes"  # metadata 未知字段回写保留面
        db_set_value(conn, "opencode-go", go_value)

        server.llm_requests.clear()
        server.refresh_calls.clear()
        server.usage_calls.clear()
        server.config_calls.clear()

        r2 = run(["resume", sid, RESUME_TEXT, "--script", PROBE, "--dir", tmp,
                  "--endpoint", base, "--apikey", "unused", "--model", "ignored"], env)
        check(r2.returncode == 0, "resume.exit")
        evs2 = events(r2.stdout)
        types2 = [e.get("type") for e in evs2]
        check("fatal" not in types2, "resume.no_fatal")

        check(len(server.refresh_calls) >= 1, "resume.refresh_called")
        if server.refresh_calls:
            rb = server.refresh_calls[0]
            check(rb.get("grant_type") == "refresh_token"
                  and rb.get("refresh_token") == "refresh-token-1"
                  and rb.get("client_id") == "opencode-cli",
                  "resume.refresh_request_body")

        entry2 = db_value(conn, "opencode-go")
        check(entry2.get("access") == "access-refreshed"
              and entry2.get("refresh") == "refresh-token-2"
              and entry2.get("expires") > time.time() * 1000 + 30 * 60 * 1000
              and (entry2.get("metadata") or {}).get("keepMe") == "yes"
              and (entry2.get("metadata") or {}).get("email") == "user@example.com"
              and db_value(conn, "other",) == {"type": "key", "key": "other-secret",
                                               "metadata": {"note": "keep"}}
              and (db_value(conn, "opencode") or {}).get("key") == "zen-api-key-1",
              "resume.auth_refreshed_and_preserved")

        check(len(server.llm_requests) == 1, f"resume.one_request({len(server.llm_requests)})")
        if server.llm_requests:
            req2 = server.llm_requests[0]
            h2 = req2["headers"]
            check(req2["path"] == "/go/anthropic/v1/messages"
                  and req2["body"].get("model") == "glm-5.2",
                  "resume.request_route_restored")
            check(h2.get("authorization") == "Bearer access-refreshed", "resume.auth_refreshed_bearer")
            check("x-api-key" not in h2, "resume.no_x_api_key")
            check(h2.get("x-opencode-session") == expected_session_id,
                  "resume.session_header_stable")
            check(h2.get("user-agent") == "thinkingjs/1.0", "resume.user_agent")
            check(RESUME_TEXT in json.dumps(req2["body"].get("messages") or []),
                  "resume.input_present")

        usage_events2 = payloads(evs2, "opencode_usage")
        check(any(p.get("ok") is True for p in usage_events2), "resume.agent_end_usage")
        probe2 = next((p for p in payloads(evs2, "opencode_probe") if p is not None), None)
        check(probe2 is not None and probe2.get("phase") == "resume"
              and probe2.get("turnCompleted") is True and probe2.get("idle") is True
              and probe2.get("closed") is True,
              "probe.phase_resume_summary")
        check("access-refreshed" not in r2.stdout and "refresh-token-2" not in r2.stdout,
              "resume.secrets_not_in_events")

        # ---- phase 3: 401 强制 refresh 重试一次（oauth 未过期但 token 失效）----
        go_value = db_value(conn, "opencode-go")
        go_value["access"] = "stale-access"
        go_value["refresh"] = "refresh-token-2"
        go_value["expires"] = int(time.time() * 1000) + 3600_000
        db_set_value(conn, "opencode-go", go_value)
        server.llm_requests.clear()
        server.refresh_calls.clear()
        server.usage_calls.clear()
        server.config_calls.clear()

        r3 = run(["resume", sid, "OPENCODE-401-RETRY: hello.", "--script", PROBE, "--dir", tmp,
                  "--endpoint", base, "--apikey", "unused", "--model", "ignored"], env)
        check(r3.returncode == 0, "retry401.exit")
        evs3 = events(r3.stdout)
        types3 = [e.get("type") for e in evs3]
        check("fatal" not in types3, "retry401.no_fatal")
        reqs3 = list(server.llm_requests)
        check(len(reqs3) == 2, f"retry401.two_attempts({len(reqs3)})")
        if len(reqs3) == 2:
            check(reqs3[0]["status"] == 401
                  and reqs3[0]["headers"].get("authorization") == "Bearer stale-access",
                  "retry401.first_401_stale")
            check(reqs3[1]["status"] == 200
                  and reqs3[1]["headers"].get("authorization") == "Bearer access-refreshed",
                  "retry401.second_refreshed")
            check(reqs3[0]["body"] == reqs3[1]["body"], "retry401.same_body_bytes")
        check(len(server.refresh_calls) == 1, f"retry401.refresh_once({len(server.refresh_calls)})")
        if server.refresh_calls:
            rb = server.refresh_calls[0]
            check(rb.get("grant_type") == "refresh_token"
                  and rb.get("refresh_token") == "refresh-token-2",
                  "retry401.refresh_body")
        retry_events = payloads(evs3, "retry")
        check(any(p.get("reason") == "http_401_refresh" for p in retry_events),
              "retry401.retry_event")
        entry3 = db_value(conn, "opencode-go")
        check(entry3.get("access") == "access-refreshed"
              and entry3.get("refresh") == "refresh-token-2"
              and entry3.get("expires") > time.time() * 1000 + 30 * 60 * 1000
              and (db_value(conn, "opencode") or {}).get("key") == "zen-api-key-1",
              "retry401.auth_refreshed_and_preserved")
        probe3 = next((p for p in payloads(evs3, "opencode_probe") if p is not None), None)
        check(probe3 is not None and probe3.get("phase") == "resume"
              and probe3.get("turnCompleted") is True and probe3.get("idle") is True
              and probe3.get("closed") is True,
              "retry401.probe_summary")
        check("access-refreshed" not in r3.stdout and "refresh-token-2" not in r3.stdout,
              "retry401.secrets_not_in_events")

        # ---- phase 4: 401 → refresh → 仍 401：login expired 事件（单次）----
        go_value = db_value(conn, "opencode-go")
        go_value["access"] = "stale-access"
        go_value["refresh"] = "refresh-token-dead"
        go_value["expires"] = int(time.time() * 1000) + 3600_000
        db_set_value(conn, "opencode-go", go_value)
        server.llm_requests.clear()
        server.refresh_calls.clear()
        server.usage_calls.clear()
        server.config_calls.clear()

        r4 = run(["resume", sid, "OPENCODE-401-EXPIRED: hello.", "--script", PROBE, "--dir", tmp,
                  "--endpoint", base, "--apikey", "unused", "--model", "ignored"], env)
        check(r4.returncode == 0, "expired401.exit")
        evs4 = events(r4.stdout)
        types4 = [e.get("type") for e in evs4]
        check("fatal" in types4, "expired401.fatal")
        # 登录态失效不降级：即便配置了降级链，凭证问题也不得静默换模型重放。
        check("model_fallback" not in types4, "expired401.no_model_fallback")
        reqs4 = list(server.llm_requests)
        check(len(reqs4) == 2, f"expired401.two_attempts({len(reqs4)})")
        if len(reqs4) == 2:
            check(reqs4[0]["status"] == 401
                  and reqs4[0]["headers"].get("authorization") == "Bearer stale-access",
                  "expired401.first_401_stale")
            check(reqs4[1]["status"] == 401
                  and reqs4[1]["headers"].get("authorization") == "Bearer access-still-stale",
                  "expired401.second_still_401")
        check(len(server.refresh_calls) == 1, f"expired401.refresh_once({len(server.refresh_calls)})")
        if server.refresh_calls:
            check(server.refresh_calls[0].get("refresh_token") == "refresh-token-dead",
                  "expired401.refresh_body")
        expired4 = [p for p in payloads(evs4, "login") if p.get("state") == "expired"]
        check(len(expired4) == 1 and expired4[0].get("provider") == "opencode-go",
              "expired401.login_expired_once")
        retry4 = payloads(evs4, "retry")
        check(any(p.get("reason") == "http_401_refresh" for p in retry4),
              "expired401.retry_event")
        entry4 = db_value(conn, "opencode-go")
        check(entry4.get("access") == "access-still-stale"
              and entry4.get("refresh") == "refresh-token-dead-2"
              and entry4.get("expires") > time.time() * 1000 + 30 * 60 * 1000,
              "expired401.auth_refreshed_then_expired")
        probe4 = next((p for p in payloads(evs4, "opencode_probe") if p is not None), None)
        check(probe4 is not None and probe4.get("phase") == "resume"
              and probe4.get("idle") is True and probe4.get("closed") is True
              and probe4.get("turnCompleted") is False,
              "expired401.probe_summary")
        check("access-still-stale" not in r4.stdout and "refresh-token-dead-2" not in r4.stdout,
              "expired401.secrets_not_in_events")

        # ---- phase 5: 401 → 强制 refresh 失败：login expired 事件且不重试 ----
        go_value = db_value(conn, "opencode-go")
        go_value["access"] = "stale-access"
        go_value["refresh"] = "refresh-fail"
        go_value["expires"] = int(time.time() * 1000) + 3600_000
        db_set_value(conn, "opencode-go", go_value)
        server.llm_requests.clear()
        server.refresh_calls.clear()
        server.usage_calls.clear()
        server.config_calls.clear()

        r5 = run(["resume", sid, "OPENCODE-401-REFRESH-FAIL: hello.", "--script", PROBE,
                  "--dir", tmp, "--endpoint", base, "--apikey", "unused", "--model", "ignored"],
                 env)
        check(r5.returncode == 0, "refreshfail.exit")
        evs5 = events(r5.stdout)
        types5 = [e.get("type") for e in evs5]
        check("fatal" in types5, "refreshfail.fatal")
        check("model_fallback" not in types5, "refreshfail.no_model_fallback")
        reqs5 = list(server.llm_requests)
        check(len(reqs5) == 1, f"refreshfail.single_attempt({len(reqs5)})")
        check(len(server.refresh_calls) == 1,
              f"refreshfail.refresh_attempted({len(server.refresh_calls)})")
        expired5 = [p for p in payloads(evs5, "login") if p.get("state") == "expired"]
        check(len(expired5) == 1 and expired5[0].get("provider") == "opencode-go",
              "refreshfail.login_expired_once")
        entry5 = db_value(conn, "opencode-go")
        check(entry5.get("access") == "stale-access"
              and entry5.get("refresh") == "refresh-fail",
              "refreshfail.credentials_unchanged")
        probe5 = next((p for p in payloads(evs5, "opencode_probe") if p is not None), None)
        check(probe5 is not None and probe5.get("phase") == "resume"
              and probe5.get("idle") is True and probe5.get("closed") is True,
              "refreshfail.probe_summary")

    server.shutdown()
    print(f"\n{'ALL PASS' if FAIL == 0 else 'FAILED'} ({FAIL} failures)")
    sys.exit(0 if FAIL == 0 else 1)


if __name__ == "__main__":
    main()