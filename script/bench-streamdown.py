#!/usr/bin/env python3
"""Automated end-to-end streaming performance bench for StreamDown / Thinking.

Runs the real QML streaming path (TranscriptView.reduce -> TranscriptStore ->
streamdown::StreamDocument append -> ThinkingCard/StreamHostMarkdown RichText)
under offscreen Qt, measures process CPU% / peak RSS via rusage and reports
frame stats emitted by the QML bench.

Usage:
  python3 script/bench-streamdown.py [--build-dir build] [--platform offscreen|cocoa]
      [--gpu] [--mode rune50k|stress|realistic] [--timeout 60]
      [--max-cpu 35] [--max-frame-ms 20]
Requires a prior build (<build-dir>/steer_qml_runner, <build-dir>/Steer/qmldir).
`--gpu` runs a real visible GPU window (default cocoa on macOS) instead of the
offscreen software raster platform; `rune50k` mirrors Rune's 51,200-byte reply
at 128-byte chunks / 8 ms cadence.
"""
from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
import resource
import shutil
import subprocess
import sys
import threading
import time


ROOT = pathlib.Path(__file__).resolve().parent.parent


def process_cpu_seconds(pid: int) -> float | None:
    try:
        out = subprocess.check_output(["ps", "-o", "time=", "-p", str(pid)],
                                      text=True, stderr=subprocess.DEVNULL).strip()
    except (OSError, subprocess.CalledProcessError):
        return None
    if not out:
        return None
    parts = out.split(":")
    try:
        if len(parts) == 2:
            return int(parts[0]) * 60.0 + float(parts[1])
        if len(parts) == 3:
            return int(parts[0]) * 3600.0 + int(parts[1]) * 60.0 + float(parts[2])
    except ValueError:
        return None
    return None


