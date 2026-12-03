/**
 * 开发桥：不在 Qt 宿主里时（普通浏览器的 Vite dev server），用一份内存
 * 假文件系统扮演宿主——接口与真桥、测试假桥同形（CodespaceBridge）。
 * 只允许在开发构建里进包：connect.ts 在 import.meta.env.DEV 分支动态
 * import 本模块，生产构建整棵摇掉。
 *
 * URL 参数：?dark=1 强制深色（仅开发夹具；生产页面只读桥的 dark）。
 */
import { extractRawHunks } from "../git";
import { splitHunk } from "../hunk-select";
import { searchRegExp } from "../search";
import { FakeCodespaceBridge } from "./fake";
import type { CodespaceBridge, FsEntry, FsMethod, GitFile } from "./types";

const DEV_ROOT = "/demo/project";

interface DevFile {
  kind: "file";
  /** 文本内容；binary 文件给 null */
  text: string | null;
  /** 图片给 dataUrl */
  dataUrl?: string;
  mime?: string;
  /** 超大文件：只造 meta，readRange 现生成 */
  tooLarge?: boolean;
  /** 非 UTF-8（GBK/Latin-1）：宿主严格校验归 binary 不可编辑，镜像同语义（问题 1） */
  nonUtf8?: boolean;
  /** 带 UTF-8 BOM：读剥写留，size 计 +3（问题 1） */
  bom?: boolean;
  size?: number;
  /** 毫秒 mtime（writeText 单调递增，冲突门对账基准） */
  mtime: number;
}

/** 开发夹具的初始 mtime（与 entriesOf 的旧常量一致） */
const BASE_MTIME = 1_700_000_000_000;
interface DevDir {
  kind: "dir";
}
type DevNode = DevFile | DevDir;

/** 1x1 透明 PNG（离线确定，不发网络请求） */
const TINY_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const README = `# 演示项目

这是浏览器开发夹具的内存文件系统——真宿主里由 \`CodespaceBridge\` 读磁盘。

- 左侧文件树懒加载：展开目录才 \`readDir\`
- 点击文件预览：文本高亮 / 图片 / 二进制 / 超大截断
- \`?dark=1\` 可强制深色
`;

const MAIN_TS = `/** 演示 TypeScript 预览 */
export interface Greeter {
  greet(name: string): string;
}

export const greeter: Greeter = {
  greet(name) {
    const message = \`你好，\${name}！\`;
    console.log(message);
    return message;
  },
};
`;

const UTIL_JS = `// 演示 JavaScript 预览
export function sum(numbers) {
  return numbers.reduce((acc, n) => acc + n, 0);
}
`;

const PACKAGE_JSON = `{
  "name": "demo-project",
  "private": true,
  "type": "module"
}
`;

const STYLE_CSS = `/* 演示 CSS 预览 */
body {
  margin: 0;
  font-family: system-ui, sans-serif;
}
`;

const GITIGNORE = `node_modules/
dist/
`;

const NOTES_MD = `# 待办（未跟踪演示文件）

- 这个文件不在 git 索引里：树徽标绿色 U，diff 为空。
`;

const MERGE_TS = `// 冲突演示文件（合并编辑器夹具：普通冲突 + diff3 base 冲突）
<<<<<<< HEAD
export const mode = "ours";
=======
export const mode = "theirs";
>>>>>>> feature/mode

export const shared = true;

<<<<<<< HEAD
export const limit = 10;
||||||| merged common ancestors
export const limit = 5;
=======
export const limit = 20;
>>>>>>> feature/limit
`;

// --- 内存 git 夹具（读视图演示数据 + 写侧暂存/提交模拟，与宿主 GitService 契约同形） ---------

export interface DevCommit {
  hash: string;
  author: string;
  date: string;
  subject: string;
  /** DAG 边：父哈希（根提交为空） */
  parents: string[];
  /** git 装饰原始串（%D）：无装饰为空串 */
  refs: string;
  /** 文件历史过滤用：这条提交碰过的仓库相对路径 */
  paths: string[];
}

interface DevGit {
  branch: string;
  files: GitFile[];
  /** key = `${staged ? "staged" : "worktree"}:${绝对路径}` */
  diffs: Map<string, string>;
  commits: DevCommit[];
  /** gitCommit / gitCommitPaths 共用的确定性 hash 序号（递增，十六进制补齐 40 位） */
  commitSeq: number;
}

function mainDiff(staged: boolean): string {
  const rel = "src/main.ts";
  const body = staged
    ? "@@ -6,7 +6,7 @@ export const greeter: Greeter = {\n   greet(name) {\n-    const message = `你好，${name}！`;\n+    const message = `您好，${name}！`;\n     console.log(message);\n     return message;\n   },\n"
    : "@@ -6,7 +6,8 @@ export const greeter: Greeter = {\n   greet(name) {\n     const message = `你好，${name}！`;\n     console.log(message);\n+    console.log(\"greeted\", name);\n     return message;\n   },\n";
  return `diff --git a/${rel} b/${rel}\nindex 1111111..2222222 100644\n--- a/${rel}\n+++ b/${rel}\n${body}`;
}

export function buildGit(): DevGit {
  const file = (rel: string, status: GitFile["status"], index: string, worktree: string): GitFile => ({
    path: `${DEV_ROOT}/${rel}`,
    status,
    index,
    worktree,
    staged: index !== " " && index !== "?",
  });
  const diffs = new Map<string, string>();
  diffs.set(`worktree:${DEV_ROOT}/src/main.ts`, mainDiff(false));
  diffs.set(`staged:${DEV_ROOT}/src/main.ts`, mainDiff(true));
  diffs.set(
    `staged:${DEV_ROOT}/package.json`,
    `diff --git a/package.json b/package.json\nindex 3333333..4444444 100644\n--- a/package.json\n+++ b/package.json\n@@ -1,5 +1,6 @@\n {\n   \"name\": \"demo-project\",\n+  \"version\": \"0.2.0\",\n   \"private\": true,\n   \"type\": \"module\"\n }\n`,
  );
  diffs.set(
    `worktree:${DEV_ROOT}/data/old.bin`,
    `diff --git a/data/old.bin b/data/old.bin\ndeleted file mode 100644\nindex 5555555..0000000\n--- a/data/old.bin\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-old line 1\n-old line 2\n`,
  );
  const commits = devCommits();
  return {
    branch: "main",
    commitSeq: 0,
    files: [
      file("src/main.ts", "modified", " ", "M"),
      file("package.json", "modified", "M", " "),
      file("src/util.js", "modified", "M", "M"),
      file("NOTES.md", "untracked", "?", "?"),
      file("data/old.bin", "deleted", " ", "D"),
      file("src/merge.ts", "conflicted", "U", "U"),
    ],
    diffs,
    commits,
  };
}

