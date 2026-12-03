/**
 * 文件树：懒加载渲染。目录行的展开态由 App 持有；这里只按 dirs/expanded
 * 画形。隐藏文件过滤、排序在数据层已完成（fs.readDir / visibleEntries）。
 * 文件图标：file-icon.ts 纯映射出形状键 + 配色，这里按键画 inline SVG
 * （clean-room 自绘，零依赖）；符号链接右下角叠箭头。
 */
import type { ReactNode } from "react";
import type { FsEntry, GitFileStatus } from "../bridge/types";
import { fileIconFor } from "../file-icon";
import { STATUS_META } from "../git";
import { visibleEntries } from "../tree";

export type DirState =
  | { status: "loading" }
  | { status: "ready"; entries: FsEntry[] }
  | { status: "error"; error: string };

interface TreeProps {
  root: string;
  dirs: Map<string, DirState>;
  expanded: Set<string>;
  selected: string | null;
  showHidden: boolean;
  onToggleDir(path: string): void;
  onSelectFile(path: string): void;
  onRetry(path: string): void;
  /** git 徽标查表（绝对路径 → 状态）；非仓库/未加载时缺省不显示 */
  gitStatuses?: Map<string, GitFileStatus>;
  /** 含改动文件的祖先目录集：目录行的聚合标记 */
  gitDirtyDirs?: Set<string>;
}

