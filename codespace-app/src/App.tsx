/**
 * 代码空间主页面：左树右预览。桥才是地址（root 由宿主注入），无路由。
 * 状态纪律：目录列表懒加载（展开才 readDir）；已展开目录 + 当前预览文件
 * 登记 watch；fsChanged 刷新受影响的已加载目录；当前预览文件的变更由
 * PreviewSession 自己订阅裁决（干净自刷 / 脏提示 / 自保存对账）。
 * Git 视图：侧栏四标签（文件/变更/历史/搜索），仓库状态由 GitStatusSession
 * 防抖刷新；变更点击 → DiffView，历史点提交 → CommitDiffView（gitShow；
 * 仓库级历史是 DAG 泳道图，点提交看全提交 diff）。写侧：变更面板的
 * 暂存/取消暂存/提交经 CommitSession，hunk 级部分暂存经 HunkStageSession
 * （DiffView 的 hunk 头按钮），成功后刷新状态 → statusToken 递增，
 * DiffView / HistoryPanel 按既有纪律自动重载（新提交进 log 图）。
 * Changelists（IDEA 式变更分组）：分组元数据经 ChangelistSession（CRUD/
 * 归类），按组提交经 ChangelistCommitSession（gitCommitPaths 仅提交本组
 * 文件，其他组已暂存改动保留；成功后同时刷新 gitStatus + changelists）。
 * 跨文件搜索：SearchSession（防抖 + generation 作废）驻 App 层，切标签
 * 不丢查询与结果；点结果行 → 打开文件 + focusLine（token 递增）跳转，
 * 文件未加载时 Preview 先加载再跳；树/变更/提交的常规选择不带跳转。
 * 合并编辑器：冲突文件行「解决冲突」→ MergeView（MergeSession 加载冲突
 * 文本、逐块选择、解决预览；应用 = writeText force + gitStage + 刷新状态，
 * 成功后路由回该文件的变更 diff）。
 * 主区四态互斥的路由裁决在 selection.ts（纯函数，bun test 直接测）。
 * 会内 UI 态保留：WebEngineView hide 即卸载、页面重载态归零——桥常驻
 * Loader 外，selection/expanded/sideTab 经 ui-state.ts 防抖写桥的 uiState
 * 属性，连桥时读回恢复（pagehide / hidden / cleanup 三路 flush 兜底）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { connectBridge } from "./bridge/connect";
import { createRpc, type Rpc } from "./bridge/rpc";
import type { CodespaceBridge, GitCommit } from "./bridge/types";
import { createFsApi, type FsApi } from "./fs";
import { createGitApi, dirtyDirs, statusByPath, branchLabel, shortHash, type GitApi } from "./git";
import { createChangelistApi, type ChangelistApi } from "./changelist";
import { createSearchApi, type SearchApi } from "./search";
import { INITIAL_SEARCH_SNAPSHOT, SearchSession } from "./search-session";
import {
  ChangelistCommitSession,
  ChangelistSession,
  INITIAL_CHANGELIST_SNAPSHOT,
  INITIAL_CL_COMMIT_SNAPSHOT,
} from "./changelist-session";
import {
  CommitSession,
  GitStatusSession,
  HunkStageSession,
  INITIAL_COMMIT_SNAPSHOT,
  INITIAL_GIT_SNAPSHOT,
  INITIAL_HUNK_SNAPSHOT,
  INITIAL_REBASE_SNAPSHOT,
  RebaseSession,
} from "./git-session";
import {
  EMPTY_SELECTION,
  activePath,
  clearCommit,
  mainView,
  selectChange as routeChange,
  selectCommit as routeCommit,
  selectFile as routeFile,
  selectMerge as routeMerge,
} from "./selection";
import { baseName, breadcrumbs, chainFromRoot, dirsToRefresh } from "./tree";
import {
  createUiStateWriter,
  restoreUiState,
  serializeUiState,
  type SideTab,
  type UiStateWriter,
} from "./ui-state";
import { TreeView, type DirState } from "./components/Tree";
import { Preview } from "./components/Preview";
import { ChangesPanel } from "./components/ChangesPanel";
import { DiffView } from "./components/DiffView";
import { CommitDiffView } from "./components/CommitDiffView";
import { HistoryPanel } from "./components/HistoryPanel";
import { SearchPanel } from "./components/SearchPanel";
import { MergeView } from "./components/MergeView";

interface Session {
  bridge: CodespaceBridge;
  rpc: Rpc;
  api: FsApi;
  git: GitApi;
  changelist: ChangelistApi;
  search: SearchApi;
}

/** 连桥前的空订阅（useSyncExternalStore 需要稳定的函数身份） */
const noopSubscribe = () => () => {};
const initialGitSnapshot = () => INITIAL_GIT_SNAPSHOT;
const initialCommitSnapshot = () => INITIAL_COMMIT_SNAPSHOT;
const initialHunkSnapshot = () => INITIAL_HUNK_SNAPSHOT;
const initialRebaseSnapshot = () => INITIAL_REBASE_SNAPSHOT;
const initialChangelistSnapshot = () => INITIAL_CHANGELIST_SNAPSHOT;
const initialClCommitSnapshot = () => INITIAL_CL_COMMIT_SNAPSHOT;
const initialSearchSnapshot = () => INITIAL_SEARCH_SNAPSHOT;

