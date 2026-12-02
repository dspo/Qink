// spill / artifact store（业务层，M19；architecture.md §19.6 M19 / §20）。
//
// 问题：工具输出超过内联预算时，纯截断会**永久丢失**被省略的内容（模型无法再取回）。
// 本模块把超预算全文落到上下文之外的文件，内联只留 head+tail 预览 + locator + 取回指引；
// 模型用 spill_read 工具按 locator 取回全文。能力阶梯高于 M14 的纯截断。
//
// 不变量：
//   - 全文落盘成功后，inline 是确定性的预览（truncateText 头尾）+ 固定 marker；
//     同一内容 → 同一 locator（sha256 内容寻址）→ 内联字节稳定（§20 缓存前缀不变量）。
//   - **绝不丢数据**：任何存储失败（目录/写盘异常）都原样返回 inline=output、locator=null、
//     spilled=false，由调用方保持原内联；失败只记日志。
//   - locator 形状 `spill://<64 hex sha256>`；id 严格校验（拒绝路径穿越）。
//   - 落盘文件为 `<spillDir>/<id>.txt`，内容即完整原始文本（逐字节 UTF-8）。
//
// 存储目录（spillDir）解析优先级：显式 opts.spillDir > configureSpill 注册值 >
// globalThis.__config.spillDir > 进程 cwd 下的 `.spill`。dispatch 集成只在
// configureSpill 注册了目录时启用（agent.js 启动即配置会话级目录，等价缺省开启）；
// 未配置目录的纯库调用保持 M14 截断行为逐位不变。
import { log } from "engine:runtime";
import { sha256 } from "engine:crypto";
import * as fs from "engine:fs";
import { truncateText } from "./truncate.js";

/** 缺省内联字符预算（超出即 spill；与工具输出预算缺省一致）。 */
export const DEFAULT_SPILL_MAX_INLINE_CHARS = 30000;

/** 落盘文件后缀（内容为原文，不额外包 JSON）。 */
const SPILL_FILE_SUFFIX = ".txt";

/** locator 的严格形状：仅内容哈希（64 位小写 hex），不含路径成分。 */
const LOCATOR_RE = /^spill:\/\/([0-9a-f]{64})$/;

/** spill 调用选项。 */
export interface SpillOptions {
  /** 内联字符预算（缺省 DEFAULT_SPILL_MAX_INLINE_CHARS；非法值回退当前配置）。 */
  maxInlineChars?: number;
  /** 覆盖存储目录（缺省按模块配置/宿主 cfg/cwd 解析）。 */
  spillDir?: string;
}

/** spillOutput 结果。spilled=false 时 inline 必为原文、locator 为 null。 */
export interface SpillResult {
  /** 模型可见内联文本（预览 + marker；未 spill 时为原文）。 */
  inline: string;
  /** 取回 locator（`spill://<id>`）；未 spill / 存储失败 → null。 */
  locator: string | null;
  /** 是否成功把全文落到上下文之外。 */
  spilled: boolean;
  /** 原文字符数（UTF-16 code units，与 truncate 口径一致）。 */
  originalChars: number;
}

/** configureSpill 的配置面（宿主启动时装配）。 */
export interface SpillConfig {
  /** 存储目录（会话级；recommended：`<sessionPath>.spill`）。 */
  spillDir?: string;
  /** 内联字符预算（正整数；非法忽略）。 */
  maxInlineChars?: number;
  /** 是否启用（缺省 true；false = dispatch 退回 M14 纯截断）。 */
  enabled?: boolean;
}

// 模块级配置（每模块单例；agent.js 在启动时 configureSpill 一次）。
let configuredDir: string | null = null;
let spillEnabled = true;
let spillMaxInlineChars = DEFAULT_SPILL_MAX_INLINE_CHARS;

function finitePositive(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 1;
}