function FolderIcon({ open }: { open: boolean }) {
  return (
    <svg className="tree-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        d={open ? "M2 4.5 H6 L7.2 6 H14 V12.5 H2 Z M2 6.5 H14" : "M2 4.5 H6 L7.2 6 H14 V12.5 H2 Z"}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 形状键 → 字形（16 视口统一描边；填充色由外层 svg 的 currentColor 驱动） */
function iconGlyph(key: string): ReactNode {
  switch (key) {
    case "code": // 代码尖括号 < >
      return <path d="M6 5 L3 8 L6 11 M10 5 L13 8 L10 11" />;
    case "braces": // 花括号 { }
      return (
        <path d="M6 3.5 C4.8 3.5 5.2 6.5 3.8 8 C5.2 9.5 4.8 12.5 6 12.5 M10 3.5 C11.2 3.5 10.8 6.5 12.2 8 C10.8 9.5 11.2 12.5 10 12.5" />
      );
    case "text": // 文本行
      return <path d="M4 4.5 H12 M4 8 H12 M4 11.5 H9" />;
    case "hash": // # 记号（样式选择器）
      return <path d="M6.4 3.5 L5.2 12.5 M10.8 3.5 L9.6 12.5 M3.8 6 H12.6 M3.4 10 H12.2" />;
    case "markup": // </> 标记
      return <path d="M5 5 L2.5 8 L5 11 M11 5 L13.5 8 L11 11 M9.2 4 L6.8 12" />;
    case "qml": // Q 记号（Qt Quick）
      return (
        <>
          <circle cx="7.5" cy="7.5" r="4" />
          <path d="M9.5 9.5 L12.5 12.5" />
        </>
      );
    case "yaml": // 列表项
      return (
        <>
          <path d="M7 4.5 H12.5 M7 8 H12.5 M7 11.5 H12.5" />
          <circle cx="4" cy="4.5" r="0.9" fill="currentColor" stroke="none" />
          <circle cx="4" cy="8" r="0.9" fill="currentColor" stroke="none" />
          <circle cx="4" cy="11.5" r="0.9" fill="currentColor" stroke="none" />
        </>
      );
    case "git": // 分支
      return (
        <>
          <path d="M5 4.5 V11.5 M5 6.5 C5 9 11 7.5 11 10" />
          <circle cx="5" cy="3.2" r="1.4" />
          <circle cx="5" cy="12.8" r="1.4" />
          <circle cx="11" cy="11.5" r="1.4" />
        </>
      );
    case "image": // 相框山形
      return (
        <>
          <rect x="2.5" y="3.5" width="11" height="9" rx="1" />
          <path d="M3.5 10.5 L6.5 7.5 L8.5 9.5 L10 8 L12.5 10.5" />
          <circle cx="10.3" cy="6" r="0.8" />
        </>
      );
    case "config": // 配置滑杆
      return (
        <>
          <path d="M3 4.5 H13 M3 8 H13 M3 11.5 H13" />
          <circle cx="6" cy="4.5" r="1.3" fill="var(--bg)" />
          <circle cx="10.5" cy="8" r="1.3" fill="var(--bg)" />
          <circle cx="5" cy="11.5" r="1.3" fill="var(--bg)" />
        </>
      );
    case "lock": // 挂锁
      return (
        <>
          <rect x="4" y="7" width="8" height="6" rx="1" />
          <path d="M5.5 7 V5.5 C5.5 3 10.5 3 10.5 5.5 V7" />
        </>
      );
    case "terminal": // 终端提示符
      return (
        <>
          <rect x="2.5" y="3.5" width="11" height="9" rx="1" />
          <path d="M5 6.5 L7 8 L5 9.5 M8.5 10 H11" />
        </>
      );
    default: // 默认文档折角
      return <path d="M4 2.5 H9.5 L12.5 5.5 V13.5 H4 Z M9.5 2.5 V5.5 H12.5" />;
  }
}

/** 文件类型图标（Tree 行与 SearchPanel 文件组头共用） */
export function FileIcon({ name, kind }: { name: string; kind: FsEntry["kind"] }) {
  const spec = fileIconFor(name, kind);
  return (
    <svg
      className="tree-icon"
      viewBox="0 0 16 16"
      width="14"
      height="14"
      aria-hidden="true"
      style={spec.color ? { color: spec.color } : undefined}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {iconGlyph(spec.key)}
      {kind === "symlink" && <path d="M9 13 H13 M11.3 11.3 L13 13 L11.3 14.7" strokeWidth="1.1" />}
    </svg>
  );
}

interface ChildrenProps extends TreeProps {
  path: string;
  depth: number;
}

function DirChildren(props: ChildrenProps) {
  const { path, depth, dirs, expanded, selected, showHidden, onToggleDir, onSelectFile, onRetry } = props;
  const state = dirs.get(path);
  const indent = { paddingInlineStart: `${depth * 14 + 22}px` };
  if (!state || state.status === "loading") {
    return (
      <div className="tree-note" style={indent}>
        加载中…
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <div className="tree-note tree-error" style={indent}>
        <span className="tree-error-text">{state.error}</span>
        <button type="button" className="tree-retry" onClick={() => onRetry(path)}>
          重试
        </button>
      </div>
    );
  }
  const entries = visibleEntries(state.entries, showHidden);
  if (entries.length === 0) {
    return (
      <div className="tree-note" style={indent}>
        （空目录）
      </div>
    );
  }
  return (
    <>
      {entries.map((entry) =>
        entry.kind === "dir" ? (
          <DirRow key={entry.path} entry={entry} {...props} depth={depth} />
        ) : (
          <FileRow key={entry.path} entry={entry} {...props} depth={depth} />
        ),
      )}
    </>
  );
}

function FileRow({ entry, ...props }: ChildrenProps & { entry: FsEntry }) {
  const { depth, selected, onSelectFile, gitStatuses } = props;
  const status = gitStatuses?.get(entry.path);
  return (
    <button
      type="button"
      className={`tree-row tree-file${selected === entry.path ? " selected" : ""}`}
      style={{ paddingInlineStart: `${depth * 14 + 22}px` }}
      onClick={() => onSelectFile(entry.path)}
      title={entry.kind === "symlink" ? `${entry.path}（符号链接）` : entry.path}
    >
      <FileIcon name={entry.name} kind={entry.kind} />
      <span className={`tree-name${status ? ` git-${status}` : ""}`}>{entry.name}</span>
      {status && (
        <span className={`git-badge git-${status}`} title={STATUS_META[status].label} aria-label={STATUS_META[status].label}>
          {STATUS_META[status].letter}
        </span>
      )}
    </button>
  );
}

function DirRow({ entry, ...props }: ChildrenProps & { entry: FsEntry }) {
  const { depth, expanded, onToggleDir, gitDirtyDirs } = props;
  const open = expanded.has(entry.path);
  const dirty = gitDirtyDirs?.has(entry.path) === true;
  return (
    <>
      <button
        type="button"
        className="tree-row tree-dir"
        style={{ paddingInlineStart: `${depth * 14 + 8}px` }}
        onClick={() => onToggleDir(entry.path)}
        aria-expanded={open}
        title={entry.path}
      >
        <span className={`tree-arrow${open ? " open" : ""}`} aria-hidden="true">
          ▸
        </span>
        <FolderIcon open={open} />
        <span className="tree-name">{entry.name}</span>
        {dirty && (
          <span className="tree-dir-dirty" title="含改动" aria-label="含改动">
            ●
          </span>
        )}
      </button>
      {open && <DirChildren {...props} path={entry.path} depth={depth + 1} />}
    </>
  );
}

export function TreeView(props: TreeProps) {
  return (
    <div className="tree" role="tree" aria-label="文件树">
      <DirChildren {...props} path={props.root} depth={0} />
    </div>
  );
}
