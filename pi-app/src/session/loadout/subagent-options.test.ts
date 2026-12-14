/**
 * 委派面板的覆写字段规则（装载块的本对话配置与委派面板共用一份选项逻辑）：
 * 「默认」＝不覆盖、档位草稿与所选模型的支持档对不对得上。
 */
import { describe, expect, test } from "bun:test";
import { DEFAULT_OVERRIDE, EFFORT_LEVELS, clampEffort, effortAllowed, overrideValue } from "./subagent-options";

describe("子代理覆写字段（subagent-options）", () => {
  test("overrideValue：没选（空串）与「默认」项都是不覆盖（空串），选了就原样", () => {
    expect(overrideValue("")).toBe("");
    expect(overrideValue(DEFAULT_OVERRIDE)).toBe("");
    expect(overrideValue("anthropic/claude-x")).toBe("anthropic/claude-x");
    expect(overrideValue("high")).toBe("high");
  });

  test("effortAllowed：没选、「默认」、模型支持的档位成立；模型不支持的档位不成立", () => {
    const levels = ["low", "medium", "high"];
    expect(effortAllowed("", levels)).toBe(true);
    expect(effortAllowed(DEFAULT_OVERRIDE, levels)).toBe(true);
    expect(effortAllowed("high", levels)).toBe(true);
    expect(effortAllowed("xhigh", levels)).toBe(false);
    // 没有 levels 投影时回落扩展梯：七档都成立
    expect(effortAllowed("max", [...EFFORT_LEVELS])).toBe(true);
  });

  test("clampEffort：在就原样，否则 medium，再否则末档", () => {
    expect(clampEffort("low", ["low", "medium"])).toBe("low");
    expect(clampEffort("xhigh", ["low", "medium", "high"])).toBe("medium");
    expect(clampEffort("xhigh", ["off", "minimal"])).toBe("minimal");
    expect(clampEffort("xhigh", [])).toBe("off");
  });
});
