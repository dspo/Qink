/**
 * 历史面板：选中文件的提交列表（gitLog(path)）；未选中文件时展示仓库 log。
 * 本期仅列表展示（短 hash + subject + author + 相对日期），点击 commit 看
 * 该提交的 diff 留后续 PR（gitDiff 尚不支持任意 commit）。
 */
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { GitApi } from "../git";
import { relativeDate, shortHash } from "../git";
import { HistorySession } from "../git-session";
import { baseName } from "../tree";

interface HistoryPanelProps {
  api: GitApi;
  /** 空串 = 仓库级历史 */
  path: string;
  statusToken: number;
}

export function HistoryPanel({ api, path, statusToken }: HistoryPanelProps) {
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
      {snapshot.commits.map((commit) => (
        <div key={commit.hash} className="commit-row" title={`${commit.hash}\n${commit.date}`}>
          <div className="commit-head">
            <code className="commit-hash">{shortHash(commit.hash)}</code>
            <span className="commit-date">{relativeDate(commit.date)}</span>
          </div>
          <div className="commit-subject">{commit.subject}</div>
          <div className="commit-author">{commit.author}</div>
        </div>
      ))}
    </div>
  );
}