/**
 * 开发夹具的提交 DAG（拓扑序，新 → 旧）：含分叉 + merge + 收束，
 * 供浏览器演示与 bun test 共用。形状（lane 0 = main，lane 1 = feature）：
 *
 *   T (HEAD -> main, origin/main)   row 0  lane 0
 *   M (merge C + F2)                row 1  lane 0 ──┐
 *   F2 (feature/greet)              row 2  lane 1   │
 *   F1                              row 3  lane 1   │
 *   C (tag: v0.2)                   row 4  lane 0 ──┘（C 与 F1 都指向 B）
 *   B                               row 5  lane 0（两列收束）
 *   A (tag: v0.1, 根)               row 6  lane 0
 */
export function devCommits(now = Date.now()): DevCommit[] {
  const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
  const T = "fedcba9876543210fedcba9876543210fedcba98";
  const M = "2222222222222222222222222222222222222222";
  const F2 = "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432";
  const F1 = "3333333333333333333333333333333333333333";
  const C = "1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d";
  const B = "abcdef0123456789abcdef0123456789abcdef01";
  const A = "0123456789abcdef0123456789abcdef01234567";
  return [
    {
      hash: T,
      author: "陈开发",
      date: iso(30 * 60 * 1000),
      subject: "docs: README 补充历史说明",
      parents: [M],
      refs: "HEAD -> main, origin/main",
      paths: ["README.md"],
    },
    {
      hash: M,
      author: "李评审",
      date: iso(2 * 60 * 60 * 1000),
      subject: "merge: feature/greet 合入 main",
      parents: [C, F2],
      refs: "",
      paths: ["src/main.ts", "README.md"],
    },
    {
      hash: F2,
      author: "陈开发",
      date: iso(3 * 60 * 60 * 1000),
      subject: "feat: greeter 支持多语言问候",
      parents: [F1],
      refs: "origin/feature/greet, feature/greet",
      paths: ["src/main.ts"],
    },
    {
      hash: F1,
      author: "陈开发",
      date: iso(8 * 60 * 60 * 1000),
      subject: "feat: greeter 问候草稿",
      parents: [B],
      refs: "",
      paths: ["src/main.ts", "README.md"],
    },
    {
      hash: C,
      author: "李评审",
      date: iso(26 * 60 * 60 * 1000),
      subject: "chore: 整理 package.json 字段",
      parents: [B],
      refs: "tag: v0.2",
      paths: ["package.json"],
    },
    {
      hash: B,
      author: "陈开发",
      date: iso(5 * 24 * 60 * 60 * 1000),
      subject: "fix: sum 空数组返回 0",
      parents: [A],
      refs: "",
      paths: ["src/util.js"],
    },
    {
      hash: A,
      author: "王初始",
      date: iso(40 * 24 * 60 * 60 * 1000),
      subject: "init: 演示项目骨架",
      parents: [],
      refs: "tag: v0.1",
      paths: ["README.md", "package.json", "src/main.ts", "src/util.js", "src/style.css"],
    },
  ];
}

/** gitShow 的确定性演示 diff：每个 (commit, rel) 合成一段合法 unified diff */
function showDiff(commit: DevCommit, rel: string): string {
  const a = commit.hash.slice(0, 7);
  const b = commit.hash.slice(7, 14);
  return (
    `diff --git a/${rel} b/${rel}\n` +
    `index ${a}..${b} 100644\n` +
    `--- a/${rel}\n` +
    `+++ b/${rel}\n` +
    `@@ -1,3 +1,4 @@\n` +
    ` // ${rel}\n` +
    `-// 旧实现\n` +
    `+// 新实现：${commit.subject}\n` +
    `+// by ${commit.author}\n` +
    ` // end\n`
  );
}

/** 暂存时的新 index 位：untracked "?" → A，冲突 "U" → M（add 即解决），
 * 工作树无改动时保持现有 index（纯暂存文件重复 add 是 no-op） */
function stagedIndex(file: GitFile): string {
  if (file.worktree === "?") return "A";
  if (file.worktree === "U") return "M";
  if (file.worktree === " ") return file.index;
  return file.worktree;
}

/** gitStage / gitUnstage 共用：路径校验（沙箱 + pathspec 命中）后翻转暂存态。
 * 只动暂存区与 diffs 归属，不碰工作树文件内容（与宿主安全边界一致） */
function handleStage(git: DevGit, staging: boolean, params: Record<string, unknown>): unknown {
  const paths = Array.isArray(params.paths)
    ? (params.paths as unknown[]).filter((one): one is string => typeof one === "string")
    : [];
  if (paths.length === 0) return { ok: false, error: "paths 不能为空" };
  if (paths.some((one) => !one.startsWith(`${DEV_ROOT}/`))) return { ok: false, error: "path outside repository" };
  const files = paths.map((one) => git.files.find((file) => file.path === one));
  const missing = paths.find((_, index) => !files[index]);
  if (missing) return { ok: false, error: `pathspec 未命中任何变更：${missing}` };
  for (const file of files) {
    if (!file) continue;
    if (staging) {
      file.index = stagedIndex(file);
      file.worktree = " ";
      file.staged = true;
      if (file.status === "untracked") file.status = "added";
      else if (file.status === "conflicted") file.status = "modified";
      const worktreeDiff = git.diffs.get(`worktree:${file.path}`);
      if (worktreeDiff !== undefined) {
        git.diffs.set(`staged:${file.path}`, worktreeDiff);
        git.diffs.delete(`worktree:${file.path}`);
      }
    } else if (file.staged) {
      if (file.status === "added") {
        // 夹具里的 added 都来自 untracked：取消暂存回到未跟踪
        file.status = "untracked";
        file.index = "?";
        file.worktree = "?";
      } else {
        file.worktree = file.index;
        file.index = " ";
      }
      file.staged = false;
      const stagedDiff = git.diffs.get(`staged:${file.path}`);
      if (stagedDiff !== undefined) {
        git.diffs.set(`worktree:${file.path}`, stagedDiff);
        git.diffs.delete(`staged:${file.path}`);
      }
    }
  }
  return { ok: true };
}

