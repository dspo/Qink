/**
 * 合并编辑器：MergeSession 的渲染面（冲突解决闭环）。逐冲突块展示
 * ours（当前）/ theirs（传入）/ base（diff3 才有）等宽着色文本，每块四选：
 * 采用当前 / 采用传入 / 采用两者 / 手动（textarea 编辑该块文本）；非冲突
 * 段原样只读展示。下方 CM6 解决预览可做最终手动调整（Mod-s 即应用）。
 * 「应用并标记解决」→ MergeSession.apply（writeText force → gitStage →
 * 状态刷新）；applied 后经 onApplied 返回变更视图。加载 / 选择 / 预览 /
 * 应用裁决全在会话（bun test 直接测），本组件只转发。
 */
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { Glyph } from "@steer/icons";
import type { FsApi } from "../fs";
import type { GitApi } from "../git";
import type { GitStatusSession } from "../git-session";
import { conflictCount, type ConflictSegment, type MergeChoice } from "../merge";
import { MergeSession } from "../merge-session";
import { relativePath } from "../tree";
import { CodeEditor } from "./CodeEditor";

interface MergeViewProps {
  fs: FsApi;
  git: GitApi;
  /** 应用成功后由会话刷新它（冲突从变更面板消失） */
  status: GitStatusSession;
  path: string;
  root: string;
  dark: boolean;
  /** 应用成功：返回变更视图（App 路由到该文件的 diff） */
  onApplied(): void;
  /** 返回：不解决，回该文件的变更 diff */
  onBack(): void;
}

/** 一侧文本（等宽 + 着色区分；空侧给占位提示） */
function SideText({ label, text, className, chosen }: { label: string; text: string; className: string; chosen: boolean }) {
  return (
    <div className={`merge-side ${className}${chosen ? " chosen" : ""}`}>
      <div className="merge-side-label">{label}</div>
      <pre className="merge-side-text">{text === "" ? "（空）" : text}</pre>
    </div>
  );
}

export function MergeView(props: MergeViewProps) {
  const { fs, git, status, path, root, dark, onApplied, onBack } = props;
  // 构造无副作用，StrictMode 双渲染丢弃一个也无泄漏
  const session = useMemo(() => new MergeSession(fs, git, status, path), [fs, git, status, path]);
  useEffect(() => {
    session.start();
    return () => session.stop();
  }, [session]);
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const { phase, segments, choices, resolvedText, docToken, applying, applied, error } = snapshot;

  // 应用成功 → 返回变更视图（状态刷新已由会话发起）
  useEffect(() => {
    if (applied) onApplied();
  }, [applied, onApplied]);

  const total = conflictCount(segments);
  const unresolved = choices.filter((choice) => choice === null).length;
  // 冲突块序号对齐 choices（第 N 个 conflict 段取 choices[N]）
  let nextConflict = 0;
  const conflictOrdinals = segments.map((segment) => (segment.type === "conflict" ? nextConflict++ : -1));

  return (
    <div className="preview">
      <div className="preview-meta">
        <button type="button" className="back-button" onClick={onBack}>
          返回
        </button>
        <span className="preview-path" title={path}>
          {relativePath(root, path)}
        </span>
        <span className="diff-mode">合并冲突{total > 0 ? ` · ${total} 块` : ""}</span>
        <button
          type="button"
          className="save-button"
          disabled={phase !== "ready" || applying || unresolved > 0}
          title={unresolved > 0 ? `还有 ${unresolved} 个冲突块未选择` : "写入解决后内容并暂存（标记冲突已解决）"}
          onClick={() => void session.apply()}
        >
          {applying ? "应用中…" : "应用并标记解决"}
        </button>
      </div>
      {error && phase === "ready" && (
        <div className="hunk-error" role="alert">
          {error}
        </div>
      )}
      {phase === "loading" && <div className="preview-note">读取冲突文件…</div>}
      {phase === "error" && (
        <div className="preview-note preview-error">
          <span>{error}</span>
          <button type="button" className="notice-button merge-retry" onClick={() => session.reload()}>
            重试
          </button>
        </div>
      )}
      {phase === "ready" && (
        <>
          {total === 0 && (
            <div className="preview-truncated">文件没有冲突标记（可能是删除/修改类冲突），可在下方预览直接编辑后应用。</div>
          )}
          {total > 0 && (
            <div className="merge-blocks" aria-label="冲突块列表">
              {segments.map((segment, index) =>
                segment.type === "text" ? (
                  <pre key={index} className="merge-context">
                    {segment.text}
                  </pre>
                ) : (
                  <ConflictBlock
                    key={index}
                    segment={segment}
                    ordinal={conflictOrdinals[index]!}
                    total={total}
                    choice={choices[conflictOrdinals[index]!] ?? null}
                    disabled={applying}
                    onChoose={(choice) => session.choose(conflictOrdinals[index]!, choice)}
                  />
                ),
              )}
            </div>
          )}
          <div className="merge-preview-head">
            <span>解决预览（可编辑，Mod-s 应用）</span>
            {unresolved > 0 && <span className="merge-unresolved">{unresolved} 块未解决</span>}
          </div>
          <CodeEditor
            path={path}
            doc={resolvedText}
            docToken={docToken}
            dark={dark}
            readOnly={false}
            blame={null}
            onChange={(text) => session.setPreviewText(text)}
            onSave={() => void session.apply()}
          />
        </>
      )}
    </div>
  );
}

