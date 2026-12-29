/**
 * ExecutionEnv ⇄ pi-natives `ShellFilesystem` 桥——native 的 shell / grep / glob /
 * astEdit 都经这一个注入缝访问文件，这里是它落到 durable `ExecutionEnv` 的适配。
 *
 * 两种形态：
 *   - **本地 env**（`env.id === "node:local"`，`nativeLocalPaths: true`）：宿主路径在
 *     native 里直接走本机文件系统，handler 不被咨询——零拷贝零开销；只有 `scheme://`
 *     形态的 URL 路径会到 handler（Piano 没有，回 ENOTSUP）。onAccess / onFileChange
 *     钩子照常生效。
 *   - **非本地 env**（远程 / 隔离 / 测试注入）：handler 是完整的注入文件系统，把
 *     op 翻译成 ExecutionEnv 调用。ExecutionEnv 没有 open 句柄、xattr、权限位、
 *     hardlink 这些概念，所以句柄 I/O 在桥内实现（读句柄包 `openBinaryReader`，
 *     写句柄在内存攒字节、close 时整文件 `writeFile`），无法映射的 op 回 ENOTSUP
 *     而不是静默成功——宁可让命令失败，也不假装写成功。
 *
 * 生命周期：**一次 native 调用一个桥实例**。pi-natives 的 handler 签名不带 Context，
 * 而 durable 的每个 env 方法都要一个；工具在 `execute(args, api, context)` 里为本次
 * 调用建桥（`shellFilesystemFor(env, { context, hooks })`），句柄表随实例存活，调用
 * 结束即丢弃——没有跨调用的可变状态，也没有 Context 串线的可能。
 *
 * 这条缝是 Piano 保持「工具 I/O 走 env」的落点：现在只有本地实现，但 remote/isolated
 * env 接进来时，这里就是唯一的改处。
 */

import type { Context } from "@earendil-works/chord/context";
import type { BinaryReader, ExecutionEnv, FileError, FileInfo } from "@earendil-works/pi-durable/env";
import type { ShellFsOp } from "@oh-my-pi/pi-natives";
import type {
  ShellAccess,
  ShellFileChange,
  ShellFilesystem,
  ShellFsDirEntry,
  ShellFsFileType,
  ShellFsMetadata,
  ShellFsOpenFlags,
  ShellFsRequest,
  ShellFsResponse,
} from "@oh-my-pi/pi-natives";
import { FS_FILE_TYPE } from "./natives-enums";

/** durable 的本地 Node 环境的 id（NodeExecutionEnv.id）。 */
export const LOCAL_ENV_ID = "node:local";

/** 宿主侧可见的事件钩子（两种形态都转发）。 */
export interface ShellFilesystemHooks {
  /** 命令本身改动的文本文件（builtin 写/改名/删除、重定向目标）；仅 git worktree 内、≤4 MiB 的文本文件。 */
  onFileChange?(change: ShellFileChange): void;
  /** 本次运行的工作升级：read → write → execute（每级至多一次、只升不降）。 */
  onAccess?(access: ShellAccess): void;
}

export interface ShellFilesystemOptions extends ShellFilesystemHooks {
  /** handler 回答请求时传给 ExecutionEnv 的 Context（非本地 env 必给；缺省 handler 一律 ENOTSUP）。 */
  readonly context?: Context;
}

const enotsup = (message: string): ShellFsResponse => ({ error: { code: "ENOTSUP", message } });
const ebadf = (): ShellFsResponse => ({ error: { code: "EBADF", message: "handle 已关闭或不存在" } });

/** durable FileError 的 code → errno 名。 */
const ERRNO: Record<FileError["code"], string> = {
  aborted: "ECANCELED",
  not_found: "ENOENT",
  permission_denied: "EACCES",
  not_directory: "ENOTDIR",
  is_directory: "EISDIR",
  invalid: "EINVAL",
  not_supported: "ENOTSUP",
  unknown: "EIO",
};

