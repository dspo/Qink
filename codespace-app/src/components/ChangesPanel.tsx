/**
 * 变更面板：主分组 = changelist（IDEA 式变更组织，default 最前恒定显示），
 * 组内再按 status 分小节（冲突最前）。工作树/暂存切换过滤列表并决定 diff
 * 的 staged 参数（与 changelist 分组正交：暂存视图仍按 staged 过滤）。
 * 点击一项 → 主区 DiffView；冲突文件行另有「解决冲突」→ 主区合并编辑器。
 * 写侧（文件级）：行内 +（暂存）/ −（取消暂存）、「全部暂存」、全局提交区
 * （message 多行输入 + 提交按钮，仅提交已暂存）。动作经 CommitSession 走
 * 宿主 gitStage/gitUnstage/gitCommit；启用条件是 git.ts 的纯函数。
 * changelists 侧：「新建分组」、组头菜单（重命名/删除，default 禁删）、
 * 文件行归类菜单（含 default「取消归类」）、每组提交入口（gitCommitPaths
 * 仅提交本组文件，其他组已暂存改动保留——严格隔离，经
 * ChangelistCommitSession）。分组元数据动作经 ChangelistSession；
 * 启用条件/分组重组是 changelist.ts 的纯函数。
 * amend：全局提交区的「修改最近提交」开关（经 CommitSession.setAmend 加载
 * HEAD 消息填入草稿；提交按钮变「修改提交」走 gitAmend，空消息保留原消息；
 * 警示重写 HEAD）。仅全局提交区给——按组提交是 gitCommitPaths 部分提交，
 * 与 amend 语义不兼容。
 * 不做 hunk 级部分提交 / 丢弃工作树改动 / 拖拽排序（安全边界）。
 */
import { useState } from "react";
import type { CommitSnapshot, GitStatusSnapshot } from "../git-session";
import type { ChangelistCommitSnapshot, ChangelistSnapshot } from "../changelist-session";
import { EMPTY_CHANGELIST_DRAFT } from "../changelist-session";
import { DEFAULT_CHANGELIST_ID, canCommitChangelist, changelistIdOf, groupByChangelist } from "../changelist";
import { STATUS_META, canAmend, canCommit, groupChanges, hasWorktreeChange, shortHash, stagedCount, unstagedPaths } from "../git";
import { relativePath } from "../tree";

interface ChangesPanelProps {
  snapshot: GitStatusSnapshot;
  root: string;
  staged: boolean;
  selectedPath: string | null;
  /** 提交草稿快照（message / busy / error / lastHash） */
  commit: CommitSnapshot;
  /** changelist 元数据快照（分组列表 / 归类查表 / busy / error） */
  changelists: ChangelistSnapshot;
  /** 按组提交快照（每组草稿 + 全组共用 busy） */
  groupCommit: ChangelistCommitSnapshot;
  onStagedChange(staged: boolean): void;
  onSelect(path: string): void;
  /** 冲突文件行「解决冲突」：主区开合并编辑器 */
  onResolve(path: string): void;
  onRefresh(): void;
  onStage(paths: string[]): void;
  onUnstage(paths: string[]): void;
  onMessageChange(message: string): void;
  onCommit(): void;
  /** amend 开关（开启时会话加载 HEAD 消息填入草稿） */
  onAmendChange(enabled: boolean): void;
  onChangelistRefresh(): void;
  onChangelistCreate(name: string): void;
  onChangelistRename(id: string, name: string): void;
  onChangelistDelete(id: string): void;
  onAssign(path: string, changelistId: string): void;
  onGroupMessageChange(changelistId: string, message: string): void;
  onGroupCommit(changelistId: string): void;
}

