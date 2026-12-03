/**
 * 搜索面板：query 输入（会话内防抖 ~300ms）+ regex / 大小写敏感开关，
 * 结果按文件分组（组头 = 图标 + 相对路径 + 命中数），组内每行
 * `行号: 匹配文本`（命中片段 <mark> 高亮，分段见 search.ts）。
 * 点击结果行 → 主区打开该文件并跳转到对应行（App 的 focusLine 道）。
 * 替换：替换输入框（空 = 删除匹配）+「替换全部」二次确认（显示将影响
 * N 文件 M 处；截断时警示实际可能更多）→ SearchSession.replaceAll（宿主
 * gitReplace）；成功显示落账 + 重搜/刷新状态（会话内）。
 * 加载 / 防抖 / generation 作废 / 截断 / 错误 / 替换跑道的裁决全在
 * SearchSession（bun test 直接测），本组件只是它的渲染面。
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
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
  // 替换二次确认（面板内瞬态）：查询/选项变化即作废，防拿旧影响面误确认
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    setConfirming(false);
  }, [snapshot.query, snapshot.regex, snapshot.caseSensitive]);
  const replaceable =
    hasQuery && !snapshot.replaceBusy && !(snapshot.phase === "ready" && snapshot.matches.length === 0);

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
        <div className="search-replace">
          <input
            className="search-input"
            type="text"
            placeholder="替换为…（留空 = 删除匹配）"
            aria-label="替换文本"
            value={snapshot.replacement}
            disabled={snapshot.replaceBusy}
            onChange={(event) => session.setReplacement(event.target.value)}
          />
          <button
            type="button"
            className="tool-button"
            title="把全仓库的匹配替换为上方文本（需二次确认）"
            disabled={!replaceable}
            onClick={() => setConfirming(true)}
          >
            {snapshot.replaceBusy ? "替换中…" : "替换全部"}
          </button>
        </div>
        {confirming && (
          <div className="changelist-confirm search-replace-confirm" role="alertdialog" aria-label="确认替换全部">
            <span className="changelist-confirm-text">
              将把 {groups.length} 个文件的 {snapshot.matches.length} 处「{snapshot.query}」替换为
              {snapshot.replacement === "" ? "空（删除匹配）" : `「${snapshot.replacement}」`}
              {snapshot.truncated ? "；结果已截断，实际影响全仓库所有匹配，可能更多" : ""}，不可撤销。
            </span>
            <button
              type="button"
              className="tool-button menu-danger"
              disabled={snapshot.replaceBusy}
              onClick={() => {
                setConfirming(false);
                void session.replaceAll();
              }}
            >
              替换
            </button>
            <button type="button" className="tool-button" onClick={() => setConfirming(false)}>
              取消
            </button>
          </div>
        )}
        {snapshot.replaceError && (
          <div className="commit-error" role="alert">
            {snapshot.replaceError}
          </div>
        )}
        {!snapshot.replaceError && snapshot.replaceDone && (
          <div className="commit-done" role="status">
            已替换 {snapshot.replaceDone.filesChanged} 个文件 {snapshot.replaceDone.occurrences} 处
          </div>
        )}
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
