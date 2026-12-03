/**
 * diff 预览：DiffSession 的渲染面。unified diff 经 parseUnifiedDiff（clean-room）
 * 解析成带行号的行，纯 React + CSS 渲染（不引 @codemirror/merge，CM6 pin 不动）。
 * statusToken（gitStatus 每次成功刷新递增）变化时重载——暂存区可能变了。
 * DiffBody 是共享的 diff 行渲染体（CommitDiffView 也复用）；可选 hunkAction
 * 在每个 hunk 头旁给暂存/取消暂存按钮（只 DiffView 传；提交 diff 是只读
 * 历史，不给）。raw hunk 文本由 extractRawHunks 提取，与解析 hunk 序号对齐。
 * 行级选择（可选 lineSelection，只 DiffView 传）：hunk 头「选择行」展开后
 * 每个 +/- 行一个 checkbox（context 不可选），「暂存选中行」经
 * buildLineSelectionHunk（hunk-select.ts 纯函数）构造仅含选中行的补丁走
 * gitStageHunk；整 hunk 暂存（PR-8）保留。diff 重载即清展开/勾选（内容已变）。
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CodespaceBridge } from "../bridge/types";
import type { DiffLine, GitApi } from "../git";
import { extractRawHunks, parseUnifiedDiff } from "../git";
import { buildLineSelectionHunk } from "../hunk-select";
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

/** 行级选择的渲染契约（DiffView 持状态；DiffBody 只画） */
export interface HunkLineSelection {
  /** 展开行级选择的 hunk 序号集合 */
  expanded: ReadonlySet<number>;
  /** hunk 序号 → 勾选的 body 行序号集合（与 splitHunk 的 index 对齐） */
  selected: ReadonlyMap<number, ReadonlySet<number>>;
  /** hunk 写操作在途（checkbox / 按钮禁用） */
  busy: boolean;
  /** 「暂存选中行」/「取消暂存选中行」（由 staged 侧决定） */
  stageLabel: string;
  onToggleExpand(hunkIndex: number): void;
  onToggleLine(hunkIndex: number, bodyIndex: number): void;
  onStageSelected(hunkIndex: number): void;
}

/** 逐行的 (hunk 序号, body 行序号)：与 extractRawHunks / splitHunk 对齐。
 * hunk 头行 body=-1；meta 行两者 -1（并断开当前 hunk）；note 行占 body 序号 */
function linePositions(lines: DiffLine[]): { hunk: number; body: number }[] {
  let nextHunk = 0;
  let current = -1;
  let bodyIndex = 0;
  return lines.map((line) => {
    if (line.kind === "hunk") {
      current = nextHunk++;
      bodyIndex = 0;
      return { hunk: current, body: -1 };
    }
    if (line.kind === "meta") {
      current = -1;
      return { hunk: -1, body: -1 };
    }
    if (current === -1) return { hunk: -1, body: -1 };
    return { hunk: current, body: bodyIndex++ };
  });
}

