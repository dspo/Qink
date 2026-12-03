/**
 * 变更面板：gitStatus.files 按状态分组列出（冲突最前），工作树/暂存切换
 * 过滤列表并决定 diff 的 staged 参数。点击一项 → 主区 DiffView。
 * 写侧（文件级）：行内 +（暂存）/ −（取消暂存）、「全部暂存」、提交区
 * （message 多行输入 + 提交按钮）。动作经 CommitSession 走宿主
 * gitStage/gitUnstage/gitCommit；启用条件与目标集合是 git.ts 的纯函数。
 * 不做 hunk 级部分提交 / amend / 丢弃工作树改动（安全边界）。
 */
import type { CommitSnapshot, GitStatusSnapshot } from "../git-session";
import { STATUS_META, canCommit, groupChanges, hasWorktreeChange, shortHash, stagedCount, unstagedPaths } from "../git";
import { relativePath } from "../tree";

interface ChangesPanelProps {
  snapshot: GitStatusSnapshot;
  root: string;
  staged: boolean;
  selectedPath: string | null;
  /** 提交草稿快照（message / busy / error / lastHash） */
  commit: CommitSnapshot;
  onStagedChange(staged: boolean): void;
  onSelect(path: string): void;
  onRefresh(): void;
  onStage(paths: string[]): void;
  onUnstage(paths: string[]): void;
  onMessageChange(message: string): void;
  onCommit(): void;
}

export function ChangesPanel(props: ChangesPanelProps) {
  const { snapshot, root, staged, selectedPath, commit, onStagedChange, onSelect, onRefresh } = props;
  const { onStage, onUnstage, onMessageChange, onCommit } = props;
  const groups = groupChanges(snapshot.files, staged);
  const base = root;
  const unstaged = unstagedPaths(snapshot.files);
  const stagedTotal = stagedCount(snapshot.files);
  const committable = canCommit(snapshot.files, commit.message) && !commit.busy;
  return (
    <div className="changes">
      <div className="changes-toolbar">
        <div className="segmented" role="group" aria-label="diff 来源">
          <button
            type="button"
            className={`segment${!staged ? " active" : ""}`}
            aria-pressed={!staged}
            onClick={() => onStagedChange(false)}
          >
            工作树
          </button>
          <button
            type="button"
            className={`segment${staged ? " active" : ""}`}
            aria-pressed={staged}
            onClick={() => onStagedChange(true)}
          >
            暂存
          </button>
        </div>
        {!staged && snapshot.isRepo && unstaged.length > 0 && (
          <button
            type="button"
            className="tool-button"
            title={`暂存全部 ${unstaged.length} 个未暂存文件`}
            disabled={commit.busy}
            onClick={() => onStage(unstaged)}
          >
            全部暂存
          </button>
        )}
        <button type="button" className="icon-button" title="刷新状态" onClick={onRefresh}>
          ↻
        </button>
      </div>
      {snapshot.isRepo && (
        <div className="commit-box">
          <textarea
            className="commit-input"
            rows={3}
            placeholder="提交信息（必填）"
            aria-label="提交信息"
            value={commit.message}
            disabled={commit.busy}
            onChange={(event) => onMessageChange(event.target.value)}
          />
          <div className="commit-actions">
            <span className="commit-count">
              {stagedTotal > 0 ? `提交 ${stagedTotal} 个暂存改动` : "先暂存改动"}
            </span>
            <button
              type="button"
              className="commit-submit"
              disabled={!committable}
              title={stagedTotal === 0 ? "先暂存改动" : commit.message.trim() ? "提交已暂存改动" : "提交信息必填"}
              onClick={onCommit}
            >
              提交
            </button>
          </div>
          {commit.error && (
            <div className="commit-error" role="alert">
              {commit.error}
            </div>
          )}
          {!commit.error && commit.lastHash && <div className="commit-done">已提交 {shortHash(commit.lastHash)}</div>}
        </div>
      )}
      {snapshot.phase === "loading" && <div className="side-note">读取 Git 状态…</div>}
      {snapshot.phase === "error" && (
        <div className="side-note side-error">
          <span>{snapshot.error}</span>
          <button type="button" className="tree-retry" onClick={onRefresh}>
            重试
          </button>
        </div>
      )}
      {snapshot.phase === "ready" && !snapshot.isRepo && <div className="side-note">不是 Git 仓库</div>}
      {snapshot.phase === "ready" && snapshot.isRepo && groups.length === 0 && (
        <div className="side-note">{staged ? "暂存区没有变更" : "工作树干净，没有变更"}</div>
      )}
      {groups.map((group) => (
        <div key={group.status} className="change-group">
          <div className="change-group-head">
            <span className={`git-badge git-${group.status}`}>{STATUS_META[group.status].letter}</span>
            <span>{STATUS_META[group.status].label}</span>
            <span className="change-count">{group.files.length}</span>
          </div>
          {group.files.map((file) => {
            // 工作树视图：有未暂存改动给 +（双侧改动文件优先 +，− 在暂存视图给）；
            // 暂存视图：每行都是已暂存文件，给 −。仅暂存区操作，不丢工作树改动。
            const worktreeDirty = hasWorktreeChange(file);
            const showStage = !staged && worktreeDirty;
            const showUnstage = file.staged && (staged || !worktreeDirty);
            return (
              <div key={file.path} className={`change-row${selectedPath === file.path ? " selected" : ""}`}>
                <button type="button" className="change-select" title={file.path} onClick={() => onSelect(file.path)}>
                  <span className="change-path">{relativePath(base, file.path)}</span>
                </button>
                {showStage && (
                  <button
                    type="button"
                    className="stage-button"
                    title="暂存此文件"
                    aria-label={`暂存 ${file.path}`}
                    disabled={commit.busy}
                    onClick={() => onStage([file.path])}
                  >
                    +
                  </button>
                )}
                {showUnstage && (
                  <button
                    type="button"
                    className="stage-button"
                    title="取消暂存此文件（不丢弃工作树改动）"
                    aria-label={`取消暂存 ${file.path}`}
                    disabled={commit.busy}
                    onClick={() => onUnstage([file.path])}
                  >
                    −
                  </button>
                )}
                <span className={`git-badge git-${file.status}`}>{STATUS_META[file.status].letter}</span>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}
