/**
 * 文案表一致性：K 里的每个键在两份文案表里都有文案、两份文案表的键集相同且
 * 都不超出 K（没有无人引用的文案）、同一键的 %{参数} 两边一致。键表与两份
 * 文案表是三处手工同步的，删键漏一处只有这里兜得住。
 */
import { describe, expect, test } from "bun:test";
import { K } from "./i18n";
import { en } from "./locales/en";
import { zhCN } from "./locales/zh-CN";

/** K 的全部叶子（嵌套任意深）：值就是扁平键 */
function leafKeys(node: unknown, out: string[] = []): string[] {
  if (typeof node === "string") out.push(node);
  else if (node && typeof node === "object") for (const value of Object.values(node)) leafKeys(value, out);
  return out;
}

/** 文案里的 %{参数} 名（排序后比较） */
function params(text: string): string[] {
  return [...text.matchAll(/%\{(\w+)\}/g)].map((match) => match[1]).sort();
}

describe("文案表一致性", () => {
  const keys = leafKeys(K);

  test("K 的每个键在 zh-CN 与 en 里都有文案；没有重复登记", () => {
    expect(keys.length).toBeGreaterThan(100);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.filter((key) => !(key in zhCN))).toEqual([]);
    expect(keys.filter((key) => !(key in en))).toEqual([]);
  });

  test("两份文案表的键集相同，且都不超出 K（没有无人引用的文案）", () => {
    const zhKeys = Object.keys(zhCN).sort();
    expect(Object.keys(en).sort()).toEqual(zhKeys);
    expect(zhKeys.filter((key) => !keys.includes(key))).toEqual([]);
  });

  test("同一键的 %{参数} 两边一致，文案非空", () => {
    const mismatched = keys.filter(
      (key) => JSON.stringify(params(zhCN[key] ?? "")) !== JSON.stringify(params(en[key] ?? "")),
    );
    expect(mismatched).toEqual([]);
    expect(keys.filter((key) => !zhCN[key]?.trim() || !en[key]?.trim())).toEqual([]);
  });
});
