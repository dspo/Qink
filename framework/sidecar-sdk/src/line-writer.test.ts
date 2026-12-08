import { expect, test } from "bun:test";
import { LineWriter, type LineWriterOutput } from "./line-writer";

/** 假 stdout：write 恒收下数据；block() 让下一次 write 返回 false（背压），drain() 放行 */
class FakeStdout implements LineWriterOutput {
  readonly chunks: string[] = [];
  private readonly drainListeners: Array<() => void> = [];
  private blocked = false;
  private throwOnWrite = false;

  block(): void {
    this.blocked = true;
  }

  failNext(): void {
    this.throwOnWrite = true;
  }

  write(chunk: string): boolean {
    if (this.throwOnWrite) {
      this.throwOnWrite = false;
      throw new Error("pipe broken");
    }
    this.chunks.push(chunk);
    if (this.blocked) {
      this.blocked = false;
      return false;
    }
    return true;
  }

  once(_event: "drain", listener: () => void): this {
    this.drainListeners.push(listener);
    return this;
  }

  drain(): void {
    const listeners = this.drainListeners.splice(0);
    for (const listener of listeners) listener();
  }
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

test("一次一行，行尾补换行，按序写完", async () => {
  const out = new FakeStdout();
  const writer = new LineWriter(out, () => {});
  writer.write("a");
  writer.write("b");
  await writer.flush();
  expect(out.chunks).toEqual(["a\n", "b\n"]);
});

test("write 返回 false 时等 drain：排队的行不丢、不乱序", async () => {
  const out = new FakeStdout();
  const writer = new LineWriter(out, () => {});
  out.block();
  writer.write("first");
  writer.write("second");
  let flushed = false;
  const pending = writer.flush().then(() => {
    flushed = true;
  });
  await tick();
  // 第一行已收下但背压未放行，第二行还在排队
  expect(flushed).toBe(false);
  expect(out.chunks).toEqual(["first\n"]);
  out.drain();
  await pending;
  expect(flushed).toBe(true);
  expect(out.chunks).toEqual(["first\n", "second\n"]);
});

test("写失败记日志继续，后续行不受影响", async () => {
  const out = new FakeStdout();
  const logs: string[] = [];
  const writer = new LineWriter(out, (line) => logs.push(line));
  out.failNext();
  writer.write("bad");
  writer.write("good");
  await writer.flush();
  expect(logs).toEqual(["stdout 写入失败：pipe broken"]);
  expect(out.chunks).toEqual(["good\n"]);
});
