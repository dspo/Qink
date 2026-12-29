/**
 * rewind 双 op 的逻辑（docs/piano-protocol.md §12；频道 op 的实现在这里，
 * channel.ts 只做参数解析与环境拼装）。
 *
 * 「一轮」= 从 `at`（本轮首条 pi.user 条目 id）到下一条 pi.user 之前（或末尾）。
 * 轮内 write/edit/ast_edit 的调用点有两处可寻：
 *   - pi.assistant 条目的 toolCall 块（模型直发，callId = 块 id）；
 *   - pi.tool-result 条目的 nestedCalls.calls（codemode 嵌套调用，callId = 嵌套
 *     调用 id——钩子看到的就是它，故 exact 键 (conversationId, callId, path) 可查）。
 * exact 键未命中时回退到同会话同 absPath 的最新捕获（见 store.findNewestCaptureByAbsPath）。
 *
 * 限制（契约 §12 已明示）：bash 等其他工具的改动不在回卷范围；子会话内的改动在
 * 其自己的会话目录下，本 op 只扫附着会话的转录。
 */

import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, EntryId, Harness, Tx } from "@earendil-works/pi-durable";
import { isRecord } from "../server/util";
import { CAPTURED_TOOLS, findNewestCaptureByAbsPath, MAX_PREIMAGE_BYTES, readPreImageBytes, readPreImageMeta, sha256Hex, writeFileFromPreImage, type PreImageMeta } from "./store";

/** 轮内一个文件改动调用点：callId 用于 exact 键查 meta。 */
interface TurnCallRef {
  callId: string;
  path: string;
}

/** 解析落定的一处改动：capture 缺席 = 该路径没有可用前镜像记录。 */
interface ResolvedFile {
  /** 转录里模型给的 path 原样。 */
  given: string;
  absPath: string;
  capture: { callId: string; meta: PreImageMeta } | undefined;
}

/** 契约 §5 rewind.list 的 file 条目。 */
export interface RewindFileReport {
  path: string;
  hasPreImage: boolean;
  currentChanged: boolean;
  skipped?: string;
}

/** 契约 §5 rewind.apply 的应答。reason：noPreImage / changedAfterTurn / ioError。 */
export interface RewindApplyResult {
  restored: string[];
  skipped: Array<{ path: string; reason: string }>;
}

/** 扫一轮的 entries，收集 write/edit/ast_edit 调用点（直发块 + 嵌套记录）。 */
async function scanTurnCalls(harness: Harness, conversationId: ConversationId, at: EntryId): Promise<TurnCallRef[]> {
  return harness.commit(async (tx: Tx) => {
    const refs: TurnCallRef[] = [];
    // 沿 next 翻页直到本轮末尾：长轮（数百次工具调用）不截断
    let cursor: Parameters<Tx["scanEntries"]>[2] = undefined;
    for (;;) {
      const page = await tx.scanEntries({ conversationId, minEntryId: at, order: "ascending" }, 500, cursor);
      let turnEnded = false;
      for (const entry of page.items) {
        if (entry.kind === "pi.user" && entry.id !== at) { turnEnded = true; break; } // 下一条 pi.user：本轮到此为止
      const message: unknown = entry.model?.[0];
      if (!isRecord(message)) continue;
      if (entry.kind === "pi.assistant" && Array.isArray(message.content)) {
        for (const block of message.content) {
          const call: unknown = block;
          if (!isRecord(call) || call.type !== "toolCall" || typeof call.id !== "string") continue;
          const path = callPath(call);
          if (path !== undefined) refs.push({ callId: call.id, path });
        }
      } else if (entry.kind === "pi.tool-result" && isRecord(message.nestedCalls) && Array.isArray(message.nestedCalls.calls)) {
        for (const record of message.nestedCalls.calls) {
          const nested: unknown = record;
          if (!isRecord(nested) || typeof nested.id !== "string") continue;
          const path = callPath(nested);
          if (path !== undefined) refs.push({ callId: nested.id, path });
        }
      }
      }
      if (turnEnded || page.next === undefined) break;
      cursor = page.next;
    }
    return refs;
  }, BACKGROUND_CONTEXT);
}

/** 调用（直发块或嵌套记录）的 arguments.path：目标工具且非空字符串才返回。 */
function callPath(call: Record<string, unknown>): string | undefined {
  if (typeof call.name !== "string" || !CAPTURED_TOOLS.has(call.name)) return undefined;
  if (!isRecord(call.arguments)) return undefined;
  const path = call.arguments.path;
  return typeof path === "string" && path !== "" ? path : undefined;
}

