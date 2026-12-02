/**
 * 预览面板：图片（readImage → <img>）、文本（CM6 可编辑 + 保存）、二进制
 * 提示、超大截断（readRange 前 64 KiB，CM6 只读展示 + 截断横幅）。
 * 加载 / 保存 / 冲突 / 外部改动的裁决全在 PreviewSession（bun test 直接测），
 * 本组件只是它的渲染面：useSyncExternalStore 订阅快照，动作转发给会话。
 */
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { CodespaceBridge } from "../bridge/types";
import type { FsApi } from "../fs";
import { PreviewSession } from "../preview-session";
import { formatSize } from "../preview";
import { baseName, relativePath } from "../tree";
import { CodeEditor } from "./CodeEditor";

interface PreviewProps {
  api: FsApi;
  bridge: CodespaceBridge;
  path: string;
  root: string;
  dark: boolean;
}

export function Preview({ api, bridge, path, root, dark }: PreviewProps) {
  // 构造无副作用（不订阅不上报），StrictMode 双渲染丢弃一个也无泄漏
  const session = useMemo(() => new PreviewSession(api, bridge, path), [api, bridge, path]);
  useEffect(() => {
    session.start();
    return () => session.stop();
  }, [session]);
  const { view, dirty, saving, notice, docToken } = useSyncExternalStore(session.subscribe, session.getSnapshot);

  return (
    <div className="preview">
      <div className="preview-meta">
        <span className="preview-path" title={path}>
          {dirty && <span className="dirty-dot">● </span>}
          {relativePath(root, path)}
        </span>
        {view.status !== "loading" && view.status !== "error" && (
          <span className="preview-size">{formatSize(view.size)}</span>
        )}
        {view.status === "text" && <span className="preview-encoding">{view.encoding}</span>}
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
          <CodeEditor
            path={path}
            doc={view.text}
            docToken={docToken}
            dark={dark}
            readOnly={view.truncated !== null}
            onChange={(text) => session.setText(text)}
            onSave={() => void session.save()}
          />
        </>
      )}
    </div>
  );
}
