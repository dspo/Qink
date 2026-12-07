/**
 * 六面树/列表的分组纯函数测试（issue_24）：路径→树（多根/中间目录/同名叶子
 * 不同根/单链压缩/版本段折叠/方案组）、MCP server→工具树、tri-state 计数、
 * 目录批量语义的键集合（整棵砍=生效后代、恢复=已移除后代、锁定跳过）、
 * 定稿态剪除、六面条目源（skills 分组路径取 SKILL.md 目录、扩展匿名滤除）。
 * 纯函数进纯函数测，组件行为在 init-loadout.test.tsx。
 */
import { describe, expect, test } from "bun:test";
import {
  activeLeafKeys,
  buildMcpTree,
  buildPathTree,
  dirnameOf,
  flatEntriesOf,
  hasLockedLeaf,
  pathEntriesOf,
  pruneRemoved,
  removedLeafKeys,
  shortMcpToolName,
  subtreeStats,
  type LoadoutTreeEntry,
} from "./loadout-tree";

/** 测试条目速记：key 即 tooltip（组件侧 pathEntriesOf 负责真实映射） */
function entry(key: string, treePath = key, label = key): LoadoutTreeEntry {
  return { key, treePath, tooltip: key, label };
}

describe("路径→树（buildPathTree）", () => {
  test("多根：两个发现根各自成树", () => {
    const tree = buildPathTree([entry("a.md", "proj-a/a.md"), entry("b.md", "proj-b/b.md")]);
    expect(tree.map((root) => root.id).sort()).toEqual(["proj-a", "proj-b"]);
    const pa = tree.find((root) => root.id === "proj-a")!;
    expect(pa.children.map((child) => child.id)).toEqual(["a.md"]);
  });

  test("中间目录在分叉处保留：root 分叉出 a/b 两目录", () => {
    const tree = buildPathTree([
      entry("one.md", "root/a/one.md"),
      entry("two.md", "root/a/two.md"),
      entry("three.md", "root/b/three.md"),
    ]);
    expect(tree).toHaveLength(1);
    const root = tree[0]!;
    expect(root.label).toBe("root");
    expect(root.children.map((child) => child.id).sort()).toEqual(["root/a", "root/b"]);
    const a = root.children.find((child) => child.id === "root/a")!;
    expect(a.children.map((leaf) => leaf.id).sort()).toEqual(["one.md", "two.md"]);
  });

  test("同名叶子不同根互不混淆：两个 dup.md 都在、key 各随其 key", () => {
    const tree = buildPathTree([entry("dup1", "r1/dup.md", "dup.md"), entry("dup2", "r2/dup.md", "dup.md")]);
    const leaves = tree.flatMap((root) => root.children);
    expect(leaves.map((leaf) => leaf.id)).toEqual(["dup1", "dup2"]);
    expect(leaves.every((leaf) => leaf.label === "dup.md")).toBe(true);
  });

  test("单链压缩：发现根聚成一个根标签（~ 风格深链聚成 skills 目录）", () => {
    const tree = buildPathTree([
      entry("qt-qml", "/Users/x/.agents/skills/qt-qml"),
      entry("qt-cpp", "/Users/x/.agents/skills/qt-cpp"),
    ]);
    expect(tree).toHaveLength(1);
    expect(tree[0]!.label).toBe("/Users/x/.agents/skills");
    expect(tree[0]!.children.map((leaf) => leaf.id)).toEqual(["qt-qml", "qt-cpp"]);
  });

  test("绝对路径标签带头斜杠（首段前缀）", () => {
    const tree = buildPathTree([entry("AGENTS.md", "/home/x/AGENTS.md")]);
    expect(tree[0]!.label).toBe("/home/x");
    expect(tree[0]!.path).toBe("/home/x");
  });

  test("版本段折进包名：pkg@0.2.10/skills 聚成一个根（插件 cache 口径）", () => {
    const tree = buildPathTree([
      entry("docx", "/c/plugins/official/pkg/0.2.10/skills/docx"),
      entry("xlsx", "/c/plugins/official/pkg/0.2.10/skills/xlsx"),
    ]);
    expect(tree).toHaveLength(1);
    expect(tree[0]!.label).toBe("/c/plugins/official/pkg@0.2.10/skills");
    expect(tree[0]!.children.map((leaf) => leaf.id)).toEqual(["docx", "xlsx"]);
  });

  test("方案组：<inline: 与 builtin: 各归一个合成组根，纯名字顶层散叶", () => {
    const tree = buildPathTree([
      entry("<inline:zu:visualize>", "<inline:zu:visualize>", "visualize"),
      entry("<inline:zu:ask>", "<inline:zu:ask>", "ask"),
      entry("builtin:mcp", "builtin:mcp", "mcp"),
      entry("read", "read"),
    ]);
    // loose 散叶在前，方案组根在后
    expect(tree[0]!.id).toBe("read");
    expect(tree[0]!.children).toHaveLength(0);
    const inline = tree[1]!;
    const builtin = tree[2]!;
    expect(inline.id).toBe("<inline:");
    expect(inline.children.map((leaf) => leaf.id)).toEqual(["<inline:zu:visualize>", "<inline:zu:ask>"]);
    expect(builtin.id).toBe("builtin:");
    expect(builtin.children.map((leaf) => leaf.id)).toEqual(["builtin:mcp"]);
  });

  test("Windows 分隔符也认（路径切段一致）", () => {
    const tree = buildPathTree([entry("echo.ts", "C:\\work\\exts\\echo.ts"), entry("otty.ts", "C:\\work\\exts\\otty.ts")]);
    expect(tree).toHaveLength(1);
    // 压缩链标签保留反斜杠（同一条链在 POSIX 上拼 `/`，跨端目视一致）
    expect(tree[0]!.label).toBe("C:\\work\\exts");
    expect(tree[0]!.path).toBe("C:\\work\\exts");
    expect(tree[0]!.children.map((leaf) => leaf.id)).toEqual(["echo.ts", "otty.ts"]);
  });
});