function fromFileError(error: FileError): ShellFsResponse {
  return { error: { code: ERRNO[error.code] ?? "EIO", message: error.message } };
}

function fileTypeOf(kind: FileInfo["kind"]): ShellFsFileType {
  return kind === "directory" ? FS_FILE_TYPE.dir : kind === "symlink" ? FS_FILE_TYPE.symlink : FS_FILE_TYPE.file;
}

function toMetadata(info: FileInfo): ShellFsMetadata {
  return { fileType: fileTypeOf(info.kind), size: info.size, mode: 0, mtimeNs: BigInt(Math.round(info.mtimeMs * 1e6)) };
}

type Handle =
  | { readonly kind: "read"; readonly reader: BinaryReader }
  | { readonly kind: "write"; readonly path: string; bytes: Uint8Array<ArrayBufferLike>; dirty: boolean };

/** 桥内实现的 op 集合（ExecutionEnv 能映射的那部分）；其余一律 ENOTSUP。 */
const SUPPORTED_OPS: ReadonlySet<ShellFsOp> = new Set<ShellFsOp>([
  "metadata",
  "symlinkMetadata",
  "readDir",
  "canonicalize",
  "backingPath",
  "access",
  "open",
  "read",
  "write",
  "flush",
  "sync",
  "close",
  "fileMetadata",
  "setLen",
  "createDir",
  "removeFile",
  "removeDir",
  "removeDirAll",
  "rename",
  "isLocked",
] as ShellFsOp[]);

/** 非本地 env 的注入 handler：见文件头。 */
async function handle(env: ExecutionEnv, context: Context, request: ShellFsRequest, handles: Map<number, Handle>, next: () => number): Promise<ShellFsResponse> {
  const path = request.path ?? "";
  switch (request.op) {
    case "metadata":
    case "symlinkMetadata": {
      const info = await env.fileInfo(path, context);
      return info.ok ? { metadata: toMetadata(info.value) } : fromFileError(info.error);
    }
    case "readDir": {
      const listed = await env.listDir(path, context);
      if (!listed.ok) return fromFileError(listed.error);
      const entries: ShellFsDirEntry[] = listed.value.map((info) => ({ name: info.name, fileType: fileTypeOf(info.kind), metadata: toMetadata(info) }));
      return { entries };
    }
    case "canonicalize":
    case "backingPath": {
      const canonical = await env.canonicalPath(path, context);
      return canonical.ok ? { path: canonical.value } : fromFileError(canonical.error);
    }
    case "access": {
      const exists = await env.exists(path, context);
      if (!exists.ok) return fromFileError(exists.error);
      return exists.value ? {} : { error: { code: "ENOENT", message: path } };
    }
    case "open": {
      const flags = (request.open ?? {}) as ShellFsOpenFlags;
      const id = next();
      if (flags.write === true || flags.append === true) {
        let base: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
        if (!(flags.truncate === true || flags.createNew === true)) {
          const existing = await env.readBinaryFile(path, context);
          if (existing.ok) base = existing.value;
          else if (existing.error.code !== "not_found" || flags.create !== true) return fromFileError(existing.error);
        }
        handles.set(id, { kind: "write", path, bytes: base, dirty: false });
      } else {
        const opened = await env.openBinaryReader(path, undefined, context);
        if (!opened.ok) return fromFileError(opened.error);
        handles.set(id, { kind: "read", reader: opened.value });
      }
      return { handle: id };
    }
    case "read": {
      const handle = handles.get(request.handle as number);
      if (handle === undefined || handle.kind !== "read") return ebadf();
      const read = await handle.reader.read(Number(request.offset ?? 0n), request.length ?? 0, context);
      return read.ok ? { data: read.value } : fromFileError(read.error);
    }
    case "write": {
      const handle = handles.get(request.handle as number);
      if (handle === undefined || handle.kind !== "write") return ebadf();
      const data = request.data ?? Buffer.alloc(0);
      // offset 缺省即追加（append 句柄语义）
      const offset = request.offset === undefined ? handle.bytes.length : Number(request.offset);
      const end = offset + data.length;
      if (end > handle.bytes.length) {
        const grown = new Uint8Array(end);
        grown.set(handle.bytes, 0);
        handle.bytes = grown;
      }
      handle.bytes.set(data, offset);
      handle.dirty = true;
      return { written: data.length, offset: end };
    }
    case "flush":
    case "sync":
      return {};
    case "close": {
      const handle = handles.get(request.handle as number);
      handles.delete(request.handle as number);
      if (handle === undefined) return {};
      if (handle.kind === "read") {
        await handle.reader.close(context);
        return {};
      }
      if (!handle.dirty) return {};
      const written = await env.writeFile(handle.path, handle.bytes, context);
      return written.ok ? {} : fromFileError(written.error);
    }
    case "fileMetadata": {
      const handle = handles.get(request.handle as number);
      if (handle === undefined || handle.kind !== "read") return ebadf();
      const info = await handle.reader.info(context);
      return info.ok ? { metadata: toMetadata(info.value) } : fromFileError(info.error);
    }
    case "setLen": {
      const handle = handles.get(request.handle as number);
      if (handle === undefined || handle.kind !== "write") return ebadf();
      const size = Number(request.size ?? 0n);
      const resized = new Uint8Array(size);
      resized.set(handle.bytes.subarray(0, size), 0);
      handle.bytes = resized;
      handle.dirty = true;
      return {};
    }
    case "createDir": {
      const made = await env.createDir(path, { recursive: request.recursive === true }, context);
      return made.ok ? {} : fromFileError(made.error);
    }
    case "removeFile": {
      const removed = await env.remove(path, { force: false }, context);
      return removed.ok ? {} : fromFileError(removed.error);
    }
    case "removeDir": {
      const removed = await env.remove(path, { recursive: false, force: false }, context);
      return removed.ok ? {} : fromFileError(removed.error);
    }
    case "removeDirAll": {
      const removed = await env.remove(path, { recursive: true, force: false }, context);
      return removed.ok ? {} : fromFileError(removed.error);
    }
    case "rename": {
      const renamed = await env.renameFile(path, request.target ?? "", context);
      return renamed.ok ? {} : fromFileError(renamed.error);
    }
    case "isLocked":
      return { locked: false };
    default:
      return enotsup(`ExecutionEnv 不支持文件操作 ${String(request.op)}`);
  }
}

