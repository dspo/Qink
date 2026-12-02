/**
 * 变更面板：gitStatus.files 按状态分组列出（冲突最前），工作树/暂存切换
 * 过滤列表并决定 diff 的 staged 参数。点击一项 → 主区 DiffView。
 * 只读视图：不提供暂存/提交动作（后续 PR）。
 */
import type { GitStatusSnapshot } from "../git-session";
import { STATUS_META, groupChanges } from "../git";
import { relativePath } from "../tree";

interface ChangesPanelProps {
  snapshot: GitStatusSnapshot;
  root: string;
  staged: boolean;
  selectedPath: string | null;
  onStagedChange(staged: boolean): void;
  onSelect(path: string): void;
  onRefresh(): void;
}

export function ChangesPanel(props: ChangesPanelProps) {
  const { snapshot, root, staged, selectedPath, onStagedChange, onSelect, onRefresh } = props;
  const groups = groupChanges(snapshot.files, staged);
  const base = root;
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
        <button type="button" className="icon-button" title="刷新状态" onClick={onRefresh}>
          ↻
        </button>
      </div>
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
          {group.files.map((file) => (
            <button
              key={file.path}
              type="button"
              className={`change-row${selectedPath === file.path ? " selected" : ""}`}
              title={file.path}
              onClick={() => onSelect(file.path)}
            >
              <span className="change-path">{relativePath(base, file.path)}</span>
              <span className={`git-badge git-${file.status}`}>{STATUS_META[file.status].letter}</span>
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}
