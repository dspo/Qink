/**
 * diff 预览：DiffSession 的渲染面。unified diff 经 parseUnifiedDiff（clean-room）
 * 解析成带行号的行，纯 React + CSS 渲染（不引 @codemirror/merge，CM6 pin 不动）。
 * statusToken（gitStatus 每次成功刷新递增）变化时重载——暂存区可能变了。
 * DiffBody 是共享的 diff 行渲染体（CommitDiffView 也复用）；可选 hunkAction
 * 在每个 hunk 头旁给暂存/取消暂存按钮（只 DiffView 传；提交 diff 是只读
 * 历史，不给）。raw hunk 文本由 extractRawHunks 提取，与解析 hunk 序号对齐。
 */
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { CodespaceBridge } from "../bridge/types";
import type { DiffLine, GitApi } from "../git";
import { extractRawHunks, parseUnifiedDiff } from "../git";
import { DiffSession, type HunkStageSnapshot } from "../git-session";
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
  /** hunk 写操作快照（busy 防重入 / 错误展示） */
  hunkStage: HunkStageSnapshot;
  /** 暂存/取消暂存一个 raw hunk（reverse 由 staged 决定，在下方组装） */
  onStageHunk(path: string, hunk: string, reverse: boolean): void;
}

/** hunk 头旁的动作（仅工作树/暂存 diff 给；提交 diff 不传 → 无按钮） */
export interface HunkAction {
  label: string;
  disabled: boolean;
  /** hunkIndex 是解析 hunk 的序号（与 extractRawHunks 的第 N 段对齐） */
  onRun(hunkIndex: number): void;
}

/** 解析后的 diff 行渲染（行号双列 + 符号 + 内容；meta/hunk/note 通栏） */
export function DiffBody({ lines, hunkAction }: { lines: DiffLine[]; hunkAction?: HunkAction }) {
  // 逐行的 hunk 序号（非 hunk 行为 -1）：与 extractRawHunks 的第 N 段对齐
  let nextHunk = 0;
  const hunkOrdinals = lines.map((line) => (line.kind === "hunk" ? nextHunk++ : -1));
  return (
    <div className="diff" aria-label="差异内容">
      {lines.map((line, index) =>
        line.kind === "meta" || line.kind === "hunk" || line.kind === "note" ? (
          line.kind === "hunk" && hunkAction ? (
            <div key={index} className="diff-line diff-hunk hunk-row">
              <span className="diff-wide">{line.text}</span>
              <button
                type="button"
                className="hunk-stage-button"
                title={hunkAction.label}
                disabled={hunkAction.disabled}
                onClick={() => hunkAction.onRun(hunkOrdinals[index]!)}
              >
                {hunkAction.label}
              </button>
            </div>
          ) : (
            <div key={index} className={`diff-line diff-${line.kind}`}>
              <span className="diff-wide">{line.text}</span>
            </div>
          )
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
  const { api, bridge, path, staged, root, untracked, statusToken, hunkStage, onStageHunk } = props;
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
  // raw hunk 与解析 hunk 序号对齐（同一判头正则）；未跟踪文件 diff 恒空 → 无动作
  const rawHunks = useMemo(() => extractRawHunks(snapshot.diff), [snapshot.diff]);
  const hunkAction = useMemo(
    () => ({
      // 暂存 diff 侧反向（取消暂存）；工作树 diff 侧正向（暂存）
      label: staged ? "取消暂存此 hunk" : "暂存此 hunk",
      disabled: hunkStage.busy,
      onRun: (hunkIndex: number) => {
        const hunk = rawHunks[hunkIndex];
        if (hunk !== undefined) onStageHunk(path, hunk, staged);
      },
    }),
    [staged, hunkStage.busy, rawHunks, onStageHunk, path],
  );

  return (
    <div className="preview">
      <div className="preview-meta">
        <span className="preview-path" title={path}>
          {relativePath(root, path)}
        </span>
        <span className="diff-mode">{staged ? "暂存 diff" : "工作树 diff"}</span>
      </div>
      {hunkStage.error && (
        <div className="hunk-error" role="alert">
          {hunkStage.error}
        </div>
      )}
      {snapshot.phase === "loading" && <div className="preview-note">读取 diff…</div>}
      {snapshot.phase === "error" && <div className="preview-note preview-error">{snapshot.error}</div>}
      {snapshot.phase === "ready" && lines.length === 0 && (
        <div className="preview-note">
          {untracked ? "未跟踪文件（无 diff）" : staged ? "该文件没有已暂存的差异" : "该文件没有工作树差异"}
        </div>
      )}
      {snapshot.phase === "ready" && lines.length > 0 && <DiffBody lines={lines} hunkAction={hunkAction} />}
    </div>
  );
}
