/**
 * DAG 泳道图单测：refs 解析（HEAD/分支/远程/tag）、泳道分配（线性链、
 * 分叉、merge、多路收束、lane 复用、截断 open 边）、SVG 折线几何。
 * 纯函数直测 + 假桥驱动 createGitApi 的字段归一化与 dev DAG 夹具。
 */
import { describe, expect, test } from "bun:test";
import { FakeCodespaceBridge } from "./bridge/fake";
import { createRpc } from "./bridge/rpc";
import { devCommits } from "./bridge/dev";
import { createGitApi } from "./git";
import {
  GRAPH_METRICS,
  assignLanes,
  edgePoints,
  graphWidth,
  laneX,
  parseRefs,
  rowY,
  type GraphCommit,
} from "./log-graph";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 简写一条提交（拓扑序列表里用） */
function commit(hash: string, ...parents: string[]): GraphCommit {
  return { hash, parents };
}

describe("parseRefs", () => {
  test("空串 / 纯空白 → 空数组", () => {
    expect(parseRefs("")).toEqual([]);
    expect(parseRefs(" , ")).toEqual([]);
  });

  test("HEAD -> main + 远程 + tag：种类与名字", () => {
    expect(parseRefs("HEAD -> main, origin/main, tag: v1.0")).toEqual([
      { kind: "head", name: "main" },
      { kind: "remote", name: "origin/main" },
      { kind: "tag", name: "v1.0" },
    ]);
  });

  test("detached HEAD：head 芯片名字是 HEAD", () => {
    expect(parseRefs("HEAD, tag: v2")).toEqual([
      { kind: "head", name: "HEAD" },
      { kind: "tag", name: "v2" },
    ]);
  });

  test("本地分支名含斜杠（feat/x）不误判为远程；remotes 可扩展", () => {
    expect(parseRefs("feat/log-graph, upstream/dev")).toEqual([
      { kind: "branch", name: "feat/log-graph" },
      { kind: "branch", name: "upstream/dev" },
    ]);
    expect(parseRefs("feat/log-graph, upstream/dev", ["origin", "upstream"])).toEqual([
      { kind: "branch", name: "feat/log-graph" },
      { kind: "remote", name: "upstream/dev" },
    ]);
  });

  test("grafted（浅克隆标记）丢弃；空白容忍", () => {
    expect(parseRefs(" grafted , main ")).toEqual([{ kind: "branch", name: "main" }]);
  });
});

