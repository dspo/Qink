/**
 * 产出物引导（搬自  的 extensions/artifacts.ts，去掉硬拦截）：交付物
 * 要比会话活得久。
 *
 * 会话本体是落在应用状态目录里的持久资产，模型写进系统 temp 的东西却会随
 * 临时目录清理一起消失。所以我们**引导**模型把交付物放对地方，而不是禁止
 * 它写临时文件——临时草稿（中间产物、scratch）是正常工作流，硬拦 temp 根
 * 会误伤它们（ 原样拦，本线按 User 需要放开）：
 *
 * 1. 一节字节稳定的提示（`zu-artifacts`）告诉模型：用户会话后还要的东西
 *    （报告、图表、mockup）放工作区的 `.zu/artifacts/`（持久、git 忽略）；
 *    系统 temp 可以写草稿，只是内容会随清理消失、活不过会话。
 * 2. 一只挂在 pi 内置 `write` 工具上的 `tool_call` 处理器，**只做便利副作用、
 *    绝不拦截**：写入落在 `.zu/artifacts/` 下时惰性建出目录与两份自忽略文件
 *    （`.zu/.gitignore`、`.zu/artifacts/.gitignore`，都是 `*\n`），让整个树留在
 *    git 之外，而不碰项目自己的 `.gitignore`。其余一切写入（含系统 temp）
 *    原样通过。会话启动不建任何东西：只读 checkout 在真有写入落进那里之前
 *    保持原样。
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** 本应用在工作区里拥有的目录（相对会话 cwd）。 */
export const ARTIFACTS_DIRNAME = ".zu";
/** `.zu/` 里的交付物子树。 */
export const ARTIFACTS_SUBDIR = "artifacts";

/** `<cwd>/.zu/artifacts` —— 交付物应落的地方。 */
export function artifactsDir(cwd: string): string {
  return join(cwd, ARTIFACTS_DIRNAME, ARTIFACTS_SUBDIR);
}

/**
 * 船长的交付物规则，与每个提示节一样字节稳定。刻意是 module-level const：
 * 它随每次请求上行，任何修改（或插值）都会击穿 provider 的前缀缓存。
 *
 * 引导而非禁止：交付物去 `.zu/artifacts/`，临时草稿可写系统 temp（只是活不
 * 过会话）。不再写「禁止 /tmp」——那会与实际放行的行为矛盾。
 */
export const ARTIFACTS_RULE =
  "Anything the user should still have after this conversation — reports, charts, mockups — belongs under `.zu/artifacts/` in the workspace (it persists and is git-ignored). System temp directories are fine for scratch work, but their contents get cleaned up and won't outlive the session. Only the user removes or moves files out of `.zu/artifacts/`.";

/** 我们读 pi `write` 输入的形状：1.5.0 的 schema 是 `path`；`file_path` 作为
 * 别名一并容忍。 */
export interface WriteTargetInput {
  path?: unknown;
  file_path?: unknown;
}

/** 纯路径逻辑可能读的一切；测试可注入。 */
export interface WriteTargetContext {
  cwd: string;
  home: string;
}

/** 第一个字符串值字段；两个字段都没带时为 null。 */
function inputPath(input: WriteTargetInput): string | null {
  for (const value of [input.path, input.file_path]) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

/** 只展开前导 `~`；`~user` 形式保持字面。 */
function expandHome(raw: string, home: string): string {
  if (raw === "~") return home;
  if (raw.startsWith("~/")) return join(home, raw.slice(2));
  return raw;
}

/** `target === root || target.startsWith(root + sep)`，带边界安全写法。 */
function under(root: string, target: string): boolean {
  return target === root || target.startsWith(root + sep);
}

/**
 * 把 write 输入解析成绝对目标——`~` 展开、相对路径锚定会话 cwd——输入没带
 * 可用路径时为 null。纯路径逻辑；这里不做存在性检查。
 */
export function writeInputTarget(input: WriteTargetInput, context: WriteTargetContext): string | null {
  const raw = inputPath(input);
  if (!raw) return null;
  return resolve(context.cwd, expandHome(raw, context.home));
}

/**
 * 产出物树的首次使用初始化：建 `.zu/artifacts/`，并在缺失时把 `*\n` 写进
 * `.zu/.gitignore` 与 `.zu/artifacts/.gitignore`，让整个树留在 git 之外而不
 * 碰项目自己的 `.gitignore`。幂等；只从写入 `.zu/artifacts/` 的放行路径调用，
 * 绝不在会话启动时调用。
 */
export function ensureArtifactsDir(cwd: string): void {
  for (const dir of [join(cwd, ARTIFACTS_DIRNAME), artifactsDir(cwd)]) {
    const gitignore = join(dir, ".gitignore");
    if (existsSync(gitignore)) continue;
    mkdirSync(dir, { recursive: true });
    writeFileSync(gitignore, "*\n");
  }
}

/**
 * 引导扩展：`write` 工具上的一个 `tool_call` 处理器，**只做便利副作用、绝不
 * 拦截**。写入落在 `.zu/artifacts/` 下时惰性建树（唯一的副作用，幂等）；其余
 * 一切（含系统 temp 的新文件）原样通过。审批门是独立的处理器，互不影响。
 */
export function artifactsExtension(log?: (line: string) => void) {
  return (pi: ExtensionAPI): void => {
    pi.on("tool_call", async (event, ctx) => {
      if (event.toolName !== "write") return;
      const cwd = ctx.cwd;
      const context: WriteTargetContext = { cwd, home: homedir() };
      const target = writeInputTarget(event.input, context);
      if (target && under(artifactsDir(cwd), target)) {
        ensureArtifactsDir(cwd);
        log?.(`artifacts: ensured ${artifactsDir(cwd)}`);
      }
      // 永不返回 block：临时文件与任何其它写入都放行。
      return undefined;
    });
  };
}