def stage_modules(build_dir: pathlib.Path) -> pathlib.Path:
    mod_root = build_dir / "bench-streamdown"
    if mod_root.exists():
        shutil.rmtree(mod_root)
    steer_dst = mod_root / "Steer"
    (steer_dst / "thinking" / "annotate").mkdir(parents=True)
    (steer_dst / "thinking" / "suggest").mkdir(parents=True)
    (steer_dst / "thinking" / "editor").mkdir(parents=True)
    shutil.copy2(build_dir / "Steer" / "qmldir", steer_dst / "qmldir")
    shutil.copy2(build_dir / "Steer" / "Steer.qmltypes", steer_dst / "Steer.qmltypes")
    (steer_dst / "qmldir").chmod(0o644)
    for name in sorted((ROOT / "Steer").glob("*.qml")):
        shutil.copy2(name, steer_dst / name.name)
    for sub, dst in (
        ("thinking", steer_dst / "thinking"),
        ("thinking/annotate", steer_dst / "thinking" / "annotate"),
        ("thinking/suggest", steer_dst / "thinking" / "suggest"),
        ("thinking/editor", steer_dst / "thinking" / "editor"),
    ):
        for name in sorted((ROOT / "Steer" / sub).glob("*.qml")):
            shutil.copy2(name, dst / name.name)
    for sub in ("math", "mermaid"):
        src = ROOT / "Steer" / "thinking" / sub
        dst = steer_dst / "thinking" / sub
        if dst.exists():
            shutil.rmtree(dst)
        shutil.copytree(src, dst)

    qml = (steer_dst / "qmldir").read_text()
    qml = re.sub(r"^prefer .*$", "", qml, flags=re.MULTILINE)
    qml = qml.replace(" 1.0 ", " ")
    qml = qml.replace(" Steer/", " ")
    (steer_dst / "qmldir").write_text(qml)

    # QuickMirror.Editor shim is only needed by Composer/EditorInput imports;
    # copied for completeness so module qmldir references resolve if loaded.
    qm = mod_root / "QuickMirror" / "Editor"
    qm.mkdir(parents=True)
    shutil.copy2(
        ROOT / "script" / "bench-shims" / "QuickMirror" / "Editor" / "EditorView.qml",
        qm / "EditorView.qml",
    )
    shutil.copy2(
        ROOT / "script" / "bench-shims" / "QuickMirror" / "Editor" / "qmldir",
        qm / "qmldir",
    )

    sd = mod_root / "StreamDown"
    sd.mkdir(parents=True)
    for name in sorted((ROOT / "libs" / "streamdown" / "qml").glob("*.qml")):
        shutil.copy2(name, sd / name.name)
    qml_dir = (build_dir / "StreamDown" / "qmldir").read_text()
    lines = []
    for line in qml_dir.splitlines():
        if line.startswith(("prefer ", "linktarget ", "optional plugin ",
                            "classname ", "typeinfo ", "depends ")):
            continue
        line = line.replace(" 1.0 ", " ").replace(" qml/", " ")
        if line.startswith("module "):
            lines.append("module StreamDown")
            lines.append("depends QtQuick")
            continue
        if line.strip():
            lines.append(line)
    (sd / "qmldir").write_text("\n".join(lines) + "\n")
    return mod_root


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--build-dir", default="build",
                        help="CMake build directory (use e.g. build-release for Release)")
    parser.add_argument("--timeout", type=float, default=60.0)
    parser.add_argument("--max-cpu", type=float, default=None,
                        help="optional gate: max process CPU%% (wall-normalized)")
    parser.add_argument("--max-frame-ms", type=float, default=None,
                        help="optional gate: max average QML frame step ms")
    parser.add_argument("--mode", choices=("stress", "realistic", "rune50k"), default="stress",
                        help="stress: 47k chars / 40ms; realistic: 8 chars/40ms; "
                             "rune50k: ~50KB / 128B / 8ms (Rune streaming bench cadence)")
    parser.add_argument("--platform", default=None,
                        help="override QT_QPA_PLATFORM (offscreen/cocoa/minimal)")
    parser.add_argument("--gpu", action="store_true",
                        help="visible GPU window (macOS cocoa), no offscreen/software raster")
    parser.add_argument("--reduce-motion", action="store_true",
                        help="disable caret animation (isolates streaming work from renderer)")
    parser.add_argument("--no-follow", action="store_true",
                        help="diagnostic: do not auto-scroll to streaming tail (real app defaults to follow)")
    parser.add_argument("--hidden", action="store_true",
                        help="hidden window (no scene-graph render; measures streaming logic + text layout CPU only)")
    args = parser.parse_args()

    build_dir = (ROOT / args.build_dir).resolve()
    runner = build_dir / "steer_qml_runner"
    if not runner.exists():
        print(f"missing {runner}; run cmake --build {args.build_dir} --target steer_qml_runner",
              file=sys.stderr)
        return 2
    if not (build_dir / "Steer" / "qmldir").exists():
        print(f"missing {build_dir}/Steer/qmldir; run a full build first", file=sys.stderr)
        return 2
    build_type = "unknown"
    cache = build_dir / "CMakeCache.txt"
    if cache.exists():
        m = re.search(r"^CMAKE_BUILD_TYPE:STRING=(.*)$", cache.read_text(), re.MULTILINE)
        if m and m.group(1).strip():
            build_type = m.group(1).strip()

    mod_root = stage_modules(build_dir)
    bench_qml = ROOT / "tests" / "bench" / "ThinkingStreamBench.qml"
    env = os.environ.copy()
    platform = args.platform
    if platform is None:
        if args.gpu:
            platform = "cocoa" if sys.platform == "darwin" else ""
        else:
            platform = "offscreen"
    if platform:
        env["QT_QPA_PLATFORM"] = platform
    else:
        env.pop("QT_QPA_PLATFORM", None)
    env["QT_QUICK_CONTROLS_STYLE"] = "Basic"
    env["QML_XHR_ALLOW_FILE_READ"] = "1"

    before = resource.getrusage(resource.RUSAGE_CHILDREN)
    wall_start = time.monotonic()
    extra = ["--chunk=256", "--sections=140", "--interval=40"]
    if args.mode == "realistic":
        extra = ["--chunk=8", "--sections=8", "--interval=40"]
    elif args.mode == "rune50k":
        extra = ["--chunk=128", "--sections=152", "--interval=8"]
    if args.reduce_motion:
        extra.append("--reduce-motion")
    if args.hidden:
        extra.append("--hidden")
    if args.no_follow:
        extra.append("--no-follow")
    proc = subprocess.Popen(
        [str(runner), "-I", str(mod_root), str(bench_qml), *extra],
        cwd=str(ROOT),
        env=env,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        bufsize=1,
    )
    timed_out = threading.Event()

    def _kill_on_timeout() -> None:
        timed_out.set()
        proc.kill()

    watchdog = threading.Timer(args.timeout, _kill_on_timeout)
    watchdog.start()
    lines: list[str] = []
    stream_wall_start: float | None = None
    stream_wall_end: float | None = None
    stream_cpu_start: float | None = None
    stream_cpu_end: float | None = None
    assert proc.stdout is not None
    for line in proc.stdout:
        lines.append(line)
        if "BENCH_START" in line:
            stream_wall_start = time.monotonic()
            stream_cpu_start = process_cpu_seconds(proc.pid)
        elif "BENCH_RESULT" in line:
            stream_wall_end = time.monotonic()
            stream_cpu_end = process_cpu_seconds(proc.pid)
    proc.wait()
    watchdog.cancel()
    wall = time.monotonic() - wall_start
    after = resource.getrusage(resource.RUSAGE_CHILDREN)

    user_s = after.ru_utime - before.ru_utime
    sys_s = after.ru_stime - before.ru_stime
    cpu_s = user_s + sys_s
    cpu_pct = (cpu_s / wall * 100.0) if wall > 0 else 0.0
    if sys.platform == "darwin":
        rss_mb = after.ru_maxrss / (1024.0 * 1024.0)
    else:
        rss_mb = after.ru_maxrss / 1024.0

    output = "".join(lines)
    match = re.search(r"BENCH_RESULT\s+frames=(\d+)\s+chars=(\d+)\s+blocks=(-?\d+)\s+"
                      r"avgMs=([\d.]+)\s+maxMs=(\d+)", output)
    stream_cpu_pct = None
    stream_window_s = None
    if (stream_wall_start is not None and stream_wall_end is not None and
            stream_cpu_start is not None and stream_cpu_end is not None and
            stream_wall_end > stream_wall_start):
        stream_window_s = round(stream_wall_end - stream_wall_start, 3)
        stream_cpu_pct = round((stream_cpu_end - stream_cpu_start) /
                               (stream_wall_end - stream_wall_start) * 100.0, 2)
    metrics: dict[str, object] = {
        "exitCode": proc.returncode,
        "timedOut": timed_out.is_set(),
        "buildDir": args.build_dir,
        "buildType": build_type,
        "platform": platform or "default",
        "mode": args.mode,
        "hiddenRender": bool(args.hidden),
        "wallSeconds": round(wall, 3),
        "cpuPercent": round(cpu_pct, 2),
        "userSeconds": round(user_s, 3),
        "sysSeconds": round(sys_s, 3),
        "peakRssMb": round(rss_mb, 1),
    }
    if stream_cpu_pct is not None:
        metrics["streamCpuPercent"] = stream_cpu_pct
        metrics["streamWindowSeconds"] = stream_window_s
    if match:
        frames = int(match.group(1))
        metrics.update({
            "frames": frames,
            "chars": int(match.group(2)),
            "blocks": int(match.group(3)),
            "avgStepMs": float(match.group(4)),
            "maxStepMs": int(match.group(5)),
            "wallMsPerFrame": round(wall * 1000.0 / max(frames, 1), 3),
        })
    print("STREAMDOWN_BENCH " + json.dumps(metrics, ensure_ascii=False))
    if proc.returncode != 0 or match is None:
        print(output[-4000:], file=sys.stderr)
        return 1

    failed = False
    if args.max_cpu is not None and cpu_pct > args.max_cpu:
        print(f"FAIL: cpuPercent {cpu_pct:.2f} > {args.max_cpu}", file=sys.stderr)
        failed = True
    if args.max_frame_ms is not None and float(match.group(4)) > args.max_frame_ms:
        print(f"FAIL: avgStepMs {match.group(4)} > {args.max_frame_ms}", file=sys.stderr)
        failed = True
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