export function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [root, setRoot] = useState("");
  const [dark, setDark] = useState(false);
  const [dirs, setDirs] = useState<Map<string, DirState>>(new Map());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  /** 主区选择态（文件预览 / 变更 diff / 提交 diff / 合并编辑器互斥，纯路由见 selection.ts） */
  const [selection, setSelection] = useState(EMPTY_SELECTION);
  const selected = selection.file;
  const changePath = selection.change;
  const mergePath = selection.merge;
  const [showHidden, setShowHidden] = useState(false);
  const [sideTab, setSideTab] = useState<SideTab>("files");
  const [stagedView, setStagedView] = useState(false);
  /** 搜索跳转目标：token 递增使重复点同一行也重新定位；常规选择不带跳转 */
  const [focusLine, setFocusLine] = useState<{ path: string; line: number; token: number } | null>(null);

  // 信号回调里读最新状态：refs 与 state 同步（effect 里赋值）
  const sessionRef = useRef<Session | null>(null);
  const dirsRef = useRef(dirs);
  const watchedRef = useRef<Set<string>>(new Set());
  // per-path 单调 token：同路径并发 readDir 只接受最新发起的应答（D-201）
  const dirTokensRef = useRef<Map<string, number>>(new Map());
  const expandedRef = useRef(expanded);
  useEffect(() => {
    expandedRef.current = expanded;
  }, [expanded]);
  useEffect(() => {
    dirsRef.current = dirs;
  }, [dirs]);

  // 会内 UI 态写桥器（防抖）：随连桥建立，cleanup / pagehide / hidden 三路 flush
  const uiWriterRef = useRef<UiStateWriter | null>(null);

  /** 懒加载一个目录（幂等重入：重复调用就是刷新） */
  const loadDir = useCallback((path: string) => {
    const current = sessionRef.current;
    if (!current) return;
    const token = (dirTokensRef.current.get(path) ?? 0) + 1;
    dirTokensRef.current.set(path, token);
    setDirs((prev) => new Map(prev).set(path, { status: "loading" }));
    current.api
      .readDir(path)
      .then((entries) => {
        if (sessionRef.current !== current || dirTokensRef.current.get(path) !== token) return;
        setDirs((prev) => new Map(prev).set(path, { status: "ready", entries }));
      })
      .catch((failure: unknown) => {
        if (sessionRef.current !== current || dirTokensRef.current.get(path) !== token) return;
        const error = failure instanceof Error ? failure.message : String(failure);
        setDirs((prev) => new Map(prev).set(path, { status: "error", error }));
      });
  }, []);

  // 连桥（一次）：真桥失败在 DEV 里降级假桥；生产失败显示错误
  useEffect(() => {
    let disposed = false;
    const offs: (() => void)[] = [];
    connectBridge()
      .then((bridge) => {
        if (disposed) return;
        const rpc = createRpc(bridge);
        const current: Session = {
          bridge,
          rpc,
          api: createFsApi(rpc),
          git: createGitApi(rpc),
          changelist: createChangelistApi(rpc),
          search: createSearchApi(rpc),
        };
        sessionRef.current = current;
        // 防抖写桥 + 卸载兜底：WebEngineView hide 即卸载，定时器不跑——
        // pagehide / visibilitychange:hidden / effect cleanup 三路 flush 落地最后一批
        const writer = createUiStateWriter((json) => bridge.reportUiState(json));
        uiWriterRef.current = writer;
        const flushUi = () => writer.flush();
        const onVisibility = () => {
          if (document.visibilityState === "hidden") flushUi();
        };
        window.addEventListener("pagehide", flushUi);
        document.addEventListener("visibilitychange", onVisibility);
        offs.push(() => {
          window.removeEventListener("pagehide", flushUi);
          document.removeEventListener("visibilitychange", onVisibility);
        });
        setSession(current);
        setRoot(bridge.root);
        setDark(bridge.dark);
        offs.push(bridge.onDarkChanged(setDark));
        offs.push(
          bridge.onRootChanged((next) => {
            // 清账前先按账本现值注销旧 root 的 watch，否则宿主 watcher 泄漏（D-202）
            if (watchedRef.current.size > 0) bridge.unwatch([...watchedRef.current]);
            setRoot(next);
            setDirs(new Map());
            setExpanded(new Set([next]));
            setSelection(EMPTY_SELECTION);
            setSideTab("files");
            setFocusLine(null);
            watchedRef.current = new Set();
            dirTokensRef.current = new Map();
            bridge.reportTitle(baseName(next) || next);
            loadDir(next);
          }),
        );
        offs.push(
          bridge.onFsChanged((paths) => {
            for (const dir of dirsToRefresh(paths, [...dirsRef.current.keys()])) loadDir(dir);
          }),
        );
        // 读回会内寄存态（桥常驻 Loader 外）：非法 / 空 / root 不符 → fresh。
        // 恢复 selection 即按既有路由挂 Preview/DiffView/CommitDiffView 触发加载；
        // 展开活动路径祖先链 + 已展开目录逐一懒加载；reportTitle 与选择态对齐
        const restored = restoreUiState(bridge.uiState, bridge.root);
        const selection = restored?.selection ?? EMPTY_SELECTION;
        const active = activePath(selection) || bridge.root;
        const chain = chainFromRoot(bridge.root, active);
        // chain 含 active 自身；活动路径是文件时只展开其祖先目录
        const ancestors = active === bridge.root ? chain : chain.slice(0, -1);
        const expandedPaths = new Set([bridge.root, ...(restored?.expanded ?? []), ...ancestors]);
        setExpanded(expandedPaths);
        setSelection(selection);
        setSideTab(restored?.sideTab ?? "files");
        if (selection.merge) {
          bridge.reportTitle(`合并 · ${baseName(selection.merge)}`);
        } else if (selection.commit) {
          const { path, commit } = selection.commit;
          bridge.reportTitle(`${shortHash(commit.hash)} · ${path ? baseName(path) : "仓库历史"}`);
        } else {
          bridge.reportTitle(baseName(active) || active);
        }
        for (const dir of expandedPaths) loadDir(dir);
      })
      .catch((failure: unknown) => {
        if (disposed) return;
        setConnectError(failure instanceof Error ? failure.message : String(failure));
      });
    return () => {
      disposed = true;
      for (const off of offs) off();
      uiWriterRef.current?.flush();
      uiWriterRef.current?.dispose();
      uiWriterRef.current = null;
      sessionRef.current?.rpc.dispose();
      sessionRef.current = null;
    };
  }, [loadDir]);

  // UI 态变更 → 防抖写桥（root 切换后状态已重置，自然写入 fresh）
  useEffect(() => {
    const writer = uiWriterRef.current;
    if (!session || !root || !writer) return;
    writer.write(serializeUiState({ root, expanded, selection, sideTab }));
  }, [session, root, expanded, selection, sideTab]);

  // Git 状态会话：随 session/root 重建（root 切换即重查）；fsChanged 防抖在会话内部
  const gitSession = useMemo(
    () => (session && root ? new GitStatusSession(session.git, session.bridge) : null),
    [session, root],
  );
  useEffect(() => {
    gitSession?.start();
    return () => gitSession?.stop();
  }, [gitSession]);
  const git = useSyncExternalStore(
    gitSession ? gitSession.subscribe : noopSubscribe,
    gitSession ? gitSession.getSnapshot : initialGitSnapshot,
  );
  const gitStatuses = useMemo(() => statusByPath(git.files), [git.files]);
  const gitDirty = useMemo(() => dirtyDirs(git.files), [git.files]);

  // 提交草稿会话：随状态会话重建（root 切换即弃草稿）；写成功后由它刷新状态
  const commitSession = useMemo(
    () => (session && gitSession ? new CommitSession(session.git, gitSession) : null),
    [session, gitSession],
  );
  useEffect(() => () => commitSession?.stop(), [commitSession]);
  const commit = useSyncExternalStore(
    commitSession ? commitSession.subscribe : noopSubscribe,
    commitSession ? commitSession.getSnapshot : initialCommitSnapshot,
  );
  const stageFiles = useCallback((paths: string[]) => void commitSession?.stage(paths), [commitSession]);
  const unstageFiles = useCallback((paths: string[]) => void commitSession?.unstage(paths), [commitSession]);
  const setCommitMessage = useCallback((message: string) => commitSession?.setMessage(message), [commitSession]);
  const submitCommit = useCallback(() => void commitSession?.commit(), [commitSession]);
  const setAmend = useCallback((enabled: boolean) => commitSession?.setAmend(enabled), [commitSession]);

  // hunk 级暂存会话：随状态会话重建；成功后由它刷新状态，DiffView 随 token 重载
  const hunkSession = useMemo(
    () => (session && gitSession ? new HunkStageSession(session.git, gitSession) : null),
    [session, gitSession],
  );
  useEffect(() => () => hunkSession?.stop(), [hunkSession]);
  const hunkStage = useSyncExternalStore(
    hunkSession ? hunkSession.subscribe : noopSubscribe,
    hunkSession ? hunkSession.getSnapshot : initialHunkSnapshot,
  );
  const stageHunk = useCallback(
    (path: string, hunk: string, reverse: boolean) => void hunkSession?.stageHunk(path, hunk, reverse),
    [hunkSession],
  );

  // 交互式 rebase 会话：随状态会话重建；成功后由它刷新状态，HistoryPanel 随 token 重载 log
  const rebaseSession = useMemo(
    () => (session && gitSession ? new RebaseSession(session.git, gitSession) : null),
    [session, gitSession],
  );
  useEffect(() => () => rebaseSession?.stop(), [rebaseSession]);
  const rebase = useSyncExternalStore(
    rebaseSession ? rebaseSession.subscribe : noopSubscribe,
    rebaseSession ? rebaseSession.getSnapshot : initialRebaseSnapshot,
  );
  const runRebase = useCallback(
    (base: string, todo: string[]) => void rebaseSession?.rebase(base, todo),
    [rebaseSession],
  );

  // changelist 元数据会话：随 session/root 重建（分组是 per-project 持久化，
  // root 切换即重读）；CRUD/归类成功后由它自己重读元数据
  const changelistSession = useMemo(
    () => (session && root ? new ChangelistSession(session.changelist) : null),
    [session, root],
  );
  useEffect(() => {
    changelistSession?.start();
    return () => changelistSession?.stop();
  }, [changelistSession]);
  const changelists = useSyncExternalStore(
    changelistSession ? changelistSession.subscribe : noopSubscribe,
    changelistSession ? changelistSession.getSnapshot : initialChangelistSnapshot,
  );
  const refreshChangelists = useCallback(() => changelistSession?.refresh(), [changelistSession]);
  const createChangelist = useCallback((name: string) => void changelistSession?.create(name), [changelistSession]);
  const renameChangelist = useCallback(
    (id: string, name: string) => void changelistSession?.rename(id, name),
    [changelistSession],
  );
  const deleteChangelist = useCallback((id: string) => void changelistSession?.remove(id), [changelistSession]);
  const assignChangelist = useCallback(
    (path: string, changelistId: string) => void changelistSession?.assign(path, changelistId),
    [changelistSession],
  );

  // 按组提交会话：随状态/元数据会话重建；成功后由它刷新 gitStatus + changelists
  const clCommitSession = useMemo(
    () =>
      session && gitSession && changelistSession
        ? new ChangelistCommitSession(session.git, gitSession, changelistSession)
        : null,
    [session, gitSession, changelistSession],
  );
  useEffect(() => () => clCommitSession?.stop(), [clCommitSession]);
  const groupCommit = useSyncExternalStore(
    clCommitSession ? clCommitSession.subscribe : noopSubscribe,
    clCommitSession ? clCommitSession.getSnapshot : initialClCommitSnapshot,
  );
  // 搜索会话：随 session/root 重建（root 切换即弃查询与结果）；驻 App 层，
  // 切侧栏标签不丢状态；防抖 / generation 作废 / fsChanged 重搜在会话内部；
  // 替换成功后经 onReplaced 刷新 git 状态（写侧变更进徽标/变更列表）
  const searchSession = useMemo(
    () =>
      session && root
        ? new SearchSession(session.search, session.bridge, undefined, undefined, () => gitSession?.refresh())
        : null,
    [session, root, gitSession],
  );
  useEffect(() => {
    searchSession?.start();
    return () => searchSession?.stop();
  }, [searchSession]);
  const search = useSyncExternalStore(
    searchSession ? searchSession.subscribe : noopSubscribe,
    searchSession ? searchSession.getSnapshot : initialSearchSnapshot,
  );

  const setGroupMessage = useCallback(
    (changelistId: string, message: string) => clCommitSession?.setMessage(changelistId, message),
    [clCommitSession],
  );
  const submitGroupCommit = useCallback((changelistId: string) => void clCommitSession?.commit(changelistId), [clCommitSession]);

  // 监听登记：已展开目录 + root + 当前预览/变更文件；差量 watch/unwatch
  useEffect(() => {
    if (!session || !root) return;
    const desired = new Set<string>([root, ...expanded]);
    if (selected) desired.add(selected);
    if (changePath) desired.add(changePath);
    if (mergePath) desired.add(mergePath);
    const watched = watchedRef.current;
    const add = [...desired].filter((path) => !watched.has(path));
    const remove = [...watched].filter((path) => !desired.has(path));
    if (add.length > 0) session.bridge.watch(add);
    if (remove.length > 0) session.bridge.unwatch(remove);
    watchedRef.current = desired;
  }, [session, root, expanded, selected, changePath, mergePath]);

  // 主题：只由桥的 dark 驱动（不读 prefers-color-scheme）
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? "dark" : "light";
  }, [dark]);

  const toggleDir = useCallback(
    (path: string) => {
      sessionRef.current?.bridge.reportTitle(baseName(path));
      // 判断移出 updater（StrictMode 双调 updater 会双发 RPC，D-203）；updater 只做集合增删
      const isOpen = expandedRef.current.has(path);
      if (isOpen) {
        setExpanded((prev) => {
          const next = new Set(prev);
          next.delete(path);
          return next;
        });
      } else {
        if (dirsRef.current.get(path)?.status !== "ready") loadDir(path);
        setExpanded((prev) => new Set(prev).add(path));
      }
    },
    [loadDir],
  );

  const selectFile = useCallback((path: string) => {
    setSelection(routeFile(path));
    setFocusLine(null);
    sessionRef.current?.bridge.reportTitle(baseName(path));
  }, []);

  const selectChange = useCallback((path: string) => {
    setSelection(routeChange(path));
    setFocusLine(null);
    sessionRef.current?.bridge.reportTitle(baseName(path));
  }, []);

  /** 点搜索结果行：打开文件并跳转到行；token 递增使重复点同一行也重新定位 */
  const selectSearchResult = useCallback((path: string, line: number) => {
    setSelection(routeFile(path));
    setFocusLine((prev) => ({ path, line, token: (prev?.token ?? 0) + 1 }));
    sessionRef.current?.bridge.reportTitle(baseName(path));
  }, []);

  /** 解决冲突：主区开合并编辑器（与其余三态互斥） */
  const selectMerge = useCallback((path: string) => {
    setSelection(routeMerge(path));
    setFocusLine(null);
    sessionRef.current?.bridge.reportTitle(`合并 · ${baseName(path)}`);
  }, []);

  /** 点提交：文件历史看该提交对该文件的 diff；仓库级（path 空）看全提交 diff */
  const selectCommitFor = useCallback((path: string, commit: GitCommit) => {
    setSelection(routeCommit(path, commit));
    setFocusLine(null);
    sessionRef.current?.bridge.reportTitle(`${shortHash(commit.hash)} · ${path ? baseName(path) : "仓库历史"}`);
  }, []);

  /** 面包屑跳转：展开 root → 目标 的整条链 */
  const jumpTo = useCallback(
    (path: string) => {
      const current = sessionRef.current;
      if (!current) return;
      const chain = chainFromRoot(current.bridge.root, path);
      setExpanded((prev) => new Set([...prev, ...chain]));
      for (const dir of chain) {
        if (dirsRef.current.get(dir)?.status !== "ready") loadDir(dir);
      }
      current.bridge.reportTitle(baseName(path) || path);
    },
    [loadDir],
  );

  if (connectError) {
    return (
      <div className="boot">
        <p className="boot-title">连不上宿主</p>
        <p className="boot-detail">{connectError}</p>
      </div>
    );
  }
  if (!session || !root) {
    return (
      <div className="boot">
        <p className="boot-title">正在连接宿主…</p>
      </div>
    );
  }

  const active = activePath(selection);
  const crumbs = breadcrumbs(root, active ?? root);
  const view = mainView(selection);
  return (
    <div className="app">
      <header className="topbar">
        <nav className="breadcrumbs" aria-label="当前路径">
          {crumbs.map((crumb, index) => (
            <span className="crumb-wrap" key={crumb.path}>
              {index > 0 && <span className="crumb-sep">/</span>}
              <button type="button" className="crumb" onClick={() => jumpTo(crumb.path)}>
                {crumb.name}
              </button>
            </span>
          ))}
        </nav>
        <div className="topbar-right">
          {git.isRepo && (
            <span className="git-branch" title={git.branch ? `当前分支：${git.branch}` : "detached HEAD"}>
              <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
                <path
                  d="M5 3.5 V12.5 M5 6.5 C5 9 11 7.5 11 10.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.3"
                  strokeLinecap="round"
                />
                <circle cx="5" cy="3" r="1.6" fill="none" stroke="currentColor" strokeWidth="1.3" />
                <circle cx="5" cy="13" r="1.6" fill="none" stroke="currentColor" strokeWidth="1.3" />
                <circle cx="11" cy="11.5" r="1.6" fill="none" stroke="currentColor" strokeWidth="1.3" />
              </svg>
              {branchLabel(git.branch)}
            </span>
          )}
          <label className="hidden-toggle">
            <input type="checkbox" checked={showHidden} onChange={(event) => setShowHidden(event.target.checked)} />
            显示隐藏文件
          </label>
        </div>
      </header>
      <div className="body">
        <aside className="sidebar">
          <div className="side-tabs" role="tablist" aria-label="侧栏视图">
            <button
              type="button"
              role="tab"
              aria-selected={sideTab === "files"}
              className={`side-tab${sideTab === "files" ? " active" : ""}`}
              onClick={() => setSideTab("files")}
            >
              文件
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sideTab === "changes"}
              className={`side-tab${sideTab === "changes" ? " active" : ""}`}
              onClick={() => setSideTab("changes")}
            >
              变更
              {git.files.length > 0 && <span className="tab-count">{git.files.length}</span>}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sideTab === "history"}
              className={`side-tab${sideTab === "history" ? " active" : ""}`}
              onClick={() => setSideTab("history")}
            >
              历史
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sideTab === "search"}
              className={`side-tab${sideTab === "search" ? " active" : ""}`}
              onClick={() => setSideTab("search")}
            >
              搜索
              {search.matches.length > 0 && <span className="tab-count">{search.matches.length}</span>}
            </button>
          </div>
          <div className="side-body">
            {sideTab === "files" && (
              <TreeView
                root={root}
                dirs={dirs}
                expanded={expanded}
                selected={selected}
                showHidden={showHidden}
                onToggleDir={toggleDir}
                onSelectFile={selectFile}
                onRetry={loadDir}
                gitStatuses={gitStatuses}
                gitDirtyDirs={gitDirty}
              />
            )}
            {sideTab === "changes" && (
              <ChangesPanel
                snapshot={git}
                root={root}
                staged={stagedView}
                selectedPath={changePath}
                commit={commit}
                changelists={changelists}
                groupCommit={groupCommit}
                onStagedChange={setStagedView}
                onSelect={selectChange}
                onResolve={selectMerge}
                onRefresh={() => gitSession?.refresh()}
                onStage={stageFiles}
                onUnstage={unstageFiles}
                onMessageChange={setCommitMessage}
                onCommit={submitCommit}
                onAmendChange={setAmend}
                onChangelistRefresh={refreshChangelists}
                onChangelistCreate={createChangelist}
                onChangelistRename={renameChangelist}
                onChangelistDelete={deleteChangelist}
                onAssign={assignChangelist}
                onGroupMessageChange={setGroupMessage}
                onGroupCommit={submitGroupCommit}
              />
            )}
            {sideTab === "history" && (
              <HistoryPanel
                api={session.git}
                path={selected ?? ""}
                statusToken={git.token}
                selectedHash={selection.commit?.commit.hash ?? null}
                onSelectCommit={(commit) => selectCommitFor(selected ?? "", commit)}
                rebase={rebase}
                onRebase={runRebase}
              />
            )}
            {sideTab === "search" && searchSession && (
              <SearchPanel session={searchSession} root={root} onSelect={selectSearchResult} />
            )}
          </div>
        </aside>
        <main className="content">
          {view === "merge" && mergePath && gitSession ? (
            <MergeView
              fs={session.api}
              git={session.git}
              status={gitSession}
              path={mergePath}
              root={root}
              dark={dark}
              onApplied={() => {
                // 应用成功（write + stage 已落账，状态刷新已发起）：回变更视图
                setSelection(routeChange(mergePath));
                session.bridge.reportTitle(baseName(mergePath));
              }}
              onBack={() => selectChange(mergePath)}
            />
          ) : view === "commit" && selection.commit ? (
            <CommitDiffView
              api={session.git}
              path={selection.commit.path}
              commit={selection.commit.commit}
              root={root}
              onBack={() => setSelection((prev) => clearCommit(prev))}
            />
          ) : view === "diff" && changePath ? (
            <DiffView
              api={session.git}
              bridge={session.bridge}
              path={changePath}
              staged={stagedView}
              root={root}
              untracked={gitStatuses.get(changePath) === "untracked"}
              statusToken={git.token}
              hunkStage={hunkStage}
              onStageHunk={stageHunk}
            />
          ) : view === "preview" && selected ? (
            <Preview
              api={session.api}
              bridge={session.bridge}
              path={selected}
              root={root}
              dark={dark}
              gitApi={session.git}
              isRepo={git.isRepo}
              untracked={gitStatuses.get(selected) === "untracked"}
              statusToken={git.token}
              focusLine={focusLine && focusLine.path === selected ? focusLine : null}
            />
          ) : (
            <div className="empty">选择左侧文件以预览</div>
          )}
        </main>
      </div>
    </div>
  );
}