/** 轮内改动文件解析：按 absPath 去重（取首个调用点）；exact 键优先，回退最新捕获。 */
async function resolveTurnFiles(stateRoot: string, harness: Harness, conversationId: ConversationId, at: EntryId, cwd: string): Promise<ResolvedFile[]> {
  const refs = await scanTurnCalls(harness, conversationId, at);
  const turnCallIds = [...new Set(refs.map((ref) => ref.callId))];
  const byAbs = new Map<string, ResolvedFile>();
  for (const ref of refs) {
    const absPath = resolve(cwd, ref.path);
    if (byAbs.has(absPath)) continue;
    const exact = await readPreImageMeta(stateRoot, conversationId, ref.callId, absPath);
    const capture = exact !== undefined
      ? { callId: ref.callId, meta: exact }
      : await findNewestCaptureByAbsPath(stateRoot, conversationId, absPath, turnCallIds);
    byAbs.set(absPath, { given: ref.path, absPath, capture });
  }
  return [...byAbs.values()];
}

/** 当前文件指纹：≤5 MiB 才算（与捕获同界），读不到/超界 → undefined。 */
async function currentFileHash(absPath: string): Promise<string | undefined> {
  const info = await stat(absPath).catch(() => undefined);
  if (info === undefined || !info.isFile() || info.size > MAX_PREIMAGE_BYTES) return undefined;
  try {
    return sha256Hex(await readFile(absPath));
  } catch {
    return undefined;
  }
}

/** 轮后是否又被改过：postHash 已知且（文件没了 或 当前指纹 ≠ postHash）。 */
async function changedAfterTurn(capture: ResolvedFile["capture"]): Promise<boolean> {
  if (capture?.meta.postHash === undefined) return false;
  const current = await currentFileHash(capture.meta.absPath);
  return current !== capture.meta.postHash;
}

/** rewind.list：本轮 write/edit/ast_edit 改过的文件与前镜像实况（首次出现顺序）。 */
export async function rewindList(
  stateRoot: string,
  harness: Harness,
  conversationId: ConversationId,
  at: EntryId,
  cwd: string,
): Promise<RewindFileReport[]> {
  const files = await resolveTurnFiles(stateRoot, harness, conversationId, at, cwd);
  const reports: RewindFileReport[] = [];
  for (const file of files) {
    const meta = file.capture?.meta;
    // hasPreImage = 有可回卷记录（exists:false 也算——回卷 = 删文件）；跳过捕获的不算
    const hasPreImage = meta !== undefined && meta.skipped === undefined;
    reports.push({
      path: meta?.path ?? file.given,
      hasPreImage,
      currentChanged: await changedAfterTurn(file.capture),
      ...(meta?.skipped !== undefined ? { skipped: meta.skipped } : {}),
    });
  }
  return reports;
}

/**
 * rewind.apply：把请求路径（缺省 = 轮内全部）的前镜像写回。轮后又被改过且未
 * force → skipped "changedAfterTurn"；无可回记录（捕获跳过/meta 缺席/路径不在
 * 轮内）→ skipped "noPreImage"；写回 fs 失败 → skipped "ioError"。
 */
export async function rewindApply(
  stateRoot: string,
  harness: Harness,
  conversationId: ConversationId,
  at: EntryId,
  cwd: string,
  options: { paths?: string[]; force?: boolean },
): Promise<RewindApplyResult> {
  const files = await resolveTurnFiles(stateRoot, harness, conversationId, at, cwd);
  const requested: ResolvedFile[] = [];
  if (options.paths === undefined) {
    requested.push(...files);
  } else {
    const byPath = new Map<string, ResolvedFile>();
    for (const file of files) {
      byPath.set(file.given, file);
      byPath.set(file.absPath, file);
      if (file.capture !== undefined) byPath.set(file.capture.meta.path, file);
    }
    for (const path of options.paths) {
      const file = byPath.get(path) ?? byPath.get(resolve(cwd, path));
      if (file === undefined) requested.push({ given: path, absPath: resolve(cwd, path), capture: undefined });
      else requested.push(file);
    }
  }
  const restored: string[] = [];
  const skipped: RewindApplyResult["skipped"] = [];
  for (const file of requested) {
    const capture = file.capture;
    const meta = capture?.meta;
    if (capture === undefined || meta === undefined || meta.skipped !== undefined) {
      skipped.push({ path: file.given, reason: "noPreImage" });
      continue;
    }
    if (!options.force && (await changedAfterTurn(capture))) {
      skipped.push({ path: file.given, reason: "changedAfterTurn" });
      continue;
    }
    try {
      if (!meta.exists) {
        // 前镜像 = null：回卷 = 删除工具本轮新建的文件
        await rm(meta.absPath, { force: true });
      } else {
        const bytes = await readPreImageBytes(stateRoot, conversationId, capture.callId, meta.absPath);
        if (bytes === undefined) {
          skipped.push({ path: file.given, reason: "noPreImage" });
          continue;
        }
        await mkdir(dirname(meta.absPath), { recursive: true });
        await writeFileFromPreImage(meta.absPath, bytes);
      }
      restored.push(meta.path);
    } catch {
      skipped.push({ path: file.given, reason: "ioError" });
    }
  }
  return { restored, skipped };
}