describe("MCP server→工具树（buildMcpTree）", () => {
  test("server 有工具目录：工具叶子 id=server/短名、tooltip=全名", () => {
    const tree = buildMcpTree(["web-search", "empty"], {
      "web-search": ["mcp__web_search__search", "mcp__web_search__fetch"],
    });
    expect(tree).toHaveLength(2);
    const server = tree[0]!;
    expect(server.id).toBe("web-search");
    expect(server.children.map((leaf) => leaf.id)).toEqual(["web-search/search", "web-search/fetch"]);
    expect(server.children[0]!.label).toBe("search");
    expect(server.children[0]!.path).toBe("mcp__web_search__search");
    // 无工具的 server 是叶子行
    expect(tree[1]!.children).toHaveLength(0);
  });

  test("shortMcpToolName：消毒段后的短名（段里带 __ 也取首段之后）", () => {
    expect(shortMcpToolName("mcp__a_b__tool__x")).toBe("tool__x");
    expect(shortMcpToolName("read")).toBe("read");
  });
});

describe("tri-state 与批量键集合", () => {
  /** 固定一棵树：root(dir) → a(dir) → [one, two] + b(dir) → [three] + four(散叶) */
  function fixtureTree() {
    return buildPathTree([
      entry("one", "root/a/one"),
      entry("two", "root/a/two"),
      entry("three", "root/b/three"),
      entry("four", "four"),
    ]);
  }

  test("subtreeStats：全生效 info、部分移除 warn、全移除 faint 的底稿", () => {
    const tree = fixtureTree();
    const root = tree[1]!; // 顶层散叶在前，路径根在后
    const all = new Set(["one", "two", "three", "four"]);
    expect(subtreeStats(root, all)).toEqual({ total: 3, off: 3 });
    expect(subtreeStats(root, new Set(["two"]))).toEqual({ total: 3, off: 1 });
    expect(subtreeStats(root, new Set())).toEqual({ total: 3, off: 0 });
    // 叶子：移除即 1/1
    expect(subtreeStats(tree[0]!, new Set(["four"]))).toEqual({ total: 1, off: 1 });
  });

  test("activeLeafKeys：目录 × 的批量 remove 只含生效叶子；锁定项跳过", () => {
    const tree = fixtureTree();
    const root = tree[1]!; // 顶层散叶在前，路径根在后
    const noneRemoved = new Set<string>();
    expect(activeLeafKeys(root, noneRemoved, new Set()).sort()).toEqual(["one", "three", "two"]);
    // 部分移除后 × 只收剩下的生效者
    expect(activeLeafKeys(root, new Set(["one"]), new Set()).sort()).toEqual(["three", "two"]);
    // 锁定 one：整棵砍跳过它
    expect(activeLeafKeys(root, noneRemoved, new Set(["one"]))).not.toContain("one");
    // 叶子自身：生效返回自己，移除/锁定返回空
    expect(activeLeafKeys(tree[0]!, noneRemoved, new Set())).toEqual(["four"]);
    expect(activeLeafKeys(tree[0]!, new Set(["four"]), new Set())).toEqual([]);
  });

  test("removedLeafKeys：目录 ⟲ 的批量 add 只含已移除叶子", () => {
    const tree = fixtureTree();
    const root = tree[1]!; // 顶层散叶在前，路径根在后
    expect(removedLeafKeys(root, new Set(["two", "three"]))).toEqual(["two", "three"]);
    expect(removedLeafKeys(root, new Set())).toEqual([]);
  });

  test("hasLockedLeaf：目录含锁定后代即真；干净目录为假", () => {
    const tree = fixtureTree();
    expect(hasLockedLeaf(tree[1]!, new Set(["three"]))).toBe(true);
    expect(hasLockedLeaf(tree[1]!, new Set())).toBe(false);
  });
});

