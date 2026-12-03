/**
 * 搜索面板：query 输入（会话内防抖 ~300ms）+ regex / 大小写敏感开关，
 * 结果按文件分组（组头 = 图标 + 相对路径 + 命中数），组内每行
 * `行号: 匹配文本`（命中片段 <mark> 高亮，分段见 search.ts）。
 * 点击结果行 → 主区打开该文件并跳转到对应行（App 的 focusLine 道）。
 * 加载 / 防抖 / generation 作废 / 截断 / 错误的裁决全在 SearchSession
 * （bun test 直接测），本组件只是它的渲染面。
 */
import { useMemo, useSyncExternalStore } from "react";
import type { SearchSession } from "../search-session";
import { groupSearchResults, highlightMatch } from "../search";
import { baseName, relativePath } from "../tree";
import { FileIcon } from "./Tree";

interface SearchPanelProps {
  session: SearchSession;
  root: string;
  /** 点结果行 → 打开文件并跳转到行（1-based） */
  onSelect(path: string, line: number): void;
}

export function SearchPanel({ session, root, onSelect }: SearchPanelProps) {
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const groups = useMemo(() => groupSearchResults(snapshot.matches), [snapshot.matches]);
  const hasQuery = snapshot.query.trim().length > 0;

  return (
    <div className="search">
      <div className="search-box">
        <input
          className="search-input"
          type="search"
          placeholder="搜索文件内容…"
          aria-label="搜索关键词"
          value={snapshot.query}
          onChange={(event) => session.setQuery(event.target.value)}
        />
        <div className="search-options">
          <button
            type="button"
            className={`search-toggle${snapshot.regex ? " active" : ""}`}
            aria-pressed={snapshot.regex}
            title={snapshot.regex ? "关闭正则表达式" : "开启正则表达式（扩展正则）"}
            onClick={() => session.setRegex(!snapshot.regex)}
          >
            .*
          </button>
          <button
            type="button"
            className={`search-toggle${snapshot.caseSensitive ? " active" : ""}`}
            aria-pressed={snapshot.caseSensitive}
            title={snapshot.caseSensitive ? "忽略大小写" : "区分大小写"}
            onClick={() => session.setCaseSensitive(!snapshot.caseSensitive)}
          >
            Aa
          </button>
          <button
            type="button"
            className="icon-button"
            title="重新搜索"
            disabled={!hasQuery}
            onClick={() => session.refresh()}
          >
            ↻
          </button>
        </div>
      </div>
      {!hasQuery && <div className="side-note">输入关键词跨文件搜索（含未跟踪文件）</div>}
      {snapshot.phase === "error" && (
        <div className="side-note side-error" role="alert">
          <span>{snapshot.error}</span>
          <button type="button" className="tree-retry" onClick={() => session.refresh()}>
            重试
          </button>
        </div>
      )}
      {snapshot.phase === "loading" && <div className="side-note">搜索中…</div>}
      {snapshot.truncated && (
        <div className="search-truncated" role="status">
          结果已截断（仅展示前 {snapshot.matches.length} 条），请细化查询。
        </div>
      )}
      {hasQuery && snapshot.phase === "ready" && snapshot.matches.length === 0 && (
        <div className="side-note">无匹配结果</div>
      )}
      {groups.length > 0 && (
        <div className="search-summary">
          {snapshot.matches.length} 个结果 · {groups.length} 个文件
        </div>
      )}
      {groups.map((group) => (
        <div className="search-group" key={group.path}>
          <div className="search-group-head" title={group.path}>
            <FileIcon name={baseName(group.path)} kind="file" />
            <span className="search-group-path">{relativePath(root, group.path)}</span>
            <span className="change-count">{group.matches.length}</span>
          </div>
          {group.matches.map((match, index) => (
            <button
              type="button"
              key={`${match.line}:${index}`}
              className="search-row"
              title={`${group.path}:${match.line}\n点击打开并跳转到该行`}
              onClick={() => onSelect(group.path, match.line)}
            >
              <span className="search-line-no">{match.line}</span>
              <span className="search-line-text">
                {highlightMatch(match.text, snapshot.query, snapshot.regex, !snapshot.caseSensitive).map(
                  (segment, segIndex) =>
                    segment.match ? (
                      <mark key={segIndex} className="search-hit">
                        {segment.text}
                      </mark>
                    ) : (
                      <span key={segIndex}>{segment.text}</span>
                    ),
                )}
              </span>
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}