interface ConflictBlockProps {
  segment: ConflictSegment;
  ordinal: number;
  total: number;
  choice: MergeChoice | null;
  disabled: boolean;
  onChoose(choice: MergeChoice): void;
}

function ConflictBlock({ segment, ordinal, total, choice, disabled, onChoose }: ConflictBlockProps) {
  const number = ordinal + 1;
  const kind = choice?.kind ?? null;
  const options = [
    { key: "ours", label: "采用当前" },
    { key: "theirs", label: "采用传入" },
    { key: "both", label: "采用两者" },
    { key: "manual", label: "手动" },
  ] as const;
  return (
    <div className={`merge-block${kind !== null ? " resolved" : ""}`}>
      <div className="merge-block-head">
        <span className="merge-block-title">
          冲突 {number}/{total}
          {kind !== null && (
            <span className="merge-block-done">
              <Glyph name="check" size={12} tint="currentColor" />
            </span>
          )}
        </span>
        <div className="merge-choices" role="group" aria-label={`冲突 ${number} 的解决方式`}>
          {options.map((option) => (
            <button
              key={option.key}
              type="button"
              className={`merge-choice${kind === option.key ? " active" : ""}`}
              aria-pressed={kind === option.key}
              disabled={disabled}
              onClick={() =>
                onChoose(
                  option.key === "manual"
                    ? { kind: "manual", text: choice?.kind === "manual" ? choice.text : segment.ours }
                    : { kind: option.key },
                )
              }
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>
      {choice?.kind === "manual" ? (
        <textarea
          className="merge-manual"
          value={choice.text}
          rows={Math.min(12, Math.max(3, choice.text.split("\n").length))}
          spellCheck={false}
          disabled={disabled}
          aria-label={`手动编辑冲突 ${number}`}
          onChange={(event) => onChoose({ kind: "manual", text: event.target.value })}
        />
      ) : (
        <div className="merge-sides">
          <SideText
            label={`当前${segment.oursLabel ? `（${segment.oursLabel}）` : ""}`}
            text={segment.ours}
            className="merge-ours"
            chosen={kind === "ours" || kind === "both"}
          />
          {segment.base !== null && (
            <SideText label="基础（base）" text={segment.base} className="merge-base" chosen={false} />
          )}
          <SideText
            label={`传入${segment.theirsLabel ? `（${segment.theirsLabel}）` : ""}`}
            text={segment.theirs}
            className="merge-theirs"
            chosen={kind === "theirs" || kind === "both"}
          />
        </div>
      )}
    </div>
  );
}
