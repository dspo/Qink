/**
 * 六面树/列表的分组纯函数测试（issue_24 + 来源三级分组）：groupByOrigin 的
 * 三级结构（面 → 作用域 → 提供方 → 条目）、id 形状、作用域次序与只画非空、
 * 单提供方省略规则、提供方按首次出现排序、「其他」组（缺条/形状不对）、无
 * origins 平铺、MCP server→工具树、mcps 分组行的 server 粒度批量键、tri-state
 * 批量键穿透分组行、定稿态剪除、六面条目源（skills tooltip 全路径、扩展匿名
 * 滤除、上下文多行平铺绝对路径）。
 * 纯函数进纯函数测，组件行为在 loadout.test.tsx。
 */
import { describe, expect, test } from "bun:test";
import type { LoadoutOrigin } from "@steer/pi-contracts";
import {
  activeLeafKeys,
  activeServerKeys,
  buildMcpTree,
  flatEntriesOf,
  flatNodesOf,
  groupByOrigin,
  hasLockedLeaf,
  leafNodesOf,
  pathEntriesOf,
  pruneRemoved,
  removedLeafKeys,
  removedServerKeys,
  shortMcpToolName,
  subtreeStats,
} from "./loadout-tree";

/** 条目速记：key 即 tooltip（组件侧 pathEntriesOf 负责真实映射） */
function entry(key: string, tooltip = key, label = key) {
  return { key, tooltip, label };
}

/** 来源速记：约定目录（ecosystem） */
function eco(scope: "project" | "user", id: string, label = id): LoadoutOrigin {
  return { scope, kind: "ecosystem", id, label, detail: id };
}

const BUILTIN: LoadoutOrigin = { scope: "builtin", kind: "builtin", id: "builtin" };
const PKG: LoadoutOrigin = { scope: "user", kind: "package", id: "npm:@x/pkg@1.0.0", label: "@x/pkg", via: "npm" };

/** 一组条目的叶子节点（组件侧 leafNodesOf 的直通道） */
function leaves(...keys: string[]) {
  return leafNodesOf(keys.map((key) => entry(key)));
}

