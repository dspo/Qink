/**
 * 前镜像存储（docs/piano-protocol.md §12）：write/edit/ast_edit 工具调用改文件前
 * 的现有内容快照。布局：
 *
 *   <stateRoot>/rewind/<conversationId>/<callId>/<sha1(absPath)>.pre        前镜像字节
 *   <stateRoot>/rewind/<conversationId>/<callId>/<sha1(absPath)>.meta.json  元数据
 *
 * meta 形状：{ path, absPath, exists, size?, hash?, postHash?, capturedAt, skipped? }。
 * `.pre` 先落、meta 后落（meta 在场即 .pre 在场）；两写都是临时文件 + rename 原子落。
 * 同一 (conversationId, callId, path) 幂等：meta 在场即不再覆盖——工具钩子在每次
 * 唤醒/重启恢复时重放，不能把恢复后重跑的钩子当成第二次改动。
 *
 * 捕获只对「调用前是普通文件或不存在」的路径生效；其他形态（目录、FIFO、socket、
 * 末段符号链接……）记 `skipped: "skipped:not-file"`、不落字节——回卷对它们永不触碰
 *（`exists:false` 专指 ENOENT，回卷 = 删文件；把现存链接/管道记成「不存在」会在回卷时
 * 删掉它们）。末段符号链接按 lstat 判定：捕获跟链接读而写回 rename 会盖掉链接本身，
 * 与其「报告成功、实际没恢复」，不如如实标记不可回卷。
 *
 * callId 来自模型/供应商的 toolCall 块 id（外部输入），只经 sha1 后作目录段，
 * 原值留在 meta.callId 供诊断——杜绝 `/`、`..` 作路径段穿越状态根。
 *
 * 状态根登记：sidecar 单进程单写者（契约 §8，一个进程一套 harness），扩展安装时
 * 登记一次，rewind 双 op 经 `activeRewindStateRoot()` 取同一根。
 */

import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isRecord } from "../server/util";

/** 捕获前镜像的工具集合（模型直发与 codemode 嵌套调用同名）。 */
export const CAPTURED_TOOLS = new Set(["write", "edit", "ast_edit"]);

/** 前镜像字节上限：更大的文件不读不存（记 skipped，UI 明示）。 */
export const MAX_PREIMAGE_BYTES = 5 * 1024 * 1024;

/** 二进制嗅探窗口：前 8 KiB 出现 NUL 即按二进制跳过。 */
export const BINARY_SNIFF_BYTES = 8 * 1024;

/**
 * 单会话前镜像字节上限（.pre 总量；meta 不计）。超出即从最旧的捕获起丢弃 .pre，
 * 并给其 meta 写 `skipped: "skipped:evicted"`——rewind.list 据 meta 单源判定，淘汰后
 * 该文件如实报 hasPreImage:false（清单与 apply 口径一致）。协议无删除会话的 op，
 * rewind/ 目录没有生命周期钩子可挂，只能靠上限有界。
 */
export const MAX_PREIMAGE_BYTES_PER_CONVERSATION = 64 * 1024 * 1024;

/** 一次捕获的元数据（线形状，契约 §12）。 */
export interface PreImageMeta {
  /** 模型调用参数里的 path 原样。 */
  path: string;
  /** 解析后的绝对路径（cwd 相对 path 的归一）。 */
  absPath: string;
  /** 调用前文件是否存在（false = 前镜像 null，回卷 = 删除文件）。 */
  exists: boolean;
  /** 调用前的字节大小（exists 时）。 */
  size?: number;
  /** 前镜像 sha256（skipped 时缺席）。 */
  hash?: string;
  /** 工具成功落定后的 sha256（rewind.list 的 currentChanged 判据）。 */
  postHash?: string;
  /** 捕获时刻（harness 时钟毫秒）。 */
  capturedAt: number;
  /** 捕获跳过标记："skipped:large" | "skipped:binary" | "skipped:not-file" | "skipped:evicted"（此时无 .pre）。 */
  skipped?: string;
  /** 原始 toolCall id（目录段只存其 sha1；这里留原值供诊断）。 */
  callId?: string;
}

/** 单进程单 harness（§8）的 rewind 状态根登记。 */
let activeStateRoot: string | undefined;

/** piano-rewind 扩展安装时登记（幂等，后开覆盖——测试顺序开合互不串）。 */
export function setActiveRewindStateRoot(stateRoot: string): void {
  activeStateRoot = stateRoot;
}

/** rewind 双 op 取根；harness 未装扩展时 undefined（频道层报错）。 */
export function activeRewindStateRoot(): string | undefined {
  return activeStateRoot;
}

export function rewindRoot(stateRoot: string): string {
  return join(stateRoot, "rewind");
}

// callId 是外部标识符，只以 sha1 作目录段（见头注释）
function callDir(stateRoot: string, conversationId: number, callId: string): string {
  return join(rewindRoot(stateRoot), String(conversationId), sha1Hex(callId));
}