describe("定稿态剪除（pruneRemoved）", () => {
  test("已移除叶子剪掉；全移除子树整枝剪掉；有存活者的目录保留", () => {
    const tree = buildPathTree([
      entry("keep", "root/a/keep"),
      entry("gone", "root/a/gone"),
      entry("lost1", "root/lost/lost1"),
      entry("lost2", "root/lost/lost2"),
    ]);
    const pruned = pruneRemoved(tree, new Set(["gone", "lost1", "lost2"]));
    expect(pruned).toHaveLength(1);
    const root = pruned[0]!;
    const a = root.children[0]!;
    expect(a.children.map((leaf) => leaf.id)).toEqual(["keep"]);
    // 全移除的 lost 子树整枝消失
    expect(root.children.map((child) => child.id)).toEqual(["root/a"]);
  });
});

describe("六面条目源（pathEntriesOf / flatEntriesOf）", () => {
  test("skills：分组路径取 SKILL.md 所在目录（叶子=技能名），tooltip=文件全路径", () => {
    const entries = pathEntriesOf("skills", {
      available: ["alpha", "beta"],
      items: [],
      removed: [],
      locked: [],
      paths: { alpha: "/h/.agents/skills/alpha/SKILL.md", beta: "/p/.agents/skills/beta/SKILL.md" },
    });
    expect(entries).toEqual([
      { key: "alpha", treePath: "/h/.agents/skills/alpha", tooltip: "/h/.agents/skills/alpha/SKILL.md", label: "alpha" },
      { key: "beta", treePath: "/p/.agents/skills/beta", tooltip: "/p/.agents/skills/beta/SKILL.md", label: "beta" },
    ]);
    // 两个根 → 建树两根
    expect(buildPathTree(entries)).toHaveLength(2);
  });

  test("extensions：匿名 inline 滤掉不计，<inline:zu:X>→X，builtin 去前缀，文件 basename；编辑仍送原始 path", () => {
    const entries = pathEntriesOf("extensions", {
      available: ["<inline:zu:visualize>", "<inline:3>", "builtin:codemode", "/tmp/w/exts/echo.ts"],
      items: [],
      removed: [],
      locked: [],
    });
    expect(entries.map((item) => item.key)).toEqual(["<inline:zu:visualize>", "builtin:codemode", "/tmp/w/exts/echo.ts"]);
    expect(entries.map((item) => item.label)).toEqual(["visualize", "codemode", "echo.ts"]);
    expect(entries[2]!.tooltip).toBe("/tmp/w/exts/echo.ts");
  });

  test("context：名字即路径（叶子=basename）；subagents：paths 缺名回落名字即路径", () => {
    const context = pathEntriesOf("context", {
      available: ["/tmp/w/AGENTS.md"],
      items: [],
      removed: [],
      locked: [],
    });
    expect(context[0]).toEqual({ key: "/tmp/w/AGENTS.md", treePath: "/tmp/w/AGENTS.md", tooltip: "/tmp/w/AGENTS.md", label: "AGENTS.md" });
    const subagents = pathEntriesOf("subagents", {
      available: ["worker"],
      items: [],
      removed: [],
      locked: [],
    });
    expect(subagents[0]!.treePath).toBe("worker");
  });

  test("tools：平铺条目（名字即行，无树）", () => {
    const entries = flatEntriesOf({ available: ["read", "bash"], items: [], removed: [], locked: [] });
    expect(entries.map((item) => item.key)).toEqual(["read", "bash"]);
    // 无分隔符 → 顶层散叶（平铺列表）
    expect(buildPathTree(entries).every((node) => node.children.length === 0)).toBe(true);
  });

  test("dirnameOf：两种分隔符；无目录段回空串", () => {
    expect(dirnameOf("/a/b/SKILL.md")).toBe("/a/b");
    expect(dirnameOf("C:\\a\\SKILL.md")).toBe("C:\\a");
    expect(dirnameOf("solo.md")).toBe("");
  });
});
