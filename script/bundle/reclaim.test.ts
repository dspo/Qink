import { describe, test, expect, beforeAll } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { reclaimPlan, freeBytes, formatBytes, reclaimLine } from "./reclaim";

describe("reclaim disk (STEER_BUNDLE_RECLAIM)", () => {
  let base: string;
  beforeAll(() => {
    base = mkdtempSync(`${tmpdir()}/steer-reclaim-`);
    // 构建树：logs 必须留下，其余回收
    mkdirSync(`${base}/ws/build-bundle/logs`, { recursive: true });
    mkdirSync(`${base}/ws/build-bundle/CMakeFiles`, { recursive: true });
    mkdirSync(`${base}/ws/build-bundle/Steer.app`, { recursive: true });
    // 构建源（tag 模式是临时 worktree，与调用方工作区 ws 不同）：真 node_modules 回收，
    // symlink 形态（省空间的 worktree 布局）不动——删链接不回收空间
    mkdirSync(`${base}/src/node_modules`, { recursive: true });
    mkdirSync(`${base}/src/pi-harness`, { recursive: true });
    symlinkSync(`${base}/src/node_modules`, `${base}/src/pi-harness/node_modules`);
    // contracts/node_modules 不存在 → 不列
    // vcpkg：buildtrees 在列
    mkdirSync(`${base}/vcpkg/buildtrees`, { recursive: true });
  });
  test("plan: build tree minus logs, solid node_modules of the source tree, vcpkg buildtrees", () => {
    const plan = reclaimPlan(`${base}/ws/build-bundle`, `${base}/src`, `${base}/vcpkg`);
    expect(plan.map((t) => [t.what, t.path.replace(base, "")]).sort()).toEqual([
      ["build tree", "/ws/build-bundle/CMakeFiles"],
      ["build tree", "/ws/build-bundle/Steer.app"],
      ["node_modules", "/src/node_modules"],
      ["vcpkg buildtrees", "/vcpkg/buildtrees"],
    ]);
  });
  test("plan: missing build dir / no vcpkg root → only what exists", () => {
    mkdirSync(`${base}/src/piano-harness/node_modules`, { recursive: true });
    const plan = reclaimPlan(`${base}/nope/build-bundle`, `${base}/src`, null);
    expect(plan.map((t) => t.path.replace(base, "")).sort()).toEqual([
      "/src/node_modules",
      "/src/piano-harness/node_modules",
    ]);
  });
  test("freeBytes: positive on an existing dir, also via a not-yet-existing path on the same volume", () => {
    // ?? 0：expect(...).not.toBeNull() 不收窄类型；null 时后面的断言也会红
    const direct = freeBytes(base) ?? 0;
    expect(direct).toBeGreaterThan(0);
    const viaAncestor = freeBytes(`${base}/dist/Steer.dmg`) ?? 0;
    expect(viaAncestor).toBeGreaterThan(0);
    // 同一卷的两次 statfs 之间可用空间会漂移（共享 runner 上别的进程在写盘，
    // 实测 8 KB），不能断言逐字节相等；跨卷才会有量级差异。
    expect(Math.abs(viaAncestor - direct)).toBeLessThan(64 * 1024 * 1024);
  });
  test("formatBytes / reclaimLine", () => {
    expect(formatBytes(14_500_000_000)).toBe("14.50 GB");
    expect(formatBytes(900_000_000)).toBe("900 MB");
    expect(reclaimLine({ path: "/a/b", what: "build tree" })).toBe("reclaimed build tree: /a/b");
  });
  test("removing every planned target leaves logs/ and the symlinked node_modules in place", () => {
    for (const t of reclaimPlan(`${base}/ws/build-bundle`, `${base}/src`, `${base}/vcpkg`)) {
      rmSync(t.path, { recursive: true, force: true });
    }
    expect(existsSync(`${base}/ws/build-bundle/logs`)).toBe(true);
    expect(lstatSync(`${base}/src/pi-harness/node_modules`).isSymbolicLink()).toBe(true);
    expect(existsSync(`${base}/ws/build-bundle/Steer.app`)).toBe(false);
    expect(existsSync(`${base}/vcpkg/buildtrees`)).toBe(false);
  });
});