// UTF-8 字节数（校验已存在 artifact 完整性用；代理对计 4 字节）。
function utf8Bytes(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

/**
 * 配置 spill 存储（宿主启动时调用；null 恢复未配置状态）。
 * 只有注册了非空 spillDir 后 dispatch 集成才生效；maxInlineChars/enabled 可独立调整。
 */
export function configureSpill(config: SpillConfig | null): void {
  if (config === null) {
    configuredDir = null;
    spillEnabled = true;
    spillMaxInlineChars = DEFAULT_SPILL_MAX_INLINE_CHARS;
    return;
  }
  if (typeof config.spillDir === "string" && config.spillDir !== "") {
    configuredDir = fs.absolute_path(config.spillDir);
  } else if (config.spillDir !== undefined) {
    configuredDir = null;
  }
  if (config.enabled !== undefined) spillEnabled = config.enabled !== false;
  if (finitePositive(config.maxInlineChars)) {
    spillMaxInlineChars = Math.floor(config.maxInlineChars);
  }
}

/** 调整 dispatch 集成的内联预算（非有限/小于 1 忽略）。 */
export function setSpillMaxInlineChars(maxChars: number): void {
  if (finitePositive(maxChars)) spillMaxInlineChars = Math.floor(maxChars);
}

/** 当前内联预算。 */
export function getSpillMaxInlineChars(): number {
  return spillMaxInlineChars;
}

/** 启用/关闭 dispatch 集成（未配置目录时即使 true 也不生效）。 */
export function setSpillEnabled(enabled: boolean): void {
  spillEnabled = enabled === true;
}

/** dispatch 集成是否生效（开关打开且已注册存储目录）。 */
export function isSpillEnabled(): boolean {
  return spillEnabled && configuredDir !== null;
}

/** 已注册的存储目录（未配置 → null）。 */
export function getSpillDir(): string | null {
  return configuredDir;
}

// 目录解析：显式 > 已注册 > 宿主 cfg > cwd/.spill。返回绝对路径。
function resolveSpillDir(opts?: SpillOptions): string {
  if (typeof opts?.spillDir === "string" && opts.spillDir !== "") {
    return fs.absolute_path(opts.spillDir);
  }
  if (configuredDir !== null) return configuredDir;
  const cfgDir = globalThis.__config?.spillDir;
  if (typeof cfgDir === "string" && cfgDir !== "") return fs.absolute_path(cfgDir);
  return fs.absolute_path(".spill");
}

// 存储路径（id 已由 parseSpillLocator 校验为纯 hex，无路径穿越面）。
function spillPath(dir: string, id: string): string {
  const trimmed = dir.length > 1 && dir.endsWith("/") ? dir.slice(0, -1) : dir;
  return trimmed + "/" + id + SPILL_FILE_SUFFIX;
}

function spillMarker(locator: string, originalChars: number): string {
  return (
    "\n[... full output spilled: " +
    locator +
    " (" +
    originalChars +
    " chars); use spill_read to retrieve the full text ...]\n"
  );
}

/**
 * 有界化工具输出：超内联预算时把全文落盘，返回预览 + locator；否则原样返回。
 *
 * 存储失败（create_dir/write_file 抛异常）→ 原样返回（inline=output、spilled=false），
 * 并记 warn 日志——绝不因 artifact 存储故障丢失模型可见内容。
 */
export function spillOutput(output: string, opts?: SpillOptions): SpillResult {
  const originalChars = output.length;
  const maxInline = finitePositive(opts?.maxInlineChars)
    ? Math.floor(opts.maxInlineChars)
    : spillMaxInlineChars;
  if (originalChars <= maxInline) {
    return { inline: output, locator: null, spilled: false, originalChars };
  }

  const dir = resolveSpillDir(opts);
  const id = sha256(output);
  const locator = "spill://" + id;
  const path = spillPath(dir, id);
  // 内容寻址：同一内容已落盘则直接复用（避免重复写；也避免半截写覆盖既有完整 artifact）。
  let stored = false;
  try {
    const info = fs.file_info(path);
    // 完整性校验：字节数一致才复用（防止上次半截写留下的残档冒充成功）。
    stored = info.isFile && info.size === utf8Bytes(output);
  } catch {
    // 未存在（或不可读）→ 下面尝试创建/写入。
  }
  if (!stored) {
    try {
      fs.create_dir(dir);
      fs.write_file(path, output);
    } catch (e) {
      log("warn", "spill: failed to store " + originalChars + "-char output: " + String(e));
      // 写盘可能留下半截文件；best-effort 清理（清理失败也不能影响原内联返回）。
      try {
        fs.remove(path);
      } catch {
        // ignore
      }
      return { inline: output, locator: null, spilled: false, originalChars };
    }
  }

  const preview = truncateText(output, { maxChars: maxInline });
  return {
    inline: preview.text + spillMarker(locator, originalChars),
    locator,
    spilled: true,
    originalChars,
  };
}

/**
 * 校验并解析 locator：`spill://<64 hex>` → id。
 * 非法形状（缺 scheme/非 hex/路径成分/长度不符）→ 抛可捕获 Error。
 */
export function parseSpillLocator(locator: string): string {
  if (typeof locator !== "string") throw new Error("invalid spill locator: " + String(locator));
  const match = LOCATOR_RE.exec(locator);
  if (match === null) throw new Error("invalid spill locator: " + locator);
  return match[1];
}

/**
 * 按 locator 读回全文。locator 非法 / 文件不存在 / 读取失败 → 抛可捕获 Error
 * （由 spill_read 工具收敛为 isError 结果，dispatch 永不向 loop 泄漏异常）。
 */
export function readSpill(locator: string, opts?: SpillOptions): string {
  const id = parseSpillLocator(locator);
  const dir = resolveSpillDir(opts);
  try {
    return fs.read_file(spillPath(dir, id));
  } catch (e) {
    throw new Error("spill: cannot read " + locator + ": " + String(e));
  }
}