// 访问模式策略（M8-b）：Full Access（默认，无约束）| Sandbox（核心工具围栏）。
// 权限模型只有两态、无通用 ACL/审批（architecture.md §19.3）：
//   - Full Access：Write/Edit 与 Bash 均不约束（既有行为逐位不变）；
//   - Sandbox：Write/Edit 的落盘目标必须落在 writable roots 之内（fs fence），
//     Bash 子进程经 engine:process 的 OS confinement（macOS seatbelt / Linux landlock）
//     把写权限限制在同一批 roots；读取面不设围栏（ 同款：围栏守写，读保持广域）。
// 本文件是策略层（TS）：roots 解析与判定是业务策略；OS 机制在 engine:process。
// 配置（cli/main.cpp 注入 globalThis.__config）：
//   accessMode    "full-access"（缺省）| "sandbox"
//   writableRoots JSON 数组文本（["/a","/b"]）或逗号分隔（/a,/b）；Sandbox 下缺省 = 进程 cwd
// roots 一律经 engine:fs.absolute_path 归一（weakly_canonical：已有前缀解析 symlink + 折叠
// ".."），判定按组件边界比较（/root-evil 不会命中 /root）。
import * as fs from "engine:fs";

/** 访问模式（闭合词汇）：Full Access | Sandbox。 */
export type AccessMode = "full-access" | "sandbox";

/** 写围栏判定：ok=false 时 message 为模型可见的拒绝文案（含授权 roots）。 */
export interface WriteVerdict {
  ok: boolean;
  /** 归一后的目标路径（ok=true 时即落盘路径）。 */
  path: string;
  message?: string;
}

const cfg: Record<string, string | undefined> = globalThis.__config || {};

// 闭合词汇解析：未知值直接抛错（安全配置不静默降级为 Full Access）。
function parseAccessMode(raw: string | undefined): AccessMode {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "" || v === "full-access" || v === "fullaccess" || v === "full_access") {
    return "full-access";
  }
  if (v === "sandbox") return "sandbox";
  throw new Error(
    'invalid accessMode "' + raw + '" (expected "full-access" or "sandbox")',
  );
}

// roots 文本解析：JSON 数组文本（首字符 '['）或逗号分隔；逐项归一 + 去重。
function parseRoots(raw: string | undefined): string[] {
  const text = (raw ?? "").trim();
  if (text === "") return [];
  let parts: string[];
  if (text.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      throw new Error("invalid writableRoots JSON: " + e);
    }
    if (!Array.isArray(parsed)) throw new Error("invalid writableRoots: expected a JSON array");
    parts = parsed.filter((p): p is string => typeof p === "string");
  } else {
    parts = text.split(",");
  }
  const out: string[] = [];
  for (const part of parts) {
    const p = part.trim();
    if (p === "") continue;
    const canon = fs.absolute_path(p);
    if (!out.includes(canon)) out.push(canon);
  }
  return out;
}

const MODE: AccessMode = parseAccessMode(cfg.accessMode);
// Sandbox 未配置 roots → 缺省围栏在进程 cwd（工作区）；JSON 数组文本解析后为空同样回落
// cwd。Full Access 不解析 roots（无围栏，配置内容不参与行为，保持既有无约束语义）。
const ROOTS: string[] =
  MODE === "sandbox"
    ? (() => {
        const configured = parseRoots(cfg.writableRoots);
        return configured.length > 0 ? configured : [fs.absolute_path(".")];
      })()
    : [];

/** 当前访问模式（归一值）。 */
export function accessMode(): AccessMode {
  return MODE;
}

/** 是否 Sandbox 模式。 */
export function isSandbox(): boolean {
  return MODE === "sandbox";
}

/** writable roots（归一 + 去重后的副本；Full Access 为空表）。 */
export function writableRoots(): string[] {
  return ROOTS.slice();
}

// 组件边界包含：相等或 root + "/" 前缀（root === "/" 时一切绝对路径）。
function under(path: string, root: string): boolean {
  if (root === "/") return path.startsWith("/");
  return path === root || path.startsWith(root + "/");
}

/** 模型可见的拒绝文案（ 形状：先标记行，再列授权 roots）。 */
export function denialMessage(path: string): string {
  let out =
    "[sandbox: file access denied under sandbox mode]\nTarget: " + path +
    "\nAuthorized write roots (writes must stay inside these):";
  for (const root of ROOTS) out += "\n- " + root;
  out += "\n(Read-only tools are unrestricted; only writes are fenced.)";
  return out;
}

/**
 * 写围栏判定：目标归一（canonical）后必须落在某个 writable root 之内。
 * Full Access 恒放行。目标无法归一 → 拒绝（fail-closed）。
 */
export function checkWrite(path: string): WriteVerdict {
  let canon: string;
  try {
    canon = fs.absolute_path(path);
  } catch (e) {
    return {
      ok: false,
      path,
      message: "[sandbox: cannot resolve write target]\nTarget: " + path + "\n" + String(e),
    };
  }
  if (MODE !== "sandbox") return { ok: true, path: canon };
  for (const root of ROOTS) {
    if (under(canon, root)) return { ok: true, path: canon };
  }
  return { ok: false, path: canon, message: denialMessage(canon) };
}

/**
 * Bash 子进程的写围栏 roots：Sandbox 返回 roots 副本（engine:process 施加 OS
 * confinement），Full Access 返回 undefined（不约束）。
 */
export function execWritableRoots(): string[] | undefined {
  return MODE === "sandbox" ? ROOTS.slice() : undefined;
}
