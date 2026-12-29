// 前镜像存储的形态与安全语义（四期评审修正）：捕获只对「普通文件 / 不存在」生效，
// 目录 / FIFO / 末段符号链接记 skipped:not-file 且回卷永不触碰；callId 只经 sha1 作
// 目录段；回退查找被约束在本轮调用点之内；单会话 .pre 总量有界。
import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Harness } from "@earendil-works/pi-durable";
import { rewindList } from "./ops";
import {
  capturePreImage,
  enforcePreImageRetention,
  findNewestCaptureByAbsPath,
  readPreImageBytes,
  readPreImageMeta,
  sha1Hex,
  sha256Hex,
} from "./store";

async function tempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

describe("前镜像捕获：文件形态", () => {
  test("普通文件：exists:true + hash + .pre 字节 + 原 callId", async () => {
    const root = await tempDir("rewind-store-");
    const file = join(root, "a.txt");
    await writeFile(file, "OLD");
    await capturePreImage({ stateRoot: root, conversationId: 1, callId: "c1", path: file, cwd: root, now: 1 });
    const meta = await readPreImageMeta(root, 1, "c1", file);
    expect(meta?.exists).toBe(true);
    expect(meta?.skipped).toBeUndefined();
    expect(meta?.hash).toBe(sha256Hex(new TextEncoder().encode("OLD")));
    expect(meta?.callId).toBe("c1");
    expect(new TextDecoder().decode(await readPreImageBytes(root, 1, "c1", file))).toBe("OLD");
    await rm(root, { recursive: true, force: true });
  });

  test("不存在：exists:false（回卷 = 删文件）", async () => {
    const root = await tempDir("rewind-store-");
    const file = join(root, "new.txt");
    await capturePreImage({ stateRoot: root, conversationId: 1, callId: "c1", path: file, cwd: root, now: 1 });
    const meta = await readPreImageMeta(root, 1, "c1", file);
    expect(meta?.exists).toBe(false);
    expect(meta?.skipped).toBeUndefined();
    await rm(root, { recursive: true, force: true });
  });

  test("目录 / 指向目录的链接 / FIFO / 指向文件的链接：skipped:not-file，不记 exists:true，不落 .pre", async () => {
    const root = await tempDir("rewind-store-");
    const dir = join(root, "dist");
    await mkdir(dir);
    const linkToDir = join(root, "dist-link");
    await symlink(dir, linkToDir);
    const fifo = join(root, "pipe");
    await Bun.$`mkfifo ${fifo}`.quiet();
    const real = join(root, "real.md");
    await writeFile(real, "REAL");
    const linkToFile = join(root, "link.md");
    await symlink(real, linkToFile);
    let i = 0;
    for (const target of [dir, linkToDir, fifo, linkToFile]) {
      const callId = `c${i++}`;
      await capturePreImage({ stateRoot: root, conversationId: 2, callId, path: target, cwd: root, now: 2 });
      const meta = await readPreImageMeta(root, 2, callId, target);
      expect(meta?.skipped).toBe("skipped:not-file");
      // 关键不变量：现存路径绝不被记成「轮前不存在」（回卷 = 删文件只对 ENOENT 成立）
      expect(meta?.exists).toBe(false);
      expect(await readPreImageBytes(root, 2, callId, target)).toBeUndefined();
    }
    // 四个路径原样在场
    expect((await Bun.$`test -d ${dir} && test -p ${fifo} && test -L ${linkToDir} && test -L ${linkToFile}`.quiet()).exitCode).toBe(0);
    await rm(root, { recursive: true, force: true });
  });
});

