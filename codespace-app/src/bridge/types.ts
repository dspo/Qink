/**
 * 代码空间桥的接口与 fs 结果类型。真桥（QWebChannel）、开发桥（浏览器假
 * 文件系统）、测试假桥三方同形（CodespaceBridge），页面只依赖这个接口。
 * 契约对应宿主 src/backend/codespace/CodespaceBridge.h（WebChannel.id = codespace）。
 */

/** readDir 的一个条目；path 是绝对路径，宿主已按 dirs 在前、按名排序 */
export interface FsEntry {
  name: string;
  path: string;
  kind: "dir" | "file" | "symlink";
  size: number;
  mtime: number;
  hidden: boolean;
}

/** 失败统一形状 */
export interface FsError {
  ok: false;
  error: string;
}

export type DirResult = { ok: true; entries: FsEntry[] } | FsError;

/**
 * readText 成功：文本 / 二进制 / 超大三态（binary / tooLarge 缺省视为 false）。
 * mtime（毫秒）只在文本分支返回——编辑保存的冲突门基准；binary / tooLarge 不带。
 */
export type TextOk = {
  ok: true;
  size: number;
  text?: string;
  encoding?: string;
  mtime?: number;
  binary?: boolean;
  tooLarge?: boolean;
};
export type TextResult = TextOk | FsError;

/** writeText 成功：原子写后的新 mtime（毫秒）与字节数 */
export type WriteOk = { ok: true; mtime: number; size: number };
/** writeText 冲突：磁盘 mtime ≠ baseMtime 且非 force（原文件不损），带磁盘现 mtime */
export type WriteConflict = { ok: false; error: "conflict"; mtime: number };
export type WriteResult = WriteOk | WriteConflict | FsError;

export type ProbeResult = { ok: true; size: number; binary: boolean; tooLarge: boolean } | FsError;

export type ImageResult = { ok: true; dataUrl: string; mime: string; size: number } | FsError;

/** readRange 成功：data 是 base64，total 是文件总字节数 */
export type RangeResult = { ok: true; data: string; total: number } | FsError;

/** gitStatus 的单文件状态（宿主 GitService 的徽标裁决结果） */
export type GitFileStatus = "modified" | "untracked" | "added" | "deleted" | "renamed" | "conflicted";

/** gitStatus.files 的一项；path 是绝对路径，index/worktree 是 porcelain v2 的 XY 位 */
export interface GitFile {
  path: string;
  status: GitFileStatus;
  index: string;
  worktree: string;
  staged: boolean;
}

/** gitStatus 成功：非仓库只有 isRepo:false；detached HEAD 时 branch 为空串 */
export type GitStatusOk =
  | { ok: true; isRepo: false }
  | { ok: true; isRepo: true; branch: string; repoTop: string; files: GitFile[] };
export type GitStatusResult = GitStatusOk | FsError;

/** gitDiff 成功：unified diff 文本（未跟踪文件为空串） */
export type GitDiffResult = { ok: true; diff: string } | FsError;

/** gitLog 的一条提交；date 是 ISO 8601。
 * parents 是父哈希（DAG 边，根提交为空数组）；refs 是 git 装饰原始串
 * （如 "HEAD -> main, origin/main, tag: v1.0"，无装饰为空串）。
 * createGitApi.log 对旧宿主缺字段做归一化（parents=[] / refs=""）。 */
export interface GitCommit {
  hash: string;
  author: string;
  date: string;
  subject: string;
  parents: string[];
  refs: string;
}
/** gitLog 成功：path 空 = 仓库 log（--all --topo-order 全分支拓扑序 DAG）；
 * path 非空 = 该文件提交历史；新仓库无提交 = 空数组 */
export type GitLogResult = { ok: true; commits: GitCommit[] } | FsError;

/** gitBlame 的一行（line 是 1-based）；date 是 ISO 8601，summary 是提交 subject */
export interface GitBlameLine {
  line: number;
  hash: string;
  author: string;
  date: string;
  summary: string;
}
/** gitBlame 成功：未跟踪 / 无提交的文件 = 空数组（不是错误） */
export type GitBlameResult = { ok: true; lines: GitBlameLine[] } | FsError;

/** gitShow 成功：某提交对某文件的 unified diff；非法 hash → ok:false */
export type GitShowResult = { ok: true; diff: string } | FsError;

/** gitStage / gitUnstage 成功：仅暂存区操作（add -- / restore --staged），
 * 不丢弃工作树内容；路径经宿主沙箱校验，越界 / 空 paths → ok:false */
export type GitWriteResult = { ok: true } | FsError;

/** gitStageHunk 成功（结果形状同 GitWriteResult）：hunk 级部分暂存/取消暂存。
 * params {path, hunk, reverse?}——hunk 是原始 hunk 文本（`@@ -a,b +c,d @@`
 * 头行 + 后续 +/-/空格 前缀行，保留原始前缀与内容）；宿主构造文件头后
 * `git apply --cached --recount [--reverse]`，仅暂存区，原子失败不损。
 * reverse:false 工作树→暂存区；reverse:true 暂存区→工作树。
 * 仅跟踪文件有 diff 可 hunk 暂存；未跟踪文件走文件级 gitStage。 */
export type GitStageHunkResult = GitWriteResult;

/** gitCommit 成功：新提交 hash。仅提交已暂存（无 -a/amend/force）；
 * 空 message / 无暂存改动 → ok:false */
export type GitCommitResult = { ok: true; hash: string } | FsError;

/** gitCommitPaths 成功：新提交 hash。部分提交（git commit -m message -- paths）：
 * 仅提交指定路径的工作树内容，其余已暂存改动保留（严格隔离，按组提交用）。
 * params {message, paths}；空 message / 空 paths → ok:false */
