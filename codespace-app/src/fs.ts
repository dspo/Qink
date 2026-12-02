/**
 * fs API：RPC 之上的类型化封装。ok:false 统一抛 Error（调用方 catch 展示）；
 * ok:true 按方法给出具体形状。readDir 结果防御性再排序（与宿主一致）。
 */
import type { Rpc } from "./bridge/rpc";
import type { FsEntry, ImageResult, RangeResult, TextOk, TextResult, WriteOk } from "./bridge/types";
import { sortEntries } from "./tree";

/**
 * writeText 的归一结果：成功带新 mtime；冲突是预期内的分支（非异常）返
 * conflict + 磁盘现 mtime 供页面弹提示；其余失败（cannot open for write /
 * write failed / commit failed）照旧抛 Error。
 */
export type WriteOutcome = WriteOk | { ok: false; conflict: true; mtime: number };

export interface FsApi {
  readDir(path: string): Promise<FsEntry[]>;
  readText(path: string): Promise<TextOk>;
  readImage(path: string): Promise<Exclude<ImageResult, { ok: false }>>;
  readRange(path: string, offset: number, length: number): Promise<Exclude<RangeResult, { ok: false }>>;
  writeText(path: string, text: string, baseMtime: number, force?: boolean): Promise<WriteOutcome>;
}

/** 结果对象的公共校验：必须是带 ok 字段的对象；ok:false 抛宿主的 error */
function checked(result: unknown, method: string): { ok: true } & Record<string, unknown> {
  if (!result || typeof result !== "object") throw new Error(`${method}：应答形状不对`);
  const record = result as Record<string, unknown>;
  if (record.ok === false) throw new Error(String(record.error ?? "未知错误"));
  if (record.ok !== true) throw new Error(`${method}：应答缺少 ok 字段`);
  return record as { ok: true } & Record<string, unknown>;
}

export function createFsApi(rpc: Rpc): FsApi {
  return {
    async readDir(path) {
      const result = checked(await rpc.request("readDir", { path }), "readDir");
      const entries = Array.isArray(result.entries) ? (result.entries as FsEntry[]) : [];
      return sortEntries(entries);
    },
    async readText(path) {
      return checked(await rpc.request("readText", { path }), "readText") as unknown as TextOk;
    },
    async readImage(path) {
      return checked(await rpc.request("readImage", { path }), "readImage") as unknown as Exclude<
        ImageResult,
        { ok: false }
      >;
    },
    async readRange(path, offset, length) {
      return checked(await rpc.request("readRange", { path, offset, length }), "readRange") as unknown as Exclude<
        RangeResult,
        { ok: false }
      >;
    },
    async writeText(path, text, baseMtime, force = false) {
      const raw: unknown = await rpc.request("writeText", { path, text, baseMtime, force });
      if (raw && typeof raw === "object") {
        const record = raw as Record<string, unknown>;
        // 冲突不走 checked()（它会把 ok:false 一律抛成异常）：这是保存流程的
        // 正常分支，页面要拿磁盘 mtime 弹「重新加载 / 覆盖保存」
        if (record.ok === false && record.error === "conflict") {
          return { ok: false, conflict: true, mtime: Number(record.mtime ?? 0) };
        }
      }
      const result = checked(raw, "writeText");
      return { ok: true, mtime: Number(result.mtime), size: Number(result.size) };
    },
  };
}

export type { TextResult };
