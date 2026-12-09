/**
 * 预览面板：图片（readImage → <img>）、文本（CM6 可编辑 + 保存）、二进制
 * 提示、超大截断（readRange 前 64 KiB，CM6 只读展示 + 截断横幅）。
 * 加载 / 保存 / 冲突 / 外部改动的裁决全在 PreviewSession（bun test 直接测），
 * 本组件只是它的渲染面：useSyncExternalStore 订阅快照，动作转发给会话。
 * blame 内联：文本态提供开关，开启时 BlameSession 加载逐行提交信息投影给
 * CM6 gutter；非仓库 / 未跟踪 / 超大截断态禁用（截断文件行号不全，blame
 * 意义有限且开销大，本期收窄为禁用）。
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CodespaceBridge, GitBlameLine } from "../bridge/types";
import type { FsApi } from "../fs";
import type { GitApi } from "../git";
import { PreviewSession } from "../preview-session";
import { BlameSession, INITIAL_BLAME_SNAPSHOT } from "../git-session";
import { formatSize } from "../preview";
import { baseName, relativePath } from "../tree";
import { CodeEditor } from "./CodeEditor";

/** 无 blame 会话时的稳定订阅（useSyncExternalStore 需要稳定函数身份） */
const noopSubscribe = () => () => {};
const initialBlameSnapshot = () => INITIAL_BLAME_SNAPSHOT;

interface PreviewProps {
  api: FsApi;
  bridge: CodespaceBridge;
  path: string;
  root: string;
  dark: boolean;
  /** blame 数据源（gitBlame） */
  gitApi: GitApi;
  /** 非仓库：blame 开关禁用 */
  isRepo: boolean;
  /** 未跟踪文件：blame 开关禁用（无提交可 blame） */
  untracked: boolean;
  /** gitStatus 刷新 token：新提交 / 暂存变化时重载 blame */
  statusToken: number;
  /** 搜索跳转目标行（1-based，token 递增触发重复跳转）；null = 无跳转。
   * 文件未加载时本组件先走 PreviewSession 加载，文本就绪挂编辑器后跳转 */
  focusLine?: { line: number; token: number } | null;
}