/** diff 的文件头（首个行首 @@ 之前的 meta 行）：新建另一侧 diff 时复用。
 * 注意按行首判 @@，不能 indexOf("@@")（头行自身含闭合 @@） */
function diffHeader(diff: string): string {
  const lines = diff.split("\n");
  const first = lines.findIndex((line) => line.startsWith("@@"));
  return first <= 0 ? "" : lines.slice(0, first).join("\n") + "\n";
}

/**
 * gitStageHunk 的夹具模拟（简化，与宿主契约同形）：宿主真实现是
 * `git apply --cached --recount [--reverse]`；这里把匹配的 raw hunk 文本
 * 在 worktree/staged 两侧 diff 间迁移并按剩余 hunk 翻转 XY 位——不重算
 * 行号、不把改动应用到内存文件正文（演示/测试够用）。整 hunk 精确匹配
 * 优先；不匹配时尝试行级选择补丁（buildLineSelectionHunk 的产物）：
 * 选中行迁到另一侧，未选行留在源侧。都不匹配 → ok:false（镜像 apply
 * 原子失败，暂存区不损）。
 */
function handleStageHunk(git: DevGit, params: Record<string, unknown>): unknown {
  const path = String(params.path ?? "");
  const hunk = String(params.hunk ?? "");
  const reverse = params.reverse === true;
  if (!path.startsWith(`${DEV_ROOT}/`)) return { ok: false, error: "path outside repository" };
  if (!hunk.startsWith("@@")) return { ok: false, error: "hunk 须以 @@ 头行开头" };
  const file = git.files.find((one) => one.path === path);
  if (!file) return { ok: false, error: `pathspec 未命中任何变更：${path}` };
  if (file.status === "untracked") return { ok: false, error: "未跟踪文件无 diff（走文件级暂存）" };
  const from = reverse ? "staged" : "worktree";
  const to = reverse ? "worktree" : "staged";
  const sourceDiff = git.diffs.get(`${from}:${path}`);
  if (!sourceDiff) return { ok: false, error: reverse ? "该文件没有已暂存的差异" : "该文件没有工作树差异" };
  const hunks = extractRawHunks(sourceDiff);
  // 尾换行宽容：页面透传的 raw hunk 带 \n，手造参数可能不带
  const wanted = hunk.replace(/\n+$/, "");
  const index = hunks.findIndex((one) => one.replace(/\n+$/, "") === wanted);
  const header = diffHeader(sourceDiff);
  let movedHunk: string;
  let remaining: string[];
  if (index !== -1) {
    movedHunk = hunks[index]!;
    remaining = hunks.filter((_, i) => i !== index);
  } else {
    // 行级选择补丁：对齐到某个 raw hunk，选中行迁移、未选行留源侧
    const match = matchLineSelection(hunks, hunk);
    if (!match) return { ok: false, error: "hunk 与当前 diff 不匹配（apply 失败，暂存区未变）" };
    movedHunk = hunk.endsWith("\n") ? hunk : hunk + "\n";
    remaining = hunks.filter((_, i) => i !== match.hunkIndex);
    if (match.remainder !== null) remaining.splice(match.hunkIndex, 0, match.remainder);
  }
  if (remaining.length > 0) git.diffs.set(`${from}:${path}`, header + remaining.join(""));
  else git.diffs.delete(`${from}:${path}`);
  const targetDiff = git.diffs.get(`${to}:${path}`);
  git.diffs.set(`${to}:${path}`, (targetDiff ?? header) + movedHunk);
  // XY 位按两侧是否还有 hunk 翻转（added 的 index 保持 A，deleted 保持 D）
  const worktreeDirty = git.diffs.has(`worktree:${path}`);
  const stagedDirty = git.diffs.has(`staged:${path}`);
  file.staged = stagedDirty;
  file.index = stagedDirty ? (file.status === "added" ? "A" : file.status === "deleted" ? "D" : "M") : " ";
  file.worktree = worktreeDirty ? (file.status === "deleted" ? "D" : "M") : " ";
  return { ok: true };
}

/**
 * 行级选择补丁的对齐（夹具版 apply）：补丁 body 逐行对齐 raw hunk body——
 * context 必须命中 context（或未选 - 转成的 context），+/- 命中即选中，
 * 未命中的 + 视为删除、未命中的 - 视为转 context。对齐成功返回选中集
 * 与源侧剩余 hunk（未选 +/- 保留、选中行移除、context 保留；无剩余 +/-
 * → null 即整 hunk 离开源侧）；对不上 → null（原子失败）。
 */
function matchLineSelection(
  hunks: readonly string[],
  patch: string,
): { hunkIndex: number; remainder: string | null } | null {
  const patchSplit = splitHunk(patch);
  if (!patchSplit) return null;
  for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex += 1) {
    const rawSplit = splitHunk(hunks[hunkIndex]!);
    if (!rawSplit) continue;
    const selected = new Set<number>();
    let j = 0;
    let ok = true;
    for (const line of rawSplit.body) {
      const next = patchSplit.body[j];
      if (line.kind === "context") {
        const normalized = line.raw.startsWith(" ") ? line.raw : ` ${line.raw}`;
        if (next?.raw !== normalized) {
          ok = false;
          break;
        }
        j += 1;
      } else if (line.kind === "add") {
        if (next?.raw === line.raw) {
          selected.add(line.index);
          j += 1;
        }
      } else if (line.kind === "del") {
        if (next?.raw === line.raw) {
          selected.add(line.index);
          j += 1;
        } else if (next?.raw === ` ${line.raw.slice(1)}`) {
          j += 1;
        }
      } else if (next?.raw === line.raw) {
        // note 行：命中则消费（buildLineSelectionHunk 只保留归属未失真的 note）
        j += 1;
      }
    }
    if (!ok || j !== patchSplit.body.length || selected.size === 0) continue;
    return { hunkIndex, remainder: buildRemainderHunk(rawSplit.header, rawSplit.body, selected) };
  }
  return null;
}