export type GitCommitPathsResult = GitCommitResult;

/** gitAmend 成功：重写后的 HEAD 新 hash（git commit --amend，含已暂存改动）。
 * params {message, noEdit?}——noEdit=true 保留原提交消息（message 可空）；
 * 否则 message trim 非空必填。无 HEAD 提交 / 空 message 且非 noEdit → ok:false。
 * 警示：重写最近提交（已推送的提交不应 amend），前端二次把关 */
export type GitAmendResult = GitCommitResult;

/** gitReplace 成功：filesChanged 是实际写盘的文件数，occurrences 是替换的
 * 匹配总数。params {query, replacement, regex?, caseInsensitive?, paths?}——
 * 跨文件读→替换→原子写；paths 空/缺省 = 全仓库匹配文件；replacement 允许
 * 空串（删除匹配）。空 query / 非法正则 → ok:false */
export type GitReplaceResult = { ok: true; filesChanged: number; occurrences: number } | FsError;

/** gitRebase 成功（结果形状同 GitWriteResult）：交互式 rebase。
 * params {base, todo}——todo 形如 ["pick <hash> subj", "squash <hash> subj",
 * "fixup …", "drop …"]，按执行序（最旧在前）；base 如 "HEAD~3" 或 hash。
 * 失败宿主自动 abort（仓库状态还原），错误经 ok:false 透传。
 * 警示：重写历史，前端二次确认 */
export type GitRebaseResult = GitWriteResult;

/** changelist 分组（应用层变更组织元数据，非 git）；default（id="default"）恒在，
 * 未归类文件归 default。跨会话持久化由宿主 ChangelistStore 负责（per-project JSON） */
export interface Changelist {
  id: string;
  name: string;
}

/** changelists 成功：changelists 含 default；assignments 是 absPath→clId 查表
 * （未归类文件无键；宿主删除分组时其归类键一并清除） */
export type ChangelistsResult = { ok: true; changelists: Changelist[]; assignments: Record<string, string> } | FsError;

/** changelistCreate 成功：新分组 id（name trim 非空，空名 → ok:false） */
export type ChangelistCreateResult = { ok: true; id: string } | FsError;

/** changelistRename / changelistDelete / changelistAssign 成功。
 * rename 含 default 可改名；delete 的 default 不可删（其文件归 default）；
 * assign 的 changelistId="default" 即取消归类 */
export type ChangelistWriteResult = { ok: true } | FsError;

/** search 的一条命中（line 是 1-based）；path 是绝对路径，text 是命中行原文 */
export interface SearchMatch {
  path: string;
  line: number;
  text: string;
}

/** search 成功：git grep --untracked（跟踪 + 未跟踪文件，跳过二进制）。
 * params {query, regex?, caseInsensitive?, limit?}——默认 fixed-string，
 * regex=true 用扩展正则。空查询 / 无匹配 = 空 matches（不是错误）；
 * 命中数超 limit → truncated:true */
export type SearchResult = { ok: true; matches: SearchMatch[]; truncated: boolean } | FsError;

/** request 的 method 取值（读五件套 + writeText + git 只读五件套 + git 写五件套
 * + git 打磨三件套（amend/replace/rebase）+ changelists 五件套 + search） */
export type FsMethod =
  | "readDir"
  | "readText"
  | "probe"
  | "readImage"
  | "readRange"
  | "writeText"
  | "gitStatus"
  | "gitDiff"
  | "gitLog"
  | "gitBlame"
  | "gitShow"
  | "gitStage"
  | "gitStageHunk"
  | "gitUnstage"
  | "gitCommit"
  | "gitCommitPaths"
  | "gitAmend"
  | "gitReplace"
  | "gitRebase"
  | "changelists"
  | "changelistCreate"
  | "changelistRename"
  | "changelistDelete"
  | "changelistAssign"
  | "search";

/**
 * 页面视角的桥：属性读现值，方法发请求，信号订阅返回退订函数。
 * 与 pi-app 的 SessionBridge 同一纪律——订阅即得现值的语义由实现方保证。
 */
export interface CodespaceBridge {
  /** 沙箱根绝对路径（只读） */
  readonly root: string;
  /** 外壳主题是否深色（宿主同步；页面不读 prefers-color-scheme） */
  readonly dark: boolean;
  /** 会内 UI 态寄存（JSON 字符串；桥常驻视图 Loader 外，页面重载后读回）。
   * 空串 = 无寄存（跨重启 / 首次进入），页面按 fresh 启动 */
  readonly uiState: string;
  /** 页面 → 宿主：页签标题（当前预览文件名或目录名） */
  reportTitle(title: string): void;
  /** 页面 → 宿主：寄存会内 UI 态（selection/expanded/sideTab，见 ui-state.ts） */
  reportUiState(json: string): void;
  /** 页面 → 宿主：一次 fs 请求；结果经 onResponse 以同 id 投回 */
  request(id: number, method: FsMethod, paramsJson: string): void;
  /** 登记要监听的绝对路径（已展开目录 + 当前预览文件） */
  watch(paths: string[]): void;
  unwatch(paths: string[]): void;
  /** 宿主 → 页面：request 的应答（id 对账） */
  onResponse(handler: (id: number, resultJson: string) => void): () => void;
  /** 宿主 → 页面：防抖后的变更绝对路径数组 */
  onFsChanged(handler: (paths: string[]) => void): () => void;
  onDarkChanged(handler: (dark: boolean) => void): () => void;
  onRootChanged(handler: (root: string) => void): () => void;
}
