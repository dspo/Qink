/**
 * 自检场景的进程内测试：faux 驱动，无网络。sqlite 与 jsonl 各跑一遍完整
 * 场景（S1–S5），任一步骤失败即测试失败——与 selfcheck op 同一口径。
 */
import { describe, expect, test } from "bun:test";
import { runSmoke } from "../src/smoke";

async function expectAllStepsPass(kind: "sqlite" | "jsonl"): Promise<void> {
  const result = await runSmoke({ storageKind: kind, log: () => undefined });
  const failed = result.steps.filter((step) => !step.ok);
  if (failed.length > 0) {
    console.error(`${kind} 失败步骤：`, failed);
  }
  expect(failed).toEqual([]);
  expect(result.ok).toBe(true);
}

describe("smoke 场景", () => {
  test("sqlite 存储全绿", async () => {
    await expectAllStepsPass("sqlite");
  }, 120_000);

  test("jsonl 存储全绿", async () => {
    await expectAllStepsPass("jsonl");
  }, 120_000);
});
