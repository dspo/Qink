/**
 * economizer 配置面测试：<agentDir>/economizer.json、STEER_ECONOMIZER_* 环境变量。
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { economizerOptionsFromEnv, loadEconomizerConfigFile, resolveEconomizerOptions } from "./config";

const dirs: string[] = [];
async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

describe("economizer 配置面（th_YBRMSP）", () => {
  test("economizer.json 缺失/坏 JSON/坏字段都 fail-open 并给 warnings", async () => {
    const dir = await tempDir("piano-econ-cfg-");
    expect(await loadEconomizerConfigFile(dir)).toEqual({ options: {}, warnings: [] });
    await writeFile(join(dir, "economizer.json"), "{ broken", "utf8");
    const broken = await loadEconomizerConfigFile(dir);
    expect(broken.options).toEqual({});
    expect(broken.warnings.length).toBe(1);
    await writeFile(
      join(dir, "economizer.json"),
      JSON.stringify({
        microskills: "envfacts+distiller",
        toolprune: false,
        loopguard: true,
        toolpruneEvidence: 20,
        cacheRetention: "long",
        toolpruneProtect: ["mcp__x__*", 123],
        loopguardThresholds: { minTurns: 25, gateOverEnvelope: true, judgeConfidence: "bad" },
      }),
      "utf8",
    );
    const loaded = await loadEconomizerConfigFile(dir);
    expect(loaded.options.microskills).toBe("envfacts+distiller");
    expect(loaded.options.toolprune).toBe(false);
    expect(loaded.options.toolpruneEvidence).toBe(20);
    expect(loaded.options.cacheRetention).toBe("long");
    expect(loaded.options.toolpruneProtect).toEqual(["mcp__x__*"]);
    expect(loaded.options.loopguardThresholds).toEqual({ minTurns: 25, gateOverEnvelope: true });
    expect(loaded.warnings.length).toBe(2); // 非字符串 protect 项 + 非法 judgeConfidence
  });

  test("环境变量覆盖：off/on 解析、非法值忽略", () => {
    const env = economizerOptionsFromEnv({
      STEER_ECONOMIZER_MICROSKILLS: "distiller",
      STEER_ECONOMIZER_TOOLPRUNE: "off",
      STEER_ECONOMIZER_LOOPGUARD: "on",
      STEER_ECONOMIZER_JUDGE: "0",
    } as NodeJS.ProcessEnv);
    expect(env).toEqual({ microskills: "distiller", toolprune: false, loopguard: true, loopguardJudge: false });
    expect(economizerOptionsFromEnv({ STEER_ECONOMIZER_MICROSKILLS: "bogus", STEER_ECONOMIZER_TOOLPRUNE: "maybe" } as NodeJS.ProcessEnv)).toEqual({});
    const resolved = resolveEconomizerOptions(env);
    expect(resolved.microskills).toBe("distiller");
    expect(resolved.loopguardJudge).toBe(false);
  });
});
