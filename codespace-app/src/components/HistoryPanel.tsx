/**
 * 历史面板：选中文件 = 该文件的提交列表（gitLog(path)）；未选中文件 =
 * 仓库级 DAG 泳道图（gitLog("") 走 --all --topo-order，全分支拓扑序）。
 * 两种模式的提交都可点击 → 主区 CommitDiffView：文件历史看该提交对该
 * 文件的 diff；仓库级提交 path 传空串，gitShow 展全提交 diff。
 *
 * 文件历史保持线性列表：log -- path 经过历史简化，通常近线性，泳道图
 * 收益小；DAG 图只在仓库级历史渲染（泳道算法见 log-graph.ts，纯函数）。
 *
 * 渲染：行仍是 HTML button（固定行高 GRAPH_ROW_HEIGHT），一张绝对定位
 * 的 SVG 覆盖在左侧图列上画边与节点（pointer-events:none，不挡点击）。
 * 坐标全部来自 log-graph.ts 的纯几何函数，CSS 行高与常量对齐。
 */
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { GitApi } from "../git";
import type { GitCommit } from "../bridge/types";
import { relativeDate, shortHash } from "../git";
import { HistorySession } from "../git-session";
import {
  GRAPH_NODE_RADIUS,
  GRAPH_ROW_HEIGHT,
  assignLanes,
  edgePoints,
  graphWidth,
  laneX,
  parseRefs,
  rowY,
} from "../log-graph";
import { baseName } from "../tree";

interface HistoryPanelProps {
  api: GitApi;
  /** 空串 = 仓库级历史（DAG 泳道图） */
  path: string;
  statusToken: number;
  /** 当前选中的提交 hash（高亮）；无选择 = null */
  selectedHash: string | null;
  /** 点提交 → 主区提交 diff */
  onSelectCommit(commit: GitCommit): void;
}

/** refs 芯片组：HEAD（醒目）/ 本地分支 / 远程分支 / tag */
function RefChips({ refs }: { refs: string }) {
  const parsed = parseRefs(refs);
  if (parsed.length === 0) return null;
  return (
    <span className="commit-refs">
      {parsed.map((ref, index) => {
        const label = ref.kind === "head" && ref.name !== "HEAD" ? `HEAD → ${ref.name}` : ref.name;
        const title =
          ref.kind === "head"
            ? ref.name === "HEAD"
              ? "detached HEAD"
              : `当前分支：${ref.name}`
            : ref.kind === "tag"
              ? `标签：${ref.name}`
              : ref.kind === "remote"
                ? `远程分支：${ref.name}`
                : `本地分支：${ref.name}`;
        return (
          <span key={`${index}:${ref.kind}:${ref.name}`} className={`ref-chip ref-${ref.kind}`} title={title}>
            {label}
          </span>
        );
      })}
    </span>
  );
}

export function HistoryPanel({ api, path, statusToken, selectedHash, onSelectCommit }: HistoryPanelProps) {
  const session = useMemo(() => new HistorySession(api, path), [api, path]);
  // gitStatus 刷新可能伴随新提交 → 重载；换会话时 start 已加载，对账基准同步重置
  const lastStatusToken = useRef(statusToken);
  useEffect(() => {
    lastStatusToken.current = statusToken;
    session.start();
    return () => session.stop();
  }, [session]);

  useEffect(() => {
    if (lastStatusToken.current !== statusToken) {
      lastStatusToken.current = statusToken;
      session.reload();
    }
  }, [session, statusToken]);

  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  // 泳道布局只在仓库级历史算（文件历史线性列表不需要）
  const layout = useMemo(() => (path ? null : assignLanes(snapshot.commits)), [path, snapshot.commits]);
  const width = layout ? graphWidth(layout.laneCount) : 0;

  return (
    <div className="history">
      <div className="changes-toolbar">
        <span className="history-title" title={path || "仓库历史"}>
          {path ? `历史 — ${baseName(path)}` : "仓库历史"}
        </span>
        <button type="button" className="icon-button" title="刷新历史" onClick={() => session.reload()}>
          ↻
        </button>
      </div>
      {snapshot.phase === "loading" && <div className="side-note">读取提交历史…</div>}
      {snapshot.phase === "error" && (
        <div className="side-note side-error">
          <span>{snapshot.error}</span>
          <button type="button" className="tree-retry" onClick={() => session.reload()}>
            重试
          </button>
        </div>
      )}
      {snapshot.phase === "ready" && snapshot.commits.length === 0 && <div className="side-note">暂无提交历史</div>}
      {layout && snapshot.commits.length > 0 ? (
        <div className="history-graph">
          <svg
            className="history-graph-svg"
            width={width}
            height={snapshot.commits.length * GRAPH_ROW_HEIGHT}
            aria-hidden="true"
          >
            {layout.edges.map((edge, index) => (
              <polyline
                key={`e${index}`}
                points={edgePoints(edge)
                  .map(([x, y]) => `${x},${y}`)
                  .join(" ")}
                fill="none"
                stroke={`var(--graph-lane-${edge.color})`}
                strokeWidth={1.5}
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeDasharray={edge.open ? "3 3" : undefined}
              />
            ))}
            {layout.nodes.map((node) => (
              <circle
                key={node.hash}
                cx={laneX(node.lane)}
                cy={rowY(node.row)}
                r={GRAPH_NODE_RADIUS}
                fill="var(--bg)"
                stroke={`var(--graph-lane-${node.color})`}
                strokeWidth={1.5}
              />
            ))}
          </svg>
          {snapshot.commits.map((commit) => (
            <button
              key={commit.hash}
              type="button"
              className={`commit-row commit-button graph-commit-row${selectedHash === commit.hash ? " selected" : ""}`}
              style={{ height: GRAPH_ROW_HEIGHT, paddingLeft: width + 8 }}
              title={`${commit.hash}\n${commit.date}\n点击查看该提交的完整 diff`}
              aria-pressed={selectedHash === commit.hash}
              onClick={() => onSelectCommit(commit)}
            >
              <div className="commit-head">
                <code className="commit-hash">{shortHash(commit.hash)}</code>
                <RefChips refs={commit.refs} />
                <span className="commit-date">{relativeDate(commit.date)}</span>
              </div>
              <div className="commit-subject">{commit.subject}</div>
              <div className="commit-author">{commit.author}</div>
            </button>
          ))}
        </div>
      ) : (
        snapshot.commits.map((commit) => (
          <button
            key={commit.hash}
            type="button"
            className={`commit-row commit-button${selectedHash === commit.hash ? " selected" : ""}`}
            title={`${commit.hash}\n${commit.date}\n点击查看该提交对此文件的 diff`}
            aria-pressed={selectedHash === commit.hash}
            onClick={() => onSelectCommit(commit)}
          >
            <div className="commit-head">
              <code className="commit-hash">{shortHash(commit.hash)}</code>
              <span className="commit-date">{relativeDate(commit.date)}</span>
            </div>
            <div className="commit-subject">{commit.subject}</div>
            <div className="commit-author">{commit.author}</div>
          </button>
        ))
      )}
    </div>
  );
}
