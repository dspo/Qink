/**
 * diff 预览：DiffSession 的渲染面。unified diff 经 parseUnifiedDiff（clean-room）
 * 解析成带行号的行，纯 React + CSS 渲染（不引 @codemirror/merge，CM6 pin 不动）。
 * statusToken（gitStatus 每次成功刷新递增）变化时重载——暂存区可能变了。
 * DiffBody 是共享的 diff 行渲染体（CommitDiffView 也复用）。
 */
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { CodespaceBridge } from "../bridge/types";
import type { DiffLine, GitApi } from "../git";
import { parseUnifiedDiff } from "../git";
import { DiffSession } from "../git-session";
import { relativePath } from "../tree";

interface DiffViewProps {
  api: GitApi;
  bridge: CodespaceBridge;
  path: string;
  staged: boolean;
  root: string;
  /** 未跟踪文件：diff 恒为空，给出专门提示 */
  untracked: boolean;
  statusToken: number;
}

/** 解析后的 diff 行渲染（行号双列 + 符号 + 内容；meta/hunk/note 通栏） */
export function DiffBody({ lines }: { lines: DiffLine[] }) {
  return (
    <div className="diff" aria-label="差异内容">
      {lines.map((line, index) =>
        line.kind === "meta" || line.kind === "hunk" || line.kind === "note" ? (
          <div key={index} className={`diff-line diff-${line.kind}`}>
            <span className="diff-wide">{line.text}</span>
          </div>
        ) : (
          <div key={index} className={`diff-line diff-${line.kind}`}>
            <span className="diff-num">{line.oldLine ?? ""}</span>
            <span className="diff-num">{line.newLine ?? ""}</span>
            <span className="diff-sign">{line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}</span>
            <span className="diff-text">{line.text}</span>
          </div>
        ),
      )}
    </div>
  );
}

export function DiffView(props: DiffViewProps) {
  const { api, bridge, path, staged, root, untracked, statusToken } = props;
  const session = useMemo(() => new DiffSession(api, bridge, path, staged), [api, bridge, path, staged]);
  // gitStatus 刷新（可能伴随暂存/提交）→ 重载 diff；换会话时 start 已加载，对账基准同步重置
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
  const lines = useMemo(() => parseUnifiedDiff(snapshot.diff), [snapshot.diff]);

  return (
    <div className="preview">
      <div className="preview-meta">
        <span className="preview-path" title={path}>
          {relativePath(root, path)}
        </span>
        <span className="diff-mode">{staged ? "暂存 diff" : "工作树 diff"}</span>
      </div>
      {snapshot.phase === "loading" && <div className="preview-note">读取 diff…</div>}
      {snapshot.phase === "error" && <div className="preview-note preview-error">{snapshot.error}</div>}
      {snapshot.phase === "ready" && lines.length === 0 && (
        <div className="preview-note">
          {untracked ? "未跟踪文件（无 diff）" : staged ? "该文件没有已暂存的差异" : "该文件没有工作树差异"}
        </div>
      )}
      {snapshot.phase === "ready" && lines.length > 0 && <DiffBody lines={lines} />}
    </div>
  );
}
