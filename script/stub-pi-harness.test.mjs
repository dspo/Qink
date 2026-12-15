// stub-pi-harness 的测试：以子进程方式启动桩（node 直接运行），写 stdin、读
// stdout，按线协议 v3 断言——这样跑的就是宿主自检将面对的那个进程。桩是自检
// 的夹具，这里只钉住前缀驱动的探针本身（它们是自检断言的前提，前提错了自检
// 的红绿都没有意义）。
import { describe, test, expect, afterEach } from "bun:test";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(new URL("./stub-pi-harness.mjs", import.meta.url));

/** 按第一个空格切一行（与 contracts/src/frame.ts 的 parseFrame 一致） */
function splitFrame(line) {
  const spaceIndex = line.indexOf(" ");
  if (spaceIndex === -1) return { address: "", letter: line };
  return { address: line.slice(0, spaceIndex), letter: line.slice(spaceIndex + 1) };
}

/** 被测桩的子进程包装：逐行解析「地址 + JSON」，exit 码经 exited 兑现 */
class Stub {
  constructor() {
    this.proc = spawn("node", [SCRIPT_PATH], { stdio: ["pipe", "pipe", "pipe"] });
    this.frames = [];
    this.cursor = 0;
    this.stdoutBuf = "";
    this.waiters = [];
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => {
      this.stdoutBuf += chunk;
      let newlineIndex;
      while ((newlineIndex = this.stdoutBuf.indexOf("\n")) >= 0) {
        const line = this.stdoutBuf.slice(0, newlineIndex);
        this.stdoutBuf = this.stdoutBuf.slice(newlineIndex + 1);
        if (line.length === 0) continue;
        const { address, letter } = splitFrame(line);
        this.#push({ address, payload: JSON.parse(letter) });
      }
    });
    this.exited = new Promise((resolve) => this.proc.on("exit", (code) => resolve(code)));
  }

  #push(frame) {
    this.frames.push(frame);
    for (let i = 0; i < this.waiters.length; ) {
      const waiter = this.waiters[i];
      if (waiter.matcher(frame)) {
        this.waiters.splice(i, 1);
        const index = this.frames.indexOf(frame);
        if (index >= this.cursor) this.cursor = index + 1;
        clearTimeout(waiter.timer);
        waiter.resolve(frame);
      } else {
        i += 1;
      }
    }
  }

  host(payload) {
    this.proc.stdin.write(`/host ${JSON.stringify(payload)}\n`);
  }

  /** 等下一条匹配的帧（从游标向后；已有帧立即返回） */
  next(matcher, desc = "匹配的帧", timeoutMs = 5000) {
    for (let i = this.cursor; i < this.frames.length; i += 1) {
      if (matcher(this.frames[i])) {
        this.cursor = i + 1;
        return Promise.resolve(this.frames[i]);
      }
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`等待超时：${desc}`)), timeoutMs);
      this.waiters.push({ matcher, timer, resolve });
    });
  }

  kill() {
    if (this.proc.exitCode === null) this.proc.kill("SIGKILL");
  }
}

const stubs = [];
function startStub() {
  const stub = new Stub();
  stubs.push(stub);
  return stub;
}

afterEach(() => {
  for (const stub of stubs.splice(0)) stub.kill();
});

describe("stub-pi-harness", () => {
  test("crash- 地址：open 照常应答并报 running，随后进程以非 0 码退出（failure-safe 探针，T5）", async () => {
    const stub = startStub();
    stub.host({ op: "channel.open", address: "crash-1", params: { cwd: "/tmp" } });
    const opened = await stub.next(
      (f) => f.address === "/host" && f.payload.op === "channel.open" && f.payload.address === "crash-1",
      "crash-1 的 open 应答",
    );
    expect(opened.payload.ok).toBe(true);
    const running = await stub.next(
      (f) => f.address === "/host" && f.payload.op === "channel.state" && f.payload.state === "running",
      "running 状态通知",
    );
    expect(running.payload.data.live.running).toBe(true);
    expect(typeof running.payload.summary).toBe("string");
    // 崩溃：非 0 码退出（不能是 1 也不能是启动失败约定的 -1 语义：这是「在跑时
    // 死掉」）。running 那一行必须在退出前真正写出（stdout 对管道可能是异步的）
    const code = await stub.exited;
    expect(code).toBe(3);
    // 退出之后不再有任何帧（没有收口快照——这正是「快照停在 running」的来由）
    const trailing = stub.frames.slice(stub.frames.indexOf(running) + 1);
    expect(trailing).toEqual([]);
  });

  test("普通地址的 open 不受 crash- 影响：报 ready、进程继续活着", async () => {
    const stub = startStub();
    stub.host({ op: "channel.open", address: "ready-1", params: { cwd: "/tmp" } });
    const state = await stub.next(
      (f) => f.address === "/host" && f.payload.op === "channel.state" && f.payload.state === "ready",
      "ready 状态通知",
    );
    expect(state.payload.data.live.running).toBe(false);
    let exited = false;
    stub.exited.then(() => {
      exited = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(exited).toBe(false);
  });
});
