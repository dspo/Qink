/** 同文件变更串行化：同 key 排队、不同 key 并行、失败不阻塞后续。 */
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { afterEach, describe, expect, test } from "bun:test";
import { withFileMutationQueue } from "./mutation-queue";
import { TEST_CONTEXT } from "./testing";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "piano-mq-"));
  dirs.push(dir);
  return dir;
}

describe("withFileMutationQueue", () => {
  test("同文件的两个变更按到达顺序串行（后到的等先到的完成）", async () => {
    const dir = await tempDir();
    const env = new NodeExecutionEnv({ cwd: dir });
    const file = join(dir, "a.txt");
    const order: string[] = [];
    const first = withFileMutationQueue(env, file, async () => {
      order.push("first:start");
      await new Promise((resolve) => setTimeout(resolve, 30));
      order.push("first:end");
      return 1;
    }, TEST_CONTEXT);
    // 先后到达（前一个的 key 已解析、已开始执行）→ 顺序确定；同时到达的并发调用按 key
    // 解析先后排队（见 mutation-queue.ts 头注），不是这里断言的对象
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = withFileMutationQueue(env, file, async () => {
      order.push("second:start");
      return 2;
    }, TEST_CONTEXT);
    expect(await Promise.all([first, second])).toEqual([1, 2]);
    expect(order).toEqual(["first:start", "first:end", "second:start"]);
  });

  test("不同文件互不等待；符号链接别名归一到同一 key", async () => {
    const dir = await tempDir();
    const env = new NodeExecutionEnv({ cwd: dir });
    const order: string[] = [];
    const slow = withFileMutationQueue(env, join(dir, "a.txt"), async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      order.push("a");
    }, TEST_CONTEXT);
    const fast = withFileMutationQueue(env, join(dir, "b.txt"), async () => {
      order.push("b");
    }, TEST_CONTEXT);
    await Promise.all([slow, fast]);
    expect(order).toEqual(["b", "a"]);
    await writeFile(join(dir, "a.txt"), "x");
    await symlink(join(dir, "a.txt"), join(dir, "alias.txt"));
    const seen: string[] = [];
    const realRun = withFileMutationQueue(env, join(dir, "a.txt"), async () => {
      seen.push("real");
    }, TEST_CONTEXT);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const aliasRun = withFileMutationQueue(env, join(dir, "alias.txt"), async () => {
      seen.push("alias");
    }, TEST_CONTEXT);
    await Promise.all([realRun, aliasRun]);
    // 两个 key 规范化后相同（同一条队）：先后到达，顺序确定
    expect(seen).toEqual(["real", "alias"]);
    expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("x");
  });

  test("前一个失败不阻塞后一个", async () => {
    const dir = await tempDir();
    const env = new NodeExecutionEnv({ cwd: dir });
    const file = join(dir, "c.txt");
    // 先把 rejects 断言挂上再起第二个：避免 bun test 把无 handler 的拒绝记为未处理
    const failing = expect(
      withFileMutationQueue(env, file, async () => {
        throw new Error("boom");
      }, TEST_CONTEXT),
    ).rejects.toThrow("boom");
    const next = withFileMutationQueue(env, file, async () => "ok", TEST_CONTEXT);
    await failing;
    expect(await next).toBe("ok");
  });
});
