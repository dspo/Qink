/**
 * pi 的项目信任存储（沿用 pi 约定）：<agentDir>/trust.json 形如
 *   { "/abs/project": true, "/abs/project/sub": false }
 * 裁决按 cwd 向上取**最近祖先**的记录（子目录可覆盖父目录）；没有记录 = 未裁决。
 * 项目级资源（`.pi/mcp.json`、项目 `.agents/skills` 等）只在 trusted 时装载——克隆来的
 * 仓库不能靠一份 mcp.json 就让 sidecar 起子进程。与 pi-coding-agent 的
 * ProjectTrustStore 同一文件同一语义，pi 里信任过的项目这里直接认。
 *
 * 坏文件不抛：按「全部未裁决」处理并把原因带回（调用方决定是否汇报）。
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export type TrustDecision = "trusted" | "untrusted" | "undecided";

export interface TrustStore {
  /** 规范化绝对路径 → 裁决（true/false）。 */
  readonly decisions: ReadonlyMap<string, boolean>;
  /** 文件存在但读不懂时的原因；正常为 undefined。 */
  readonly error: string | undefined;
}

/** 规范化：存在则取 realpath（解符号链接，worktree/软链布局下与 pi 写入的键一致），否则 resolve。 */
function canonical(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

/** 读 <agentDir>/trust.json；缺文件 = 空存储。 */
export function readTrustStore(agentDir: string): TrustStore {
  const path = join(agentDir, "trust.json");
  if (!existsSync(path)) return { decisions: new Map(), error: undefined };
  const decisions = new Map<string, boolean>();
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { decisions, error: `${path}: 顶层不是 JSON 对象` };
    }
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      // null = 显式清除该路径的裁决（pi 的 setMany(decision: null) 语义），等同无记录
      if (value === true || value === false) decisions.set(canonical(key), value);
    }
    return { decisions, error: undefined };
  } catch (error) {
    return { decisions, error: `${path}: 不是合法 JSON（${error instanceof Error ? error.message : String(error)}）` };
  }
}

/**
 * cwd 的项目信任裁决：从 cwd 起逐级向上，第一条命中的记录为准（最近祖先）。
 * 路径比较大小写不敏感仅当文件系统给出相同规范形式（macOS 大小写不敏感卷 realpath
 * 已统一），不另做大小写折叠。
 */
export function projectTrust(agentDir: string, cwd: string, store: TrustStore = readTrustStore(agentDir)): TrustDecision {
  let current = canonical(cwd);
  for (;;) {
    const decision = store.decisions.get(current);
    if (decision !== undefined) return decision ? "trusted" : "untrusted";
    const parent = dirname(current);
    if (parent === current) return "undecided";
    // cwd 自身可能不存在（resolve 形态），但祖先存在且可能是符号链接：每一级都规范化
    current = canonical(parent);
  }
}