/** 源侧剩余 hunk：选中行移除（已进另一侧）、未选 +/- 原样保留、context 保留；
 * 无剩余 +/- → null（纯 context 不构成 diff）。行数重算，起点沿用原头
 * （夹具不重算行号，与既有整 hunk 迁移同纪律） */
function buildRemainderHunk(
  header: string,
  body: readonly { index: number; kind: string; raw: string }[],
  selected: ReadonlySet<number>,
): string | null {
  const kept = body.filter((line) => line.kind === "context" || ((line.kind === "add" || line.kind === "del") && !selected.has(line.index)));
  if (!kept.some((line) => line.kind === "add" || line.kind === "del")) return null;
  const oldCount = kept.filter((line) => line.kind === "context" || line.kind === "del").length;
  const newCount = kept.filter((line) => line.kind === "context" || line.kind === "add").length;
  const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(header);
  if (!match) return null;
  const out = `@@ -${match[1]},${oldCount} +${match[2]},${newCount} @@${match[3]}`;
  return [out, ...kept.map((line) => (line.kind === "context" && !line.raw.startsWith(" ") ? ` ${line.raw}` : line.raw))].join("\n") + "\n";
}

/** 新提交落账（gitCommit / gitCommitPaths 共用）：确定性 hash、父接旧 head、
 * HEAD 装饰前移（旧 head 只留分支/标签装饰）；返回新 hash */
function recordCommit(git: DevGit, message: string, rels: string[]): string {
  git.commitSeq += 1;
  const hash = git.commitSeq.toString(16).padStart(40, "0");
  const head = git.commits[0];
  if (head) head.refs = head.refs.split(", ").filter((one) => !one.startsWith("HEAD")).join(", ");
  git.commits.unshift({
    hash,
    author: "开发演示",
    date: new Date().toISOString(),
    subject: message.split("\n")[0]!,
    parents: head ? [head.hash] : [],
    refs: `HEAD -> ${git.branch}`,
    paths: rels,
  });
  return hash;
}

/**
 * gitRebase 的夹具模拟（与宿主契约同形，失败即镜像宿主 abort：不落任何账）：
 * base 支持 hash（含短 hash）与 HEAD~N；todo 按执行序（最旧在前），每行
 * "pick|squash|fixup|drop <hash> [subj]"。校验：行格式 / 提交在 HEAD 第一
 * 父链的 (base, HEAD] 范围内 / 无重复 / 首个保留提交必须 pick。应用：drop
 * 丢弃、squash/fixup 并入前一保留提交（squash 合并 subject、fixup 弃消息，
 * paths 并集）、pick 重放为新 hash（确定性递增，父链接 base）；HEAD 装饰
 * 前移到新头，其余装饰随重写提交迁移（夹具简化）。不碰工作树/暂存区。
 */
function handleRebase(git: DevGit, params: Record<string, unknown>): unknown {
  const base = String(params.base ?? "");
  const todo = Array.isArray(params.todo)
    ? (params.todo as unknown[]).filter((one): one is string => typeof one === "string")
    : [];
  if (!base) return { ok: false, error: "base 不能为空" };
  if (todo.length === 0) return { ok: false, error: "todo 不能为空" };
  const lineRe = /^(pick|squash|fixup|drop) ([0-9a-f]{7,40})(?: .*)?$/;
  const parsed = todo.map((one) => lineRe.exec(one));
  if (parsed.some((one) => !one)) return { ok: false, error: "todo 行格式非法" };
  const head = git.commits[0];
  if (!head) return { ok: false, error: "没有提交历史" };
  // base 解析：HEAD~N 沿第一父链回溯；否则按 hash（含短 hash 前缀）查
  let baseCommit: DevCommit | undefined;
  const relative = /^HEAD~(\d+)$/.exec(base);
  if (relative) {
    let current: DevCommit | undefined = head;
    for (let step = 0; step < Number(relative[1]); step += 1) {
      const parent: string | undefined = current?.parents[0];
      current = parent ? git.commits.find((one) => one.hash === parent) : undefined;
    }
    baseCommit = current;
  } else {
    baseCommit = git.commits.find((one) => one.hash === base || one.hash.startsWith(base));
  }
  if (!baseCommit) return { ok: false, error: `base 未找到：${base}` };
  // (base, HEAD] 的第一父链范围：todo 里的提交必须全在其中
  const chain: DevCommit[] = [];
  let cursor: DevCommit | undefined = head;
  while (cursor && cursor.hash !== baseCommit.hash) {
    chain.push(cursor);
    const parent: string | undefined = cursor.parents[0];
    cursor = parent ? git.commits.find((one) => one.hash === parent) : undefined;
  }
  if (!cursor) return { ok: false, error: "base 不在 HEAD 的第一父链上" };
  const hashes = parsed.map((one) => one![2]!);
  if (new Set(hashes).size !== hashes.length) return { ok: false, error: "todo 含重复提交" };
  const originals = hashes.map((hash) => chain.find((one) => one.hash === hash || one.hash.startsWith(hash)));
  if (originals.some((one) => !one)) return { ok: false, error: "todo 提交不在 rebase 范围内" };
  const firstKept = parsed.find((one) => one![1] !== "drop");
  if (!firstKept) return { ok: false, error: "不能丢弃全部提交" };
  if (firstKept![1] !== "pick") return { ok: false, error: "首个保留提交必须是 pick" };
  // 应用（执行序最旧在前）：新 hash 确定性递增，父链接 base；非 HEAD 装饰随迁
  const rebuilt: DevCommit[] = [];
  let parent = baseCommit.hash;
  for (let index = 0; index < parsed.length; index += 1) {
    const action = parsed[index]![1]!;
    const original = originals[index]!;
    if (action === "drop") continue;
    if (action === "squash" || action === "fixup") {
      const previous = rebuilt[rebuilt.length - 1]!;
      if (action === "squash") previous.subject = `${previous.subject} + ${original.subject}`;
      previous.paths = [...new Set([...previous.paths, ...original.paths])];
      continue;
    }
    git.commitSeq += 1;
    const hash = git.commitSeq.toString(16).padStart(40, "0");
    rebuilt.push({
      ...original,
      hash,
      parents: [parent],
      date: new Date().toISOString(),
      refs: original.refs.split(", ").filter((one) => one && !one.startsWith("HEAD")).join(", "),
    });
    parent = hash;
  }
  const newestFirst = rebuilt.reverse();
  const newHead = newestFirst[0]!;
  const headRefs = head.refs.split(", ").filter((one) => one.startsWith("HEAD"));
  newHead.refs = [...new Set([...headRefs, ...newHead.refs.split(", ").filter(Boolean)])].join(", ");
  // 只替换范围内的链上提交；其余（feature 分支 / base 及更旧）原样保留
  const rewritten = new Set(chain.map((one) => one.hash));
  git.commits = [...newestFirst, ...git.commits.filter((one) => !rewritten.has(one.hash))];
  return { ok: true };
}

