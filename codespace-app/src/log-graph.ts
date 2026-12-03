/**
 * 提交 DAG 的泳道布局与 refs 解析（clean-room 自实现，不参考上游源码）。
 * 纯函数，不认识 React / 桥 / SVG DOM，bun test 直接测。
 *
 * 泳道算法（经典 git graph 布局的「活跃 lane 表」变体）：
 *  - 输入是拓扑序提交（父一定在子之后，宿主 --topo-order 保证）。
 *  - lanes[k] 记录第 k 列当前「等待的提交哈希」（null = 空闲）。
 *  - 处理一条提交：找出所有等待它的列，最左列落节点，其余列收束（清空）；
 *    没有等待列（分支 tip）则占第一个空闲列。
 *  - 第一父继承本列（主线走直道）；merge 的其余父：已有列等待它就复用，
 *    否则占一个空闲列——分叉即在此产生。根提交（无父）让本列收束。
 *  - 边在第二遍生成：子 → 父，垂直段走在「预约列」（viaLane）里。预约列
 *    从预约起一直被该父哈希占住，直到父落节点，所以中途不会被别的提交
 *    占用——这保证折线不穿过无关节点。父被 limit 截断时画到图底（open）。
 *  - 着色按列号循环调色板（CSS 变量 --graph-lane-0..5，浅深两套）。
 */

// --- refs 解析 ----------------------------------------------------------------

export type RefKind = "head" | "branch" | "remote" | "tag";

export interface ParsedRef {
  kind: RefKind;
  /** head 挂分支时是分支名；detached 时是 "HEAD"；tag 是 tag 名（剥掉 "tag: "） */
  name: string;
}

/**
 * 解析 git 装饰原始串（%D），如 "HEAD -> main, origin/main, tag: v1.0"。
 * 远程判定：名字含 "/" 且首段在 remotes 列表里才算远程——本地分支名
 * 允许含斜杠（feat/xxx），不能一刀切按斜杠分。宿主契约暂不给远程列表，
 * 默认 origin（最常见的唯一远程）；调用方可传已知远程名扩展。
 * "grafted"（浅克隆标记）等非 ref 装饰丢弃。
 */
export function parseRefs(refs: string, remotes: readonly string[] = ["origin"]): ParsedRef[] {
  const out: ParsedRef[] = [];
  for (const raw of refs.split(",")) {
    const entry = raw.trim();
    if (!entry || entry === "grafted") continue;
    if (entry === "HEAD") {
      out.push({ kind: "head", name: "HEAD" });
      continue;
    }
    if (entry.startsWith("HEAD -> ")) {
      out.push({ kind: "head", name: entry.slice("HEAD -> ".length).trim() });
      continue;
    }
    if (entry.startsWith("tag: ")) {
      const name = entry.slice("tag: ".length).trim();
      if (name) out.push({ kind: "tag", name });
      continue;
    }
    const slash = entry.indexOf("/");
    if (slash > 0 && remotes.includes(entry.slice(0, slash))) {
      out.push({ kind: "remote", name: entry });
    } else {
      out.push({ kind: "branch", name: entry });
    }
  }
  return out;
}

// --- 泳道分配 ----------------------------------------------------------------

/** 算法只关心 DAG 形状：哈希 + 父哈希（拓扑序） */
export interface GraphCommit {
  hash: string;
  parents: readonly string[];
}

export interface LaneNode {
  hash: string;
  /** 行号（0 起，与输入序一致） */
  row: number;
  /** 列号（0 起，最左主线） */
  lane: number;
  /** 调色板下标（lane % LANE_COLOR_COUNT） */
  color: number;
}

export interface LaneEdge {
  /** 子提交行 / 列（边的起点，节点圆心） */
  fromRow: number;
  fromLane: number;
  /** 垂直段所在列（预约列）：merge 斜出、收束斜入都以它为干线 */
  viaLane: number;
  /** 父提交行 / 列；open 时 toRow = 提交数（图底虚拟行）、toLane = viaLane */
  toRow: number;
  toLane: number;
  color: number;
  /** 父被 limit 截断（不在输入里）：画到图底表示历史延续 */
  open: boolean;
}

export interface LaneLayout {
  nodes: LaneNode[];
  edges: LaneEdge[];
  /** 高水位列数（SVG 宽度依据） */
  laneCount: number;
}

/** 调色板循环长度（与 app.css 的 --graph-lane-0..5 对齐） */
export const LANE_COLOR_COUNT = 6;

/**
 * 拓扑序提交 → 泳道布局。要求父在子之后（--topo-order）；乱序输入不抛错，
 * 但父若先于子出现，边会退化为 open（防御性，正常契约不会发生）。
 */
