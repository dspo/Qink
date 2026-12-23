#!/usr/bin/env python3
"""QuickIdea 测试用假 openidea-server（JSON-RPC 2.0 / Content-Length / stdio）。

环境变量：
  FAKE_PROTOCOL=3        initialize 返回错误协议号
  FAKE_MISSING=doc_save  commands 列表缺少指定命令（逗号分隔）
  FAKE_SILENT=1          不在 initialize 后主动发事件
  FAKE_DOC_EDIT_FAILURES=N  接下来 N 次 doc_edit 返回 invalidInput（不应用更改），
                         用于验证客户端失败后重发/保留待发编辑
  FAKE_DOC_EDIT_UNAVAILABLE=N  接下来 N 次 doc_edit 返回 unavailable（不应用更改）
  FAKE_DOC_SNAPSHOT_UNAVAILABLE=N  接下来 N 次 doc_snapshot 返回 unavailable

invoke 命令：
  ping / echo / fail（IdeError JSON）/ fail_plain / big / slow（可取消）/
  stream（$channel 流式）/ ask_plugin_secret（server→client 请求）/ crash；
  工作台闭环：project_trust_status / project_trust_set / open_project /
  fs_read_dir（读真实目录）/ doc_open / doc_edit / doc_save / doc_snapshot /
  doc_close / fake_external_edit（外部改动并推 docPatched）/ fake_fs_changed。
"""
import json
import os
import threading
import re
import select
import sys
import time

REQUIRED = [
    "open_project", "fs_read_dir", "doc_open", "doc_edit", "doc_save",
    "doc_snapshot", "search_start", "project_trust_status", "project_trust_set",
    "lsp_completion", "lsp_resolve_completion", "lsp_hover", "lsp_signature_help",
    "lsp_goto", "lsp_implementations", "lsp_references", "lsp_document_highlights",
    "lsp_workspace_symbols", "doc_outline", "lsp_call_hierarchy", "lsp_type_hierarchy",
    "lsp_code_actions", "lsp_apply_code_action",
    "lsp_prepare_rename", "lsp_rename", "lsp_format", "lsp_inlay_hints",
    "lsp_inline_completion", "apply_workspace_edit", "cancel_request",
    "doc_highlights", "lsp_servers", "lsp_restart", "index_status",
    "find_files", "find_symbols", "recent_files",
    "syntax_support", "syntax_node_at",
    "syntax_locals", "syntax_identifiers", "syntax_errors",
    "refactor_file_move_edits", "refactor_file_move_text_edits",
    "refactor_move_files", "refactor_undo_file_move",
    "refactor_can_undo_file_move",
    "vcs_status", "vcs_roots", "vcs_branch_info", "vcs_branches", "vcs_stage",
    "vcs_unstage", "vcs_discard", "vcs_commit", "vcs_log", "vcs_stashes",
    "vcs_checkout", "vcs_create_branch", "vcs_delete_branch", "vcs_rename_branch",
    "vcs_merge", "vcs_rebase", "vcs_stash_push", "vcs_stash_apply", "vcs_stash_drop",
    "vcs_diff_text", "vcs_line_hunks", "vcs_file_at", "vcs_diff_hunks",
    "vcs_conflict_versions", "vcs_diff_with_worktree", "vcs_diff_revisions",
    "vcs_compare_paths", "vcs_compare_scope",
    "vcs_blame", "vcs_block_history", "vcs_log_refs", "vcs_log_users",
    "vcs_open_external_log", "vcs_log_details", "vcs_log_details_batch",
    "vcs_log_index", "vcs_revision_children", "vcs_revision_files",
    "vcs_commit_files", "vcs_commits_changes", "vcs_add_to_ignore",
    "vcs_stage_patch", "vcs_undo_commit", "vcs_restore_branch", "vcs_remote",
    "vcs_clone", "vcs_init", "vcs_git_version", "vcs_detected_git",
    "vcs_config_get", "vcs_operation", "vcs_create_tag", "vcs_tags",
    "vcs_merge_with", "vcs_rebase_with", "vcs_remotes", "vcs_edit_remote",
    "vcs_worktrees", "vcs_add_worktree", "vcs_remove_worktree", "vcs_merge_base",
    "vcs_create_patch", "vcs_patch_preview", "vcs_apply_patch", "vcs_shelve",
    "vcs_shelves", "vcs_unshelve", "vcs_shelf_delete", "vcs_shelf_rename",
    "vcs_shelf_diff", "vcs_shelf_import", "vcs_shelf_patch",
    "vcs_changelists_load", "vcs_changelists_save", "vcs_write_patch",
    "vcs_stage_hunks", "vcs_stashes",
]
EXTRA = ["ping", "echo", "fail", "fail_plain", "big", "slow", "stream",
         "ask_plugin_secret", "crash", "doc_close", "fake_external_edit",
         "fake_fs_changed", "fake_bump_version",
         "fs_create_file", "fs_create_dir", "fs_rename", "fs_delete", "fs_copy",
         "fs_compare_directories", "fs_copy_merge", "fake_vcs_log_graph",
         "fake_index_state", "fake_language_server", "fake_language_server_removed",
         "fake_diagnostics", "fake_cancel_ids", "project_current", "doc_save_all",
         "doc_sync_from_disk", "fs_probe", "emit_window_event"]

DOCS = {}
NEXT_DOC_ID = 1
PROJECT_ROOT = None
VCS = {}
FAKE_INDEX = {"indexing": False, "files": 42, "symbols": 128}
FAKE_SERVERS = []
CANCEL_IDS = []
CANCELLED_REQUESTS = set()
FAKE_DOC_EDIT_FAILURES = 0
# FAKE_LSP_STATE_FILE=<path>  指向 JSON 文件，按请求时读取以切换 lsp 场景（键：goto_self、
#                          references_n、references_delay_ms）；测试进程写文件即可切换。
# FAKE_LSP_GOTO_KINDS=<path> 按到达顺序把 lsp_goto 的 kind 写入该文件（测试读回断言）。
# 场景开关经 FAKE_LSP_STATE_FILE 指向的 JSON 文件按请求时读取（fake server 是子进程，
# 父进程 qputenv 不会传播到已运行的环境，文件是唯一运行时通道）。键：
#   goto_self (bool)、references_n (int)、references_delay_ms (int)、
#   references_error (bool)
def _lsp_state():
    path = os.environ.get("FAKE_LSP_STATE_FILE") or ""
    if not path:
        return {}
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}

def _env_flag(name):
    return bool(_lsp_state().get(name))

def _env_int(name, default):
    value = _lsp_state().get(name)
    return value if isinstance(value, int) else default

GOTO_KINDS = []
FAKE_DOC_EDIT_UNAVAILABLE = 0
FAKE_DOC_SNAPSHOT_UNAVAILABLE = 0
ACTIVE_WINDOW = "main"


def reset_vcs(root):
    VCS.clear()
    FAKE_INDEX.update({"indexing": False, "files": 42, "symbols": 128})
    FAKE_SERVERS.clear()
    FAKE_SERVERS.append({
        "id": 1, "name": "clangd", "root": root,
        "languages": ["cpp"], "status": "ready", "pid": 1234,
    })
    main = os.path.join(root, "main.cpp")
    extra = os.path.join(root, "extra.cpp")
    VCS.update({
        "root": root,
        "changes": [
            {"path": main, "relPath": "main.cpp", "staged": None,
             "unstaged": "modified", "renamedFrom": None},
            {"path": extra, "relPath": "extra.cpp", "staged": "added",
             "unstaged": None, "renamedFrom": None},
        ],
        "head": "main", "headCommit": "1111111", "upstream": "origin/main",
        "ahead": 1, "behind": 0, "operation": None,
        "branches": [
            {"name": "main", "remote": False, "current": True,
             "upstream": "origin/main", "ahead": 1, "behind": 0,
             "lastCommitMs": 0.0, "commit": "1111111"},
            {"name": "feature", "remote": False, "current": False,
             "upstream": None, "ahead": 0, "behind": 0,
             "lastCommitMs": 0.0, "commit": "2222222"},
        ],
        "commits": [{
            "id": "1111111", "shortId": "1111111", "parents": [],
            "author": "dev", "email": "dev@example.com", "timeMs": 0.0,
            "summary": "initial", "message": "initial", "refs": ["HEAD -> main"],
        }],
        "stashes": [],
        "conflicts": {
            "base": "base\n", "ours": "ours\n", "theirs": "theirs\n",
            "merged": "merged\n", "sides": {"reversed": False},
        },
    })