/** git 十三件套的内存实现（与宿主 GitService 的结果形状一致）：读五件套 +
 * 写五件套（stage/stageHunk/unstage/commit/commitPaths）+ 打磨三件套
 * （amend 重写 HEAD / replace 跨文件替换 / rebase 重写历史） */
function handleGit(fs: Map<string, DevNode>, git: DevGit, method: FsMethod, params: Record<string, unknown>): unknown {
  switch (method) {
    case "gitStage":
      return handleStage(git, true, params);
    case "gitStageHunk":
      return handleStageHunk(git, params);
    case "gitUnstage":
      return handleStage(git, false, params);
    case "gitCommit": {
      const message = String(params.message ?? "").trim();
      if (!message) return { ok: false, error: "提交信息不能为空" };
      const staged = git.files.filter((one) => one.staged);
      if (staged.length === 0) return { ok: false, error: "没有已暂存的改动" };
      const hash = recordCommit(git, message, staged.map((one) => one.path.slice(DEV_ROOT.length + 1)));
      for (const file of staged) {
        git.diffs.delete(`staged:${file.path}`);
        const node = fs.get(file.path);
        if (node?.kind === "file") node.mtime = Math.max(Date.now(), node.mtime + 1);
        if (file.worktree === " ") {
          // 改动全部进提交：从变更列表移除
          git.files.splice(git.files.indexOf(file), 1);
        } else {
          // 双侧改动：只清暂存侧，工作树改动保留
          file.index = " ";
          file.staged = false;
        }
      }
      return { ok: true, hash };
    }
    case "gitCommitPaths": {
      // 部分提交（git commit -m message -- paths）：仅提交指定路径的工作树
      // 内容，其余已暂存改动保留（严格隔离，按组提交用）
      const message = String(params.message ?? "").trim();
      if (!message) return { ok: false, error: "提交信息不能为空" };
      const paths = [
        ...new Set(
          Array.isArray(params.paths)
            ? (params.paths as unknown[]).filter((one): one is string => typeof one === "string")
            : [],
        ),
      ];
      if (paths.length === 0) return { ok: false, error: "paths 不能为空" };
      if (paths.some((one) => !one.startsWith(`${DEV_ROOT}/`))) return { ok: false, error: "path outside repository" };
      const files = paths.map((one) => git.files.find((file) => file.path === one));
      const missing = paths.find((_, index) => !files[index]);
      if (missing) return { ok: false, error: `pathspec 未命中任何变更：${missing}` };
      const hash = recordCommit(git, message, paths.map((one) => one.slice(DEV_ROOT.length + 1)));
      for (const file of files) {
        if (!file) continue;
        // 取工作树内容进提交：两侧 diff 一并清除，文件离开变更列表；
        // 不在 paths 里的文件（含已暂存的）一律不碰
        git.diffs.delete(`staged:${file.path}`);
        git.diffs.delete(`worktree:${file.path}`);
        const node = fs.get(file.path);
        if (node?.kind === "file") node.mtime = Math.max(Date.now(), node.mtime + 1);
        git.files.splice(git.files.indexOf(file), 1);
      }
      return { ok: true, hash };
    }
    case "gitAmend": {
      // 重写 HEAD（git commit --amend）：含已暂存；noEdit 保留原消息。
      // 夹具里 HEAD 恒为 commits[0]（newest-first）；新 hash 确定性递增，
      // 父/分支装饰保留，已暂存改动并入后清暂存（同 gitCommit 纪律）
      const head = git.commits[0];
      if (!head) return { ok: false, error: "没有可修改的提交" };
      const noEdit = params.noEdit === true;
      const message = String(params.message ?? "").trim();
      if (!noEdit && !message) return { ok: false, error: "提交信息不能为空" };
      const staged = git.files.filter((one) => one.staged);
      git.commitSeq += 1;
      const hash = git.commitSeq.toString(16).padStart(40, "0");
      head.hash = hash;
      if (!noEdit) head.subject = message.split("\n")[0]!;
      head.date = new Date().toISOString();
      head.paths = [...new Set([...head.paths, ...staged.map((one) => one.path.slice(DEV_ROOT.length + 1))])];
      for (const file of staged) {
        git.diffs.delete(`staged:${file.path}`);
        const node = fs.get(file.path);
        if (node?.kind === "file") node.mtime = Math.max(Date.now(), node.mtime + 1);
        if (file.worktree === " ") {
          git.files.splice(git.files.indexOf(file), 1);
        } else {
          file.index = " ";
          file.staged = false;
        }
      }
      return { ok: true, hash };
    }
    case "gitReplace": {
      // 跨文件读→替换→原子写（与宿主契约同形）：复用 searchRegExp 两侧
      // 同一语义；跳过二进制/非 UTF-8/超大；replacement 空串 = 删除匹配；
      // 零长匹配不计数（病态正则防死循环）；写盘文件标记工作树已修改
      const query = String(params.query ?? "");
      if (!query.trim()) return { ok: false, error: "搜索关键词不能为空" };
      const pattern = searchRegExp(query, params.regex === true, params.caseInsensitive === true);
      if (!pattern) return { ok: false, error: "非法正则表达式" };
      const replacement = String(params.replacement ?? "");
      const paths = Array.isArray(params.paths)
        ? (params.paths as unknown[]).filter((one): one is string => typeof one === "string")
        : [];
      if (paths.some((one) => !one.startsWith(`${DEV_ROOT}/`))) return { ok: false, error: "path outside repository" };
      let filesChanged = 0;
      let occurrences = 0;
      for (const path of [...fs.keys()].sort()) {
        if (paths.length > 0 && !paths.includes(path)) continue;
        const node = fs.get(path)!;
        if (node.kind !== "file" || node.text === null || node.nonUtf8 || node.tooLarge) continue;
        let hits = 0;
        for (const found of node.text.matchAll(pattern)) {
          if (found[0].length > 0) hits += 1;
        }
        if (hits === 0) continue;
        node.text = node.text.replace(pattern, replacement);
        node.size = new TextEncoder().encode(node.text).length + (node.bom ? 3 : 0);
        node.mtime = Math.max(Date.now(), node.mtime + 1);
        if (!git.files.some((one) => one.path === path)) {
          git.files.push({ path, status: "modified", index: " ", worktree: "M", staged: false });
        }
        filesChanged += 1;
        occurrences += hits;
      }
      return { ok: true, filesChanged, occurrences };
    }
    case "gitRebase":
      return handleRebase(git, params);
    case "gitStatus":
      return { ok: true, isRepo: true, branch: git.branch, repoTop: DEV_ROOT, files: git.files };
    case "gitDiff": {
      const path = String(params.path ?? "");
      if (!path.startsWith(`${DEV_ROOT}/`)) return { ok: false, error: "path outside repository" };
      const staged = params.staged === true;
      return { ok: true, diff: git.diffs.get(`${staged ? "staged" : "worktree"}:${path}`) ?? "" };
    }
    case "gitLog": {
      const path = String(params.path ?? "");
      const limit = Math.max(1, Math.min(500, Number(params.limit ?? 100)));
      const rel = path.startsWith(`${DEV_ROOT}/`) ? path.slice(DEV_ROOT.length + 1) : "";
      const commits = (rel ? git.commits.filter((commit) => commit.paths.includes(rel)) : git.commits)
        .slice(0, limit)
        .map(({ hash, author, date, subject, parents, refs }) => ({ hash, author, date, subject, parents, refs }));
      return { ok: true, commits };
    }
    case "gitBlame": {
      const path = String(params.path ?? "");
      if (!path.startsWith(`${DEV_ROOT}/`)) return { ok: false, error: "path outside repository" };
      const rel = path.slice(DEV_ROOT.length + 1);
      // 未跟踪 / 无提交碰过 / 非文本 → 空 lines（与宿主契约同形）
      if (git.files.some((file) => file.path === path && file.status === "untracked")) return { ok: true, lines: [] };
      const touching = git.commits.filter((commit) => commit.paths.includes(rel));
      const node = fs.get(path);
      const text = node?.kind === "file" ? node.text : null;
      if (touching.length === 0 || text === null || text === undefined) return { ok: true, lines: [] };
      const count = text.replace(/\n$/, "").split("\n").length;
      const lines = [];
      for (let line = 1; line <= count; line += 1) {
        // 确定性分配：逐行轮流归给碰过该文件的提交（演示用，非真实 blame）
        const commit = touching[(line - 1) % touching.length]!;
        lines.push({ line, hash: commit.hash, author: commit.author, date: commit.date, summary: commit.subject });
      }
      return { ok: true, lines };
    }
    case "gitShow": {
      const path = String(params.path ?? "");
      const hash = String(params.hash ?? "");
      const commit = git.commits.find((one) => one.hash === hash);
      if (!commit) return { ok: false, error: "invalid commit hash" };
      // path 空 = 全提交 diff（仓库级历史点提交）：拼接碰过的每个文件
      if (!path) return { ok: true, diff: commit.paths.map((rel) => showDiff(commit, rel)).join("") };
      if (!path.startsWith(`${DEV_ROOT}/`)) return { ok: false, error: "path outside repository" };
      const rel = path.slice(DEV_ROOT.length + 1);
      if (!commit.paths.includes(rel)) return { ok: true, diff: "" };
      return { ok: true, diff: showDiff(commit, rel) };
    }
    default:
      return { ok: false, error: `未知方法：${method}` };
  }
}