describe("来源三级分组（groupByOrigin）", () => {
  test("三级结构与 id：作用域行 scope:<scope> → 提供方行 provider:<scope>:<origin.id> → 条目叶子", () => {
    const tree = groupByOrigin(leaves("gamma", "alpha"), {
      alpha: eco("user", "/h/.agents/skills", "~/.agents/skills"),
      gamma: eco("project", "/p/.agents/skills", ".agents/skills"),
    });
    // 作用域次序：项目 → 用户；只画非空
    expect(tree.map((scope) => scope.id)).toEqual(["scope:project", "scope:user"]);
    expect(tree.map((scope) => scope.scope)).toEqual(["project", "user"]);
    // 项目作用域单提供方：省略规则——条目直接挂作用域行，origin 带上供说明
    const project = tree[0]!;
    expect(project.children.map((leaf) => leaf.id)).toEqual(["gamma"]);
    expect(project.origin).toEqual(eco("project", "/p/.agents/skills", ".agents/skills"));
    // 用户作用域单提供方同省略
    const user = tree[1]!;
    expect(user.children.map((leaf) => leaf.id)).toEqual(["alpha"]);
    expect(user.origin?.id).toBe("/h/.agents/skills");
    // 条目叶子保持原 id（编辑载荷名）与 tooltip
    expect(user.children[0]!.path).toBe("alpha");
  });

  test("多提供方：提供方行按条目首次出现的次序，条目保持目录序", () => {
    const tree = groupByOrigin(leaves("beta", "alpha", "gamma", "delta"), {
      beta: PKG,
      alpha: eco("user", "/h/.agents/skills"),
      gamma: PKG,
      delta: eco("user", "/h/.agents/skills"),
    });
    expect(tree).toHaveLength(1);
    const user = tree[0]!;
    expect(user.scope).toBe("user");
    // 两个提供方都不省略：ecosystem 首现（beta 先于 alpha？不——beta 在前）…
    // 条目序是 beta, alpha, gamma, delta：PKG 首现于 beta、目录首现于 alpha
    expect(user.children.map((provider) => provider.id)).toEqual([
      "provider:user:npm:@x/pkg@1.0.0",
      "provider:user:/h/.agents/skills",
    ]);
    // 各提供方下的条目保持目录序
    expect(user.children[0]!.children.map((leaf) => leaf.id)).toEqual(["beta", "gamma"]);
    expect(user.children[1]!.children.map((leaf) => leaf.id)).toEqual(["alpha", "delta"]);
    // 提供方行的形状：label 用显示名、path = tooltip（detail ?? id）、origin 在场
    const pkg = user.children[0]!;
    expect(pkg.label).toBe("@x/pkg");
    expect(pkg.path).toBe(PKG.detail ?? PKG.id);
    expect(pkg.origin).toEqual(PKG);
  });

  test("提供方行的标签：ecosystem/package 用 origin.label；extension 匿名与 builtin 留空由组件本地化", () => {
    const tree = groupByOrigin(leaves("t1", "t2", "t3"), {
      t1: { scope: "builtin", kind: "builtin", id: "builtin" },
      t2: { scope: "builtin", kind: "extension", id: "<inline:7>" },
      t3: { scope: "builtin", kind: "extension", id: "<inline:zu:ask>" },
    });
    const providers = tree[0]!.children;
    // builtin 作用域双提供方：内置 + 匿名 inline（首现序：t1 → t2）
    expect(providers[0]!.label).toBe("");
    expect(providers[0]!.path).toBe("builtin");
    expect(providers[1]!.label).toBe("");
    // 有可读名的扩展用 extensionLabel 的口径
    const tree2 = groupByOrigin(leaves("t3"), { t3: { scope: "builtin", kind: "extension", id: "<inline:zu:ask>" } });
    // 单提供方省略：没有提供方行，挂在作用域行上
    expect(tree2[0]!.children.map((leaf) => leaf.id)).toEqual(["t3"]);
  });

  test("tooltip：提供方行 path = origin.detail ?? origin.id；作用域行 path 空串（不出 tooltip）", () => {
    const tree = groupByOrigin(leaves("a", "b"), {
      a: { scope: "project", kind: "ecosystem", id: "/p/exts", label: ".pi/extensions" },
      b: { scope: "project", kind: "package", id: "git:x", detail: "/cache/x" },
    });
    expect(tree[0]!.path).toBe("");
    expect(tree[0]!.children[0]!.path).toBe("/p/exts");
    expect(tree[0]!.children[1]!.path).toBe("/cache/x");
  });

  test("「其他」组：origins 缺条或形状不对的条目殿后归组，不猜来源", () => {
    const tree = groupByOrigin(leaves("good", "missing", "badscope", "badkind"), {
      good: eco("user", "/h/x"),
      badscope: { ...BUILTIN, scope: "elsewhere" as unknown as LoadoutOrigin["scope"] },
      badkind: { ...BUILTIN, kind: "alien" as unknown as LoadoutOrigin["kind"] },
    });
    expect(tree.map((scope) => scope.id)).toEqual(["scope:user", "scope:other"]);
    const other = tree[1]!;
    expect(other.scope).toBe("other");
    expect(other.origin).toBeUndefined();
    expect(other.children.map((leaf) => leaf.id)).toEqual(["missing", "badscope", "badkind"]);
    // 缺条名的条目没有提供方行，「其他」作用域行也没有说明文字的 origin
    expect(other.children.every((leaf) => leaf.children.length === 0)).toBe(true);
  });

  test("无 origins（旧后端）：条目原样平铺，与无来源时代一致", () => {
    const items = leaves("read", "edit");
    expect(groupByOrigin(items, undefined)).toEqual(items);
  });

  test("空目录：没有条目就没有作用域行", () => {
    expect(groupByOrigin([], { ghost: eco("user", "/h/x") })).toEqual([]);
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

  test("来源分组套在 server 节点外：server 名是 origins 的键", () => {
    const mcp = eco("user", "/h/.pi/agent/mcp.json", "~/.pi/agent/mcp.json");
    const tree = groupByOrigin(buildMcpTree(["github", "sqlite"], undefined), { github: mcp, sqlite: mcp });
    // 单提供方省略：server 直接挂作用域行下
    expect(tree).toHaveLength(1);
    expect(tree[0]!.id).toBe("scope:user");
    expect(tree[0]!.origin?.id).toBe("/h/.pi/agent/mcp.json");
    expect(tree[0]!.children.map((server) => server.id)).toEqual(["github", "sqlite"]);
  });

  test("shortMcpToolName：消毒段后的短名（段里带 __ 也取首段之后）", () => {
    expect(shortMcpToolName("mcp__a_b__tool__x")).toBe("tool__x");
    expect(shortMcpToolName("read")).toBe("read");
  });
});

describe("mcps 分组行的 server 粒度批量键", () => {
  /** 固定一组：github（两工具）+ sqlite（两工具）+ bare（无工具叶子） */
  function servers() {
    return buildMcpTree(["github", "sqlite", "bare"], {
      github: ["mcp__github__create_issue", "mcp__github__list_issues"],
      sqlite: ["mcp__sqlite__query", "mcp__sqlite__list_tables"],
    });
  }

  test("activeServerKeys：× 只收还有生效工具（或生效无工具）的 server 名", () => {
    const list = servers();
    const removedServers = new Set<string>();
    const removedTools = new Set<string>();
    const locked = new Set<string>();
    // removed 与组件侧 removedLikeOf 同口径的组合判据（工具键或其 server 名任一命中）
    const removedLike = {
      has: (key: string) =>
        removedTools.has(key) || removedServers.has(key.includes("/") ? key.slice(0, key.indexOf("/")) : key),
    };
    expect(activeServerKeys(list, removedLike, locked)).toEqual(["github", "sqlite", "bare"]);
    // 工具粒度部分移除：github 还有生效工具，server 名照收（× = server 粒度整台移除）
    removedTools.add("github/create_issue");
    expect(activeServerKeys(list, removedLike, locked)).toEqual(["github", "sqlite", "bare"]);
    // 全部工具移除（server 本体未动）：没有生效叶子，不收
    removedTools.add("github/list_issues");
    expect(activeServerKeys(list, removedLike, locked)).toEqual(["sqlite", "bare"]);
    // server 整体移除：无生效叶子，不收
    removedServers.add("sqlite");
    expect(activeServerKeys(list, removedLike, locked)).toEqual(["bare"]);
    // 无工具 server 被锁（防御语义）：不收
    expect(activeServerKeys([list[2]!], removedLike, new Set(["bare"]))).toEqual([]);
  });

  test("removedServerKeys：⟲ 整体移除的 server 送 server 名、部分移除的送工具键", () => {
    const list = servers();
    // 混合态：github 整体移除、sqlite 部分移除、bare 未动
    const keys = removedServerKeys(list, new Set(["github"]), new Set(["sqlite/query"]));
    expect(keys).toEqual(["github", "sqlite/query"]);
    // 全干净：空
    expect(removedServerKeys(list, new Set(), new Set())).toEqual([]);
    // server 整体移除时不夹带它的工具键（哪怕 removedTools 有陈旧条目）
    const stale = removedServerKeys(list, new Set(["github"]), new Set(["github/create_issue"]));
    expect(stale).toEqual(["github"]);
  });
});

describe("tri-state 与批量键集合（穿透分组行）", () => {
  /** 固定一棵：scope:user → [provider:pkg → [one], provider:dir → [two, three]] + scope:other → [four] */
  function grouped() {
    return groupByOrigin(leaves("one", "two", "three", "four"), {
      one: PKG,
      two: eco("user", "/h/dir"),
      three: eco("user", "/h/dir"),
      // four 缺条 → 其他
    });
  }

  test("subtreeStats：分组行的 n/m 按叶子合计（部分移除 warn / 全移除 faint 的底稿）", () => {
    const tree = grouped();
    const user = tree[0]!;
    expect(subtreeStats(user, new Set())).toEqual({ total: 3, off: 0 });
    expect(subtreeStats(user, new Set(["one", "two", "three"]))).toEqual({ total: 3, off: 3 });
    expect(subtreeStats(user, new Set(["two"]))).toEqual({ total: 3, off: 1 });
    // 提供方行只合自己的条目
    expect(subtreeStats(user.children[0]!, new Set(["one"]))).toEqual({ total: 1, off: 1 });
  });

  test("activeLeafKeys：作用域行 × 穿透提供方行只收生效且未锁定的叶子", () => {
    const tree = grouped();
    const user = tree[0]!;
    expect(activeLeafKeys(user, new Set(), new Set()).sort()).toEqual(["one", "three", "two"]);
    expect(activeLeafKeys(user, new Set(["one"]), new Set()).sort()).toEqual(["three", "two"]);
    // 锁定 one：跳过
    expect(activeLeafKeys(user, new Set(), new Set(["one"]))).not.toContain("one");
    // 「其他」组的散叶子照常
    expect(activeLeafKeys(tree[1]!, new Set(), new Set())).toEqual(["four"]);
  });

  test("removedLeafKeys：作用域行 ⟲ 收全部已移除叶子", () => {
    const tree = grouped();
    expect(removedLeafKeys(tree[0]!, new Set(["one", "two"]))).toEqual(["one", "two"]);
    expect(removedLeafKeys(tree[0]!, new Set())).toEqual([]);
  });

  test("hasLockedLeaf：分组行穿透子树看锁定", () => {
    const tree = grouped();
    expect(hasLockedLeaf(tree[0]!, new Set(["three"]))).toBe(true);
    expect(hasLockedLeaf(tree[0]!, new Set())).toBe(false);
  });
});

describe("定稿态剪除（pruneRemoved）", () => {
  test("已移除叶子剪掉；被剪空的提供方行与作用域行整枝消失", () => {
    const tree = groupByOrigin(leaves("keep", "gone", "lost"), {
      keep: eco("user", "/h/dir"),
      gone: eco("user", "/h/dir"),
      lost: eco("project", "/p/dir"),
    });
    const pruned = pruneRemoved(tree, new Set(["gone", "lost"]));
    // 项目作用域被剪空 → 整行消失；用户作用域只剩 keep
    expect(pruned).toHaveLength(1);
    expect(pruned[0]!.id).toBe("scope:user");
    expect(pruned[0]!.children.map((leaf) => leaf.id)).toEqual(["keep"]);
    // 省略的 origin 随行保留
    expect(pruned[0]!.origin?.id).toBe("/h/dir");
  });
});

describe("六面条目源（pathEntriesOf / flatEntriesOf / leafNodesOf / flatNodesOf）", () => {
  test("skills：tooltip = SKILL.md 全路径，叶子 id = 技能名", () => {
    const entries = pathEntriesOf("skills", {
      available: ["alpha", "beta"],
      items: [],
      removed: [],
      locked: [],
      paths: { alpha: "/h/.agents/skills/alpha/SKILL.md", beta: "/p/.agents/skills/beta/SKILL.md" },
    });
    expect(entries).toEqual([
      { key: "alpha", tooltip: "/h/.agents/skills/alpha/SKILL.md", label: "alpha" },
      { key: "beta", tooltip: "/p/.agents/skills/beta/SKILL.md", label: "beta" },
    ]);
    // 压成叶子后 id/label/path 各就各位
    expect(leafNodesOf(entries)[0]).toEqual({
      id: "alpha",
      label: "alpha",
      path: "/h/.agents/skills/alpha/SKILL.md",
      children: [],
    });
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

  test("context：多行平铺的绝对路径——一行一个文件、不分组（同目录的两个文件也不并成目录行）", () => {
    const nodes = flatNodesOf(["/tmp/w/AGENTS.md", "/tmp/w/AGENTS.local.md", "/tmp/other/AGENTS.md"]);
    expect(nodes.map((node) => node.id)).toEqual(["/tmp/w/AGENTS.md", "/tmp/w/AGENTS.local.md", "/tmp/other/AGENTS.md"]);
    // 标签就是整条绝对路径；全是叶子，没有分组行
    expect(nodes.every((node) => node.label === node.id && node.path === node.id && node.children.length === 0)).toBe(true);
    // 文件顺序 = 目录发现序（不重排）
    expect(flatNodesOf(["/b.md", "/a.md"]).map((node) => node.label)).toEqual(["/b.md", "/a.md"]);
  });

  test("subagents：paths 缺名回落名字即路径（builtin 定义给 builtin: 前缀）", () => {
    const subagents = pathEntriesOf("subagents", {
      available: ["worker", "scout"],
      items: [],
      removed: [],
      locked: [],
      paths: { scout: "builtin:scout" },
    });
    expect(subagents.map((item) => item.tooltip)).toEqual(["worker", "builtin:scout"]);
  });

  test("tools：平铺条目（名字即行）", () => {
    const entries = flatEntriesOf({ available: ["read", "bash"], items: [], removed: [], locked: [] });
    expect(entries.map((item) => item.key)).toEqual(["read", "bash"]);
    expect(leafNodesOf(entries).every((node) => node.children.length === 0)).toBe(true);
  });
});
