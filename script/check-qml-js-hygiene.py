#!/usr/bin/env python3
"""QML/JS 卫生守卫（docs/cpp-qml-engineering-spec.md §3.4）。

在字节/行级对比「基线 → 新版本」上阻止新增不合规债务：
1. Steer/ 下禁止新增独立 .js 模块（仅允许 qml-migration-plan 尚待迁移的存量白名单）；
2. Steer/ 下改动 QML/JS 不得新增 `property var`（`required property var modelData` 除外）；
3. 不得新增 `var` 变量声明（用 `const` / `let`）；
4. 不得新增超过约 10 行的 QML/JS 函数（业务逻辑迁 C++）。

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

# qml-migration-plan.md 尚待迁移的独立 JS 存量白名单；新增 .js 一律拒绝。
ALLOWED_STEER_JS = {
    "Steer/GlyphTable.js",
    "Steer/thinking/MockAgent.js",
    "Steer/thinking/TranscriptStore.js",
    "Steer/thinking/math/mathml-parse.js",
    "Steer/thinking/math/vendor/fontMetrics.js",
    "Steer/thinking/math/vendor/katex-qml.js",
    "Steer/thinking/math/vendor/metrics-lookup.js",
    "Steer/thinking/mermaid/mermaid-layout.js",
    "Steer/thinking/mermaid/mermaid-parse.js",
}

PROP_VAR_RE = re.compile(r"\bproperty\s+var\b")
PROP_VAR_DECL_RE = re.compile(r"\bproperty\s+var\s+([A-Za-z_$][\w$]*)")
ALLOWED_PROP_VAR_RE = re.compile(r"^\s*required\s+property\s+var\s+modelData\b")
EXEMPT_MARKER_RE = re.compile(r"\b(?:BND-1|qml-var-exempt)\b")
VAR_DECL_RE = re.compile(r"(?<![\w$.])var\s+[A-Za-z_$]")
FUNC_RE = re.compile(r"\bfunction\s+[A-Za-z_$][\w$]*\s*\([^)]*\)\s*\{")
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


def old_content(mode: str, base: str, rel: str) -> str:
    if mode == "staged":
        return git_show("HEAD", rel)
    return git_show(base, rel)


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
            violations.append(f"{rel}: 禁止新增独立 .js 模块（迁移目标见 docs/qml-migration-plan.md）")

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
        old_vars = line_counter(
            old, lambda raw, code: bool(VAR_DECL_RE.search(code)) and not bool(PROP_VAR_RE.search(code))
        )
        new_vars = line_counter(
            new, lambda raw, code: bool(VAR_DECL_RE.search(code)) and not bool(PROP_VAR_RE.search(code))
        )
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