// --- 内存 changelists 夹具（应用层分组元数据，与宿主 ChangelistStore 契约同形） ---------

export interface DevChangelists {
  changelists: { id: string; name: string }[];
  /** absPath → clId（未归类无键；删除分组时其归类键一并清除） */
  assignments: Map<string, string>;
  /** 新建分组的确定性 id 序号（真宿主用 UUID 截段，夹具递增可预测） */
  seq: number;
}

export function buildChangelists(): DevChangelists {
  return { changelists: [{ id: "default", name: "Changes" }], assignments: new Map(), seq: 0 };
}

/** changelists 五件套的内存实现（错误文案与宿主 ChangelistStore 一致） */
function handleChangelists(cls: DevChangelists, method: FsMethod, params: Record<string, unknown>): unknown {
  switch (method) {
    case "changelists":
      return { ok: true, changelists: cls.changelists, assignments: Object.fromEntries(cls.assignments) };
    case "changelistCreate": {
      const name = String(params.name ?? "").trim();
      if (!name) return { ok: false, error: "empty changelist name" };
      cls.seq += 1;
      const id = `cl-${cls.seq}`;
      cls.changelists.push({ id, name });
      return { ok: true, id };
    }
    case "changelistRename": {
      const name = String(params.name ?? "").trim();
      if (!name) return { ok: false, error: "empty changelist name" };
      const cl = cls.changelists.find((one) => one.id === String(params.id ?? ""));
      if (!cl) return { ok: false, error: "changelist not found" };
      cl.name = name;
      return { ok: true };
    }
    case "changelistDelete": {
      const id = String(params.id ?? "");
      if (id === "default") return { ok: false, error: "cannot remove default changelist" };
      const index = cls.changelists.findIndex((one) => one.id === id);
      if (index === -1) return { ok: false, error: "changelist not found" };
      cls.changelists.splice(index, 1);
      // 该分组的文件归 default（即取消归类）
      for (const [path, clId] of [...cls.assignments]) {
        if (clId === id) cls.assignments.delete(path);
      }
      return { ok: true };
    }
    case "changelistAssign": {
      const path = String(params.path ?? "");
      if (!path) return { ok: false, error: "empty path" };
      if (!path.startsWith(`${DEV_ROOT}/`)) return { ok: false, error: "path outside root or invalid" };
      const changelistId = String(params.changelistId ?? "");
      if (!cls.changelists.some((one) => one.id === changelistId)) return { ok: false, error: "changelist not found" };
      if (changelistId === "default") cls.assignments.delete(path);
      else cls.assignments.set(path, changelistId);
      return { ok: true };
    }
    default:
      return { ok: false, error: `未知方法：${method}` };
  }
}