export function Preview({ api, bridge, path, root, dark, gitApi, isRepo, untracked, statusToken, focusLine }: PreviewProps) {
  // 构造无副作用（不订阅不上报），StrictMode 双渲染丢弃一个也无泄漏
  const session = useMemo(() => new PreviewSession(api, bridge, path), [api, bridge, path]);
  useEffect(() => {
    session.start();
    return () => session.stop();
  }, [session]);
  const { view, dirty, saving, notice, docToken } = useSyncExternalStore(session.subscribe, session.getSnapshot);

  // blame 开关是用户偏好（换文件保持）；生效还需：仓库 + 已跟踪 + 非截断文本
  const [blameOn, setBlameOn] = useState(false);
  const truncated = view.status === "text" && view.truncated !== null;
  const blameAvailable = isRepo && !untracked && !truncated;
  const blameActive = blameOn && blameAvailable && view.status === "text";
  const blameSession = useMemo(
    () => (blameActive ? new BlameSession(gitApi, bridge, path) : null),
    [blameActive, gitApi, bridge, path],
  );
  // gitStatus 刷新可能伴随新提交 → 重载 blame；换会话时 start 已加载，对账基准同步重置
  const lastStatusToken = useRef(statusToken);
  useEffect(() => {
    lastStatusToken.current = statusToken;
    blameSession?.start();
    return () => blameSession?.stop();
  }, [blameSession]);
  useEffect(() => {
    if (lastStatusToken.current !== statusToken) {
      lastStatusToken.current = statusToken;
      blameSession?.reload();
    }
  }, [blameSession, statusToken]);
  const blame = useSyncExternalStore(
    blameSession ? blameSession.subscribe : noopSubscribe,
    blameSession ? blameSession.getSnapshot : initialBlameSnapshot,
  );
  const blameLines: readonly GitBlameLine[] | null =
    blameActive && blame.phase !== "loading" && blame.lines.length > 0 ? blame.lines : null;
  const blameTitle = !isRepo
    ? "不是 Git 仓库，无 blame"
    : untracked
      ? "未跟踪文件，无 blame"
      : truncated
        ? "超大截断文件不支持 blame"
        : blameOn
          ? "关闭 blame 内联"
          : "开启 blame 内联（逐行提交信息）";

  return (
    <div className="preview">
      <div className="preview-meta">
        <span className="preview-path" title={path}>
          {dirty && <span className="dirty-dot" title="未保存的修改" aria-label="未保存的修改" />}
          {relativePath(root, path)}
        </span>
        {view.status !== "loading" && view.status !== "error" && (
          <span className="preview-size">{formatSize(view.size)}</span>
        )}
        {view.status === "text" && <span className="preview-encoding">{view.encoding}</span>}
        {view.status === "text" && (
          <button
            type="button"
            className={`blame-toggle${blameActive ? " active" : ""}`}
            aria-pressed={blameActive}
            disabled={!blameAvailable}
            title={blameTitle}
            onClick={() => setBlameOn((prev) => !prev)}
          >
            blame
          </button>
        )}
        {view.status === "text" && !view.truncated && (
          <button
            type="button"
            className="save-button"
            disabled={!dirty || saving}
            onClick={() => void session.save()}
          >
            {saving ? "保存中…" : "保存"}
          </button>
        )}
      </div>
      {notice && (
        <div className="preview-notice" role="alert">
          <span className="preview-notice-text">
            {notice.kind === "conflict" && "保存冲突：文件已在磁盘上被修改。"}
            {notice.kind === "external" && "文件已在磁盘变更。"}
            {notice.kind === "saveError" && `保存失败：${notice.message}`}
          </span>
          {notice.kind === "conflict" && (
            <>
              <button type="button" className="notice-button" onClick={() => session.reload()}>
                重新加载
              </button>
              <button type="button" className="notice-button" onClick={() => session.overwrite()}>
                覆盖保存
              </button>
            </>
          )}
          {notice.kind === "external" && (
            <>
              <button type="button" className="notice-button" onClick={() => session.keepMine()}>
                保留我的
              </button>
              <button type="button" className="notice-button" onClick={() => session.reload()}>
                重新加载
              </button>
            </>
          )}
          {notice.kind === "saveError" && (
            <button type="button" className="notice-button" onClick={() => session.dismissNotice()}>
              知道了
            </button>
          )}
        </div>
      )}
      {view.status === "loading" && <div className="preview-note">读取中…</div>}
      {view.status === "error" && <div className="preview-note preview-error">{view.error}</div>}
      {view.status === "binary" && (
        <div className="preview-note">
          <p className="preview-note-title">二进制文件</p>
          <p>无法以文本预览（{formatSize(view.size)}）。</p>
        </div>
      )}
      {view.status === "image" && (
        <div className="preview-image-wrap">
          <img className="preview-image" src={view.dataUrl} alt={baseName(path)} />
        </div>
      )}
      {view.status === "text" && (
        <>
          {view.truncated && (
            <div className="preview-truncated">
              文件过大（{formatSize(view.truncated.total)}），仅展示前 {formatSize(view.truncated.shown)}（只读）。
            </div>
          )}
          {blameActive && blame.phase === "error" && (
            <div className="blame-note blame-note-error" role="alert">
              <span>blame 加载失败：{blame.error}</span>
              <button type="button" className="notice-button" onClick={() => blameSession?.reload()}>
                重试
              </button>
            </div>
          )}
          {blameActive && blame.phase === "ready" && blame.lines.length === 0 && (
            <div className="blame-note">该文件暂无 blame 信息（无提交或未跟踪）</div>
          )}
          <CodeEditor
            path={path}
            doc={view.text}
            docToken={docToken}
            dark={dark}
            readOnly={view.truncated !== null}
            blame={blameLines}
            focusLine={focusLine}
            onChange={(text) => session.setText(text)}
            onSave={() => void session.save()}
          />
        </>
      )}
    </div>
  );
}