export function ChangesPanel(props: ChangesPanelProps) {
  const { snapshot, root, staged, selectedPath, commit, changelists, groupCommit } = props;
  const { onStagedChange, onSelect, onResolve, onRefresh, onStage, onUnstage, onMessageChange, onCommit, onAmendChange } =
    props;
  const { onChangelistRefresh, onChangelistCreate, onChangelistRename, onChangelistDelete, onAssign } = props;
  const { onGroupMessageChange, onGroupCommit } = props;

  // 面板内瞬态 UI（不跨会话保留）：新建/重命名输入、删除确认、菜单、组提交区
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameName, setRenameName] = useState("");
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [groupMenuId, setGroupMenuId] = useState<string | null>(null);
  const [assignMenuPath, setAssignMenuPath] = useState<string | null>(null);
  const [commitOpenId, setCommitOpenId] = useState<string | null>(null);

  const closeMenus = () => {
    setGroupMenuId(null);
    setAssignMenuPath(null);
  };
  const submitCreate = () => {
    if (!newName.trim() || changelists.busy) return;
    onChangelistCreate(newName);
    setCreating(false);
    setNewName("");
  };
  const submitRename = () => {
    if (renamingId === null || !renameName.trim() || changelists.busy) return;
    onChangelistRename(renamingId, renameName);
    setRenamingId(null);
  };

  // 主分组按全量 files 重组（组提交的目标集合与视图过滤无关）；
  // 组内小节按 staged 视图过滤（与既有 groupChanges 纪律一致）
  const clGroups = groupByChangelist(snapshot.files, changelists.changelists, changelists.assignments);
  const defaultName = clGroups.find((group) => group.isDefault)?.name ?? "Changes";
  const visibleCount = staged ? stagedCount(snapshot.files) : snapshot.files.length;
  const base = root;
  const unstaged = unstagedPaths(snapshot.files);
  const stagedTotal = stagedCount(snapshot.files);
  const committable = commit.amend
    ? canAmend(commit.amend, commit.amendHead) && !commit.busy
    : canCommit(snapshot.files, commit.message) && !commit.busy;
  // 归类菜单只在有可去的目标分组时给（只有 default 时归类无意义）
  const canAssign = changelists.changelists.length > 1;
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
            disabled={commit.busy || groupCommit.busy}
            onClick={() => onStage(unstaged)}
          >
            全部暂存
          </button>
        )}
        {snapshot.isRepo && (
          <button
            type="button"
            className="tool-button"
            title="新建变更分组（changelist）"
            disabled={changelists.busy}
            onClick={() => {
              setCreating(true);
              setNewName("");
            }}
          >
            新建分组
          </button>
        )}
        <button type="button" className="icon-button" title="刷新状态" onClick={onRefresh}>
          ↻
        </button>
      </div>
      {creating && (
        <div className="changelist-create">
          <input
            className="changelist-name-input"
            value={newName}
            autoFocus
            placeholder="分组名称"
            aria-label="新分组名称"
            disabled={changelists.busy}
            onChange={(event) => setNewName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") submitCreate();
              else if (event.key === "Escape") setCreating(false);
            }}
          />
          <button type="button" className="tool-button" disabled={!newName.trim() || changelists.busy} onClick={submitCreate}>
            创建
          </button>
          <button type="button" className="tool-button" onClick={() => setCreating(false)}>
            取消
          </button>
        </div>
      )}
      {changelists.phase === "error" && (
        <div className="side-note side-error">
          <span>{changelists.error}</span>
          <button type="button" className="tree-retry" onClick={onChangelistRefresh}>
            重试
          </button>
        </div>
      )}
      {changelists.phase !== "error" && changelists.error && (
        <div className="commit-error changelist-error" role="alert">
          {changelists.error}
        </div>
      )}
      {snapshot.isRepo && (
        <div className="commit-box">
          <textarea
            className="commit-input"
            rows={3}
            placeholder={commit.amend ? "提交信息（留空保留原消息）" : "提交信息（必填）"}
            aria-label="提交信息"
            value={commit.message}
            disabled={commit.busy}
            onChange={(event) => onMessageChange(event.target.value)}
          />
          <label className="amend-toggle" title="重写最近提交（git commit --amend，含已暂存改动）">
            <input
              type="checkbox"
              checked={commit.amend}
              disabled={commit.busy}
              onChange={(event) => onAmendChange(event.target.checked)}
            />
            修改最近提交（amend）
          </label>
          {commit.amend && (
            <div className="amend-warning" role="note">
              将重写最近提交
              {commit.amendHead ? ` ${shortHash(commit.amendHead.hash)}` : ""}，已推送的提交请勿 amend。
            </div>
          )}
          <div className="commit-actions">
            <span className="commit-count">
              {commit.amend
                ? commit.amendHead
                  ? stagedTotal > 0
                    ? `重写 HEAD 并并入 ${stagedTotal} 个暂存改动`
                    : "重写 HEAD（可仅改消息）"
                  : "加载最近提交…"
                : stagedTotal > 0
                  ? `提交 ${stagedTotal} 个暂存改动`
                  : "先暂存改动"}
            </span>
            <button
              type="button"
              className="commit-submit"
              disabled={!committable}
              title={
                commit.amend
                  ? commit.amendHead
                    ? "重写最近提交（含已暂存改动；留空消息保留原消息）"
                    : "没有可修改的提交"
                  : stagedTotal === 0
                    ? "先暂存改动"
                    : commit.message.trim()
                      ? "提交已暂存改动"
                      : "提交信息必填"
              }
              onClick={onCommit}
            >
              {commit.amend ? "修改提交" : "提交"}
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
      {snapshot.phase === "ready" && snapshot.isRepo && visibleCount === 0 && (
        <div className="side-note">{staged ? "暂存区没有变更" : "工作树干净，没有变更"}</div>
      )}
      {snapshot.isRepo &&
        clGroups.map((group) => {
          const statusGroups = groupChanges(group.files, staged);
          const shownCount = statusGroups.reduce((sum, one) => sum + one.files.length, 0);
          const draft = groupCommit.drafts[group.id] ?? EMPTY_CHANGELIST_DRAFT;
          const groupCommittable = canCommitChangelist(group.files, draft.message) && !groupCommit.busy && !commit.busy;
          return (
            <div key={group.id} className="changelist-group">
              <div className="changelist-head">
                {renamingId === group.id ? (
                  <div className="changelist-rename">
                    <input
                      className="changelist-name-input"
                      value={renameName}
                      autoFocus
                      aria-label={`重命名分组 ${group.name}`}
                      disabled={changelists.busy}
                      onChange={(event) => setRenameName(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") submitRename();
                        else if (event.key === "Escape") setRenamingId(null);
                      }}
                    />
                    <button
                      type="button"
                      className="tool-button"
                      disabled={!renameName.trim() || changelists.busy}
                      onClick={submitRename}
                    >
                      保存
                    </button>
                    <button type="button" className="tool-button" onClick={() => setRenamingId(null)}>
                      取消
                    </button>
                  </div>
                ) : (
                  <>
                    <span
                      className="changelist-name"
                      title={group.isDefault ? `${group.name}（默认分组，未归类文件在此）` : group.name}
                    >
                      {group.name}
                    </span>
                    <span className="change-count">{shownCount}</span>
                    <button
                      type="button"
                      className="tool-button changelist-commit-toggle"
                      title={`提交分组 ${group.name}（仅提交本组文件，其他暂存改动保留）`}
                      aria-expanded={commitOpenId === group.id}
                      disabled={group.files.length === 0}
                      onClick={() => setCommitOpenId(commitOpenId === group.id ? null : group.id)}
                    >
                      提交
                    </button>
                    <div className="menu-anchor">
                      <button
                        type="button"
                        className="icon-button changelist-menu-button"
                        title={`分组操作：${group.name}`}
                        aria-label={`分组操作：${group.name}`}
                        aria-expanded={groupMenuId === group.id}
                        onClick={() => {
                          setGroupMenuId(groupMenuId === group.id ? null : group.id);
                          setAssignMenuPath(null);
                        }}
                      >
                        ⋯
                      </button>
                      {groupMenuId === group.id && (
                        <div className="row-menu" role="menu" aria-label={`分组操作：${group.name}`}>
                          <button
                            type="button"
                            role="menuitem"
                            className="menu-item"
                            onClick={() => {
                              setRenamingId(group.id);
                              setRenameName(group.name);
                              closeMenus();
                            }}
                          >
                            重命名
                          </button>
                          {!group.isDefault && (
                            <button
                              type="button"
                              role="menuitem"
                              className="menu-item menu-danger"
                              onClick={() => {
                                setDeletingId(group.id);
                                closeMenus();
                              }}
                            >
                              删除
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </>
                )}
              </div>
              {deletingId === group.id && (
                <div className="changelist-confirm" role="alertdialog" aria-label={`删除分组 ${group.name}`}>
                  <span className="changelist-confirm-text">
                    删除「{group.name}」？其文件归回 {defaultName}。
                  </span>
                  <button
                    type="button"
                    className="tool-button menu-danger"
                    disabled={changelists.busy}
                    onClick={() => {
                      onChangelistDelete(group.id);
                      setDeletingId(null);
                      if (commitOpenId === group.id) setCommitOpenId(null);
                    }}
                  >
                    删除
                  </button>
                  <button type="button" className="tool-button" onClick={() => setDeletingId(null)}>
                    取消
                  </button>
                </div>
              )}
              {commitOpenId === group.id && (
                <div className="commit-box changelist-commit-box">
                  <textarea
                    className="commit-input"
                    rows={2}
                    placeholder={`提交分组 ${group.name}（必填）`}
                    aria-label={`提交分组 ${group.name} 的信息`}
                    value={draft.message}
                    disabled={groupCommit.busy}
                    onChange={(event) => onGroupMessageChange(group.id, event.target.value)}
                  />
                  <div className="commit-actions">
                    <span className="commit-count">仅提交本组 {group.files.length} 个文件</span>
                    <button
                      type="button"
                      className="commit-submit"
                      disabled={!groupCommittable}
                      title={draft.message.trim() ? `仅提交分组 ${group.name} 的 ${group.files.length} 个文件` : "提交信息必填"}
                      onClick={() => onGroupCommit(group.id)}
                    >
                      提交
                    </button>
                  </div>
                  {draft.error && (
                    <div className="commit-error" role="alert">
                      {draft.error}
                    </div>
                  )}
                  {!draft.error && draft.lastHash && <div className="commit-done">已提交 {shortHash(draft.lastHash)}</div>}
                </div>
              )}
              {statusGroups.map((statusGroup) => (
                <div key={statusGroup.status} className="change-group">
                  <div className="change-group-head">
                    <span className={`git-badge git-${statusGroup.status}`}>{STATUS_META[statusGroup.status].letter}</span>
                    <span>{STATUS_META[statusGroup.status].label}</span>
                    <span className="change-count">{statusGroup.files.length}</span>
                  </div>
                  {statusGroup.files.map((file) => {
                    // 工作树视图：有未暂存改动给 +（双侧改动文件优先 +，− 在暂存视图给）；
                    // 暂存视图：每行都是已暂存文件，给 −。仅暂存区操作，不丢工作树改动。
                    const worktreeDirty = hasWorktreeChange(file);
                    const showStage = !staged && worktreeDirty;
                    const showUnstage = file.staged && (staged || !worktreeDirty);
                    const currentCl = changelistIdOf(file.path, changelists.assignments);
                    return (
                      <div key={file.path} className={`change-row${selectedPath === file.path ? " selected" : ""}`}>
                        <button type="button" className="change-select" title={file.path} onClick={() => onSelect(file.path)}>
                          <span className="change-path">{relativePath(base, file.path)}</span>
                        </button>
                        {file.status === "conflicted" && (
                          <button
                            type="button"
                            className="merge-resolve-button"
                            title="打开合并编辑器解决冲突"
                            aria-label={`解决 ${file.path} 的冲突`}
                            onClick={() => onResolve(file.path)}
                          >
                            解决冲突
                          </button>
                        )}
                        {showStage && (
                          <button
                            type="button"
                            className="stage-button"
                            title="暂存此文件"
                            aria-label={`暂存 ${file.path}`}
                            disabled={commit.busy || groupCommit.busy}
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
                            disabled={commit.busy || groupCommit.busy}
                            onClick={() => onUnstage([file.path])}
                          >
                            −
                          </button>
                        )}
                        {canAssign && (
                          <div className="menu-anchor">
                            <button
                              type="button"
                              className="stage-button assign-button"
                              title="归类到分组"
                              aria-label={`归类 ${file.path} 到分组`}
                              aria-expanded={assignMenuPath === file.path}
                              disabled={changelists.busy}
                              onClick={() => {
                                setAssignMenuPath(assignMenuPath === file.path ? null : file.path);
                                setGroupMenuId(null);
                              }}
                            >
                              ⇄
                            </button>
                            {assignMenuPath === file.path && (
                              <div className="row-menu" role="menu" aria-label={`归类 ${file.path}`}>
                                {changelists.changelists.map((cl) => {
                                  const current = currentCl === cl.id;
                                  return (
                                    <button
                                      key={cl.id}
                                      type="button"
                                      role="menuitem"
                                      className={`menu-item${current ? " current" : ""}`}
                                      disabled={current}
                                      onClick={() => {
                                        onAssign(file.path, cl.id);
                                        closeMenus();
                                      }}
                                    >
                                      {cl.id === DEFAULT_CHANGELIST_ID ? `${cl.name}（取消归类）` : cl.name}
                                      {current ? " ✓" : ""}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        )}
                        <span className={`git-badge git-${file.status}`}>{STATUS_META[file.status].letter}</span>
                      </div>
                    );
                  })}
                </div>
              ))}
              {shownCount === 0 && visibleCount > 0 && deletingId !== group.id && commitOpenId !== group.id && (
                <div className="side-note changelist-empty">没有变更</div>
              )}
            </div>
          );
        })}
      {(groupMenuId !== null || assignMenuPath !== null) && (
        <button type="button" className="menu-backdrop" aria-label="关闭菜单" onClick={closeMenus} />
      )}
    </div>
  );
}