export function assignLanes(commits: readonly GraphCommit[]): LaneLayout {
  /** 每列等待的提交哈希；null = 空闲可复用 */
  const lanes: (string | null)[] = [];
  const nodes: LaneNode[] = [];
  const position = new Map<string, { row: number; lane: number }>();
  const pending: { fromRow: number; fromLane: number; viaLane: number; parent: string }[] = [];
  let laneCount = 0;

  const firstFree = (): number => {
    const index = lanes.indexOf(null);
    if (index !== -1) return index;
    lanes.push(null);
    return lanes.length - 1;
  };

  commits.forEach((commit, row) => {
    // 找所有等待本提交的列：最左列落节点，其余列收束
    const awaiting: number[] = [];
    for (let k = 0; k < lanes.length; k += 1) if (lanes[k] === commit.hash) awaiting.push(k);
    let lane: number;
    if (awaiting.length > 0) {
      lane = awaiting[0]!;
      for (const k of awaiting) lanes[k] = null;
    } else {
      lane = firstFree();
    }

    // 父预约：第一父继承本列；其余父复用已有预约或占空闲列（分叉）
    commit.parents.forEach((parent, index) => {
      let viaLane: number;
      if (index === 0) {
        viaLane = lane;
        lanes[lane] = parent;
      } else {
        const existing = lanes.indexOf(parent);
        viaLane = existing !== -1 ? existing : firstFree();
        lanes[viaLane] = parent;
      }
      pending.push({ fromRow: row, fromLane: lane, viaLane, parent });
    });

    nodes.push({ hash: commit.hash, row, lane, color: lane % LANE_COLOR_COUNT });
    position.set(commit.hash, { row, lane });

    // 高水位：本行列 + 处理完后仍被占用的最高列
    let high = lane + 1;
    for (let k = lanes.length - 1; k >= 0; k -= 1) {
      if (lanes[k] !== null) {
        high = Math.max(high, k + 1);
        break;
      }
    }
    laneCount = Math.max(laneCount, high);
  });

  const edges: LaneEdge[] = pending.map((edge) => {
    const target = position.get(edge.parent);
    return {
      fromRow: edge.fromRow,
      fromLane: edge.fromLane,
      viaLane: edge.viaLane,
      toRow: target ? target.row : commits.length,
      toLane: target ? target.lane : edge.viaLane,
      color: edge.viaLane % LANE_COLOR_COUNT,
      open: !target,
    };
  });
  return { nodes, edges, laneCount };
}

// --- SVG 几何（纯坐标，渲染面只画不算） ----------------------------------------

export interface GraphMetrics {
  /** 相邻列间距（px） */
  laneWidth: number;
  /** 行高（px）：历史行 CSS 高度必须与它一致 */
  rowHeight: number;
  /** 第 0 列圆心 x / 第 0 行圆心 y（px） */
  offsetX: number;
  offsetY: number;
}

/** 与 app.css 的 .graph-commit-row 高度对齐的行高常量 */
export const GRAPH_ROW_HEIGHT = 64;
export const GRAPH_LANE_WIDTH = 14;
export const GRAPH_OFFSET_X = 14;
export const GRAPH_NODE_RADIUS = 3.5;

export const GRAPH_METRICS: GraphMetrics = {
  laneWidth: GRAPH_LANE_WIDTH,
  rowHeight: GRAPH_ROW_HEIGHT,
  offsetX: GRAPH_OFFSET_X,
  offsetY: GRAPH_ROW_HEIGHT / 2,
};

/** 图列总宽（px）：行文字的 padding-left 依据；无列 = 0 */
export function graphWidth(laneCount: number, metrics: GraphMetrics = GRAPH_METRICS): number {
  return laneCount <= 0 ? 0 : metrics.offsetX * 2 + (laneCount - 1) * metrics.laneWidth;
}

export function laneX(lane: number, metrics: GraphMetrics = GRAPH_METRICS): number {
  return metrics.offsetX + lane * metrics.laneWidth;
}

export function rowY(row: number, metrics: GraphMetrics = GRAPH_METRICS): number {
  return metrics.offsetY + row * metrics.rowHeight;
}

/**
 * 边的折线顶点（SVG polyline points）。规则：
 *  - 相邻行（toRow = fromRow+1）：子 → 父直连一段（斜线或直线）。
 *  - 跨行：先斜入预约列（viaLane ≠ fromLane 时），沿预约列走直道，
 *    最后一步斜入父节点所在列（toLane ≠ viaLane 时，多路收束）。
 *  - open 边的终点是图底虚拟行（y 超出 SVG 高度，被裁剪即「延续」语义）。
 */
export function edgePoints(edge: LaneEdge, metrics: GraphMetrics = GRAPH_METRICS): [number, number][] {
  const points: [number, number][] = [[laneX(edge.fromLane, metrics), rowY(edge.fromRow, metrics)]];
  if (edge.toRow === edge.fromRow + 1) {
    points.push([laneX(edge.toLane, metrics), rowY(edge.toRow, metrics)]);
    return points;
  }
  if (edge.viaLane !== edge.fromLane) points.push([laneX(edge.viaLane, metrics), rowY(edge.fromRow + 1, metrics)]);
  if (edge.toLane !== edge.viaLane) points.push([laneX(edge.viaLane, metrics), rowY(edge.toRow - 1, metrics)]);
  points.push([laneX(edge.toLane, metrics), rowY(edge.toRow, metrics)]);
  return points;
}
