#!/usr/bin/env python3
"""Steer QML 主模块登记守卫。

规则：`Steer/**/*.qml` 中任一 QML 文件（类型名 = 文件名去 .qml），只要被**其他**
Steer QML 文件引用，其源文件就必须登记在主模块 `qt_add_qml_module(Steer …)`
的 QML_FILES 里。"引用"有两种形态，任一命中即算：
  1. 活代码引用：去注释后，类型名作为独立标识符出现——涵盖 `TypeName {` 实例化、
     `property TypeName` 类型标注、同目录 / 相对目录 import 下的任何引用；
  2. 动态装载引用：字符串字面量里形如 `Xxx.qml` 的文件名（`MathNode.sourceFor`
     按标签返回 "MathFence.qml" / "MathFrac.qml" … 再 Qt.createComponent 装载），
     这类引用不在活代码里，但同样要求源文件登记进 qrc 模块。
显示文本 / 日志字符串不构成引用（几乎不会以 `Xxx.qml` 结尾，误报面可忽略）。
只被台架 / 截图目标消费、无人引用的入口件（*Shots、*Bench、*GrabTest 等）天然
不受约束，不设 allowlist。
同时校验 QML_FILES 里的每个路径都真实存在（防手改笔误）。

为什么需要：`run-qml-tests.sh` 把 Steer/ 整目录拷进 testmod、qmllint 按目录解析
类型，二者都抓不到 CMake 漏登记；漏登记只在真机 qrc 模块里表现为
`Type X unavailable`（MR-D 曾误删 StreamHostCode 的主模块登记）。

实现：解析 CMakeLists.txt 文本（登记的事实源，不依赖构建产物 / qmldir 新旧）。
豁免：注释；字符串字面量内容（显示文本 / 日志不构成引用）；文件对自身的引用。

用法：
  python3 script/check-steer-qml-registered.py
退出码：0 无问题；1 有漏登记 / 路径不存在（逐条打印 引用方 file:line → 未登记文件）。
"""
from __future__ import annotations

import os
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
CMAKE = ROOT / "CMakeLists.txt"
STEER_DIR = ROOT / "Steer"
MAIN_MODULE_RE = re.compile(r"^qt_add_qml_module\(\s*Steer\s*$", re.M)
QML_PATH_RE = re.compile(r"^\s*(Steer/[\w/+.-]+\.qml)\s*$", re.M)
# 字符串字面量里的 "Xxx.qml"：按文件名动态装载（Qt.createComponent）的引用
QML_FILE_LIT_RE = re.compile(r"([A-Za-z_][A-Za-z0-9_-]*)\.qml\b")
IDENT_RE = re.compile(r"\b[A-Z][A-Za-z0-9_]*\b")


def main_module_block(text: str) -> str:
    match = MAIN_MODULE_RE.search(text)
    if match is None:
        raise SystemExit("steer-qml-registered: 找不到主模块 qt_add_qml_module(Steer …)")
    i = match.end()
    depth = 1
    j = i
    while j < len(text) and depth > 0:
        ch = text[j]
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        j += 1
    if depth != 0:
        raise SystemExit("steer-qml-registered: 主模块 qt_add_qml_module(Steer …) 括号不闭合")
    return text[i:j]


def strip_code(line: str, in_block: bool, literal: list[str]) -> tuple[str, bool, list[str]]:
    """Blank comments and string-literal contents from one QML line.

    Returns (code, in_block, dynamic_refs). `literal` carries the unterminated
    string buffer across lines; `dynamic_refs` holds type names taken from
    `Xxx.qml` literals completed on this line (dynamic loads).
    """
    out: list[str] = []
    dynamic_refs: list[str] = []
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
            if ch == "\\" and i + 1 < n:
                literal.append(line[i : i + 2])
                i += 2
                continue
            if ch == quote:
                quote = None
                dynamic_refs.extend(QML_FILE_LIT_RE.findall("".join(literal)))
                literal = []
            else:
                literal.append(ch)
            i += 1
            continue
        if ch in ("\"", "'", "`"):
            quote = ch
            literal = []  # 每个字符串字面量独立缓冲（不跨字符串累积）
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
    return "".join(out), in_block, dynamic_refs


def iter_qml_files() -> list[pathlib.Path]:
    files: list[pathlib.Path] = []
    for dirpath, dirnames, filenames in os.walk(STEER_DIR):
        dirnames[:] = sorted(d for d in dirnames if d not in {"build", "node_modules"})
        files.extend(pathlib.Path(dirpath) / name for name in sorted(filenames) if name.endswith(".qml"))
    return files


def main() -> int:
    block = main_module_block(CMAKE.read_text(encoding="utf-8"))
    registered = {pathlib.PurePath(p).as_posix() for p in QML_PATH_RE.findall(block)}

    problems: list[str] = []
    for path in sorted(registered):
        if not (ROOT / path).is_file():
            problems.append(f"QML_FILES 登记了不存在的文件：{path}")

    qml_files = iter_qml_files()
    by_stem: dict[str, pathlib.Path] = {}
    for path in qml_files:
        if path.stem in by_stem:
            problems.append(
                f"类型名重复：{by_stem[path.stem].relative_to(ROOT).as_posix()} 与 "
                f"{path.relative_to(ROOT).as_posix()}（引用方无法判定指向哪一个）"
            )
        by_stem[path.stem] = path

    # 先收集全部未登记文件，再反向找引用方（报告定位到首个引用处）
    unregistered = {
        path.stem: path.relative_to(ROOT).as_posix()
        for path in qml_files
        if path.relative_to(ROOT).as_posix() not in registered
    }
    if not unregistered:
        print(f"steer-qml-registered: OK（主模块 QML_FILES {len(registered)} 项全部存在，Steer/ 下无未登记文件）")
        for problem in problems:
            print(f"  {problem}", file=sys.stderr)
        return 1 if problems else 0

    references: dict[str, list[str]] = {stem: [] for stem in unregistered}
    for path in qml_files:
        try:
            lines = path.read_text(encoding="utf-8").splitlines()
        except (UnicodeDecodeError, OSError):
            continue
        in_block = False
        literal: list[str] = []
        for number, raw in enumerate(lines, start=1):
            code, in_block, dynamic_refs = strip_code(raw, in_block, literal)
            for stem in IDENT_RE.findall(code) + dynamic_refs:
                if stem in unregistered and stem != path.stem:
                    references[stem].append(f"{path.relative_to(ROOT).as_posix()}:{number}")

    for stem, refs in references.items():
        if refs:
            problems.append(
                f"{unregistered[stem]} 未登记进主模块 QML_FILES，但被引用（{len(refs)} 处）："
                + ", ".join(refs[:3]) + (" …" if len(refs) > 3 else "")
            )

    if problems:
        print("steer-qml-registered: 被引用的 Steer QML 必须登记进 qt_add_qml_module(Steer …) QML_FILES：", file=sys.stderr)
        for problem in problems:
            print(f"  {problem}", file=sys.stderr)
        return 1
    print(
        f"steer-qml-registered: OK（主模块 QML_FILES {len(registered)} 项；"
        f"{len(unregistered)} 个未登记文件均为无人引用的台架入口件："
        + ", ".join(sorted(unregistered.values())) + "）"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
