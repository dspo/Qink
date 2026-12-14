/**
 * 剧本清单（SCENARIO_GROUPS ↔ scriptFor）一一对应的钉子：shared.ts 的注释承诺
 * 「与 script/scripted-pi-harness.mjs 的 scriptFor 一一对应」——菜单里带前缀的
 * 每一项都要路由到与前缀同名的剧本，没前缀的落 text。清单与后端两头各自演化
 * 时（加剧本忘了挂菜单、改前缀没改两边），这里先红。
 */
import { describe, expect, test } from "bun:test";
// 仓库根的脚本化后端与 mock-backend 同款：.mjs 故意不进 pi-app 的依赖图（无类型声明）
// @ts-expect-error -- 见上
import { scriptFor } from "../../../../script/scripted-pi-harness.mjs";
import { SCENARIOS, scenarioPrefix } from "./shared";

describe("剧本清单 ↔ scriptFor", () => {
  test("带前缀的菜单项路由到同名剧本，无前缀的落 text", () => {
    for (const scenario of SCENARIOS) {
      const prefix = scenarioPrefix(scenario.message);
      const kind = scriptFor(scenario.message).kind;
      // /skill:<name> 的前缀连技能名一起被切出（首词含冒号），按调用形归 skill
      const expected = prefix.startsWith("/skill:") ? "skill" : prefix.slice(0, -1);
      expect(kind, `菜单项「${scenario.label}」（${scenario.message}）`).toBe(prefix === "" ? "text" : expected);
    }
  });

  test("带前缀的菜单项互不重复（同一前缀只指一个剧本）", () => {
    const prefixes = SCENARIOS.map((scenario) => scenarioPrefix(scenario.message)).filter((prefix) => prefix !== "");
    expect(new Set(prefixes).size).toBe(prefixes.length);
  });
});
