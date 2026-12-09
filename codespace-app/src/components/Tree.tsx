/**
 * 文件树：懒加载渲染。目录行的展开态由 App 持有；这里只按 dirs/expanded
 * 画形。隐藏文件过滤、排序在数据层已完成（fs.readDir / visibleEntries）。
 * Icons render from the shared @steer/icons registry; file-icon.ts maps
 * names to shape keys + brand colors (shape and color both carry type identity).
 */
import { Glyph, type GlyphName } from "@steer/icons";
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

/** Shape key → semantic registry glyph; the brand color (file-icon.ts)
 * carries the language identity on top of the shape. */
const KEY_GLYPH: Readonly<Record<string, GlyphName>> = {
  folder: "folder",
  code: "code",
  braces: "braces",
  text: "text",
  hash: "hash",
  markup: "markup",
  qml: "markup",
  yaml: "sliders",
  git: "branch",
  image: "image",
  config: "gear",
  lock: "lock",
  terminal: "terminal",
  file: "file",
};

/** 文件类型图标（Tree 行与 SearchPanel 文件组头共用） */
export function FileIcon({ name, kind }: { name: string; kind: FsEntry["kind"] }) {
  const spec = fileIconFor(name, kind);
  return (
    <span className="tree-icon" style={spec.color ? { color: spec.color } : undefined}>
      <Glyph name={KEY_GLYPH[spec.key] ?? "file"} size={14} tint="currentColor" />
      {kind === "symlink" && (
        <span className="tree-symlink-badge">
          <Glyph name="symlink" size={9} tint="currentColor" />
        </span>
      )}
    </span>
  );
}

interface ChildrenProps extends TreeProps {
  path: string;
  depth: number;
}

function DirChildren(props: ChildrenProps) {
  const { path, depth, dirs, showHidden, onRetry } = props;
  const state = dirs.get(path);
  // tuned: depth grid aligns with the 14px icon + caret column, off the space scale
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
      style={{ paddingInlineStart: `${depth * 14 + 22}px` }} /* tuned: same depth grid as DirChildren */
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
        style={{ paddingInlineStart: `${depth * 14 + 8}px` }} /* tuned: dir rows start at the caret column */
        onClick={() => onToggleDir(entry.path)}
        aria-expanded={open}
        title={entry.path}
      >
        <span className={`tree-arrow${open ? " open" : ""}`} aria-hidden="true">
          <Glyph name="caret-right" size={10} tint="currentColor" />
        </span>
        <span className="tree-icon">
          <Glyph name={open ? "folder-open" : "folder"} size={14} tint="currentColor" />
        </span>
        <span className="tree-name">{entry.name}</span>
        {dirty && <span className="tree-dir-dirty" title="含改动" aria-label="含改动" />}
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