/** 解析后的 diff 行渲染（行号双列 + 符号 + 内容；meta/hunk/note 通栏） */
export function DiffBody({
  lines,
  hunkAction,
  lineSelection,
}: {
  lines: DiffLine[];
  hunkAction?: HunkAction;
  lineSelection?: HunkLineSelection;
}) {
  const positions = linePositions(lines);
  // 每 hunk 的可选行数（+/- 行）：0 行的 hunk 不给「选择行」入口
  const selectableCounts = new Map<number, number>();
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const pos = positions[index]!;
    if ((line.kind === "add" || line.kind === "del") && pos.hunk >= 0) {
      selectableCounts.set(pos.hunk, (selectableCounts.get(pos.hunk) ?? 0) + 1);
    }
  }
  const selecting = lineSelection !== undefined && lineSelection.expanded.size > 0;
  return (
    <div className={`diff${selecting ? " diff-selecting" : ""}`} aria-label="差异内容">
      {lines.map((line, index) => {
        const pos = positions[index]!;
        if (line.kind === "meta" || line.kind === "hunk" || line.kind === "note") {
          if (line.kind !== "hunk" || (!hunkAction && !lineSelection)) {
            return (
              <div key={index} className={`diff-line diff-${line.kind}`}>
                <span className="diff-wide">{line.text}</span>
              </div>
            );
          }
          const hunkIndex = pos.hunk;
          const expanded = lineSelection?.expanded.has(hunkIndex) ?? false;
          const selectedCount = lineSelection?.selected.get(hunkIndex)?.size ?? 0;
          const selectable = (selectableCounts.get(hunkIndex) ?? 0) > 0;
          return (
            <div key={index} className="diff-line diff-hunk hunk-row">
              <span className="diff-wide">{line.text}</span>
              {lineSelection && selectable && expanded && (
                <button
                  type="button"
                  className="hunk-stage-button"
                  title={`${lineSelection.stageLabel}（仅勾选的 ${selectedCount} 行）`}
                  disabled={lineSelection.busy || selectedCount === 0}
                  onClick={() => lineSelection.onStageSelected(hunkIndex)}
                >
                  {lineSelection.stageLabel}（{selectedCount}）
                </button>
              )}
              {lineSelection && selectable && (
                <button
                  type="button"
                  className="hunk-stage-button"
                  title={expanded ? "收起行级选择" : "展开行级选择（勾选要暂存的行）"}
                  aria-expanded={expanded}
                  disabled={lineSelection.busy}
                  onClick={() => lineSelection.onToggleExpand(hunkIndex)}
                >
                  {expanded ? "收起" : "选择行"}
                </button>
              )}
              {hunkAction && (
                <button
                  type="button"
                  className="hunk-stage-button"
                  title={hunkAction.label}
                  disabled={hunkAction.disabled}
                  onClick={() => hunkAction.onRun(hunkIndex)}
                >
                  {hunkAction.label}
                </button>
              )}
            </div>
          );
        }
        const expanded = lineSelection?.expanded.has(pos.hunk) ?? false;
        const selectable = expanded && (line.kind === "add" || line.kind === "del");
        const checked = selectable && (lineSelection?.selected.get(pos.hunk)?.has(pos.body) ?? false);
        return (
          <div key={index} className={`diff-line diff-${line.kind}`}>
            {selecting && (
              <span className="diff-check">
                {selectable && (
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={lineSelection?.busy ?? false}
                    aria-label={`选择第 ${line.oldLine ?? line.newLine ?? ""} 行（${line.kind === "add" ? "新增" : "删除"}）`}
                    onChange={() => lineSelection?.onToggleLine(pos.hunk, pos.body)}
                  />
                )}
              </span>
            )}
            <span className="diff-num">{line.oldLine ?? ""}</span>
            <span className="diff-num">{line.newLine ?? ""}</span>
            <span className="diff-sign">{line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}</span>
            <span className="diff-text">{line.text}</span>
          </div>
        );
      })}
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

  // 行级选择的瞬态 UI（不跨会话保留）：diff 内容变化即作废（行已对不上）
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const [selected, setSelected] = useState<ReadonlyMap<number, ReadonlySet<number>>>(new Map());
  useEffect(() => {
    setExpanded(new Set());
    setSelected(new Map());
  }, [snapshot.diff]);

  const lineSelection = useMemo<HunkLineSelection>(
    () => ({
      expanded,
      selected,
      busy: hunkStage.busy,
      stageLabel: staged ? "取消暂存选中行" : "暂存选中行",
      onToggleExpand: (hunkIndex) => {
        setExpanded((prev) => {
          const next = new Set(prev);
          if (next.has(hunkIndex)) next.delete(hunkIndex);
          else next.add(hunkIndex);
          return next;
        });
      },
      onToggleLine: (hunkIndex, bodyIndex) => {
        setSelected((prev) => {
          const next = new Map(prev);
          const set = new Set(next.get(hunkIndex) ?? []);
          if (set.has(bodyIndex)) set.delete(bodyIndex);
          else set.add(bodyIndex);
          next.set(hunkIndex, set);
          return next;
        });
      },
      onStageSelected: (hunkIndex) => {
        const raw = rawHunks[hunkIndex];
        const set = selected.get(hunkIndex);
        if (raw === undefined || !set) return;
        const hunk = buildLineSelectionHunk(raw, set);
        if (hunk !== null) onStageHunk(path, hunk, staged);
      },
    }),
    [expanded, selected, hunkStage.busy, staged, rawHunks, onStageHunk, path],
  );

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
      {snapshot.phase === "ready" && lines.length > 0 && (
        <DiffBody lines={lines} hunkAction={hunkAction} lineSelection={lineSelection} />
      )}
    </div>
  );
}
