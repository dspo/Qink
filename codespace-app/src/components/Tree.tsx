/**
 * 文件树：懒加载渲染。目录行的展开态由 App 持有；这里只按 dirs/expanded
 * 画形。隐藏文件过滤、排序在数据层已完成（fs.readDir / visibleEntries）。
 */
import type { FsEntry } from "../bridge/types";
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

function FileIcon({ symlink }: { symlink: boolean }) {
  return (
    <svg className="tree-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        d="M4 2.5 H9.5 L12.5 5.5 V13.5 H4 Z M9.5 2.5 V5.5 H12.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
      {symlink && <path d="M6 10.5 H9.5 M8 9 L9.5 10.5 L8 12" fill="none" stroke="currentColor" strokeWidth="1.1" />}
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
          <button
            key={entry.path}
            type="button"
            className={`tree-row tree-file${selected === entry.path ? " selected" : ""}`}
            style={{ paddingInlineStart: `${depth * 14 + 22}px` }}
            onClick={() => onSelectFile(entry.path)}
            title={entry.kind === "symlink" ? `${entry.path}（符号链接）` : entry.path}
          >
            <FileIcon symlink={entry.kind === "symlink"} />
            <span className="tree-name">{entry.name}</span>
          </button>
        ),
      )}
    </>
  );
}

function DirRow({ entry, ...props }: ChildrenProps & { entry: FsEntry }) {
  const { depth, expanded, onToggleDir } = props;
  const open = expanded.has(entry.path);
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