describe("assignLanes", () => {
  test("空列表 → 空布局", () => {
    expect(assignLanes([])).toEqual({ nodes: [], edges: [], laneCount: 0 });
  });

  test("线性链：全部 lane 0，边都是直道，根提交无出边", () => {
    const layout = assignLanes([commit("c", "b"), commit("b", "a"), commit("a")]);
    expect(layout.laneCount).toBe(1);
    expect(layout.nodes.map((node) => [node.row, node.lane])).toEqual([
      [0, 0],
      [1, 0],
      [2, 0],
    ]);
    expect(layout.edges).toEqual([
      { fromRow: 0, fromLane: 0, viaLane: 0, toRow: 1, toLane: 0, color: 0, open: false },
      { fromRow: 1, fromLane: 0, viaLane: 0, toRow: 2, toLane: 0, color: 0, open: false },
    ]);
  });

  test("菱形分叉 + merge：第二父开新 lane，汇合点两列收束", () => {
    // M = merge(B, F)；B、F 都指向根 A
    const layout = assignLanes([commit("M", "B", "F"), commit("B", "A"), commit("F", "A"), commit("A")]);
    expect(layout.laneCount).toBe(2);
    expect(layout.nodes.map((node) => node.lane)).toEqual([0, 0, 1, 0]);
    // merge 的第二父边：从 M(0,0) 斜入预约列 1，直达 F(2,1)
    expect(layout.edges[1]).toEqual({
      fromRow: 0,
      fromLane: 0,
      viaLane: 1,
      toRow: 2,
      toLane: 1,
      color: 1,
      open: false,
    });
    // F→A 收束：垂直段在列 1，最后斜入 A 所在列 0
    expect(layout.edges[3]).toMatchObject({ fromRow: 2, fromLane: 1, viaLane: 1, toRow: 3, toLane: 0 });
  });

  test("lane 复用：分支收束后新分叉回到空出的列，列数不膨胀", () => {
    const layout = assignLanes([
      commit("M2", "B2", "F2"),
      commit("B2", "M1"),
      commit("F2", "M1"),
      commit("M1", "B1", "F1"),
      commit("B1", "A"),
      commit("F1", "A"),
      commit("A"),
    ]);
    expect(layout.laneCount).toBe(2);
    expect(layout.nodes.map((node) => node.lane)).toEqual([0, 0, 1, 0, 0, 1, 0]);
  });

  test("同一父被多路预约：最左预约列落节点，其余边收束斜入", () => {
    // M1 第二父预约 H 于列 1；M2 第一父把 H 预约在自己列 2 → H 落列 1
    const layout = assignLanes([commit("M1", "P", "H"), commit("M2", "H", "Q"), commit("P"), commit("H"), commit("Q")]);
    const h = layout.nodes.find((node) => node.hash === "H")!;
    expect([h.row, h.lane]).toEqual([3, 1]);
    const m2h = layout.edges.find((edge) => edge.fromRow === 1 && edge.toRow === 3)!;
    expect(m2h).toMatchObject({ fromLane: 2, viaLane: 2, toLane: 1, open: false });
  });

  test("octopus merge：三个父各占一列", () => {
    const layout = assignLanes([commit("M", "P1", "P2", "P3"), commit("P1"), commit("P2"), commit("P3")]);
    expect(layout.laneCount).toBe(3);
    expect(layout.edges.map((edge) => edge.viaLane)).toEqual([0, 1, 2]);
  });

  test("父被 limit 截断：open 边画到图底虚拟行（toRow = 提交数）", () => {
    const layout = assignLanes([commit("c", "missing")]);
    expect(layout.edges).toEqual([
      { fromRow: 0, fromLane: 0, viaLane: 0, toRow: 1, toLane: 0, color: 0, open: true },
    ]);
    expect(layout.laneCount).toBe(1);
  });

  test("着色按列号循环调色板", () => {
    const layout = assignLanes([commit("M", "P1", "P2", "P3", "P4", "P5", "P6", "P7"), commit("P1")]);
    expect(layout.nodes[0]!.color).toBe(0);
    // 第 7 个父占列 6 → 调色板回绕到 0
    expect(layout.edges.map((edge) => edge.color)).toEqual([0, 1, 2, 3, 4, 5, 0]);
  });
});

describe("SVG 几何", () => {
  test("graphWidth：0 列 = 0；1 列 = 两侧留白；每多一列加一个间距", () => {
    expect(graphWidth(0)).toBe(0);
    expect(graphWidth(1)).toBe(GRAPH_METRICS.offsetX * 2);
    expect(graphWidth(3)).toBe(GRAPH_METRICS.offsetX * 2 + 2 * GRAPH_METRICS.laneWidth);
  });

  test("laneX / rowY：圆心坐标", () => {
    expect(laneX(0)).toBe(GRAPH_METRICS.offsetX);
    expect(laneX(2)).toBe(GRAPH_METRICS.offsetX + 2 * GRAPH_METRICS.laneWidth);
    expect(rowY(0)).toBe(GRAPH_METRICS.rowHeight / 2);
    expect(rowY(3)).toBe(GRAPH_METRICS.rowHeight / 2 + 3 * GRAPH_METRICS.rowHeight);
  });

  test("直道边：两点垂直线", () => {
    const points = edgePoints({ fromRow: 0, fromLane: 0, viaLane: 0, toRow: 2, toLane: 0, color: 0, open: false });
    expect(points).toEqual([
      [laneX(0), rowY(0)],
      [laneX(0), rowY(2)],
    ]);
  });

  test("相邻行：子 → 父直连一段（斜线），不走预约列折线", () => {
    const points = edgePoints({ fromRow: 0, fromLane: 0, viaLane: 1, toRow: 1, toLane: 1, color: 1, open: false });
    expect(points).toEqual([
      [laneX(0), rowY(0)],
      [laneX(1), rowY(1)],
    ]);
  });

  test("跨行分叉：先斜入预约列，再走直道", () => {
    const points = edgePoints({ fromRow: 0, fromLane: 0, viaLane: 1, toRow: 3, toLane: 1, color: 1, open: false });
    expect(points).toEqual([
      [laneX(0), rowY(0)],
      [laneX(1), rowY(1)],
      [laneX(1), rowY(3)],
    ]);
  });

  test("跨行收束：直道走完最后一步斜入父列", () => {
    const points = edgePoints({ fromRow: 1, fromLane: 2, viaLane: 2, toRow: 4, toLane: 1, color: 2, open: false });
    expect(points).toEqual([
      [laneX(2), rowY(1)],
      [laneX(2), rowY(3)],
      [laneX(1), rowY(4)],
    ]);
  });

  test("open 边终点在图底虚拟行（y 超出 SVG 高度即被裁剪）", () => {
    const points = edgePoints({ fromRow: 0, fromLane: 0, viaLane: 0, toRow: 1, toLane: 0, color: 0, open: true });
    expect(points[points.length - 1]![1]).toBe(rowY(1));
  });
});

