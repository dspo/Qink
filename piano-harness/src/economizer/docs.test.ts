/**
 * durable 文档迁移测试：v1 repo doc（缺新字段 + 毫秒 confirms）→ v2 补齐/压缩 tick。
 */

import { describe, expect, test } from "bun:test";
import { migrateRepoState } from "./docs";

describe("EconomizerRepoDoc v1 → v2 迁移（th_XZ5GWB）", () => {
  test("补齐 snapshots/seenConversations/tick/source，并把毫秒 confirms 压缩为 tick", () => {
    const v1 = {
      repo: "/repo",
      microskills: {
        facts: {
          "form_repair:run_tests:pytest": {
            id: "form_repair:run_tests:pytest",
            family: "form_repair",
            claim: "old",
            high: false,
            drift: false,
            state: "ACTIVE",
            confirms: [
              { at: 1_700_000_000_000, files: [] },
              { at: 1_700_000_100_000, files: [] },
            ],
            contradicts: [1_700_000_200_000],
            fireNum: 2,
            fireDen: 2,
            params: {},
          },
        },
        forgotten: {},
        runs: 2,
        sincePropose: 0,
      },
      toolprune: { used: [], catalog: [], promptStreak: {}, sessionIds: {}, decisions: [], restored: [] },
      loopguard: { samples: [3] },
      updatedAt: 1,
    };
    const migrated = migrateRepoState(v1, 1);
    expect(migrated.loopguard.snapshots).toEqual([]);
    expect(migrated.toolprune.seenConversations).toEqual([]);
    expect(migrated.microskills.tick).toBe(3);
    const fact = migrated.microskills.facts["form_repair:run_tests:pytest"]!;
    expect(fact.source).toBe("envfacts");
    expect(fact.confirms.map((c) => c.at)).toEqual([0, 1]);
    expect(fact.contradicts).toEqual([2]);
  });
});
