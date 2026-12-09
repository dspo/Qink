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
 *
 * 交互式 rebase（仅仓库级历史，传 onRebase 时给入口）：列出 HEAD 第一父链
 * 最近 N 条（rebase.ts 纯函数），每行 action 下拉（pick/squash/fixup/drop）
 * + 上移/下移；base 自动取链上最旧提交的父；「应用 rebase」二次确认
 * （警示重写历史）→ gitRebase（经 RebaseSession）；成功随 statusToken 重载
 * log 并收起面板；冲突失败显示错误（宿主已 abort）。
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Glyph } from "@steer/icons";
import { ConfirmDialog } from "@steer/ui/dialog";
import type { GitApi } from "../git";
import type { GitCommit } from "../bridge/types";
import { relativeDate, shortHash } from "../git";
import { HistorySession, type RebaseSnapshot } from "../git-session";
import {
  REBASE_ACTIONS,
  REBASE_ACTION_LABELS,
  buildRebaseTodo,
  headChain,
  initialRebaseEntries,
  moveRebaseEntry,
  rebaseBase,
  rebaseTodoError,
  type RebaseAction,
  type RebaseEntry,
} from "../rebase";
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
  /** 交互式 rebase 写侧快照（仅仓库级历史传；不传则无入口） */
  rebase?: RebaseSnapshot;
  /** 应用 rebase（二次确认后才调；todo 按执行序，最旧在前） */
  onRebase?(base: string, todo: string[]): void;
}

/** 交互式 rebase 面板展开时预取的最近提交数 */
const REBASE_LIMIT = 10;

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

