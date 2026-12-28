#!/usr/bin/env python3
"""QML/JS 卫生守卫（AGENTS.instructions.md §3.4）。

在字节/行级对比「基线 → 新版本」上阻止新增不合规债务：
1. Steer/ 下禁止新增独立 .js 模块（白名单已清空，零存量）；
2. Steer/ 下改动 QML/JS 不得新增 `property var`（`required property var modelData` 除外）；
3. 不得新增 `var` 变量声明（用 `const` / `let`）——**函数体内**的变量声明；
   QML 信号声明的形参类型标注 `signal f(var x)` 不在此列（见下「信号形参」注）；
4. 不得新增超过约 10 行的 QML/JS 函数（业务逻辑迁 C++）。

信号形参的 `var`（2026-12 裁定）：`signal f(string a, var payload)` 里的 `var` 是 QML
信号载荷的类型标注，与函数体内 `var x = ...` 变量声明不同类，不计入规则 3。理由：
QML 自定义信号的非原生类型形参（`QVariantList` / `QVariant` / `QStringList`）在订阅方
会被 qmllint 报 `signal-handler-parameters`（该类型在 QML 侧不可解析），`var` 是契约
载荷形参唯一可解析的写法；全仓存量 7 处先例（SuggestWidget.accepted(var entry)、
RowActions.action(string, var payload)、Composer.compose(var quotes) 等）。判定精确到
「该行（去注释后）是 signal 声明」——不是「含 signal 字样」：函数体内任何 `var` 声明
照常拦截，含 signal 字样的非声明行亦不放水。

用法：
  python3 script/check-qml-js-hygiene.py [--staged | --base REF]
默认基线：LINT_CPP_BASE 或 main（不存在时 HEAD），比较基线到工作区。
"""
from __future__ import annotations

import argparse
import collections
import os
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent

# 第三方 vendor 独立 JS 白名单：已清空（最后一个 katex-qml.js 由 QuickTeX
# 的 C++ 实现取代，见 src/backend/quicktex）；新增 .js 一律拒绝。
ALLOWED_STEER_JS: set[str] = set()

PROP_VAR_RE = re.compile(r"\bproperty\s+var\b")
PROP_VAR_DECL_RE = re.compile(r"\bproperty\s+var\s+([A-Za-z_$][\w$]*)")
ALLOWED_PROP_VAR_RE = re.compile(r"^\s*required\s+property\s+var\s+modelData\b")
EXEMPT_MARKER_RE = re.compile(r"\b(?:BND-1|qml-var-exempt)\b")
VAR_DECL_RE = re.compile(r"(?<![\w$.])var\s+[A-Za-z_$]")
# 信号声明行（去注释后）：`signal name(`——仅此形态的形参 var 不计入规则 3。
SIGNAL_DECL_RE = re.compile(r"^\s*signal\s+[A-Za-z_$][\w$]*\s*\(")
# 函数定义：具名 `function name(...) {`、匿名 `function (...) {`、箭头 `(...) => {` /
# `x => {`。匿名回调与具名函数同一长度门槛，避免手势/状态机逻辑藏进匿名函数绕过守卫。
FUNC_RE = re.compile(
    r"\bfunction\s*(?:[A-Za-z_$][\w$]*\s*)?\([^)]*\)\s*\{"
    r"|\([^)]*\)\s*=>\s*\{"
    r"|(?<![\w$])(?:[A-Za-z_$][\w$]*)\s*=>\s*\{"
)
LONG_FUNC_MIN_LINES = 11


def run_git(*args: str) -> str:
    proc = subprocess.run(
        ["git", "-C", str(ROOT), *args],
        check=False,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    )
    return proc.stdout if proc.returncode == 0 else ""


def git_show(rev: str, rel: str) -> str:
    proc = subprocess.run(
        ["git", "-C", str(ROOT), "show", f"{rev}:{rel}"],
        check=False,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    )
    return proc.stdout if proc.returncode == 0 else ""


def split_lines(text: str) -> list[str]:
    return text.splitlines()


