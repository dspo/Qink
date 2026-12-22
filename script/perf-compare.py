#!/usr/bin/env python3
"""对比两份性能基准 JSON（quickmirror_bench / quickmirror_render_bench / quickidea_bench）。

同机、同命令先保存基线 JSON，再运行候选 JSON；本脚本按 scenario × phase 输出
p50 / p95 的 ms 值与百分比变化。

用法：
    script/perf-compare.py <baseline.json> <candidate.json>

只做 report-only 对比（退出码 0）；新增/缺失场景会如实标注。
"""

import json
import sys
from pathlib import Path


def load(path):
    with Path(path).open(encoding="utf-8") as handle:
        data = json.load(handle)
    scenarios = {}
    for scenario in data.get("scenarios", []):
        if not isinstance(scenario, dict):
            continue
        phases = scenario.get("phases", {})
        if isinstance(phases, dict):
            scenarios[scenario.get("name", "?")] = phases
    return data, scenarios


def delta_pct(baseline, candidate):
    if baseline is None or candidate is None:
        return "n/a"
    if baseline == 0:
        return "n/a"
    return f"{(candidate - baseline) / baseline * 100.0:+.1f}%"


def main():
    if len(sys.argv) != 3:
        print(__doc__.strip(), file=sys.stderr)
        return 2
    base_data, base = load(sys.argv[1])
    cand_data, cand = load(sys.argv[2])

    def order():
        names = list(cand.keys())
        names.extend(name for name in base.keys() if name not in cand)
        return names

    print(
        f"baseline:  {sys.argv[1]} ({base_data.get('tool', '?')}, "
        f"qt {base_data.get('qt_version', '?')})"
    )
    print(
        f"candidate: {sys.argv[2]} ({cand_data.get('tool', '?')}, "
        f"qt {cand_data.get('qt_version', '?')})"
    )
    print()
    print(
        "| scenario | phase | base p50 (ms) | cand p50 (ms) | Δp50 | "
        "base p95 (ms) | cand p95 (ms) | Δp95 |"
    )
    print("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |")
    for name in order():
        base_phases = base.get(name)
        cand_phases = cand.get(name)
        if base_phases is None:
            print(f"| {name} | (all) | — | 新增 | — | — | 新增 | — |")
            continue
        if cand_phases is None:
            print(f"| {name} | (all) | 基线有 | — | — | 基线有 | — | — |")
            continue
        phase_names = list(cand_phases.keys())
        phase_names.extend(p for p in base_phases.keys() if p not in cand_phases)
        for phase in phase_names:
            b = base_phases.get(phase)
            c = cand_phases.get(phase)
            if b is None:
                print(f"| {name} | {phase} | — | 新增 | — | — | 新增 | — |")
                continue
            if c is None:
                print(f"| {name} | {phase} | 基线有 | — | — | 基线有 | — | — |")
                continue
            bp50 = b.get("p50_ns")
            cp50 = c.get("p50_ns")
            bp95 = b.get("p95_ns")
            cp95 = c.get("p95_ns")
            fmt = lambda v: f"{v / 1e6:.3f}" if isinstance(v, (int, float)) else "—"
            print(
                f"| {name} | {phase} | {fmt(bp50)} | {fmt(cp50)} | "
                f"{delta_pct(bp50, cp50)} | {fmt(bp95)} | {fmt(cp95)} | "
                f"{delta_pct(bp95, cp95)} |"
            )
    return 0


if __name__ == "__main__":
    sys.exit(main())