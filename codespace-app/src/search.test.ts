/**
 * 搜索数据层单测：SearchApi（参数透传 / 应答消毒 / 错误抛出）、结果分组
 * （groupSearchResults）、匹配分段高亮（highlightMatch / searchRegExp /
 * escapeRegExp）。API 经假桥，纯函数直测，不经过 Qt。
 */
import { describe, expect, test } from "bun:test";
import { FakeCodespaceBridge } from "./bridge/fake";
import { createRpc } from "./bridge/rpc";
import { createSearchApi, escapeRegExp, groupSearchResults, highlightMatch, searchRegExp } from "./search";
import type { SearchMatch } from "./bridge/types";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function setup() {
  const bridge = new FakeCodespaceBridge("/repo");
  const rpc = createRpc(bridge, { timeoutMs: 500 });
  const api = createSearchApi(rpc);
  return { bridge, rpc, api };
}

/** 取第 index 次（0 起）request 的 id 并推应答 */
function respond(bridge: FakeCodespaceBridge, index: number, result: unknown): void {
  bridge.emitResponse(bridge.requests[index]!.id, result);
}

const MATCH = (path: string, line: number, text = "hit"): SearchMatch => ({ path, line, text });

describe("createSearchApi", () => {
  test("参数透传：query/regex/caseInsensitive/limit", async () => {
    const { bridge, rpc, api } = setup();
    const pending = api.search("foo", { regex: true, caseInsensitive: true }, 42);
    expect(bridge.requests[0]).toMatchObject({
      method: "search",
      params: { query: "foo", regex: true, caseInsensitive: true, limit: 42 },
    });
    respond(bridge, 0, { ok: true, matches: [MATCH("/repo/a.ts", 3)], truncated: false });
    expect(await pending).toEqual({ matches: [MATCH("/repo/a.ts", 3)], truncated: false });
    rpc.dispose();
  });

  test("limit 缺省 500；truncated 归一化为布尔", async () => {
    const { bridge, rpc, api } = setup();
    const pending = api.search("x", { regex: false, caseInsensitive: false });
    expect(bridge.requests[0]!.params.limit).toBe(500);
    respond(bridge, 0, { ok: true, matches: [] });
    expect(await pending).toEqual({ matches: [], truncated: false });
    rpc.dispose();
  });

  test("应答消毒：非法 match（缺 path / 行号非正整数 / text 非串）丢弃", async () => {
    const { bridge, rpc, api } = setup();
    const pending = api.search("x", { regex: false, caseInsensitive: false });
    respond(bridge, 0, {
      ok: true,
      matches: [
        MATCH("/repo/a.ts", 1),
        { path: "", line: 1, text: "x" },
        { path: "/repo/b.ts", line: 0, text: "x" },
        { path: "/repo/c.ts", line: 1.5, text: "x" },
        { path: "/repo/d.ts", line: 2, text: 7 },
        null,
      ],
      truncated: true,
    });
    expect(await pending).toEqual({ matches: [MATCH("/repo/a.ts", 1)], truncated: true });
    rpc.dispose();
  });

  test("ok:false 抛 Error；形状不对抛 Error", async () => {
    const { bridge, rpc, api } = setup();
    const bad = api.search("x", { regex: false, caseInsensitive: false });
    respond(bridge, 0, { ok: false, error: "invalid regex" });
    await expect(bad).rejects.toThrow("invalid regex");
    const shape = api.search("x", { regex: false, caseInsensitive: false });
    respond(bridge, 1, { matches: [] });
    await expect(shape).rejects.toThrow("ok 字段");
    rpc.dispose();
  });
});

describe("groupSearchResults", () => {
  test("按文件分组：组序 = 首次出现序，组内按行号升序", () => {
    const groups = groupSearchResults([
      MATCH("/repo/b.ts", 9),
      MATCH("/repo/a.ts", 5),
      MATCH("/repo/b.ts", 2),
      MATCH("/repo/a.ts", 1),
    ]);
    expect(groups.map((group) => group.path)).toEqual(["/repo/b.ts", "/repo/a.ts"]);
    expect(groups[0]!.matches.map((match) => match.line)).toEqual([2, 9]);
    expect(groups[1]!.matches.map((match) => match.line)).toEqual([1, 5]);
  });

  test("空数组 → 空分组；单文件多命中归一组", () => {
    expect(groupSearchResults([])).toEqual([]);
    const groups = groupSearchResults([MATCH("/a", 2), MATCH("/a", 1), MATCH("/a", 3)]);
    expect(groups.length).toBe(1);
    expect(groups[0]!.matches.length).toBe(3);
  });

  test("不改输入数组（组内排序走拷贝）", () => {
    const input = [MATCH("/a", 3), MATCH("/a", 1)];
    groupSearchResults(input);
    expect(input.map((match) => match.line)).toEqual([3, 1]);
  });
});