export function sha1Hex(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function preImagePath(stateRoot: string, conversationId: number, callId: string, absPath: string): string {
  return join(callDir(stateRoot, conversationId, callId), `${sha1Hex(absPath)}.pre`);
}

function metaFilePath(stateRoot: string, conversationId: number, callId: string, absPath: string): string {
  return join(callDir(stateRoot, conversationId, callId), `${sha1Hex(absPath)}.meta.json`);
}

/** 临时文件 + rename 的原子写（同目录，rename 同盘原子）。 */
async function writeFileAtomic(filePath: string, bytes: Uint8Array | string): Promise<void> {
  const temp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, bytes);
  await rename(temp, filePath);
}

/** 读一个键的 meta；不在场/坏 JSON → undefined。 */
export async function readPreImageMeta(
  stateRoot: string,
  conversationId: number,
  callId: string,
  absPath: string,
): Promise<PreImageMeta | undefined> {
  let raw: string;
  try {
    raw = await readFile(metaFilePath(stateRoot, conversationId, callId, absPath), "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  return metaFromUnknown(parsed);
}

/**
 * 回退查找：本轮调用点里同 absPath 的最新捕获（rewind.list/apply 在精确
 * (conversationId, callId) 键未命中时用——嵌套调用 id 与转录可见的 callId 不一致时
 * exact 键会落空）。只在 `callIds`（本轮转录里的调用 id，外部输入）对应的目录里找：
 * 「最新」被约束在本轮之内，本轮捕获缺席时不会拿到后续轮次的前镜像做错误恢复。
 * meta 文件名由 sha1(absPath) 派生，每个目录只读一个名字。
 */
export async function findNewestCaptureByAbsPath(
  stateRoot: string,
  conversationId: number,
  absPath: string,
  callIds: readonly string[],
): Promise<{ callId: string; meta: PreImageMeta } | undefined> {
  const fileName = `${sha1Hex(absPath)}.meta.json`;
  let newest: { callId: string; meta: PreImageMeta } | undefined;
  for (const callId of callIds) {
    const meta = await readMetaFile(
      join(callDir(stateRoot, conversationId, callId), fileName),
    );
    if (meta?.absPath !== absPath) continue;
    if (newest === undefined || meta.capturedAt > newest.meta.capturedAt) newest = { callId, meta };
  }
  return newest;
}

async function readMetaFile(filePath: string): Promise<PreImageMeta | undefined> {
  try {
    return metaFromUnknown(JSON.parse(await readFile(filePath, "utf8")));
  } catch {
    return undefined;
  }
}

/** JSON → meta（形状不对的字段丢弃；hook 落盘的都是本模块写的，这是读回防御）。 */
export function metaFromUnknown(value: unknown): PreImageMeta | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.path !== "string" || typeof value.absPath !== "string" || typeof value.exists !== "boolean") return undefined;
  return {
    path: value.path,
    absPath: value.absPath,
    exists: value.exists,
    ...(typeof value.size === "number" ? { size: value.size } : {}),
    ...(typeof value.hash === "string" ? { hash: value.hash } : {}),
    ...(typeof value.postHash === "string" ? { postHash: value.postHash } : {}),
    capturedAt: typeof value.capturedAt === "number" ? value.capturedAt : 0,
    ...(typeof value.skipped === "string" ? { skipped: value.skipped } : {}),
    ...(typeof value.callId === "string" ? { callId: value.callId } : {}),
  };
}

/**
 * 捕获一次前镜像（piano-rewind 的 beforeTool 调用；幂等）。文件不存在记
 * `exists:false`；>5 MiB 记 "skipped:large"；前 8 KiB 有 NUL 记 "skipped:binary"——
 * 跳过的都不落 .pre（回卷时按 noPreImage 处理），meta 照落（afterTool 的 postHash
 * 仍补得上，rewind.list 能如实报告 currentChanged）。
 */
