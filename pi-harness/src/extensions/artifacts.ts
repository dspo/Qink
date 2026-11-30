/**
 * 产出物守卫（搬自  的 extensions/artifacts.ts）：交付物要比会话活得久。
 *
 * 会话本体是落在应用状态目录里的持久资产，模型写进系统 temp 的东西却会随
 * 临时目录清理一起消失。两件小事把「别写 /tmp」变成产品行为：
 *
 * 1. 一节字节稳定的提示（`zu-artifacts`）告诉模型交付物放在哪——工作区里的
 *    `.zu/artifacts/`；
 * 2. 一只挂在 pi 内置 `write` 工具上的 `tool_call` 守卫，拦下在系统 temp 根
 *    下**新建**文件的写入，并把工作区去处写进拒绝原因。编辑已存在的 temp
 *    文件放行（那是编辑，不是新交付物）；bash 重定向明确不在范围内——规则
 *    覆盖它，守卫不假装覆盖。
 *
 * 第一次放行 `.zu/artifacts/` 下的写入时，建出目录与两份自忽略文件
 * （`.zu/.gitignore`、`.zu/artifacts/.gitignore`，都是 `*\n`），让整个树留在
 * git 之外，而不碰项目自己的 `.gitignore`。会话启动不建任何东西：只读的
 * checkout 在真有写入落进那里之前保持原样。
 */

import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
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
 */
export const ARTIFACTS_RULE =
  "Anything the user should still have after this conversation — reports, charts, mockups — belongs under `.zu/artifacts/` in the workspace. Do not create new files in /tmp or any system temp directory. Only the user removes or moves files out of `.zu/artifacts/`.";

/** 我们读 pi `write` 输入的形状：1.5.0 的 schema 是 `path`；`file_path` 作为
 * 别名一并容忍，改名永远不会悄悄缴械这只守卫。 */
export interface WriteTargetInput {
  path?: unknown;
  file_path?: unknown;
}

/** 纯路径逻辑可能读的一切；测试可注入。env 只声明守卫关心的三项。 */
export interface WriteTargetContext {
  cwd: string;
  env: { TMPDIR?: string; TEMP?: string; TMP?: string };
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
 * temp 根候选集：os.tmpdir()、字面根与 env 三项。每个根同时收两种拼写：
 * `resolve()` 是词法的（不跟符号链接），而规范拼写随平台不同——macOS 上
 * `/tmp` 与 `/var/tmp` 是符号链接（`/tmp → /private/tmp`），写规范形式
 * （`/private/tmp/new.md`，bash 输出与 `realpath` 打印的那种）也必须命中。
 * 因此每个在盘上真实存在的根再贡献一份 `realpathSync()`；缺失的根只留
 * 词法形式。顺序无关（任一命中即拦）。
 */
function tempRoots(context: WriteTargetContext): string[] {
  const candidates = [
    tmpdir(),
    "/tmp",
    "/var/tmp",
    context.env.TMPDIR,
    context.env.TEMP,
    context.env.TMP,
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
  const roots = new Set<string>();
  for (const value of candidates) {
    const resolved = resolve(value);
    roots.add(resolved);
    try {
      roots.add(realpathSync(resolved));
    } catch {
      // 不在盘上（或不可读）：词法形式就是唯一的一份。
    }
  }
  return [...roots];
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
 * 一次需要在系统 temp 根下新建文件的 `write` 的目标；无需干预时为 null：
 *
 * - 没有可用路径，或文件已存在（编辑 temp 文件放行——交付物早已逃出去一次，
 *   不归我们管）；
 * - 目标在 `<cwd>/.zu/artifacts/` 之下（工作区赢，即便会话 cwd 本身在 temp
 *   目录里）；
 * - 其余情况下，仅当目标（按字面，或经符号链接父目录 `realpathSync` 解析
 *   之后）等于某个 temp 根或落在其一之下才返回。返回路径按解析后的形态
 *   ——符号链接起作用时是 real path——拒绝原因因此能说出文件会落在哪。
 */
export function temporaryWriteTarget(input: WriteTargetInput, context: WriteTargetContext): string | null {
  const target = writeInputTarget(input, context);
  if (!target || existsSync(target)) return null;

  // 工作区产出物永远放行，先于任何 temp 判定。
  if (under(artifactsDir(context.cwd), target)) return null;

  const roots = tempRoots(context);
  if (roots.some((root) => under(root, target))) return target;

  // 符号链接规避：字面未命中仍可能经符号链接父目录落进 temp。对解析后的
  // 父目录再判一次；父目录缺失就按字面判（我们不为查看而创建目录）。
  const parent = dirname(target);
  if (existsSync(parent)) {
    try {
      const real = join(realpathSync(parent), basename(target));
      if (real !== target && roots.some((root) => under(root, real))) return real;
    } catch {
      // 父目录不可读（权限、竞态）：按字面结论收场。
    }
  }
  return null;
}

/**
 * 产出物树的首次使用初始化：建 `.zu/artifacts/`，并在缺失时把 `*\n` 写进
 * `.zu/.gitignore` 与 `.zu/artifacts/.gitignore`，让整个树留在 git 之外而不
 * 碰项目自己的 `.gitignore`。幂等；只从守卫的放行路径调用，绝不在会话启动
 * 时调用。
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
 * 守卫扩展：`write` 工具上的一个 `tool_call` 处理器。
 *
 * - temp 下的新文件被拦，原因里点名工作区去处（模型自己改路径；我们不改
 *   输入、不重试、不搬文件）；
 * - 放行的 `.zu/artifacts/` 写入惰性建树（守卫唯一的副作用，幂等）；
 * - 其余一切原样通过。审批门是独立的处理器，互不影响；只读模式在本处理器
 *   介入之前就先拦下 `write`。
 */
export function artifactsExtension(log?: (line: string) => void) {
  return (pi: ExtensionAPI): void => {
    pi.on("tool_call", async (event, ctx) => {
      if (event.toolName !== "write") return;
      const cwd = ctx.cwd;
      // bun-types 的 ProcessEnv 是弱类型（没有索引签名），整只 process.env
      // 赋不进来；守卫只读这三项，就地显式取出。
      const context: WriteTargetContext = {
        cwd,
        env: { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP },
        home: homedir(),
      };
      const target = temporaryWriteTarget(event.input, context);
      if (target) {
        const reason =
          `artifact-guard: ${target} is a new file in a temporary directory. ` +
          `Write it under ${artifactsDir(cwd)}/ instead (the workspace keeps it; /tmp does not).`;
        log?.(reason);
        return { block: true, reason };
      }
      // 放行的写入：产出物树下的首次使用就地建树。
      const allowed = writeInputTarget(event.input, context);
      if (allowed && under(artifactsDir(cwd), allowed)) ensureArtifactsDir(cwd);
      return undefined;
    });
  };
}
