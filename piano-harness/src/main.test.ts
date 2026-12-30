import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { acquireDaemonLock } from "./main";

const dirs: string[] = [];
const children: ChildProcessWithoutNullStreams[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "piano-main-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

describe("daemon 锁", () => {
  test("活主、空锁不可抢占；崩溃遗留 pid 可回收；释放后可重新获取", async () => {
    const path = join(await tempDir(), "harness.lock");
    const release = acquireDaemonLock(path);
    expect(release).toBeDefined();
    expect(acquireDaemonLock(path)).toBeUndefined();
    release!();
    await writeFile(path, "");
    expect(acquireDaemonLock(path)).toBeUndefined();
    await writeFile(path, "2147483647");
    const second = acquireDaemonLock(path);
    expect(second).toBeDefined();
    second!();
    const third = acquireDaemonLock(path);
    expect(third).toBeDefined();
    third!();
  });
});

test("两个代理共享 daemon；首个客户端退出不中断另一个；最后一个退出后释放锁与 socket", async () => {
  const root = await tempDir();
  const env = { ...process.env, HOME: root, STEER_PIANO_STATE_DIR: join(root, "piano") };
  const launch = (): ChildProcessWithoutNullStreams => {
    const child = spawn(process.execPath, ["src/main.ts"], {
      cwd: join(import.meta.dir, ".."), env, stdio: ["pipe", "pipe", "pipe"],
    });
    children.push(child);
    return child;
  };
  const exchangeHello = async (child: ChildProcessWithoutNullStreams): Promise<void> => {
    let buffer = "";
    let stderr = "";
    const onData = (chunk: Buffer) => { stderr += String(chunk); };
    child.stderr.on("data", onData);
    child.stdin.write('/process {"op":"hello"}\n');
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`hello timeout ${stderr}`)), 20000);
      child.stdout.on("data", (chunk) => {
        buffer += String(chunk);
        if (buffer.split("\n").some(line => line.startsWith('/process ') && JSON.parse(line.slice(9)).ok)) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`proxy exited ${code} ${stderr}`)); });
    });
  };
  const first = launch();
  await exchangeHello(first);
  const second = launch();
  await exchangeHello(second);
  const lock = join(root, "piano", "harness.lock");
  const pid = Number(await Bun.file(lock).text());
  expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
  first.stdin.end();
  await new Promise<void>(resolve => first.once("exit", () => resolve()));
  // 第一个窗口结束（含它所持频道）后，共享服务仍可回应第二个窗口。
  await exchangeHello(second);
  expect(existsSync(lock)).toBe(true);
  second.stdin.end();
  await new Promise<void>(resolve => second.once("exit", () => resolve()));
  for (let i = 0; i < 40 && existsSync(lock); i++) await new Promise(r => setTimeout(r, 100));
  expect(existsSync(lock)).toBe(false);
  expect(existsSync(join(root, "piano", "harness.sock"))).toBe(false);
  let alive = true;
  for (let i = 0; i < 20 && alive; i++) {
    try { process.kill(pid, 0); await new Promise(r => setTimeout(r, 50)); } catch { alive = false; }
  }
  expect(alive).toBe(false);
}, 45000);
