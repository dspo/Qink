/**
 * 编译产物自检（spike）：拉起 dist/piano-harness，走 hello 握手，发 selfcheck，
 * 打印应答摘要，并量三个数——二进制体积、冷启动（spawn → hello 应答，
 * 5 次取中位数）、selfcheck 期间的 RSS 峰值（应答里由二进制自报）。
 *
 * 分帧与 sidecar-sdk 一致：`<地址> <负载>` 换行；hello 走控制路由 /process。
 * 收尾关 stdin（坑清单 §6：关闭 stdin 即可干净退出，退出码 0）。
 */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const binary = join(new URL("../dist/piano-harness", import.meta.url).pathname);
const CONTROL_ROUTE = "/process";
/** 自检进程的状态根（会话库、natives 语法目录）：隔离到临时目录，不碰宿主注入之外的
 *  真实回落路径 ~/.local/share/steer/piano。 */
const stateDir = mkdtempSync(join(tmpdir(), "piano-smoke-dist-"));
const childEnv = { ...process.env, STEER_STATE_DIR: stateDir };

interface LineReader {
  lines: AsyncIterable<string>;
  proc: ReturnType<typeof spawn>;
}

function launch(): LineReader {
  const proc = spawn(binary, [], { stdio: ["pipe", "pipe", "inherit"], env: childEnv });
  const lines = async function* () {
    let buffer = "";
    for await (const chunk of proc.stdout!) {
      buffer += chunk.toString("utf8");
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.length > 0) yield line;
      }
    }
  }();
  return { lines, proc };
}

function writeLine(proc: LineReader["proc"], address: string, payload: string): void {
  proc.stdin!.write(`${address} ${payload}\n`);
}

interface HandshakeResult {
  hello: Record<string, unknown>;
  coldStartMs: number;
  proc: ReturnType<typeof spawn>;
}

/** spawn → hello 应答；顺带量冷启动。 */
async function handshake(): Promise<HandshakeResult> {
  const started = performance.now();
  const reader = launch();
  const hello = await (async () => {
    writeLine(reader.proc, CONTROL_ROUTE, JSON.stringify({ op: "hello" }));
    for await (const line of reader.lines) {
      const space = line.indexOf(" ");
      const address = space < 0 ? "" : line.slice(0, space);
      const payload = space < 0 ? line : line.slice(space + 1);
      if (address !== CONTROL_ROUTE) continue;
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      if (parsed.op === "hello") {
        // hello 应用内容字段：pianoDurableVersion + pianoProtocol（线协议 v3）
        if (parsed.ok !== true || parsed.pianoProtocol !== 3 || typeof parsed.pianoDurableVersion !== "string") {
          throw new Error(`hello 应答缺应用内容字段：${JSON.stringify(parsed)}`);
        }
        return parsed;
      }
    }
    throw new Error("stdin 先于 hello 应答关闭");
  })();
  reader.proc.stdin?.end();
  return { hello, coldStartMs: performance.now() - started, proc: reader.proc };
}

async function main(): Promise<void> {
  const size = statSync(binary).size;
  console.log(`二进制：${binary}`);
  console.log(`体积：${(size / 1024 / 1024).toFixed(1)} MiB（${size} B）`);

  // 冷启动 ×5（spawn → hello 应答，含握手往返）
  const coldStarts: number[] = [];
  for (let run = 0; run < 5; run++) {
    const result = await handshake();
    coldStarts.push(result.coldStartMs);
    await new Promise((resolve) => result.proc.on("exit", resolve));
  }
  coldStarts.sort((a, b) => a - b);
  const median = coldStarts[2];
  console.log(
    `冷启动（spawn→hello，5 次中位）：${median.toFixed(0)} ms　runs=[${coldStarts.map((ms) => ms.toFixed(0)).join(", ")}]`,
  );

  // selfcheck：新进程，握手后发 selfcheck，等应答帧
  const proc = spawn(binary, [], { stdio: ["pipe", "pipe", "inherit"], env: childEnv });
  proc.stdin!.write(`${CONTROL_ROUTE} ${JSON.stringify({ op: "hello" })}\n`);
  proc.stdin!.write(`${CONTROL_ROUTE} ${JSON.stringify({ op: "selfcheck" })}\n`);
  let buffer = "";
  const reply: Record<string, unknown> = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("selfcheck 90s 超时")), 90_000);
    proc.stdout!.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        const space = line.indexOf(" ");
        const address = space < 0 ? "" : line.slice(0, space);
        const payload = space < 0 ? line : line.slice(space + 1);
        if (address !== CONTROL_ROUTE) continue;
        try {
          const parsed = JSON.parse(payload) as Record<string, unknown>;
          if (parsed.op === "selfcheck") {
            clearTimeout(timer);
            resolve(parsed);
            return;
          }
        } catch {
          // 非协议行，忽略
        }
      }
    });
    proc.on("exit", (code) => {
      reject(new Error(`二进制在 selfcheck 应答前退出（code=${code}）`));
    });
  });
  proc.stdin!.end();
  await new Promise((resolve) => proc.on("exit", resolve));

  const results = reply.results as Array<{ storageKind: string; ok: boolean; steps: Array<{ id: string; ok: boolean }>; durationMs: number; codemodeMode: string; wasmHow: Record<string, string> }> | undefined;
  console.log(`selfcheck ok=${String(reply.ok)} piDurableVersion=${String(reply.piDurableVersion)} durationMs=${String(reply.durationMs)} rssPeak=${((Number(reply.rssPeakBytes) ?? 0) / 1024 / 1024).toFixed(1)} MiB rssNow=${((Number(reply.rssBytes) ?? 0) / 1024 / 1024).toFixed(1)} MiB`);
  // natives 装载状态：编译产物里 addon 来自 exe 同目录 natives/<version>/（旁件），这里如实打印途径
  console.log(`natives ${JSON.stringify(reply.natives)}`);
  for (const result of results ?? []) {
    console.log(
      `  ${result.storageKind}: ok=${result.ok} steps=${result.steps.filter((step) => step.ok).length}/${result.steps.length} durationMs=${result.durationMs} codemode=${result.codemodeMode} wasm=${JSON.stringify(result.wasmHow)}`,
    );
    for (const step of result.steps) {
      console.log(`    [${step.ok ? "PASS" : "FAIL"}] ${step.id}`);
    }
  }
  rmSync(stateDir, { recursive: true, force: true });
  if (reply.ok !== true) process.exitCode = 1;
}

await main();