describe("前镜像存储：路径与查找", () => {
  test("callId 含 / 或 .. 不穿越状态根（目录段 = sha1(callId)）", async () => {
    const root = await tempDir("rewind-store-");
    const file = join(root, "a.txt");
    await writeFile(file, "OLD");
    await capturePreImage({ stateRoot: root, conversationId: 1, callId: "../../escape", path: file, cwd: root, now: 1 });
    const meta = await readPreImageMeta(root, 1, "../../escape", file);
    expect(meta?.callId).toBe("../../escape");
    // 根外没有 escape 目录；落点在 <root>/rewind/1/<sha1>/ 下
    expect(await exists(join(root, "escape"))).toBe(false);
    expect(await exists(join(root, "rewind", "1", sha1Hex("../../escape"), `${sha1Hex(file)}.meta.json`))).toBe(true);
    await rm(root, { recursive: true, force: true });
  });

  test("回退查找只在给定 callIds 之内取最新（本轮无捕获不拿后续轮次）", async () => {
    const root = await tempDir("rewind-store-");
    const file = join(root, "a.txt");
    await writeFile(file, "OLD");
    await capturePreImage({ stateRoot: root, conversationId: 1, callId: "turn1-a", path: file, cwd: root, now: 10 });
    await capturePreImage({ stateRoot: root, conversationId: 1, callId: "turn2-b", path: file, cwd: root, now: 20 });
    const thisTurn = await findNewestCaptureByAbsPath(root, 1, file, ["turn1-a", "turn1-other"]);
    expect(thisTurn?.callId).toBe("turn1-a");
    expect(thisTurn?.meta.capturedAt).toBe(10);
    expect(await findNewestCaptureByAbsPath(root, 1, file, ["turn1-other"])).toBeUndefined();
    await rm(root, { recursive: true, force: true });
  });
});

// 最小 harness：只答一轮转录（一条 pi.assistant 带 write 调用），供 rewindList 解析轮内文件。
function singleCallHarness(callId: string, path: string): Harness {
  const entry = {
    id: 5,
    conversationId: 1,
    kind: "pi.assistant",
    model: [{ role: "assistant", content: [{ type: "toolCall", id: callId, name: "write", arguments: { path } }] }],
  };
  const tx = { scanEntries: async () => ({ items: [entry], next: undefined }) };
  return { commit: async (fn: (t: typeof tx) => unknown) => fn(tx) } as unknown as Harness;
}

describe("前镜像保留策略", () => {
  test(".pre 总量超限时从最旧起丢弃 .pre，meta 保留", async () => {
    const root = await tempDir("rewind-store-");
    const a = join(root, "a.txt");
    const b = join(root, "b.txt");
    await writeFile(a, "a".repeat(600));
    await writeFile(b, "b".repeat(600));
    await capturePreImage({ stateRoot: root, conversationId: 1, callId: "old", path: a, cwd: root, now: 1 });
    await capturePreImage({ stateRoot: root, conversationId: 1, callId: "new", path: b, cwd: root, now: 2 });
    // 两份各 600 B；上限 1000 B → 最旧的 old 丢 .pre，new 保留；meta 都在
    await enforcePreImageRetention(root, 1, 1000);
    expect(await readPreImageBytes(root, 1, "old", a)).toBeUndefined();
    expect(await readPreImageBytes(root, 1, "new", b)).toBeDefined();
    // 被淘汰的 meta 改记 skipped:evicted（hash 等诊断字段保留）
    const evicted = await readPreImageMeta(root, 1, "old", a);
    expect(evicted?.skipped).toBe("skipped:evicted");
    expect(evicted?.hash).toBeDefined();
    expect((await readPreImageMeta(root, 1, "new", b))?.skipped).toBeUndefined();
    await rm(root, { recursive: true, force: true });
  });

  test("淘汰后 rewindList 如实报 hasPreImage:false（清单与 apply 口径一致）", async () => {
    const root = await tempDir("rewind-store-");
    const a = join(root, "a.txt");
    await writeFile(a, "a".repeat(600));
    await capturePreImage({ stateRoot: root, conversationId: 1, callId: "c1", path: a, cwd: root, now: 1 });
    const harness = singleCallHarness("c1", a);
    const before = await rewindList(root, harness, 1 as never, 5 as never, root);
    expect(before).toEqual([{ path: a, hasPreImage: true, currentChanged: false }]);
    await enforcePreImageRetention(root, 1, 0); // 上限 0：全部淘汰
    const after = await rewindList(root, harness, 1 as never, 5 as never, root);
    expect(after).toEqual([
      { path: a, hasPreImage: false, currentChanged: false, skipped: "skipped:evicted" },
    ]);
    await rm(root, { recursive: true, force: true });
  });
});

async function exists(path: string): Promise<boolean> {
  try {
    await readFile(path);
    return true;
  } catch {
    return false;
  }
}