describe("escapeRegExp / searchRegExp", () => {
  test("元字符转义后按字面匹配", () => {
    expect(escapeRegExp("a.b*c")).toBe("a\\.b\\*c");
    const pattern = searchRegExp("a.b", false, false)!;
    expect("a.b".search(pattern)).toBe(0);
    expect("axb".search(pattern)).toBe(-1);
  });

  test("regex=true 走正则语义；ci 旗标生效", () => {
    expect("axb".search(searchRegExp("a.b", true, false)!)).toBe(0);
    expect("ABC".search(searchRegExp("abc", false, true)!)).toBe(0);
    expect("ABC".search(searchRegExp("abc", false, false)!)).toBe(-1);
  });

  test("空查询 / 非法正则 → null（降级不抛）", () => {
    expect(searchRegExp("", true, false)).toBeNull();
    expect(searchRegExp("(", true, false)).toBeNull();
    expect(searchRegExp("(", false, false)).not.toBeNull(); // fixed-string 不解释元字符
  });
});

describe("highlightMatch", () => {
  test("fixed-string 多命中分段：覆盖整行，命中段 match:true", () => {
    expect(highlightMatch("foo bar foo", "foo", false, false)).toEqual([
      { text: "foo", match: true },
      { text: " bar ", match: false },
      { text: "foo", match: true },
    ]);
  });

  test("大小写：ci=true 命中不同大小写；ci=false 不命中", () => {
    expect(highlightMatch("Foo FOO", "foo", false, true)).toEqual([
      { text: "Foo", match: true },
      { text: " ", match: false },
      { text: "FOO", match: true },
    ]);
    expect(highlightMatch("Foo", "foo", false, false)).toEqual([{ text: "Foo", match: false }]);
  });

  test("regex=true：正则命中分段", () => {
    expect(highlightMatch("a1 b22 c", "[a-z]\\d+", true, false)).toEqual([
      { text: "a1", match: true },
      { text: " ", match: false },
      { text: "b22", match: true },
      { text: " c", match: false },
    ]);
  });

  test("fixed-string 查询含元字符按字面高亮", () => {
    expect(highlightMatch("call foo(x) now", "foo(x)", false, false)).toEqual([
      { text: "call ", match: false },
      { text: "foo(x)", match: true },
      { text: " now", match: false },
    ]);
  });

  test("空行 → []；空查询 / 非法正则 → 整行不高亮", () => {
    expect(highlightMatch("", "x", false, false)).toEqual([]);
    expect(highlightMatch("abc", "", false, false)).toEqual([{ text: "abc", match: false }]);
    expect(highlightMatch("abc", "(", true, false)).toEqual([{ text: "abc", match: false }]);
  });

  test("零长匹配跳过（不死循环、不产生空 mark）", () => {
    expect(highlightMatch("bbb", "a*", true, false)).toEqual([{ text: "bbb", match: false }]);
    expect(highlightMatch("ab", "a*", true, false)).toEqual([
      { text: "a", match: true },
      { text: "b", match: false },
    ]);
  });

  test("无命中 → 整行单段；命中在行首/行尾不留空段", () => {
    expect(highlightMatch("abc", "z", false, false)).toEqual([{ text: "abc", match: false }]);
    expect(highlightMatch("abc", "abc", false, false)).toEqual([{ text: "abc", match: true }]);
  });

  test("病态长行：命中分段封顶 200，其余整段不高亮", () => {
    const segments = highlightMatch("x".repeat(1000), "x", false, false);
    expect(segments.filter((segment) => segment.match).length).toBe(200);
    expect(segments.map((segment) => segment.text).join("")).toBe("x".repeat(1000));
    expect(segments[segments.length - 1]).toEqual({ text: "x".repeat(800), match: false });
  });
});
