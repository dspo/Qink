/**
 * ShellFilesystem 桥：本地 env 走 nativeLocalPaths 快路径；非本地 env 的注入 handler 把
 * op 翻译成 ExecutionEnv 调用（用一个改了 id 的 NodeExecutionEnv 当「远程」env）。
 */
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { ShellFilesystem } from "@oh-my-pi/pi-natives";
import { afterEach, describe, expect, test } from "bun:test";
import { LOCAL_ENV_ID, isLocalEnv, shellFilesystemFor } from "./fs-bridge";
import { TEST_CONTEXT } from "./testing";

const dirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "piano-fsbridge-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** 「远程」env：方法照常落到本机，但 id 不是 node:local，桥就走注入 handler。 */
function remoteEnv(cwd: string): ExecutionEnv {
  const real = new NodeExecutionEnv({ cwd });
  return new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === "id") return "node:remote";
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function call(bridge: ShellFilesystem, request: Record<string, unknown>) {
  return bridge.handler(null, request as unknown as Parameters<ShellFilesystem["handler"]>[1]);
}

describe("shellFilesystemFor", () => {
  test("本地 env：nativeLocalPaths，handler 不放行任何路径", async () => {
    const dir = await tempDir();
    const env = new NodeExecutionEnv({ cwd: dir });
    expect(isLocalEnv(env)).toBe(true);
    expect(env.id).toBe(LOCAL_ENV_ID);
    const bridge = shellFilesystemFor(env, { context: TEST_CONTEXT });
    expect(bridge.nativeLocalPaths).toBe(true);
    const response = await call(bridge, { op: "metadata", path: join(dir, "x") });
    expect(response.error?.code).toBe("ENOTSUP");
  });

  test("钩子转发：onAccess / onFileChange", () => {
    const env = new NodeExecutionEnv({ cwd: "/tmp" });
    const accesses: string[] = [];
    const changes: string[] = [];
    const bridge = shellFilesystemFor(env, {
      context: TEST_CONTEXT,
      onAccess: (access) => accesses.push(String(access)),
      onFileChange: (change) => changes.push(change.path),
    });
    bridge.onAccess!(null, "execute" as never);
    bridge.onFileChange!(null, { path: "/x", before: undefined, after: Buffer.from("y") });
    expect(accesses).toEqual(["execute"]);
    expect(changes).toEqual(["/x"]);
  });

  test("非本地 env：没绑定 Context 一律 ENOTSUP；不支持的 op 一律 ENOTSUP", async () => {
    const dir = await tempDir();
    const env = remoteEnv(dir);
    expect(isLocalEnv(env)).toBe(false);
    const unbound = shellFilesystemFor(env);
    expect((await call(unbound, { op: "metadata", path: dir })).error?.code).toBe("ENOTSUP");
    const bound = shellFilesystemFor(env, { context: TEST_CONTEXT });
    expect((await call(bound, { op: "readLink", path: dir })).error?.code).toBe("ENOTSUP");
  });

  test("非本地 env：metadata / readDir / access / createDir / rename / remove", async () => {
    const dir = await tempDir();
    await mkdir(join(dir, "sub"));
    await writeFile(join(dir, "sub", "a.txt"), "hello");
    const bridge = shellFilesystemFor(env(dir), { context: TEST_CONTEXT });
    const meta = await call(bridge, { op: "metadata", path: join(dir, "sub", "a.txt") });
    expect(meta.error).toBeUndefined();
    expect(String(meta.metadata?.fileType)).toBe("file");
    expect(Number(meta.metadata?.size)).toBe(5);
    const missing = await call(bridge, { op: "metadata", path: join(dir, "nope") });
    expect(missing.error?.code).toBe("ENOENT");
    const listed = await call(bridge, { op: "readDir", path: dir });
    expect(listed.entries?.map((entry) => entry.name)).toEqual(["sub"]);
    expect(String(listed.entries?.[0]?.fileType)).toBe("dir");
    expect((await call(bridge, { op: "access", path: join(dir, "sub") })).error).toBeUndefined();
    expect((await call(bridge, { op: "access", path: join(dir, "nope") })).error?.code).toBe("ENOENT");
    expect((await call(bridge, { op: "createDir", path: join(dir, "new", "deep"), recursive: true })).error).toBeUndefined();
    expect((await call(bridge, { op: "rename", path: join(dir, "sub", "a.txt"), target: join(dir, "sub", "b.txt") })).error).toBeUndefined();
    expect(await readFile(join(dir, "sub", "b.txt"), "utf8")).toBe("hello");
    expect((await call(bridge, { op: "removeFile", path: join(dir, "sub", "b.txt") })).error).toBeUndefined();
    expect((await call(bridge, { op: "removeDirAll", path: join(dir, "new") })).error).toBeUndefined();
  });

  test("非本地 env：读句柄 open/read/fileMetadata/close；写句柄 close 时整文件落盘", async () => {
    const dir = await tempDir();
    const file = join(dir, "w.txt");
    await writeFile(file, "abc");
    const bridge = shellFilesystemFor(env(dir), { context: TEST_CONTEXT });
    const opened = await call(bridge, { op: "open", path: file, open: { read: true, write: false, append: false, truncate: false, create: false, createNew: false } });
    const handle = Number(opened.handle);
    expect(opened.error).toBeUndefined();
    const read = await call(bridge, { op: "read", handle, offset: 1n, length: 2 });
    expect(new TextDecoder().decode(read.data)).toBe("bc");
    expect((await call(bridge, { op: "read", handle, offset: 10n, length: 2 })).data?.length).toBe(0);
    expect(Number((await call(bridge, { op: "fileMetadata", handle })).metadata?.size)).toBe(3);
    expect((await call(bridge, { op: "close", handle })).error).toBeUndefined();
    expect((await call(bridge, { op: "read", handle, offset: 0n, length: 1 })).error?.code).toBe("EBADF");

    // 写：create+truncate 新文件 → write 两次（第二次无 offset = 追加）→ close 落盘
    const created = await call(bridge, { op: "open", path: join(dir, "out.txt"), open: { read: false, write: true, append: false, truncate: true, create: true, createNew: false } });
    const writeHandle = Number(created.handle);
    await call(bridge, { op: "write", handle: writeHandle, data: Buffer.from("ab") });
    await call(bridge, { op: "write", handle: writeHandle, data: Buffer.from("cd") });
    await call(bridge, { op: "close", handle: writeHandle });
    expect(await readFile(join(dir, "out.txt"), "utf8")).toBe("abcd");

    // 改写已有文件：open 不 truncate → 基于原内容定位写
    const editing = await call(bridge, { op: "open", path: file, open: { read: false, write: true, append: false, truncate: false, create: false, createNew: false } });
    const editHandle = Number(editing.handle);
    await call(bridge, { op: "write", handle: editHandle, offset: 0n, data: Buffer.from("X") });
    await call(bridge, { op: "setLen", handle: editHandle, size: 2n });
    await call(bridge, { op: "close", handle: editHandle });
    expect(await readFile(file, "utf8")).toBe("Xb");

    // 打开不存在的文件且不许 create → ENOENT
    expect((await call(bridge, { op: "open", path: join(dir, "ghost"), open: { read: true, write: false, append: false, truncate: false, create: false, createNew: false } })).error?.code).toBe("ENOENT");
  });
});

function env(cwd: string): ExecutionEnv {
  return remoteEnv(cwd);
}