def strip_js_comments_strings(text: str) -> str:
    """剥离 // /* */ 注释与字符串/模板字符串内容，保留换行与花括号结构。"""
    out: list[str] = []
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < n else ""
        if ch == "/" and nxt == "/":
            while i < n and text[i] != "\n":
                out.append(" ")
                i += 1
            continue
        if ch == "/" and nxt == "*":
            out.append("  ")
            i += 2
            while i < n and not (text[i] == "*" and i + 1 < n and text[i + 1] == "/"):
                out.append("\n" if text[i] == "\n" else " ")
                i += 1
            if i < n:
                out.append("  ")
                i += 2
            continue
        if ch in ('"', "'", "`"):
            quote = ch
            out.append(" ")
            i += 1
            while i < n:
                c = text[i]
                if c == "\\" and i + 1 < n:
                    out.append("  ")
                    i += 2
                    continue
                if c == quote:
                    out.append(" ")
                    i += 1
                    break
                out.append("\n" if c == "\n" else " ")
                i += 1
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def long_functions(text: str) -> list[tuple[int, int]]:
    stripped = strip_js_comments_strings(text)
    result: list[tuple[int, int]] = []
    for match in FUNC_RE.finditer(stripped):
        open_idx = match.end() - 1
        depth = 0
        end_idx = -1
        for idx in range(open_idx, len(stripped)):
            if stripped[idx] == "{":
                depth += 1
            elif stripped[idx] == "}":
                depth -= 1
                if depth == 0:
                    end_idx = idx
                    break
        if end_idx < 0:
            continue
        start_line = stripped.count("\n", 0, open_idx) + 1
        end_line = stripped.count("\n", 0, end_idx) + 1
        if end_line - start_line + 1 >= LONG_FUNC_MIN_LINES:
            result.append((start_line, end_line))
    return result


def line_counter(text: str, predicate) -> collections.Counter[str]:
    counter: collections.Counter[str] = collections.Counter()
    stripped = strip_js_comments_strings(text)
    for raw_line, code_line in zip(split_lines(text), split_lines(stripped)):
        if predicate(raw_line, code_line):
            counter[raw_line.strip()] += 1
    return counter


def property_var_names(text: str) -> collections.Counter[str]:
    """统计非豁免 property var 声明名：按声明名比较，改绑定表达式不算新增。

    modelData 或带 BND-1/qml-var-exempt 注记的边界例外豁免。
    """
    counter: collections.Counter[str] = collections.Counter()
    raw_lines = split_lines(text)
    stripped_lines = split_lines(strip_js_comments_strings(text))
    for idx, (raw, code) in enumerate(zip(raw_lines, stripped_lines)):
        if not PROP_VAR_RE.search(code):
            continue
        if ALLOWED_PROP_VAR_RE.match(raw):
            continue
        window = "\n".join(raw_lines[max(0, idx - 2) : idx + 1])
        if EXEMPT_MARKER_RE.search(window):
            continue
        match = PROP_VAR_DECL_RE.search(code)
        name = match.group(1) if match else raw.strip()
        counter[name] += 1
    return counter


def added_lines(old: collections.Counter[str], new: collections.Counter[str]) -> list[str]:
    diff = new - old
    out: list[str] = []
    for line, count in diff.items():
        out.extend([line] * count)
    return sorted(out)


def changed_files(mode: str, base: str) -> list[str]:
    if mode == "staged":
        return run_git("diff", "--cached", "--name-only", "--diff-filter=ACMR").splitlines()
    names: set[str] = set()
    names.update(run_git("diff", "--name-only", "--diff-filter=ACMR", f"{base}...HEAD").splitlines())
    names.update(run_git("diff", "--name-only", "--diff-filter=ACMR", "HEAD").splitlines())
    for rel in run_git("ls-files", "--others", "--exclude-standard").splitlines():
        names.add(rel)
    return sorted(names)


_rename_maps: dict[tuple[str, str], dict[str, str]] = {}


