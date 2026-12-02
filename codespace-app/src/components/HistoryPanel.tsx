/**
 * 历史面板：选中文件的提交列表（gitLog(path)）；未选中文件时展示仓库 log。
 * 文件历史的提交可点击 → 主区看该提交对该文件的 diff（gitShow）。
 * 仓库级历史（path 空）本期不可点：gitShow 需要 path，而仓库级提交可能
 * 碰多个文件，收窄为仅文件历史可点（多文件提交视图留后续 PR）。
 */
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { GitApi } from "../git";
import type { GitCommit } from "../bridge/types";
import { relativeDate, shortHash } from "../git";
import { HistorySession } from "../git-session";
import { baseName } from "../tree";

interface HistoryPanelProps {
  api: GitApi;
  /** 空串 = 仓库级历史（提交不可点，见文件头注记） */
  path: string;
  statusToken: number;
  /** 当前选中的提交 hash（高亮）；无选择 = null */
  selectedHash: string | null;
  /** 点提交（仅文件历史触发） */
  onSelectCommit(commit: GitCommit): void;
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
      {snapshot.commits.map((commit) => {
        const body = (
          <>
            <div className="commit-head">
              <code className="commit-hash">{shortHash(commit.hash)}</code>
              <span className="commit-date">{relativeDate(commit.date)}</span>
            </div>
            <div className="commit-subject">{commit.subject}</div>
            <div className="commit-author">{commit.author}</div>
          </>
        );
        // 仓库级历史不可点（gitShow 需 path，本期收窄：仅文件历史可点）
        if (!path) {
          return (
            <div key={commit.hash} className="commit-row" title={`${commit.hash}\n${commit.date}`}>
              {body}
            </div>
          );
        }
        return (
          <button
            key={commit.hash}
            type="button"
            className={`commit-row commit-button${selectedHash === commit.hash ? " selected" : ""}`}
            title={`${commit.hash}\n${commit.date}\n点击查看该提交对此文件的 diff`}
            aria-pressed={selectedHash === commit.hash}
            onClick={() => onSelectCommit(commit)}
          >
            {body}
          </button>
        );
      })}
    </div>
  );
}