/**
 * search 的夹具模拟（与宿主 GitService.search 契约同形）：对内存文本
 * 文件逐行匹配（fixed-string / 扩展正则 + 忽略大小写，复用 search.ts 的
 * searchRegExp 两侧同一语义）；跳过二进制 / 非 UTF-8 / 超大（镜像 -I）；
 * 空查询 / 无匹配 = 空 matches（非错误）；非法正则 → ok:false；
 * 超 limit → truncated:true。路径排序 + 行号升序（git grep 输出序）。
 */
function handleSearch(fs: Map<string, DevNode>, params: Record<string, unknown>): unknown {
  const query = String(params.query ?? "");
  if (!query.trim()) return { ok: true, matches: [], truncated: false };
  const pattern = searchRegExp(query, params.regex === true, params.caseInsensitive === true);
  if (!pattern) return { ok: false, error: "非法正则表达式" };
  const limit = Math.max(1, Math.min(2000, Number(params.limit ?? 200)));
  const all: { path: string; line: number; text: string }[] = [];
  for (const path of [...fs.keys()].sort()) {
    const node = fs.get(path)!;
    if (node.kind !== "file" || node.text === null || node.nonUtf8) continue;
    const lines = node.text.split("\n");
    // 末尾换行产生的空尾巴不是文件行（不报幻影行）
    if (lines[lines.length - 1] === "") lines.pop();
    for (let index = 0; index < lines.length; index += 1) {
      // String.search 忽略 /g 的 lastIndex，逐行判定安全
      if (lines[index]!.search(pattern) !== -1) all.push({ path, line: index + 1, text: lines[index]! });
    }
  }
  return { ok: true, matches: all.slice(0, limit), truncated: all.length > limit };
}

/** 超大日志的现生成内容（readRange 按字节窗口切） */
function bigLogContent(): string {
  const lines: string[] = [];
  for (let i = 0; i < 40_000; i += 1) {
    lines.push(`2026-01-01T00:00:00Z INFO  line ${i} — 这是一行演示日志，用来撑起超大文件的截断预览。`);
  }
  return lines.join("\n");
}

export function buildFs(): Map<string, DevNode> {
  const fs = new Map<string, DevNode>();
  const dir = (path: string) => fs.set(path, { kind: "dir" });
  const file = (path: string, node: Omit<DevFile, "kind" | "mtime">) =>
    fs.set(path, { kind: "file", mtime: BASE_MTIME, ...node });
  dir(DEV_ROOT);
  file(`${DEV_ROOT}/README.md`, { text: README });
  file(`${DEV_ROOT}/package.json`, { text: PACKAGE_JSON });
  file(`${DEV_ROOT}/.gitignore`, { text: GITIGNORE });
  dir(`${DEV_ROOT}/src`);
  file(`${DEV_ROOT}/src/main.ts`, { text: MAIN_TS });
  file(`${DEV_ROOT}/src/util.js`, { text: UTIL_JS });
  file(`${DEV_ROOT}/src/style.css`, { text: STYLE_CSS });
  dir(`${DEV_ROOT}/assets`);
  file(`${DEV_ROOT}/assets/pixel.png`, { text: null, dataUrl: TINY_PNG, mime: "image/png" });
  dir(`${DEV_ROOT}/data`);
  file(`${DEV_ROOT}/data/blob.bin`, { text: null, size: 4096 });
  file(`${DEV_ROOT}/data/legacy-gbk.txt`, { text: "ÖÐÎÄ", nonUtf8: true, size: 4 });
  file(`${DEV_ROOT}/bom.txt`, { text: "bom content\n", bom: true });
  file(`${DEV_ROOT}/big.log`, { text: null, tooLarge: true, size: 5 * 1024 * 1024 });
  file(`${DEV_ROOT}/NOTES.md`, { text: NOTES_MD });
  file(`${DEV_ROOT}/src/merge.ts`, { text: MERGE_TS });
  return fs;
}

function baseName(path: string): string {
  const parts = path.split("/");
  return parts[parts.length - 1] ?? path;
}

function parentOf(path: string): string {
  const index = path.lastIndexOf("/");
  return index <= 0 ? "/" : path.slice(0, index);
}