def rename_source(mode: str, base: str, rel: str) -> str | None:
    """重命名来源路径：git mv 的文件在基线以旧路径存在，旧内容须从旧路径取，
    否则整文件既有内容会被当成「新增」（property var / 长函数全部误报）。
    rename 检测须看整棵 diff（pathspec 限新路径时旧路径不在 diff 里，检测不到），
    按 (mode, base) 取一次全量 name-status 建映射缓存。"""
    key = (mode, base)
    if key not in _rename_maps:
        scope = ["--cached"] if mode == "staged" else [base]
        mapping: dict[str, str] = {}
        for line in run_git("diff", "--name-status", "-M", *scope).splitlines():
            parts = line.split("\t")
            if len(parts) == 3 and parts[0].startswith("R"):
                mapping[parts[2]] = parts[1]
        _rename_maps[key] = mapping
    return _rename_maps[key].get(rel)


def old_content(mode: str, base: str, rel: str) -> str:
    rev = "HEAD" if mode == "staged" else base
    content = git_show(rev, rel)
    if content == "":
        source = rename_source(mode, base, rel)
        if source is not None:
            content = git_show(rev, source)
    return content


def new_content(mode: str, rel: str) -> str | None:
    if mode == "staged":
        return git_show(":", rel)
    path = ROOT / rel
    if not path.is_file():
        return None
    return path.read_text(encoding="utf-8", errors="ignore")


def main() -> int:
    parser = argparse.ArgumentParser()
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--staged", action="store_true")
    group.add_argument("--base", default="")
    args = parser.parse_args()

    mode = "staged" if args.staged else "base"
    base = args.base or ""
    if mode == "base" and base == "":
        base = os.environ.get("LINT_CPP_BASE", "main")
        if not run_git("rev-parse", "--verify", "--quiet", f"{base}^{{commit}}"):
            base = "HEAD"

    violations: list[str] = []

    # 1) 存量白名单外的 Steer/**/*.js 一律拒绝（工作区/待提交文件）。
    for path in sorted((ROOT / "Steer").rglob("*.js")):
        rel = path.relative_to(ROOT).as_posix()
        if rel not in ALLOWED_STEER_JS:
            violations.append(f"{rel}: 禁止新增独立 .js 模块（迁移目标见 AGENTS.instructions.md）")

    changed = changed_files(mode, base)
    for rel in changed:
        if not rel.startswith("Steer/"):
            continue
        if not (rel.endswith(".qml") or rel.endswith(".js")):
            continue
        new = new_content(mode, rel)
        if new is None:
            continue
        old = old_content(mode, base, rel)

        # 2) 不得新增 property var（仅允许 required property var modelData）
        if rel.endswith(".qml"):
            old_props = property_var_names(old)
            new_props = property_var_names(new)
            for name in added_lines(old_props, new_props):
                violations.append(
                    f"{rel}: 新增 property var {name}（须显式类型；例外仅 modelData 或 BND-1/qml-var-exempt 注记）"
                )

        # 3) 不得新增 var 声明（const 优先 / let 次之）
        # 规则 3 只看函数体 var 声明：信号声明行（SIGNAL_DECL_RE，按去注释后的 code 判）
        # 的形参类型标注不计。
        def is_body_var_decl(raw: str, code: str) -> bool:
            if SIGNAL_DECL_RE.match(code):
                return False
            return bool(VAR_DECL_RE.search(code)) and not bool(PROP_VAR_RE.search(code))

        old_vars = line_counter(old, is_body_var_decl)
        new_vars = line_counter(new, is_body_var_decl)
        for line in added_lines(old_vars, new_vars):
            violations.append(f"{rel}: 新增 var 声明（请用 const/let）: {line}")

        # 4) 不得新增超过约 10 行的 QML/JS 函数（业务逻辑迁 C++）
        old_long = long_functions(old)
        new_long = long_functions(new)
        if len(new_long) > len(old_long):
            extra = new_long[len(old_long) :]
            spans = ", ".join(f"{start}-{end}" for start, end in extra)
            violations.append(
                f"{rel}: 新增超过 {LONG_FUNC_MIN_LINES - 1} 行的内嵌 JS 函数（行 {spans}，须迁 C++）"
            )

    if violations:
        print("QML/JS 卫生守卫失败：", file=sys.stderr)
        for violation in violations:
            print(f"  {violation}", file=sys.stderr)
        return 1
    print("QML/JS 卫生守卫通过：无新增独立 JS、property var、var 或超长内嵌 JS 函数")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
