/**
 * 代码空间主页面：左树右预览。桥才是地址（root 由宿主注入），无路由。
 * 状态纪律：目录列表懒加载（展开才 readDir）；已展开目录 + 当前预览文件
 * 登记 watch；fsChanged 只刷新受影响的已加载目录与当前预览。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { connectBridge } from "./bridge/connect";
import { createRpc, type Rpc } from "./bridge/rpc";
import type { CodespaceBridge } from "./bridge/types";
import { createFsApi, type FsApi } from "./fs";
import { baseName, breadcrumbs, chainFromRoot, dirsToRefresh, parentPath } from "./tree";
import { TreeView, type DirState } from "./components/Tree";
import { Preview } from "./components/Preview";

interface Session {
  bridge: CodespaceBridge;
  rpc: Rpc;
  api: FsApi;
}

export function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [root, setRoot] = useState("");
  const [dark, setDark] = useState(false);
  const [dirs, setDirs] = useState<Map<string, DirState>>(new Map());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  const [previewNonce, setPreviewNonce] = useState(0);

  // 信号回调里读最新状态：refs 与 state 同步（effect 里赋值）
  const sessionRef = useRef<Session | null>(null);
  const dirsRef = useRef(dirs);
  const selectedRef = useRef(selected);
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
  useEffect(() => {
    selectedRef.current = selected;
  }, [selected]);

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
        const current: Session = { bridge, rpc, api: createFsApi(rpc) };
        sessionRef.current = current;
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
            setSelected(null);
            watchedRef.current = new Set();
            dirTokensRef.current = new Map();
            bridge.reportTitle(baseName(next) || next);
            loadDir(next);
          }),
        );
        offs.push(
          bridge.onFsChanged((paths) => {
            for (const dir of dirsToRefresh(paths, [...dirsRef.current.keys()])) loadDir(dir);
            const previewing = selectedRef.current;
            // 预览文件本身或其父目录变更（可能被删/重建）：重读预览
            if (previewing && (paths.includes(previewing) || paths.includes(parentPath(previewing)))) {
              setPreviewNonce((nonce) => nonce + 1);
            }
          }),
        );
        bridge.reportTitle(baseName(bridge.root) || bridge.root);
        setExpanded(new Set([bridge.root]));
        loadDir(bridge.root);
      })
      .catch((failure: unknown) => {
        if (disposed) return;
        setConnectError(failure instanceof Error ? failure.message : String(failure));
      });
    return () => {
      disposed = true;
      for (const off of offs) off();
      sessionRef.current?.rpc.dispose();
      sessionRef.current = null;
    };
  }, [loadDir]);

  // 监听登记：已展开目录 + root + 当前预览文件；差量 watch/unwatch
  useEffect(() => {
    if (!session || !root) return;
    const desired = new Set<string>([root, ...expanded]);
    if (selected) desired.add(selected);
    const watched = watchedRef.current;
    const add = [...desired].filter((path) => !watched.has(path));
    const remove = [...watched].filter((path) => !desired.has(path));
    if (add.length > 0) session.bridge.watch(add);
    if (remove.length > 0) session.bridge.unwatch(remove);
    watchedRef.current = desired;
  }, [session, root, expanded, selected]);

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
    setSelected(path);
    sessionRef.current?.bridge.reportTitle(baseName(path));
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

  const crumbs = breadcrumbs(root, selected ?? root);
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
        <label className="hidden-toggle">
          <input type="checkbox" checked={showHidden} onChange={(event) => setShowHidden(event.target.checked)} />
          显示隐藏文件
        </label>
      </header>
      <div className="body">
        <aside className="sidebar">
          <TreeView
            root={root}
            dirs={dirs}
            expanded={expanded}
            selected={selected}
            showHidden={showHidden}
            onToggleDir={toggleDir}
            onSelectFile={selectFile}
            onRetry={loadDir}
          />
        </aside>
        <main className="content">
          {selected ? (
            <Preview api={session.api} path={selected} nonce={previewNonce} root={root} />
          ) : (
            <div className="empty">选择左侧文件以预览</div>
          )}
        </main>
      </div>
    </div>
  );
}
