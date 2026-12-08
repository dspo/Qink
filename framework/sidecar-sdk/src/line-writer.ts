/**
 * 出站行写：同一时刻只写完整的一行，写不完要等（drain 背压），不丢行。
 * 自 pi-harness 入口原样迁入（docs/subapp-framework.md §7.2）；stdout 与
 * 日志可注入，测试用假流驱动背压。写失败记日志继续，不让进程崩在这里。
 */

/** stdout 的最小可写面（默认 process.stdout；测试注入假流） */
export interface LineWriterOutput {
  write(chunk: string): boolean;
  once(event: "drain", listener: () => void): unknown;
}

export class LineWriter {
  private tail: Promise<void> = Promise.resolve();

  constructor(
    private readonly out: LineWriterOutput,
    private readonly log: (line: string) => void,
  ) {}

  write(line: string): void {
    this.tail = this.tail.then(
      () =>
        new Promise<void>((resolve) => {
          const chunk = line + "\n";
          if (this.out.write(chunk)) {
            resolve();
          } else {
            this.out.once("drain", resolve);
          }
        }),
      // 写失败不该让进程崩在这里，记日志继续
    ).catch((error) => {
      this.log(`stdout 写入失败：${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /** 等排队中的行全部写完 */
  flush(): Promise<void> {
    return this.tail;
  }
}
