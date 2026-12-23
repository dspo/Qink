#!/usr/bin/env python3
"""旧 Markdown 桥退役守卫（issues-1223 #4）。

QuickIdea 的 hover / 签名弹层与 Markdown 预览已改走 StreamDown `StreamRichText`
（AST→RichText，原始 HTML 由 core 渲染器转义为字面文本），`MarkdownCompat`
单例与 Qt `Text.MarkdownText` 导入路径随之删除。本守卫阻止旧路径回流：

扫描面：`Steer/`、`libs/`、`script/`、`src/`（源码 + 台架 QML；`src/backend/**` 是
C++ QML 单例 QML_ELEMENT 的正宅）与根 `CMakeLists.txt`（旧 markdown_compat_test 目标
当初的登记处）下的
  .qml .cpp .h .hpp .js .ts .py .sh .cmake .txt .json .qrc
命中即失败（任一出现）：
  - `MarkdownCompat`        旧 QML 单例
  - `escapeHtmlTags`        其唯一方法
  - `Text.MarkdownText` / `TextEdit.MarkdownText`   Qt Markdown 导入 textFormat

豁免口径：
  - 注释：先剥注释再匹配——C 族（qml/cpp/h/js/ts）剥 `//` 与 `/* */`（识别
    "…" / '…' / `…` 字符串，字符串内的 `//` 不算注释），sh/py/cmake/txt 剥 `#`。
    历史说明写在注释里即可保留；活代码零容忍。字符串字面量算活代码
    （动态 textFormat 查表也会被拦）。
  - `*.md`（文档与 README 的历史说明不扫）、`docs/`（不在扫描根内）、构建产物
    与依赖目录（build/ node_modules/ third_party/）。
  - 本脚本自身（模式串必然含被禁 token）。
  - 已知局限：正则字面量内的 `//` 会被当作注释起点而截断该行余下内容（仅可能
    造成漏报，不会误报）。

用法：
  python3 script/check-markdown-bridge-retired.py
退出码：0 无命中；1 有命中（逐条打印 file:line）。
"""
from __future__ import annotations

import os
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
SCAN_ROOTS = ("Steer", "libs", "script", "src")
ROOT_FILES = ("CMakeLists.txt",)
SCAN_SUFFIXES = {
    ".qml", ".cpp", ".h", ".hpp", ".js", ".ts", ".py", ".sh", ".cmake", ".txt", ".json", ".qrc",
}
SKIP_DIR_NAMES = {"build", "node_modules", "third_party", "vendor", "_deps"}
SELF = pathlib.Path(__file__).resolve()
C_FAMILY = {".qml", ".cpp", ".h", ".hpp", ".js", ".ts"}
HASH_COMMENT = {".py", ".sh", ".cmake", ".txt"}

PATTERN = re.compile(r"\b(?:MarkdownCompat|escapeHtmlTags|(?:Text|TextEdit)\.MarkdownText)\b")


def strip_c_family(line: str, in_block: bool) -> tuple[str, bool]:
    """Remove // and /* */ comments from one C-family line; return (code, in_block)."""
    out: list[str] = []
    i = 0
    n = len(line)
    quote: str | None = None
    while i < n:
        ch = line[i]
        if in_block:
            if ch == "*" and i + 1 < n and line[i + 1] == "/":
                in_block = False
                i += 2
            else:
                i += 1
            continue
        if quote is not None:
            out.append(ch)
            if ch == "\\" and i + 1 < n:
                out.append(line[i + 1])
                i += 2
                continue
            if ch == quote:
                quote = None
            i += 1
            continue
        if ch in ("\"", "'", "`"):
            quote = ch
            out.append(ch)
            i += 1
            continue
        if ch == "/" and i + 1 < n and line[i + 1] == "/":
            break
        if ch == "/" and i + 1 < n and line[i + 1] == "*":
            in_block = True
            i += 2
            continue
        out.append(ch)
        i += 1
    return "".join(out), in_block


def strip_hash(line: str) -> str:
    at = line.find("#")
    return line if at < 0 else line[:at]


def iter_files() -> list[pathlib.Path]:
    files: list[pathlib.Path] = [ROOT / name for name in ROOT_FILES if (ROOT / name).is_file()]
    for scan_root in SCAN_ROOTS:
        base = ROOT / scan_root
        if not base.is_dir():
            continue
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIR_NAMES)
            for filename in sorted(filenames):
                path = pathlib.Path(dirpath) / filename
                if path.suffix not in SCAN_SUFFIXES:
                    continue
                if path.resolve() == SELF:
                    continue
                files.append(path)
    return files


def main() -> int:
    hits: list[str] = []
    for path in iter_files():
        try:
            text = path.read_text(encoding="utf-8")
        except (UnicodeDecodeError, OSError):
            continue
        suffix = path.suffix.lower()
        in_block = False
        for number, raw in enumerate(text.splitlines(), start=1):
            if suffix in C_FAMILY:
                code, in_block = strip_c_family(raw, in_block)
            elif suffix in HASH_COMMENT:
                code = strip_hash(raw)
            else:
                code = raw
            for match in PATTERN.finditer(code):
                hits.append(f"{path.relative_to(ROOT)}:{number}: {match.group(0)}  |  {raw.strip()}")
    if hits:
        print("markdown-bridge-retired: 旧 Markdown 桥路径回流（改走 StreamDown StreamRichText）：", file=sys.stderr)
        for hit in hits:
            print(f"  {hit}", file=sys.stderr)
        print(f"markdown-bridge-retired: {len(hits)} 处命中", file=sys.stderr)
        return 1
    print("markdown-bridge-retired: OK（Steer/ libs/ script/ src/ 与根 CMakeLists 活代码无 MarkdownCompat / escapeHtmlTags / Text(.Edit).MarkdownText）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