export async function capturePreImage(params: {
  stateRoot: string;
  conversationId: number;
  callId: string;
  path: string;
  cwd: string;
  now: number;
}): Promise<void> {
  // resolve：绝对 path 不被 cwd 拼接（join 会拼出 /cwd//abs 的错误路径）
  const absPath = resolve(params.cwd, params.path);
  const existing = await readPreImageMeta(params.stateRoot, params.conversationId, params.callId, absPath);
  if (existing !== undefined) return; // 幂等：同键不覆盖（钩子重放语义）
  const dir = callDir(params.stateRoot, params.conversationId, params.callId);
  await mkdir(dir, { recursive: true });
  const meta: PreImageMeta = {
    path: params.path, absPath, exists: false, capturedAt: params.now, callId: params.callId,
  };
  const writeMeta = () =>
    writeFileAtomic(metaFilePath(params.stateRoot, params.conversationId, params.callId, absPath), JSON.stringify(meta));
  // lstat：不跟随末段链接——链接本身就是「非普通文件」形态（见头注释）
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(absPath);
  } catch (error) {
    // 只有「不存在」记 exists:false（回卷 = 删文件才安全）；其他 fs 错误抛回钩子
    // （钩子吞掉），宁可丢前镜像也不落一条会把现存文件当不存在的错误记录
    const code = isRecord(error) && typeof error.code === "string" ? error.code : "";
    if (code !== "ENOENT") throw error;
    await writeMeta();
    return;
  }
  if (!info.isFile()) {
    // 目录 / FIFO / socket / 符号链接：不可回卷，回卷永不触碰
    meta.skipped = "skipped:not-file";
    await writeMeta();
    return;
  }
  meta.exists = true;
  meta.size = info.size;
  if (info.size > MAX_PREIMAGE_BYTES) {
    meta.skipped = "skipped:large";
    await writeFileAtomic(metaFilePath(params.stateRoot, params.conversationId, params.callId, absPath), JSON.stringify(meta));
    return;
  }
  const bytes = await readFile(absPath);
  if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
    meta.skipped = "skipped:binary";
    await writeFileAtomic(metaFilePath(params.stateRoot, params.conversationId, params.callId, absPath), JSON.stringify(meta));
    return;
  }
  meta.hash = sha256Hex(bytes);
  await writeFileAtomic(preImagePath(params.stateRoot, params.conversationId, params.callId, absPath), bytes);
  await writeFileAtomic(metaFilePath(params.stateRoot, params.conversationId, params.callId, absPath), JSON.stringify(meta));
  await enforcePreImageRetention(params.stateRoot, params.conversationId);
}

/**
 * 工具成功落定后补 postHash（afterTool 调用；≤5 MiB 才算，与捕获同界）。meta
 * 不在场（捕获被跳过抛错等）不补；文件读不到保持旧值。
 */
export async function recordPostImageHash(params: {
  stateRoot: string;
  conversationId: number;
  callId: string;
  path: string;
  cwd: string;
}): Promise<void> {
  const absPath = resolve(params.cwd, params.path);
  const meta = await readPreImageMeta(params.stateRoot, params.conversationId, params.callId, absPath);
  if (meta === undefined) return;
  const info = await stat(absPath).catch(() => undefined);
  if (info === undefined || !info.isFile() || info.size > MAX_PREIMAGE_BYTES) return;
  const postHash = sha256Hex(await readFile(absPath));
  if (postHash === meta.postHash) return;
  await writeFileAtomic(
    metaFilePath(params.stateRoot, params.conversationId, params.callId, absPath),
    JSON.stringify({ ...meta, postHash }),
  );
}

/**
 * 单会话保留策略：.pre 总量超过上限时按 capturedAt 从旧到新丢弃 .pre（meta 留下）。
 * 捕获路径每次调用后执行；扫描只读 meta 文件名（sha1 固定后缀），成本与会话内
 * 捕获数成正比。fs 失败静默（保留策略不该让捕获失败）。
 */
export async function enforcePreImageRetention(
  stateRoot: string,
  conversationId: number,
  limit: number = MAX_PREIMAGE_BYTES_PER_CONVERSATION,
): Promise<void> {
  const convDir = join(rewindRoot(stateRoot), String(conversationId));
  let calls: string[];
  try {
    calls = await readdir(convDir);
  } catch {
    return;
  }
  const entries: Array<{ pre: string; metaPath: string; meta: PreImageMeta | undefined; at: number; size: number }> = [];
  let total = 0;
  for (const call of calls) {
    const dir = join(convDir, call);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".pre")) continue;
      const pre = join(dir, name);
      try {
        const metaPath = pre.replace(/\.pre$/, ".meta.json");
        const [info, meta] = await Promise.all([stat(pre), readMetaFile(metaPath)]);
        entries.push({ pre, metaPath, meta, at: meta?.capturedAt ?? 0, size: info.size });
        total += info.size;
      } catch {
        // .pre 在场但 meta 缺失 / stat 失败：无法判定年龄，跳过
      }
    }
  }
  if (total <= limit) return;
  entries.sort((a, b) => a.at - b.at);
  for (const entry of entries) {
    if (total <= limit) break;
    await rm(entry.pre, { force: true }).catch(() => undefined);
    if (entry.meta !== undefined) {
      await writeFileAtomic(entry.metaPath, JSON.stringify({ ...entry.meta, skipped: "skipped:evicted" }));
    }
    total -= entry.size;
  }
}

/** 读回一次捕获的前镜像字节（rewind.apply 用；skipped/丢失 → undefined）。 */
export async function readPreImageBytes(
  stateRoot: string,
  conversationId: number,
  callId: string,
  absPath: string,
): Promise<Uint8Array | undefined> {
  try {
    return new Uint8Array(await readFile(preImagePath(stateRoot, conversationId, callId, absPath)));
  } catch {
    return undefined;
  }
}

/** 回卷写回：临时文件 + rename 原子落（调用方已保证父目录在）。 */
export async function writeFileFromPreImage(absPath: string, bytes: Uint8Array): Promise<void> {
  const temp = `${absPath}.rewind.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, bytes);
  await rename(temp, absPath);
}