def send(msg):
    body = json.dumps(msg, separators=(",", ":")).encode("utf-8")
    os.write(1, b"Content-Length: %d\r\n\r\n" % len(body))
    os.write(1, body)


def send_result(req_id, result):
    send({"jsonrpc": "2.0", "id": req_id, "result": result})


def send_error(req_id, code, message):
    send({"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}})


def send_ide_error(req_id, kind, message):
    send_error(req_id, -32603, json.dumps({"kind": kind, "message": message, "data": None}))


def send_event(event, window=None):
    if window is None:
        window = ACTIVE_WINDOW
    send({"jsonrpc": "2.0", "method": "event",
          "params": {"window": window, "event": event}})


def doc_info(doc):
    return {
        "id": doc["id"], "path": doc["path"], "text": doc["text"],
        "version": doc["version"], "language": doc["language"],
        "encoding": "utf-8", "lineEnding": "lf",
        "readOnly": False, "dirty": doc["dirty"], "large": False,
    }


def apply_changes(doc, changes):
    text = doc["text"]
    ordered = sorted(changes, key=lambda c: (c["from"], c["to"]), reverse=True)
    for change in ordered:
        text = text[:change["from"]] + change["insert"] + text[change["to"]:]
    doc["text"] = text


def pos_to_offset(text, line, col):
    lines = text.split("\n")
    if line >= len(lines):
        return len(text)
    offset = sum(len(lines[i]) + 1 for i in range(max(0, line)))
    return min(len(text), offset + max(0, col))


def offset_to_pos(text, offset):
    offset = max(0, min(offset, len(text)))
    line = text.count("\n", 0, offset)
    line_start = text.rfind("\n", 0, offset) + 1
    return {"line": line, "col": offset - line_start}


def word_range_at(text, pos):
    offset = pos_to_offset(text, pos.get("line", 0), pos.get("col", 0))
    start = offset
    while start > 0 and (text[start - 1].isalnum() or text[start - 1] == "_"):
        start -= 1
    end = offset
    while end < len(text) and (text[end].isalnum() or text[end] == "_"):
        end += 1
    return {"start": offset_to_pos(text, start), "end": offset_to_pos(text, end)}, text[start:end]


def apply_workspace_edit(edit):
    for entry in (edit or {}).get("files", []):
        if entry.get("kind") != "edit":
            continue
        path = entry.get("path", "")
        doc = next((d for d in DOCS.values() if d["path"] == path), None)
        if doc is None:
            continue
        text = doc["text"]
        changes = []
        for te in entry.get("edits", []):
            rng = te.get("range") or {}
            start = rng.get("start") or {}
            end = rng.get("end") or {}
            changes.append({
                "from": pos_to_offset(text, start.get("line", 0), start.get("col", 0)),
                "to": pos_to_offset(text, end.get("line", 0), end.get("col", 0)),
                "insert": te.get("new_text", ""),
            })
        if not changes:
            continue
        base = doc["version"]
        apply_changes(doc, changes)
        doc["version"] += 1
        doc["dirty"] = True
        send_event({"type": "docPatched", "doc": doc["id"], "baseVersion": base,
                    "version": doc["version"],
                    "changes": sorted(changes, key=lambda c: (c["from"], c["to"])),
                    "workspaceEdit": True})
        send_event({"type": "docDirty", "doc": doc["id"], "dirty": True})


def search_files(query, channel):
    pattern = query.get("pattern", "")
    flags = 0 if query.get("caseSensitive") else re.IGNORECASE
    try:
        matcher = re.compile(pattern if query.get("isRegex") else re.escape(pattern), flags)
    except re.error:
        matcher = re.compile(re.escape(pattern), flags)
    files = 0
    total = 0
    for base, dirs, names in os.walk(PROJECT_ROOT or ""):
        dirs[:] = [d for d in dirs if not d.startswith(".")]
        for name in sorted(names):
            if name.startswith("."):
                continue
            full = os.path.join(base, name)
            try:
                with open(full, encoding="utf-8") as handle:
                    content = handle.read()
            except (OSError, UnicodeDecodeError):
                continue
            matches = []
            for line_no, line in enumerate(content.splitlines()):
                ranges = []
                for m in matcher.finditer(line):
                    if m.start() == m.end():
                        continue
                    start = len(line[:m.start()].encode("utf-16-le")) // 2
                    end = len(line[:m.end()].encode("utf-16-le")) // 2
                    ranges.append([start, end])
                if ranges:
                    matches.append({"line": line_no, "text": line, "ranges": ranges,
                                    "textOffset": 0})
            if matches:
                files += 1
                total += sum(len(m["ranges"]) for m in matches)
                send({"jsonrpc": "2.0", "method": "channel", "params": {
                    "id": channel,
                    "data": {"type": "file", "file": {
                        "path": full, "relPath": os.path.relpath(full, PROJECT_ROOT),
                        "matches": matches}}}})
    send({"jsonrpc": "2.0", "method": "channel", "params": {
        "id": channel,
        "data": {"type": "done", "summary": {
            "files": files, "matches": total, "limitHit": False,
            "cancelled": False, "elapsedMs": 1}}}})
    return {"files": files, "matches": total}


def detect_language(path):
    ext = os.path.splitext(path)[1].lower()
    if ext in (".cpp", ".cc", ".cxx", ".h", ".hpp", ".hh", ".hxx"):
        return "cpp"
    if ext == ".go":
        return "go"
    if ext == ".rs":
        return "rust"
    if ext in (".ts", ".tsx", ".mts", ".cts"):
        return "ts"
    if ext in (".js", ".jsx", ".mjs", ".cjs"):
        return "js"
    if ext == ".py":
        return "python"
    if ext == ".qml":
        return "qml"
    if ext in (".md", ".markdown"):
        return "markdown"
    return "plaintext"


def code_mask(text):
    """位置是否位于 C/C++ 代码区（注释/字符串外）；用于让 lsp_rename 错误地跳过
    注释与字符串，从而覆盖客户端的注释/字符串补充替换路径。"""
    mask = [False] * len(text)
    state = "code"
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if state == "code":
            if ch == "/" and i + 1 < n and text[i + 1] == "/":
                state = "line"
                i += 2
                continue
            if ch == "/" and i + 1 < n and text[i + 1] == "*":
                state = "block"
                i += 2
                continue
            if ch == '"':
                state = "string"
                i += 1
                continue
            if ch == "'":
                state = "char"
                i += 1
                continue
            mask[i] = True
            i += 1
        elif state == "line":
            if ch == "\n":
                state = "code"
            i += 1
        elif state == "block":
            if ch == "*" and i + 1 < n and text[i + 1] == "/":
                state = "code"
                i += 2
                continue
            i += 1
        else:
            quote = '"' if state == "string" else "'"
            if ch == "\\":
                i += 2
                continue
            if ch == quote:
                state = "code"
            i += 1
    return mask


def refactor_apply_edits(edit):
    for entry in (edit or {}).get("files", []):
        if entry.get("kind") != "edit":
            continue
        path = entry.get("path", "")
        edits = entry.get("edits", [])
        if not edits:
            continue
        doc = next((d for d in DOCS.values() if d["path"] == path), None)
        if doc is not None:
            text = doc["text"]
            changes = []
            for te in edits:
                rng = te.get("range") or {}
                start = rng.get("start") or {}
                end = rng.get("end") or {}
                changes.append({
                    "from": pos_to_offset(text, start.get("line", 0), start.get("col", 0)),
                    "to": pos_to_offset(text, end.get("line", 0), end.get("col", 0)),
                    "insert": te.get("new_text", ""),
                })
            base = doc["version"]
            apply_changes(doc, changes)
            doc["version"] += 1
            doc["dirty"] = True
            send_event({"type": "docPatched", "doc": doc["id"], "baseVersion": base,
                        "version": doc["version"],
                        "changes": sorted(changes, key=lambda c: (c["from"], c["to"])),
                        "workspaceEdit": True})
            send_event({"type": "docDirty", "doc": doc["id"], "dirty": True})
            continue
        try:
            with open(path, encoding="utf-8") as handle:
                text = handle.read()
        except (OSError, UnicodeDecodeError):
            continue
        changes = []
        for te in edits:
            rng = te.get("range") or {}
            start = rng.get("start") or {}
            end = rng.get("end") or {}
            changes.append({
                "from": pos_to_offset(text, start.get("line", 0), start.get("col", 0)),
                "to": pos_to_offset(text, end.get("line", 0), end.get("col", 0)),
                "insert": te.get("new_text", ""),
            })
        for change in sorted(changes, key=lambda c: (c["from"], c["to"]), reverse=True):
            text = text[:change["from"]] + change["insert"] + text[change["to"]:]
        try:
            with open(path, "w", encoding="utf-8") as handle:
                handle.write(text)
        except OSError:
            pass


def handle_doc_invoke(cmd, req_id, args):
    global NEXT_DOC_ID
    global PROJECT_ROOT
    if cmd == "project_current":
        return send_result(req_id, {"root": PROJECT_ROOT or "", "name": os.path.basename(PROJECT_ROOT or ""),
                                    "isGit": bool(VCS), "trusted": True, "settings": {}}), True
    if cmd in ("doc_save_all", "doc_sync_from_disk"):
        return send_result(req_id, None), True
    if cmd == "fs_probe":
        return send_result(req_id, {"size": 0, "binary": False, "tooLarge": False}), True
    if cmd == "project_trust_status":
        return send_result(req_id, {"decided": True, "root": args.get("path"),
                                    "trusted": True}), True
    if cmd == "project_trust_set":
        return send_result(req_id, None), True
    if cmd == "search_start":
        channel = (args.get("onEvent") or {}).get("$channel")
        if channel is not None:
            search_files(args.get("query") or {}, channel)
        send_result(req_id, None)
        return None, True
    if cmd == "cancel_request":
        if "id" not in args:
            send_ide_error(req_id, "invalidInput", "cancel_request requires id")
            return None, True
        CANCEL_IDS.append(args.get("id"))
        CANCELLED_REQUESTS.add(args.get("id"))
        send_result(req_id, None)
        return None, True
    if cmd == "fake_cancel_ids":
        send_result(req_id, list(CANCEL_IDS))
        return None, True
    if cmd == "apply_workspace_edit":
        edit = args.get("edit") or {}
        for entry in edit.get("files", []):
            if entry.get("kind") != "edit":
                continue
            for te in entry.get("edits", []):
                if "new_text" not in te:
                    send_ide_error(req_id, "invalidInput",
                                   "argument edit: missing field new_text")
                    return None, True
        send_result(req_id, None)
        apply_workspace_edit(edit)
        return None, True
    if cmd == "lsp_completion":
        if args.get("doc", 0) == 999:
            send_ide_error(req_id, "outOfSync", "stale completion doc")
            return None, True
        item = {
            "label": "push_back", "labelDetail": None, "detail": "void",
            "kind": "method", "documentation": {"kind": "markdown", "value": "Push"},
            "sortText": None, "filterText": None, "preselect": False,
            "deprecated": False, "insertText": "push_back()", "isSnippet": False,
            "replaceRange": None, "replaceRangeTab": None, "additionalEdits": [],
            "commitCharacters": [], "command": None, "data": None, "server": 1,
        }
        item2 = dict(item)
        item2.update({"label": "pop_back", "insertText": "pop_back()"})
        return send_result(req_id, {"isIncomplete": False, "items": [item, item2]}), True
    if cmd == "lsp_resolve_completion":
        item = dict(args.get("item") or {})
        item["documentation"] = {"kind": "markdown", "value": "resolved docs"}
        return send_result(req_id, item), True
    if cmd == "lsp_hover":
        pos = args.get("pos") or {}
        if pos.get("line") == 999:
            send_ide_error(req_id, "timedOut", "hover timeout")
            return None, True
        return send_result(req_id, {
            "contents": {"kind": "markdown", "value": "### namespace std"},
            "range": None,
        }), True
    if cmd == "lsp_signature_help":
        return send_result(req_id, {
            "signatures": [{"label": "void f(int a, int b)", "documentation": None,
                            "parameters": [[7, 12], [14, 19]]}],
            "activeSignature": 0, "activeParameter": 1,
        }), True
    if cmd in ("lsp_goto", "lsp_implementations"):
        kind = args.get("kind") or ("implementation" if cmd == "lsp_implementations" else "?")
        GOTO_KINDS.append(kind)
        kinds_path = os.environ.get("FAKE_LSP_GOTO_KINDS") or ""
        if kinds_path:
            try:
                with open(kinds_path, "w", encoding="utf-8") as fh:
                    fh.write("\n".join(GOTO_KINDS))
            except OSError:
                pass
        pos = args.get("pos") or {}
        if _env_flag("goto_self") and kind == "definition":
            # 点在定义上：唯一定义就是请求位置（跨 2 行，供 rangeContains 跨行用例）；
            # 路径取请求文档自身的路径，客户端才能判定 self-target。
            req_doc = DOCS.get(args.get("doc"))
            self_path = req_doc["path"] if req_doc else (PROJECT_ROOT or "/tmp") + "/main.cpp"
            location = {"path": self_path,
                        "range": {"start": {"line": pos.get("line", 0), "col": 0},
                                  "end": {"line": pos.get("line", 0) + 1, "col": 3}},
                        "uri": None}
        else:
            location = {"path": (PROJECT_ROOT or "/tmp") + "/main.cpp",
                        "range": {"start": {"line": 0, "col": 0},
                                  "end": {"line": 0, "col": 5}},
                        "uri": None}
        return send_result(req_id, [location]), True
    if cmd == "lsp_references":
        req_doc = DOCS.get(args.get("doc"))
        ref_path = req_doc["path"] if req_doc else (PROJECT_ROOT or "/tmp") + "/main.cpp"
        locations = [{"path": ref_path,
                      "range": {"start": {"line": 1 + i, "col": 0},
                                "end": {"line": 1 + i, "col": 4}},
                      "uri": None} for i in range(max(0, _env_int("references_n", 1)))]
        payload = {"classified": [], "locations": locations, "incomplete": None}
        if _env_flag("references_error"):
            send_ide_error(req_id, "internalError", "references exploded")
            return None, True
        delay_ms = _env_int("references_delay_ms", 0)
        if delay_ms > 0:
            def _late():
                if req_id in CANCELLED_REQUESTS:
                    return
                send_result(req_id, payload)
            threading.Timer(delay_ms / 1000.0, _late).start()
            return None, True
        return send_result(req_id, payload), True
    if cmd == "lsp_document_highlights":
        doc = DOCS.get(args.get("doc"))
        if doc is None:
            return send_result(req_id, [{
                "range": {"start": {"line": 0, "col": 10}, "end": {"line": 0, "col": 16}},
                "kind": "text"}]), True
        text = doc["text"]
        rng, word = word_range_at(text, args.get("pos") or {})
        result = []
        if word:
            for i in range(len(text)):
                if text.startswith(word, i):
                    before_ok = i == 0 or not (text[i - 1].isalnum() or text[i - 1] == "_")
                    end = i + len(word)
                    after_ok = end >= len(text) or not (text[end].isalnum() or text[end] == "_")
                    if before_ok and after_ok:
                        result.append({
                            "range": {"start": offset_to_pos(text, i),
                                      "end": offset_to_pos(text, end)},
                            "kind": "text"})
        return send_result(req_id, result), True
    if cmd == "lsp_workspace_symbols":
        return send_result(req_id, [{
            "name": "main", "kind": "function", "container": None,
            "location": {"path": (PROJECT_ROOT or "/tmp") + "/main.cpp",
                         "range": {"start": {"line": 1, "col": 0},
                                   "end": {"line": 1, "col": 4}},
                         "uri": None}}]), True
    if cmd == "doc_outline":
        return send_result(req_id, [{
            "name": "main", "detail": "int ()", "kind": "function",
            "range": {"start": {"line": 0, "col": 0}, "end": {"line": 2, "col": 0}},
            "selectionRange": {"start": {"line": 0, "col": 0}, "end": {"line": 0, "col": 4}},
            "children": [{
                "name": "value", "detail": "int", "kind": "variable",
                "range": {"start": {"line": 1, "col": 0}, "end": {"line": 1, "col": 4}},
                "selectionRange": {"start": {"line": 1, "col": 0}, "end": {"line": 1, "col": 4}},
                "children": []}]}]), True
    if cmd in ("lsp_call_hierarchy", "lsp_type_hierarchy"):
        item = {
            "name": "caller", "kind": "function", "detail": "int caller()",
            "path": (PROJECT_ROOT or "/tmp") + "/main.cpp",
            "uri": None,
            "range": {"start": {"line": 2, "col": 0}, "end": {"line": 2, "col": 5}},
            "selectionRange": {"start": {"line": 2, "col": 0}, "end": {"line": 2, "col": 5}},
            "fromRanges": [],
        }
        if cmd == "lsp_call_hierarchy":
            return send_result(req_id, {"items": [item], "incomplete": None}), True
        return send_result(req_id, [item]), True
    if cmd == "lsp_code_actions":
        doc = DOCS.get(args.get("doc"))
        path = doc["path"] if doc else (PROJECT_ROOT or "/tmp") + "/main.cpp"
        text = doc["text"] if doc else ""
        first_line = text.split("\n", 1)[0] if text else ""
        edit = {"files": [{"kind": "edit", "path": path, "edits": [{
            "range": {"start": {"line": 0, "col": 0},
                      "end": {"line": 0, "col": min(4, len(first_line))}},
            "new_text": "fixed"}], "version": None}], "preconditions": []}
        return send_result(req_id, [{
            "title": "Fix it", "kind": "quickfix", "isPreferred": True,
            "disabledReason": None, "edit": edit, "command": None,
            "data": None, "server": 1}]), True
    if cmd == "lsp_apply_code_action":
        send_result(req_id, None)
        action = args.get("action") or {}
        if action.get("edit"):
            apply_workspace_edit(action["edit"])
        return None, True
    if cmd == "lsp_prepare_rename":
        doc = DOCS.get(args.get("doc"))
        if doc and "SYNTAX_FALLBACK" in doc.get("text", ""):
            send_ide_error(req_id, "unavailable", "no language server available")
            return None, True
        if doc and doc.get("language") == "plaintext":
            send_ide_error(req_id, "unavailable", "no running language server supports rename")
            return None, True
        text = doc["text"] if doc else "main"
        rng, word = word_range_at(text, args.get("pos") or {})
        return send_result(req_id, {"range": rng, "placeholder": word or "main"}), True
    if cmd == "lsp_rename":
        doc = DOCS.get(args.get("doc"))
        if doc is None:
            return send_result(req_id, {"edit": {"files": []}, "incomplete": None}), True
        text = doc["text"]
        _, word = word_range_at(text, args.get("pos") or {})
        mask = code_mask(text)
        edits = []
        if word:
            for i in range(len(text)):
                if mask[i] and text.startswith(word, i):
                    before_ok = i == 0 or not (text[i - 1].isalnum() or text[i - 1] == "_")
                    end = i + len(word)
                    after_ok = end >= len(text) or not (text[end].isalnum() or text[end] == "_")
                    if before_ok and after_ok:
                        edits.append({
                            "range": {"start": offset_to_pos(text, i),
                                      "end": offset_to_pos(text, end)},
                            "new_text": args.get("newName", "")})
        edit = {"files": [{"kind": "edit", "path": doc["path"], "edits": edits,
                           "version": None}], "preconditions": []}
        return send_result(req_id, {"edit": edit, "incomplete": None}), True
    if cmd == "lsp_format":
        doc = DOCS.get(args.get("doc"))
        if doc is None:
            return send_result(req_id, []), True
        text = doc["text"]
        formatted = "\n".join(line.rstrip() for line in text.split("\n"))
        if formatted == text:
            return send_result(req_id, []), True
        return send_result(req_id, [{
            "range": {"start": {"line": 0, "col": 0},
                      "end": offset_to_pos(text, len(text))},
            "new_text": formatted}]), True
    if cmd == "lsp_inlay_hints":
        return send_result(req_id, [{
            "position": {"line": 1, "col": 4}, "label": ": int",
            "kind": "type", "paddingLeft": False, "paddingRight": False,
            "tooltip": None, "parts": []}]), True
    if cmd == "lsp_inline_completion":
        return send_result(req_id, [{
            "insertText": " // inline", "range": None, "filterText": None,
            "command": None, "server": 1}]), True
    if cmd == "vcs_status":
        return send_result(req_id, VCS.get("changes", []) if VCS else []), True
    if cmd == "vcs_roots":
        if not VCS:
            return send_result(req_id, []), True
        return send_result(req_id, [{
            "root": VCS["root"], "operation": VCS.get("operation"),
            "head": VCS.get("head"), "headCommit": VCS.get("headCommit"),
        }]), True
    if cmd == "vcs_branch_info":
        return send_result(req_id, {
            "head": VCS.get("head"), "headCommit": VCS.get("headCommit"),
            "upstream": VCS.get("upstream"), "ahead": VCS.get("ahead", 0),
            "behind": VCS.get("behind", 0), "operation": VCS.get("operation"),
        }), True
    if cmd == "vcs_branches":
        return send_result(req_id, VCS.get("branches", [])), True
    if cmd == "vcs_log":
        return send_result(req_id, VCS.get("commits", [])), True
    if cmd == "vcs_stashes":
        return send_result(req_id, VCS.get("stashes", [])), True
    if cmd == "vcs_stage":
        wanted = set(args.get("paths") or [])
        for change in VCS.get("changes", []):
            if change["path"] in wanted and change.get("unstaged"):
                kind = change["unstaged"]
                if kind == "untracked":
                    kind = "added"
                change["staged"] = kind
                change["unstaged"] = None
        return send_result(req_id, None), True
    if cmd == "vcs_unstage":
        wanted = set(args.get("paths") or [])
        for change in VCS.get("changes", []):
            if change["path"] in wanted and change.get("staged"):
                change["unstaged"] = "added" if change["staged"] == "added" else change["staged"]
                change["staged"] = None
        return send_result(req_id, None), True
    if cmd == "vcs_discard":
        wanted = set(args.get("paths") or [])
        VCS["changes"] = [c for c in VCS.get("changes", []) if c["path"] not in wanted]
        return send_result(req_id, None), True
    if cmd == "vcs_commit":
        message = args.get("message", "")
        staged = [c for c in VCS.get("changes", []) if c.get("staged")]
        VCS["changes"] = [c for c in VCS.get("changes", []) if not c.get("staged")]
        commit_id = "c%06d" % (len(VCS.get("commits", [])) + 1)
        VCS.setdefault("commits", []).insert(0, {
            "id": commit_id, "shortId": commit_id, "parents": [VCS.get("headCommit", "")],
            "author": "dev", "email": "dev@example.com", "timeMs": 0.0,
            "summary": message, "message": message, "refs": ["HEAD -> " + VCS.get("head", "main")],
        })
        VCS["headCommit"] = commit_id
        if staged:
            VCS["ahead"] = VCS.get("ahead", 0) + 1
        return send_result(req_id, commit_id), True
    if cmd == "vcs_checkout":
        branch = args.get("branch", "")
        if branch:
            VCS["head"] = branch
            for b in VCS.get("branches", []):
                b["current"] = (b["name"] == branch)
        return send_result(req_id, {"kind": "done"}), True
    if cmd == "vcs_create_branch":
        name = args.get("name", "")
        if name:
            VCS.setdefault("branches", []).append({
                "name": name, "remote": False, "current": bool(args.get("checkout")),
                "upstream": None, "ahead": 0, "behind": 0, "lastCommitMs": 0.0,
                "commit": VCS.get("headCommit", ""),
            })
            if args.get("checkout"):
                VCS["head"] = name
                for b in VCS.get("branches", []):
                    b["current"] = (b["name"] == name)
        return send_result(req_id, None), True
    if cmd == "vcs_delete_branch":
        name = args.get("branch", "")
        VCS["branches"] = [b for b in VCS.get("branches", []) if b["name"] != name]
        return send_result(req_id, {"name": name, "commit": ""}), True
    if cmd == "vcs_rename_branch":
        src, dst = args.get("from", ""), args.get("to", "")
        for b in VCS.get("branches", []):
            if b["name"] == src:
                b["name"] = dst
        if VCS.get("head") == src:
            VCS["head"] = dst
        return send_result(req_id, None), True
    if cmd in ("vcs_merge", "vcs_rebase"):
        return send_result(req_id, None), True
    if cmd == "vcs_stash_push":
        stashes = VCS.setdefault("stashes", [])
        stashes.insert(0, {"index": len(stashes), "message": args.get("message") or "stash"})
        return send_result(req_id, None), True
    if cmd == "vcs_stash_apply":
        if args.get("pop"):
            idx = args.get("index", 0)
            VCS["stashes"] = [s for s in VCS.get("stashes", []) if s["index"] != idx]
        return send_result(req_id, None), True
    if cmd == "vcs_stash_drop":
        idx = args.get("index", 0)
        VCS["stashes"] = [s for s in VCS.get("stashes", []) if s["index"] != idx]
        return send_result(req_id, None), True
    if cmd == "vcs_diff_text":
        return send_result(req_id,
            "--- a/main.cpp\n+++ b/main.cpp\n@@ -1 +1 @@\n-old\n+new\n"), True
    if cmd == "vcs_line_hunks":
        return send_result(req_id, [{
            "kind": "modified", "start": 0, "lines": 1, "oldStart": 0,
            "oldLines": 1, "oldText": "old\n",
        }]), True
    if cmd == "vcs_file_at":
        rev = str(args.get("rev") or "HEAD")
        if rev.endswith("^") or rev in ("HEAD", "revA", "old"):
            return send_result(req_id, "old line\n"), True
        return send_result(req_id, "new line\n"), True
    if cmd == "vcs_diff_hunks":
        old_text = args.get("oldText", "")
        new_text = args.get("newText", "")
        if old_text == new_text:
            return send_result(req_id, []), True
        return send_result(req_id, [{
            "kind": "modified", "start": 0, "lines": 1, "oldStart": 0,
            "oldLines": 1, "oldText": old_text.split("\n", 1)[0],
        }]), True
    if cmd == "vcs_log_details":
        commits = VCS.get("commits", [])
        message = commits[0]["message"] if commits else "initial"
        return send_result(req_id, {
            "message": message, "containingBranches": [VCS.get("head", "main")],
            "signature": "N", "signer": "", "key": "", "fingerprint": "",
        }), True
    if cmd in ("vcs_commit_files", "vcs_revision_files", "vcs_commits_changes"):
        return send_result(req_id, [{
            "path": "main.cpp", "kind": "modified", "oldPath": None,
        }]), True
    if cmd == "vcs_conflict_versions":
        return send_result(req_id, VCS.get("conflicts", {
            "base": "base\n", "ours": "ours\n", "theirs": "theirs\n",
            "merged": "merged\n", "sides": {"reversed": False},
        })), True
    if cmd in ("vcs_diff_with_worktree", "vcs_diff_revisions"):
        return send_result(req_id, [{
            "path": "main.cpp", "kind": "modified", "oldPath": None,
        }]), True
    if cmd == "vcs_compare_paths":
        root = VCS.get("root") if VCS else (PROJECT_ROOT or "/tmp")
        return send_result(req_id, {
            "repositories": [{
                "root": root, "revision": args.get("revision"),
                "files": [{
                    "path": "main.cpp", "kind": "modified", "oldPath": None,
                    "added": 1, "removed": 1,
                }],
                "error": None, "missingRevision": False,
            }],
            "skippedPaths": [],
        }), True
    if cmd == "vcs_compare_scope":
        root = VCS.get("root") if VCS else (PROJECT_ROOT or "/tmp")
        return send_result(req_id, {
            "repositories": [root], "skippedPaths": [], "singleFile": False,
        }), True
    if cmd == "fs_compare_directories":
        import hashlib
        left = args.get("left", "")
        right = args.get("right", "")
        entries = {}

        def collect(root):
            found = {}
            if not os.path.isdir(root):
                return found
            for base, dirs, names in os.walk(root):
                dirs[:] = [d for d in dirs if d != ".git"]
                for name in names:
                    full = os.path.join(base, name)
                    rel = os.path.relpath(full, root).replace(os.sep, "/")
                    found[rel] = full
            return found

        left_files = collect(left)
        right_files = collect(right)
        for rel in sorted(set(left_files) | set(right_files)):
            in_left = rel in left_files
            in_right = rel in right_files
            if in_left and not in_right:
                entries[rel] = {"path": rel, "status": "leftOnly",
                                "leftKind": "file", "rightKind": None,
                                "leftLink": None, "rightLink": None}
            elif in_right and not in_left:
                entries[rel] = {"path": rel, "status": "rightOnly",
                                "leftKind": None, "rightKind": "file",
                                "leftLink": None, "rightLink": None}
            else:
                with open(left_files[rel], "rb") as lf, open(right_files[rel], "rb") as rf:
                    same = lf.read() == rf.read()
                entries[rel] = {"path": rel, "status": "equal" if same else "different",
                                "leftKind": "file", "rightKind": "file",
                                "leftLink": None, "rightLink": None}
        result = list(entries.values())
        channel = args.get("onProgress")
        if isinstance(channel, dict) and "$channel" in channel:
            send({"jsonrpc": "2.0", "method": "channel", "params": {
                "id": channel["$channel"],
                "data": {"scanned": len(result), "compared": len(result),
                         "total": len(result), "bytesRead": 0.0, "path": ""}}})
        return send_result(req_id, result), True
    if cmd == "fs_copy_merge":
        import shutil
        src = os.path.join(args.get("sourceRoot", ""), args.get("path", ""))
        dst = os.path.join(args.get("destinationRoot", ""), args.get("path", ""))
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        if os.path.isdir(src):
            if os.path.isdir(dst) and args.get("overwrite"):
                shutil.rmtree(dst)
            if not os.path.exists(dst):
                shutil.copytree(src, dst)
        else:
            if os.path.exists(dst) and not args.get("overwrite"):
                send_ide_error(req_id, "alreadyExists", "destination exists")
                return None, True
            shutil.copy2(src, dst)
        return send_result(req_id, None), True
    if cmd == "fake_vcs_log_graph":
        VCS["commits"] = [
            {"id": "c3", "shortId": "c3", "parents": ["c1", "c2"], "author": "dev",
             "email": "dev@example.com", "timeMs": 3.0, "summary": "merge feature",
             "message": "merge feature", "refs": ["HEAD -> main"]},
            {"id": "c2", "shortId": "c2", "parents": ["c0"], "author": "dev",
             "email": "dev@example.com", "timeMs": 2.0, "summary": "feature work",
             "message": "feature work", "refs": []},
            {"id": "c1", "shortId": "c1", "parents": ["c0"], "author": "dev",
             "email": "dev@example.com", "timeMs": 1.0, "summary": "main work",
             "message": "main work", "refs": []},
            {"id": "c0", "shortId": "c0", "parents": [], "author": "dev",
             "email": "dev@example.com", "timeMs": 0.0, "summary": "initial",
             "message": "initial", "refs": []},
        ]
        return send_result(req_id, None), True
    if cmd.startswith("vcs_"):
        return send_result(req_id, None), True
    if cmd == "doc_highlights":
        doc = DOCS.get(args.get("doc"))
        path = doc["path"] if doc else ""
        if path.endswith(".qml") or path.endswith(".go") or not doc:
            return send_result(req_id, {"kinds": [], "data": []}), True
        text = doc.get("text", "")
        data = []
        if len(text) >= 3:
            data.extend([0, 3, 0])
        if len(text) >= 8:
            data.extend([4, 8, 2])
        return send_result(req_id, {"kinds": ["keyword", "string", "functionCall"],
                                    "data": data}), True
    if cmd == "index_status":
        return send_result(req_id, FAKE_INDEX), True
    if cmd == "find_files":
        query = (args.get("query") or "").lower()
        limit = int(args.get("limit") or 50)
        root = PROJECT_ROOT or ""
        matches = []
        if root and os.path.isdir(root):
            for base, dirs, names in os.walk(root):
                dirs[:] = [d for d in dirs if d not in (".git", "build")]
                for name in sorted(names):
                    full = os.path.join(base, name)
                    rel = os.path.relpath(full, root).replace(os.sep, "/")
                    if query in rel.lower() or query in name.lower():
                        matches.append({"path": full, "relPath": rel, "score": 100,
                                        "indices": []})
        return send_result(req_id, matches[:limit]), True
    if cmd == "find_symbols":
        query = (args.get("query") or "").lower()
        limit = int(args.get("limit") or 50)
        root = PROJECT_ROOT or "/tmp"
        symbols = []
        if query in "main":
            symbols.append({
                "name": "main", "kind": "function", "container": None,
                "path": os.path.join(root, "main.cpp"), "relPath": "main.cpp",
                "range": {"start": {"line": 1, "col": 0}, "end": {"line": 1, "col": 4}},
                "score": 100, "indices": [],
            })
        if query in "nested":
            symbols.append({
                "name": "nested", "kind": "function", "container": None,
                "path": os.path.join(root, "src/nested.cpp"), "relPath": "src/nested.cpp",
                "range": {"start": {"line": 0, "col": 0}, "end": {"line": 0, "col": 6}},
                "score": 90, "indices": [],
            })
        return send_result(req_id, symbols[:limit]), True
    if cmd == "recent_files":
        root = PROJECT_ROOT or "/tmp"
        return send_result(req_id, [os.path.join(root, "main.cpp")]), True
    if cmd == "lsp_servers":
        return send_result(req_id, FAKE_SERVERS), True
    if cmd == "lsp_restart":
        sid = args.get("server")
        for server in FAKE_SERVERS:
            if server["id"] == sid:
                server["status"] = "ready"
                send_event({"type": "languageServer", "server": sid,
                            "name": server["name"], "status": "ready", "message": None})
        return send_result(req_id, None), True
    if cmd == "fake_index_state":
        FAKE_INDEX.update({
            "indexing": bool(args.get("indexing", True)),
            "files": int(args.get("files", 0)),
            "symbols": int(args.get("symbols", 0)),
        })
        send_event({"type": "indexState", "indexing": FAKE_INDEX["indexing"],
                    "files": FAKE_INDEX["files"], "symbols": FAKE_INDEX["symbols"]})
        return send_result(req_id, None), True
    if cmd == "fake_language_server":
        sid = int(args.get("id", 2))
        entry = next((s for s in FAKE_SERVERS if s["id"] == sid), None)
        if entry is None:
            entry = {"id": sid, "name": args.get("name", "server"),
                     "root": PROJECT_ROOT or "", "languages": [], "status": "starting",
                     "pid": None}
            FAKE_SERVERS.append(entry)
        entry["name"] = args.get("name", entry["name"])
        entry["status"] = args.get("status", entry["status"])
        if "languages" in args:
            entry["languages"] = args.get("languages", [])
        send_event({"type": "languageServer", "server": sid, "name": entry["name"],
                    "status": entry["status"], "message": args.get("message")})
        return send_result(req_id, None), True
    if cmd == "fake_language_server_removed":
        sid = int(args.get("id", 2))
        FAKE_SERVERS[:] = [s for s in FAKE_SERVERS if s["id"] != sid]
        send_event({"type": "languageServerRemoved", "server": sid})
        return send_result(req_id, None), True
    if cmd == "syntax_support":
        language = args.get("language", "")
        supported = language not in ("", "plaintext", "markdown")
        return send_result(req_id, {"tree": supported, "locals": supported}), True
    if cmd == "syntax_node_at":
        doc = DOCS.get(args.get("doc"))
        rng = args.get("range") or {}
        if doc is None or not rng:
            return send_result(req_id, None), True
        text = doc["text"]
        start = rng.get("start") or {}
        end = rng.get("end") or {}
        start_off = pos_to_offset(text, start.get("line", 0), start.get("col", 0))
        end_off = pos_to_offset(text, end.get("line", 0), end.get("col", 0))
        before = text[:start_off].rstrip()
        after = text[end_off:].lstrip()
        prev_ch = before[-1] if before else ""
        next_ch = after[0] if after else ""
        if prev_ch in "{," and next_ch in "},":
            if doc["path"].endswith(".rs"):
                node = {"kind": "identifier", "range": rng, "field": "name",
                        "named": True, "error": False, "missing": False,
                        "has_error": False}
                ancestors = [{"kind": "shorthand_field_initializer", "range": rng,
                              "field": None, "named": True, "error": False,
                              "missing": False, "has_error": False}]
            else:
                node = {"kind": "shorthand_property_identifier", "range": rng,
                        "field": "name", "named": True, "error": False,
                        "missing": False, "has_error": False}
                ancestors = []
            return send_result(req_id, {"node": node, "ancestors": ancestors}), True
        return send_result(req_id, {
            "node": {"kind": "identifier", "range": rng, "field": "name",
                     "named": True, "error": False, "missing": False,
                     "has_error": False},
            "ancestors": []}), True
    if cmd == "syntax_errors":
        return send_result(req_id, {"errors": [], "truncated": False}), True
    if cmd == "syntax_locals":
        doc = DOCS.get(args.get("doc"))
        if doc is None:
            return send_result(req_id, {"status": "noIdentifier"}), True
        text = doc["text"]
        rng, word = word_range_at(text, args.get("pos") or {})
        if not word:
            return send_result(req_id, {"status": "noIdentifier"}), True
        if word in ("main", "package", "func"):
            return send_result(req_id, {"status": "notLocal", "name": word, "range": rng,
                                        "reason": "topLevel"}), True
        refs = []
        for i in range(len(text)):
            if text.startswith(word, i):
                before_ok = i == 0 or not (text[i - 1].isalnum() or text[i - 1] == "_")
                end = i + len(word)
                after_ok = end >= len(text) or not (text[end].isalnum() or text[end] == "_")
                if before_ok and after_ok:
                    r = {"start": offset_to_pos(text, i), "end": offset_to_pos(text, end)}
                    if not (r["start"]["line"] == rng["start"]["line"]
                            and r["start"]["col"] == rng["start"]["col"]):
                        refs.append(r)
        return send_result(req_id, {"status": "local", "symbol": {
            "name": word, "kind": "var", "definition": rng,
            "scope": {"start": {"line": 0, "col": 0},
                      "end": offset_to_pos(text, len(text))},
            "references": refs, "certain": True, "conflicts": []}}), True
    if cmd == "syntax_identifiers":
        doc = DOCS.get(args.get("doc"))
        name = args.get("name", "")
        result = []
        if doc and name:
            text = doc["text"]
            for i in range(len(text)):
                if text.startswith(name, i):
                    end = i + len(name)
                    if (i == 0 or not (text[i - 1].isalnum() or text[i - 1] == "_")) and (
                            end >= len(text) or not (text[end].isalnum() or text[end] == "_")):
                        result.append({"range": {"start": offset_to_pos(text, i),
                                                 "end": offset_to_pos(text, end)},
                                       "kind": "identifier", "qualified": False})
        return send_result(req_id, result), True
    if cmd == "refactor_file_move_edits":
        return send_result(req_id, {
            "edit": {"files": [], "preconditions": []},
            "servers": ["clangd"], "errors": []}), True
    if cmd == "refactor_file_move_text_edits":
        files = []
        for move in args.get("moves") or []:
            old_path = move.get("from", "")
            new_path = move.get("to", "")
            old_name = os.path.basename(old_path.rstrip("/"))
            new_name = os.path.basename(new_path.rstrip("/"))
            if not old_name or old_name == new_name:
                continue
            for base, dirs, names in os.walk(PROJECT_ROOT or ""):
                dirs[:] = [d for d in dirs if not d.startswith(".")]
                for name in sorted(names):
                    if name.startswith("."):
                        continue
                    full = os.path.join(base, name)
                    if full == old_path:
                        continue
                    try:
                        with open(full, encoding="utf-8") as handle:
                            content = handle.read()
                    except (OSError, UnicodeDecodeError):
                        continue
                    edits = []
                    search = 0
                    while True:
                        found = content.find(old_name, search)
                        if found < 0:
                            break
                        end = found + len(old_name)
                        edits.append({
                            "range": {"start": offset_to_pos(content, found),
                                      "end": offset_to_pos(content, end)},
                            "new_text": new_name})
                        search = end
                    if edits:
                        files.append({"kind": "edit", "path": full, "edits": edits,
                                      "version": None})
        return send_result(req_id, {"files": files, "preconditions": []}), True
    if cmd == "refactor_move_files":
        refactor_apply_edits(args.get("edit") or {})
        for move in args.get("moves") or []:
            source = move.get("from", "")
            target = move.get("to", "")
            parent = os.path.dirname(target)
            if parent:
                os.makedirs(parent, exist_ok=True)
            try:
                os.rename(source, target)
            except OSError as exc:
                send_ide_error(req_id, "unavailable", str(exc))
                return None, True
            for doc in DOCS.values():
                if doc["path"] == source:
                    doc["path"] = target
        send_result(req_id, 42)
        return None, True
    if cmd == "refactor_undo_file_move":
        moves = args.get("moves") or []
        for move in moves:
            try:
                os.rename(move.get("to", ""), move.get("from", ""))
            except OSError:
                pass
        return send_result(req_id, {"moves": moves, "conflicts": []}), True
    if cmd == "refactor_can_undo_file_move":
        return send_result(req_id, True), True
    if cmd == "open_project":
        global_project = args.get("path", "")
        PROJECT_ROOT = global_project
        reset_vcs(global_project)
        info = {"trusted": True, "root": global_project,
                "name": os.path.basename(global_project.rstrip("/")),
                "isGit": True, "settings": {}}
        return send_result(req_id, info), True
    if cmd == "fs_read_dir":
        path = args.get("path", "")
        entries = []
        try:
            for name in sorted(os.listdir(path)):
                full = os.path.join(path, name)
                kind = "dir" if os.path.isdir(full) else "file"
                entries.append({
                    "name": name, "path": full, "kind": kind, "size": 0,
                    "mtimeMs": 0, "ignored": False, "excluded": False,
                    "hidden": name.startswith("."), "targetKind": None,
                })
        except OSError as exc:
            send_ide_error(req_id, "notFound", str(exc))
            return None, True
        return send_result(req_id, entries), True
    if cmd == "doc_open":
        path = args.get("path", "")
        for doc in DOCS.values():
            if doc["path"] == path:
                return send_result(req_id, doc_info(doc)), True
        try:
            with open(path, encoding="utf-8") as handle:
                text = handle.read()
        except OSError as exc:
            send_ide_error(req_id, "notFound", str(exc))
            return None, True
        language = detect_language(path)
        doc = {"id": NEXT_DOC_ID, "path": path, "text": text, "version": 0,
               "language": language, "dirty": False}
        NEXT_DOC_ID += 1
        DOCS[doc["id"]] = doc
        return send_result(req_id, doc_info(doc)), True
    if cmd == "doc_edit":
        global FAKE_DOC_EDIT_FAILURES, FAKE_DOC_EDIT_UNAVAILABLE
        if FAKE_DOC_EDIT_UNAVAILABLE > 0:
            FAKE_DOC_EDIT_UNAVAILABLE -= 1
            send_ide_error(req_id, "unavailable", "injected doc_edit unavailable")
            return None, True
        if FAKE_DOC_EDIT_FAILURES > 0:
            FAKE_DOC_EDIT_FAILURES -= 1
            send_ide_error(req_id, "invalidInput", "injected doc_edit failure")
            return None, True
        doc = DOCS.get(args.get("doc"))
        if doc is None:
            send_ide_error(req_id, "notFound", "unknown doc")
            return None, True
        if doc["version"] != args.get("baseVersion"):
            send_ide_error(req_id, "outOfSync", "stale baseVersion")
            return None, True
        apply_changes(doc, (args.get("changes") or {}).get("changes", []))
        doc["version"] += 1
        doc["dirty"] = True
        send_event({"type": "docDirty", "doc": doc["id"], "dirty": True})
        return send_result(req_id, doc["version"]), True
    if cmd == "doc_save":
        doc = DOCS.get(args.get("doc"))
        if doc is None:
            send_ide_error(req_id, "notFound", "unknown doc")
            return None, True
        with open(doc["path"], "w", encoding="utf-8") as handle:
            handle.write(doc["text"])
        doc["dirty"] = False
        send_event({"type": "docDirty", "doc": doc["id"], "dirty": False})
        return send_result(req_id, None), True
    if cmd == "doc_snapshot":
        global FAKE_DOC_SNAPSHOT_UNAVAILABLE
        if FAKE_DOC_SNAPSHOT_UNAVAILABLE > 0:
            FAKE_DOC_SNAPSHOT_UNAVAILABLE -= 1
            send_ide_error(req_id, "unavailable", "injected doc_snapshot unavailable")
            return None, True
        doc = DOCS.get(args.get("doc"))
        if doc is None:
            send_ide_error(req_id, "notFound", "unknown doc")
            return None, True
        return send_result(req_id, doc_info(doc)), True
    if cmd == "doc_close":
        DOCS.pop(args.get("doc"), None)
        return send_result(req_id, None), True
    if cmd == "fake_external_edit":
        doc = DOCS.get(args.get("doc"))
        if doc is None:
            send_ide_error(req_id, "notFound", "unknown doc")
            return None, True
        change = {"from": args.get("from", 0), "to": args.get("to", 0),
                  "insert": args.get("insert", "")}
        base = doc["version"]
        apply_changes(doc, [change])
        doc["version"] += 1
        doc["dirty"] = True
        send_event({"type": "docPatched", "doc": doc["id"], "baseVersion": base,
                    "version": doc["version"], "changes": [change],
                    "workspaceEdit": False})
        send_event({"type": "docDirty", "doc": doc["id"], "dirty": True})
        return send_result(req_id, None), True
    if cmd == "fs_create_file":
        path = args.get("path", "")
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8"):
            pass
        return send_result(req_id, None), True
    if cmd == "fs_create_dir":
        os.makedirs(args.get("path", ""), exist_ok=True)
        return send_result(req_id, None), True
    if cmd == "fs_rename":
        os.rename(args.get("from", ""), args.get("to", ""))
        return send_result(req_id, None), True
    if cmd == "fs_delete":
        target = args.get("path", "")
        if os.path.isdir(target):
            import shutil
            shutil.rmtree(target)
        elif os.path.exists(target):
            os.remove(target)
        return send_result(req_id, None), True
    if cmd == "fs_copy":
        import shutil
        src, dst = args.get("from", ""), args.get("to", "")
        if os.path.isdir(src):
            shutil.copytree(src, dst)
        else:
            shutil.copy2(src, dst)
        return send_result(req_id, None), True
    if cmd == "fake_diagnostics":
        send_event({"type": "diagnostics", "path": args.get("path", ""),
                    "source": args.get("source", "clangd"),
                    "items": args.get("items", [])})
        return send_result(req_id, None), True
    if cmd == "fake_bump_version":
        doc = DOCS.get(args.get("doc"))
        if doc is None:
            send_ide_error(req_id, "notFound", "unknown doc")
            return None, True
        change = {"from": args.get("from", 0), "to": args.get("to", 0),
                  "insert": args.get("insert", "")}
        apply_changes(doc, [change])
        doc["version"] += 1
        return send_result(req_id, doc["version"]), True
    if cmd == "fake_fs_changed":
        send_event({"type": "fsChanged", "created": [], "modified": [], "removed": []})
        return send_result(req_id, None), True
    return None, False


def main():
    global FAKE_DOC_EDIT_FAILURES, FAKE_DOC_EDIT_UNAVAILABLE, FAKE_DOC_SNAPSHOT_UNAVAILABLE
    protocol = int(os.environ.get("FAKE_PROTOCOL", "5"))
    missing = set(filter(None, os.environ.get("FAKE_MISSING", "").split(",")))
    silent = os.environ.get("FAKE_SILENT") == "1"
    FAKE_DOC_EDIT_FAILURES = int(os.environ.get("FAKE_DOC_EDIT_FAILURES", "0") or 0)
    FAKE_DOC_EDIT_UNAVAILABLE = int(os.environ.get("FAKE_DOC_EDIT_UNAVAILABLE", "0") or 0)
    FAKE_DOC_SNAPSHOT_UNAVAILABLE = int(
        os.environ.get("FAKE_DOC_SNAPSHOT_UNAVAILABLE", "0") or 0)
    commands = [c for c in (REQUIRED + EXTRA) if c not in missing]
    slow_until = {}
    cancelled = CANCELLED_REQUESTS
    plugin_wait = {}
    buf = bytearray()
    os.write(2, b"fake-server ready\n")

    def handle(msg):
        global ACTIVE_WINDOW
        method = msg.get("method")
        req_id = msg.get("id")
        params = msg.get("params") or {}

        if method is None:
            if req_id in plugin_wait:
                orig = plugin_wait.pop(req_id)
                send({"jsonrpc": "2.0", "id": orig,
                      "result": {"secret": msg.get("result")}})
            return

        if method == "initialize":
            info = {"version": "0.9.9-fake", "protocol": protocol,
                    "os": "fake", "arch": "fake", "home": "/tmp"}
            send({"jsonrpc": "2.0", "id": req_id, "result": info})
            if protocol == 5 and not silent:
                send_event({"type": "indexState", "indexing": True,
                            "files": 1, "symbols": 2})
        elif method == "commands":
            send({"jsonrpc": "2.0", "id": req_id, "result": commands})
        elif method == "$/cancelRequest":
            # 真实 sidecar 的 stdio 通知处理器为空：取消只能走 cancel_request 命令。
            pass
        elif method == "invoke":
            cmd = params.get("cmd")
            args = params.get("args") or {}
            window = params.get("window", "main")
            ACTIVE_WINDOW = window
            if cmd == "emit_window_event":
                send_event({"type": args.get("type", "probe"),
                            "value": args.get("value")}, window)
                send_result(req_id, {"window": window})
                return
            _ignored, handled = handle_doc_invoke(cmd, req_id, args)
            if handled:
                return
            if cmd == "ping":
                send({"jsonrpc": "2.0", "id": req_id, "result": "pong"})
            elif cmd == "echo":
                send({"jsonrpc": "2.0", "id": req_id, "result": args})
            elif cmd == "fail":
                send_ide_error(req_id, "invalidInput", "boom")
            elif cmd == "fail_plain":
                send_error(req_id, -32602, "bad params")
            elif cmd == "big":
                send({"jsonrpc": "2.0", "id": req_id,
                      "result": {"blob": "x" * 1_000_000}})
            elif cmd == "slow":
                request_id = args.get("request", req_id)
                slow_until[req_id] = (time.time() + 0.4, request_id)
            elif cmd == "stream":
                channel = (args.get("onEvent") or {}).get("$channel")
                if channel is None:
                    send_error(req_id, -32602, "missing channel")
                else:
                    for i in range(3):
                        send({"jsonrpc": "2.0", "method": "channel", "params": {
                            "id": channel, "data": {"n": i}}})
                    send_result(req_id, {"streamed": 3})
            elif cmd == "ask_plugin_secret":
                server_id = "srv-1"
                plugin_wait[server_id] = req_id
                send({"jsonrpc": "2.0", "id": server_id, "method": "plugin_secret",
                      "params": {"plugin": "demo", "name": "token"}})
            elif cmd == "crash":
                os._exit(1)
            else:
                send_error(req_id, -32601,
                           "command %s is not available remotely" % cmd)
        else:
            send_error(req_id, -32601, "unknown method %s" % method)

    def extract_messages():
        while True:
            idx = buf.find(b"\r\n\r\n")
            if idx < 0:
                return
            header = bytes(buf[:idx]).decode("utf-8", "replace")
            length = None
            for line in header.split("\n"):
                name, _, value = line.partition(":")
                if name.strip().lower() == "content-length":
                    length = int(value.strip())
            if length is None:
                del buf[:idx + 4]
                continue
            total = idx + 4 + length
            if len(buf) < total:
                return
            body = bytes(buf[idx + 4:total])
            del buf[:total]
            try:
                yield json.loads(body)
            except Exception:
                continue

    fd = sys.stdin.fileno()
    while True:
        now = time.time()
        for req_id, item in list(slow_until.items()):
            due, request_id = item
            if now >= due:
                slow_until.pop(req_id)
                if request_id in cancelled:
                    cancelled.discard(request_id)
                    send_ide_error(req_id, "cancelled", "request cancelled")
                else:
                    send_result(req_id, {"slow": True})

        timeout = 0.05
        if slow_until:
            timeout = max(0.005, min(timeout,
                                     min(item[0] for item in slow_until.values()) - now))
        readable, _, _ = select.select([fd], [], [], timeout)
        if readable:
            chunk = os.read(fd, 65536)
            if not chunk:
                return 0
            buf.extend(chunk)
            for msg in extract_messages():
                handle(msg)


if __name__ == "__main__":
    sys.exit(main())
