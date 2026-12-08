// 版本号推导（issues-1208 issue_4）：git tag 是版本单一事实源。
// 本文件只放纯函数（单测矩阵覆盖）；git 事实采集与临时 worktree 见 source.ts。
//
// 语义（User 定稿，不得漂移）：
//   tag 模式：版本 = tag 本身（如 v0.1.1），不带 hash 不带 dirty——临时 worktree
//   干净检出，构建源就是 tag 指向的 commit。
//   工作区模式：版本 = 最近可达版本 tag + "-" + 7 位短 commit，恒带短 hash
//   （即使 HEAD 恰在 tag 上，如 v0.1.2-f6c819b）；有未提交改动追加 -dirty
//   （诚实标记不静默）；无任何版本 tag 回落 v0.0.0-<hash>（dirty 同构追加）。
//   「最近」= git describe 语义的最近可达祖先 tag，限 --match 'v*'
//   （排除 archive/thinking-subtree 等非版本 tag）。

export type VersionInput =
  | { kind: "tag"; tag: string }
  | { kind: "workspace"; nearestTag: string | null; shortCommit: string; dirty: boolean };

export function deriveVersion(input: VersionInput): string {
  if (input.kind === "tag") return input.tag;
  const base = `${input.nearestTag ?? "v0.0.0"}-${input.shortCommit}`;
  return input.dirty ? `${base}-dirty` : base;
}

// `git describe --tags --long --match 'v*' --abbrev=7` 输出 → 最近版本 tag。
// --long 保证 HEAD 恰在 tag 上时仍带 -<n>-g<hash> 后缀（n=0）；tag 名自身可含
// '-'（如 v0.2.0-rc1），贪婪匹配以最后一段 -<数字>-g<十六进制> 为界。
// 空串 / 不合法输出（describe 失败路径）→ null。
export function nearestTagFromDescribe(describeOutput: string): string | null {
  const m = /^(.+)-\d+-g[0-9a-f]+$/.exec(describeOutput.trim());
  return m ? m[1]! : null;
}

// 显示版本 → project()/plist 可用的数值核（v0.1.2-f6c819b-dirty → 0.1.2）：
// 剥 v 前缀与第一个 '-' 起的后缀，剩余必须是纯数字点分段，否则 null。
export function numericCore(version: string): string | null {
  const core = version.replace(/^v/, "").replace(/-.*$/, "");
  return /^\d+(?:\.\d+)*$/.test(core) ? core : null;
}