function entriesOf(fs: Map<string, DevNode>, path: string): FsEntry[] {
  const out: FsEntry[] = [];
  for (const [nodePath, node] of fs) {
    if (parentOf(nodePath) !== path || nodePath === path) continue;
    const name = baseName(nodePath);
    const size = node.kind === "dir" ? 0 : (node.size ?? new TextEncoder().encode(node.text ?? "").length);
    out.push({ name, path: nodePath, kind: node.kind, size, mtime: node.kind === "dir" ? BASE_MTIME : node.mtime, hidden: name.startsWith(".") });
  }
  out.sort((a, b) => (a.kind === b.kind ? (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : a.kind === "dir" ? -1 : 1));
  return out;
}

/** 处理一次 request，返回结果对象（与宿主契约同形）。导出供 bun test
 * 直接驱动内存夹具（buildFs / buildGit / buildChangelists 同此）。
 * cls 缺省新建一份（无跨调用持久化）；需要跨调用持久化的调用方
 * （connectDevBridge / 测试）传入共享实例 */
export function handle(
  fs: Map<string, DevNode>,
  git: DevGit,
  method: FsMethod,
  params: Record<string, unknown>,
  cls: DevChangelists = buildChangelists(),
): unknown {
  if (
    method === "changelists" ||
    method === "changelistCreate" ||
    method === "changelistRename" ||
    method === "changelistDelete" ||
    method === "changelistAssign"
  )
    return handleChangelists(cls, method, params);
  if (
    method === "gitStatus" ||
    method === "gitDiff" ||
    method === "gitLog" ||
    method === "gitBlame" ||
    method === "gitShow" ||
    method === "gitStage" ||
    method === "gitStageHunk" ||
    method === "gitUnstage" ||
    method === "gitCommit" ||
    method === "gitCommitPaths" ||
    method === "gitAmend" ||
    method === "gitReplace" ||
    method === "gitRebase"
  )
    return handleGit(fs, git, method, params);
  if (method === "search") return handleSearch(fs, params);
  const path = String(params.path ?? "");
  const node = fs.get(path);
  if (!node) return { ok: false, error: `路径不存在：${path}` };
  switch (method) {
    case "readDir": {
      if (node.kind !== "dir") return { ok: false, error: `不是目录：${path}` };
      return { ok: true, entries: entriesOf(fs, path) };
    }
    case "probe": {
      if (node.kind === "dir") return { ok: false, error: `不是文件：${path}` };
      const size = node.size ?? new TextEncoder().encode(node.text ?? "").length;
      return { ok: true, size, binary: node.text === null && !node.dataUrl, tooLarge: node.tooLarge === true };
    }
    case "readText": {
      if (node.kind === "dir") return { ok: false, error: `不是文件：${path}` };
      if (node.tooLarge) return { ok: true, tooLarge: true, size: node.size ?? 0 };
      if (node.text === null || node.nonUtf8) return { ok: true, binary: true, size: node.size ?? 0 };
      return {
        ok: true,
        text: node.text,
        encoding: "utf-8",
        size: new TextEncoder().encode(node.text).length + (node.bom ? 3 : 0),
        mtime: node.mtime,
      };
    }
    case "writeText": {
      if (node.kind === "dir") return { ok: false, error: "不是文件：" + path };
      // 只接受可编辑文本（binary / 超大文件页面本就不给编辑入口）
      if (node.text === null || node.tooLarge) return { ok: false, error: "cannot open for write" };
      const force = params.force === true;
      const baseMtime = Number(params.baseMtime ?? 0);
      if (!force && node.mtime !== baseMtime) return { ok: false, error: "conflict", mtime: node.mtime };
      node.text = String(params.text ?? "");
      node.size = new TextEncoder().encode(node.text).length + (node.bom ? 3 : 0);
      // 单调递增：同毫秒连写也能被冲突门 / 自刷对账分辨
      node.mtime = Math.max(Date.now(), node.mtime + 1);
      // 编辑过的文件在内存 git 里标记为工作树已修改（驱动徽标/变更列表演示）
      if (!git.files.some((one) => one.path === path)) {
        git.files.push({ path, status: "modified", index: " ", worktree: "M", staged: false });
      }
      return { ok: true, mtime: node.mtime, size: node.size };
    }
    case "readImage": {
      if (node.kind === "dir" || !node.dataUrl) return { ok: false, error: `不是图片：${path}` };
      return { ok: true, dataUrl: node.dataUrl, mime: node.mime ?? "image/png", size: node.size ?? 68 };
    }
    case "readRange": {
      if (node.kind === "dir") return { ok: false, error: `不是文件：${path}` };
      const content = node.tooLarge ? bigLogContent() : (node.text ?? "");
      const bytes = new TextEncoder().encode(content);
      const offset = Math.max(0, Number(params.offset ?? 0));
      const length = Math.max(0, Number(params.length ?? 0));
      const slice = bytes.slice(offset, offset + length);
      let binary = "";
      for (const byte of slice) binary += String.fromCharCode(byte);
      return { ok: true, data: btoa(binary), total: node.tooLarge ? (node.size ?? bytes.length) : bytes.length };
    }
    default:
      return { ok: false, error: `未知方法：${method}` };
  }
}

/** 连上开发夹具（内存文件系统）。异步应答（setTimeout）模拟宿主的线程往返。 */
export function connectDevBridge(): Promise<CodespaceBridge> {
  const params = new URLSearchParams(window.location.search);
  const fake = new FakeCodespaceBridge(DEV_ROOT, params.get("dark") === "1");
  const fs = buildFs();
  const git = buildGit();
  const cls = buildChangelists();
  fake.request = (id, method, paramsJson) => {
    FakeCodespaceBridge.prototype.request.call(fake, id, method, paramsJson);
    const parsed = JSON.parse(paramsJson) as Record<string, unknown>;
    setTimeout(() => {
      const result = handle(fs, git, method, parsed, cls);
      fake.emitResponse(id, result);
      // 真宿主的 QFileSystemWatcher 会对自己的写入也发 fsChanged——这里同形
      // 模拟，验证页面的自刷对账（用保存返回的 mtime 忽略自己的变更）
      if (method === "writeText" && (result as { ok?: boolean }).ok === true) {
        setTimeout(() => fake.emitFsChanged([String(parsed.path ?? "")]), 10);
      }
      // gitReplace 写盘同样触发 fsChanged（根目录事件即可驱动状态/重搜防抖）
      if (method === "gitReplace" && (result as { ok?: boolean }).ok === true) {
        setTimeout(() => fake.emitFsChanged([DEV_ROOT]), 10);
      }
    }, 30);
  };
  return Promise.resolve(fake);
}
