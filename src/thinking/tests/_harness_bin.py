"""tests 公共：定位 thinking harness CLI 二进制（可执行 target `harness_cli`，OUTPUT_NAME `harness`）。

优先级：`HARNESS_BIN` 环境变量（CMake ctest 注入，指向 $<TARGET_FILE:harness_cli>）→
monorepo 布局 `<repo>/build/src/thinking/harness` → thinking 独立仓库时代的 `<thinking>/build/harness`。
都找不到时立即退出并给出构建命令，而不是让下游 subprocess 抛含糊的 FileNotFoundError。

用法（脚本直跑时 tests/ 自动在 sys.path[0]）：`from _harness_bin import HARNESS`
"""

import os
import sys

_THINKING = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))  # src/thinking
_REPO = os.path.dirname(os.path.dirname(_THINKING))


def _candidates():
    for d in (os.path.join(_REPO, "build", "src", "thinking"), os.path.join(_THINKING, "build")):
        # Windows 可执行带 .exe 后缀
        yield os.path.join(d, "harness.exe")
        yield os.path.join(d, "harness")


def _resolve() -> str:
    env = os.environ.get("HARNESS_BIN")
    if env:
        # 显式指定即显式意图：不静默回落探测（会掩盖误配），路径不对直接点名。
        if os.path.isfile(env):
            return env
        sys.exit(f"HARNESS_BIN points to a non-existent file: {env}")
    for path in _candidates():
        if os.path.isfile(path):
            return path
    sys.exit(
        "harness CLI not found. Build it first from repo root "
        "(`cmake --build build --target harness_cli`; note `--target harness` is the static lib, "
        "not the CLI) or point HARNESS_BIN at the binary. Tried:\n  " + "\n  ".join(_candidates())
    )


HARNESS = _resolve()
