/**
 * 提交 diff 预览：ShowSession（gitShow(path, hash)）的渲染面，复用 DiffBody。
 * 提交内容不可变——加载一次，不随 fsChanged / statusToken 重载；失败给重试。
 * 「返回文件」清除提交选择，主区回到该文件的编辑/预览（App 的 clearCommit）。
 * path 空串 = 仓库级提交（DAG 图点入）：gitShow(path="") 展全提交 diff，
 * 无文件可回，「返回」清掉提交选择即回空态。
 */
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { Glyph } from "@steer/icons";
import type { GitApi } from "../git";
import type { GitCommit } from "../bridge/types";
import { parseUnifiedDiff, relativeDate, shortHash } from "../git";
import { ShowSession } from "../git-session";
import { relativePath } from "../tree";
import { DiffBody } from "./DiffView";

interface CommitDiffViewProps {
  api: GitApi;
  path: string;
  commit: GitCommit;
  root: string;
  /** 返回文件预览（清除提交选择） */
  onBack(): void;
}

export function CommitDiffView({ api, path, commit, root, onBack }: CommitDiffViewProps) {
  const session = useMemo(() => new ShowSession(api, path, commit.hash), [api, path, commit.hash]);
  useEffect(() => {
    session.start();
    return () => session.stop();
  }, [session]);
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const lines = useMemo(() => parseUnifiedDiff(snapshot.diff), [snapshot.diff]);

  return (
    <div className="preview">
      <div className="preview-meta">
        <button type="button" className="back-button" onClick={onBack} title={path ? "返回文件预览" : "返回仓库历史"}>
          <Glyph name="chevron-left" size={12} tint="currentColor" />
          {path ? "返回文件" : "返回"}
        </button>
        <span className="preview-path" title={path || "全提交（所有文件）"}>
          {path ? relativePath(root, path) : "全提交（所有文件）"}
        </span>
        <code className="commit-hash" title={commit.hash}>
          {shortHash(commit.hash)}
        </code>
        <span className="diff-mode">提交 diff</span>
      </div>
      <div className="commit-diff-info">
        <span className="commit-diff-subject" title={commit.subject}>
          {commit.subject}
        </span>
        <span className="commit-diff-meta" title={commit.date}>
          {commit.author} · {relativeDate(commit.date)}
        </span>
      </div>
      {snapshot.phase === "loading" && <div className="preview-note">读取提交 diff…</div>}
      {snapshot.phase === "error" && (
        <div className="preview-note preview-error">
          <span>{snapshot.error}</span>
          <button type="button" className="tree-retry" onClick={() => session.reload()}>
            重试
          </button>
        </div>
      )}
      {snapshot.phase === "ready" && lines.length === 0 && (
        <div className="preview-note">{path ? "该提交未改动此文件" : "该提交无 diff（空提交）"}</div>
      )}
      {snapshot.phase === "ready" && lines.length > 0 && <DiffBody lines={lines} />}
    </div>
  );
}