export function HistoryPanel({ api, path, statusToken, selectedHash, onSelectCommit, rebase, onRebase }: HistoryPanelProps) {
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

  // 交互式 rebase 的瞬态 UI（仅仓库级）：展开时从当前 log 初始化行，
  // 成功（rebase.done）即收起；log 重载（statusToken）后面板若仍开着且
  // 非 busy，行集已陈旧 → 收起防拿旧 hash 发 todo
  const [rebaseOpen, setRebaseOpen] = useState(false);
  const [entries, setEntries] = useState<RebaseEntry[]>([]);
  const [chain, setChain] = useState<GitCommit[]>([]);
  const [confirming, setConfirming] = useState(false);
  const rebaseBusy = rebase?.busy ?? false;
  useEffect(() => {
    if (rebase?.done) {
      setRebaseOpen(false);
      setConfirming(false);
    }
  }, [rebase?.done]);
  useEffect(() => {
    if (!rebaseBusy) {
      setRebaseOpen(false);
      setConfirming(false);
    }
    // 故意只监 log 内容变化（rebaseBusy 不入 deps：失败时 busy 落回不得收起面板，错误要留在屏上）
  }, [snapshot.commits]); // eslint-disable-line react-hooks/exhaustive-deps
  const openRebase = () => {
    const nextChain = headChain(snapshot.commits, REBASE_LIMIT);
    setChain(nextChain);
    setEntries(initialRebaseEntries(snapshot.commits, REBASE_LIMIT));
    setConfirming(false);
    setRebaseOpen(true);
  };
  const closeRebase = () => {
    setRebaseOpen(false);
    setConfirming(false);
  };
  const baseInfo = rebaseBase(chain);
  const todoError = rebaseTodoError(entries);
  const rebaseError = "base" in baseInfo ? todoError : baseInfo.error;
  const canRebase = !path && onRebase !== undefined && snapshot.phase === "ready" && snapshot.commits.length > 0;
  const applyRebase = () => {
    if (!onRebase || rebaseBusy || rebaseError || !("base" in baseInfo)) return;
    setConfirming(false);
    onRebase(baseInfo.base, buildRebaseTodo(entries));
  };

  return (
    <div className="history">
      <div className="changes-toolbar">
        <span className="history-title" title={path || "仓库历史"}>
          {path ? `历史 — ${baseName(path)}` : "仓库历史"}
        </span>
        <button type="button" className="icon-button" title="刷新历史" aria-label="刷新历史" onClick={() => session.reload()}>
          <Glyph name="reload" size={14} tint="currentColor" />
        </button>
        {canRebase && !rebaseOpen && (
          <button
            type="button"
            className="tool-button"
            title="交互式 rebase：重写最近提交的顺序与内容（需二次确认）"
            onClick={openRebase}
          >
            交互式 rebase
          </button>
        )}
      </div>
      {rebaseOpen && (
        <div className="rebase-panel">
          <div className="rebase-title">交互式 rebase（自下而上执行，最多 {REBASE_LIMIT} 条）</div>
          <div className="rebase-base">
            {"base" in baseInfo ? `base：${shortHash(baseInfo.base)}（链上最旧提交的父）` : baseInfo.error}
          </div>
          {entries.map((entry, index) => (
            <div key={entry.hash} className="rebase-row">
              <select
                className="rebase-action"
                value={entry.action}
                disabled={rebaseBusy}
                aria-label={`提交 ${shortHash(entry.hash)} 的动作`}
                onChange={(event) => {
                  const action = event.target.value as RebaseAction;
                  setEntries((prev) => prev.map((one, i) => (i === index ? { ...one, action } : one)));
                }}
              >
                {REBASE_ACTIONS.map((action) => (
                  <option key={action} value={action}>
                    {REBASE_ACTION_LABELS[action]}
                  </option>
                ))}
              </select>
              <code className="commit-hash" title={entry.hash}>
                {shortHash(entry.hash)}
              </code>
              <span className="rebase-subject" title={entry.subject}>
                {entry.subject}
              </span>
              <button
                type="button"
                className="stage-button"
                title="上移（更晚执行）"
                aria-label={`上移 ${shortHash(entry.hash)}`}
                disabled={rebaseBusy || index === 0}
                onClick={() => setEntries((prev) => moveRebaseEntry(prev, index, -1))}
              >
                <Glyph name="arrow-up" size={12} tint="currentColor" />
              </button>
              <button
                type="button"
                className="stage-button"
                title="下移（更早执行）"
                aria-label={`下移 ${shortHash(entry.hash)}`}
                disabled={rebaseBusy || index === entries.length - 1}
                onClick={() => setEntries((prev) => moveRebaseEntry(prev, index, 1))}
              >
                <Glyph name="arrow-down" size={12} tint="currentColor" />
              </button>
            </div>
          ))}
          {rebaseError && <div className="commit-error rebase-note">{rebaseError}</div>}
          {rebase?.error && (
            <div className="commit-error rebase-note" role="alert">
              {rebase.error}（宿主已中止 rebase，仓库状态已还原）
            </div>
          )}
          <div className="rebase-actions">
            <button
              type="button"
              className="commit-submit"
              disabled={rebaseBusy || rebaseError !== null}
              title={rebaseError ?? "重写以上提交的历史（需二次确认）"}
              onClick={() => setConfirming(true)}
            >
              {rebaseBusy ? "rebase 中…" : "应用 rebase"}
            </button>
            <button type="button" className="tool-button" disabled={rebaseBusy} onClick={closeRebase}>
              取消
            </button>
          </div>
          <ConfirmDialog
            open={confirming}
            testID="rebase-apply"
            title="确认应用 rebase"
            message={`将重写最近 ${entries.length} 条提交的历史（drop 丢弃、squash/fixup 合并），不可撤销；已推送的提交请勿 rebase。`}
            confirmLabel="应用 rebase"
            cancelLabel="取消"
            destructive
            busy={rebaseBusy}
            onCancel={() => setConfirming(false)}
            onConfirm={applyRebase}
          />
        </div>
      )}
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
            /* tuned: row height locks to GRAPH_ROW_HEIGHT; padding clears the graph column */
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