describe("假桥集成", () => {
  test("createGitApi.log 归一化：旧宿主缺 parents/refs 补空值，非法父项剔除", async () => {
    const bridge = new FakeCodespaceBridge("/repo");
    const rpc = createRpc(bridge, { timeoutMs: 500 });
    const api = createGitApi(rpc);
    const pending = api.log("", 100);
    bridge.emitResponse(bridge.requests[0]!.id, {
      ok: true,
      commits: [
        { hash: "a", author: "A", date: "2026-01-01T00:00:00Z", subject: "s" },
        { hash: "b", author: "B", date: "2026-01-01T00:00:00Z", subject: "t", parents: ["a", 42], refs: "main" },
      ],
    });
    const commits = await pending;
    expect(commits[0]).toMatchObject({ parents: [], refs: "" });
    expect(commits[1]).toMatchObject({ parents: ["a"], refs: "main" });
    rpc.dispose();
  });

  test("dev DAG 夹具：拓扑序合法，泳道布局含分叉/merge/收束", () => {
    const commits = devCommits();
    // 拓扑序：父一定在子之后
    const seen = new Set<string>();
    for (const one of commits) {
      for (const parent of one.parents) expect(seen.has(parent)).toBe(false);
      seen.add(one.hash);
    }
    const layout = assignLanes(commits);
    expect(layout.nodes.length).toBe(7);
    expect(layout.laneCount).toBe(2);
    expect(layout.nodes.map((node) => node.lane)).toEqual([0, 0, 1, 1, 0, 0, 0]);
    expect(layout.edges.every((edge) => !edge.open)).toBe(true);
    // 收束：feature 列（1）的边最终斜入 main 列（0）的汇合提交
    const converge = layout.edges.filter((edge) => edge.viaLane === 1 && edge.toLane === 0);
    expect(converge.length).toBe(1);
    expect(parseRefs(commits[0]!.refs)).toEqual([
      { kind: "head", name: "main" },
      { kind: "remote", name: "origin/main" },
    ]);
  });

  test("HistorySession 走假桥拿 dev DAG：快照落账带 parents/refs", async () => {
    const { HistorySession } = await import("./git-session");
    const bridge = new FakeCodespaceBridge("/repo");
    const rpc = createRpc(bridge, { timeoutMs: 500 });
    const api = createGitApi(rpc);
    const session = new HistorySession(api, "");
    session.start();
    expect(bridge.requests[0]).toMatchObject({ method: "gitLog", params: { path: "", limit: 100 } });
    const commits = devCommits().map(({ paths: _paths, ...rest }) => rest);
    bridge.emitResponse(bridge.requests[0]!.id, { ok: true, commits });
    await sleep(0);
    const snapshot = session.getSnapshot();
    expect(snapshot.phase).toBe("ready");
    expect(snapshot.commits.length).toBe(7);
    expect(snapshot.commits[1]!.parents.length).toBe(2);
    session.stop();
    rpc.dispose();
  });
});