/**
 * 为一次 native 调用建桥。本地 env 走 nativeLocalPaths 快路径；其他 env 走注入
 * handler（`options.context` 必给，否则 handler 一律 ENOTSUP）。
 */
export function shellFilesystemFor(env: ExecutionEnv, options: ShellFilesystemOptions = {}): ShellFilesystem {
  const hooks: Pick<ShellFilesystem, "onFileChange" | "onAccess"> = {
    ...(options.onFileChange === undefined ? {} : { onFileChange: (_error, change) => options.onFileChange!(change) }),
    ...(options.onAccess === undefined ? {} : { onAccess: (_error, access) => options.onAccess!(access) }),
  };
  if (env.id === LOCAL_ENV_ID) {
    return {
      ...hooks,
      nativeLocalPaths: true,
      handler: async (_error, request) => enotsup(`Piano 只放行本机路径；不支持的路径：${request.path ?? ""}`),
    };
  }
  let nextId = 1;
  const handles = new Map<number, Handle>();
  return {
    ...hooks,
    handler: async (_error, request) => {
      if (!SUPPORTED_OPS.has(request.op)) return enotsup(`ExecutionEnv 不支持文件操作 ${String(request.op)}`);
      const context = options.context;
      if (context === undefined) return enotsup("桥未绑定 Context（调用方须传 options.context）");
      return handle(env, context, request, handles, () => nextId++);
    },
  };
}

/** 这台 env 是否本机（shell 的进程执行、EditSession 的文件读取只对本机 env 成立）。 */
export function isLocalEnv(env: ExecutionEnv): boolean {
  return env.id === LOCAL_ENV_ID;
}
