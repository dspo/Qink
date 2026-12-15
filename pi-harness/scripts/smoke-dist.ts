/**
 * 编译产物的冒烟脚本：驱动 dist/zu，隔离 HOME 与 agent 目录，
 * 不调模型。断言 hello 的 piVersion 等于锁定的 SDK 版本、protocolVersion 为 3、
 * 未打开频道的信纸按 Pi 形状回失败（线协议 v3：帧地址即频道地址），stdin EOF
 * 后以退出码 0 退出，以及随包技能落在可执行文件旁（skillsBase 的编译布局）。
 *
 * 用法：先 `bun run build`，再 `bun run smoke:dist`。
 */

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PI_SDK_VERSION } from "../src/version";

const distDir = join(fileURLToPath(new URL("..", import.meta.url)), "dist");
const distBinary = join(distDir, "zu");
// skillsBase 在编译布局里取 `dirname(process.execPath)/skills`，即 dist/skills。
const distSkill = join(distDir, "skills", "todos", "SKILL.md");

const home = mkdtempSync(join(tmpdir(), "pi-harness-dist-smoke-"));
const agentDir = join(home, ".pi", "agent");

const proc = spawn(distBinary, [], {
  stdio: ["pipe", "pipe", "pipe"],
  env: {
    ...process.env,
    HOME: home,
    PI_CODING_AGENT_DIR: agentDir,
    STEER_PI_IDLE_MS: "120000",
    STEER_PI_EXIT_MS: "120000",
  },
});

let stdout = "";
proc.stdout.on("data", (chunk: Buffer) => {
  stdout += chunk.toString("utf8");
});
let stderr = "";
proc.stderr.on("data", (chunk: Buffer) => {
  stderr += chunk.toString("utf8");
});

let failures = 0;
const expect = (condition: boolean, message: string): void => {
  if (condition) {
    console.error(`[smoke:dist] ok: ${message}`);
  } else {
    failures += 1;
    console.error(`[smoke:dist] FAIL: ${message}`);
  }
};

proc.stdin.write('/process {"op":"hello"}\n');
proc.stdin.write('never-opened {"id":"9","type":"get_state"}\n');
proc.stdin.end();

const code = await new Promise<number | null>((resolve) => proc.once("exit", resolve));

const lines = stdout.split("\n").filter((line) => line.length > 0);
expect(lines.length === 2, `stdout 恰好两行（实际 ${lines.length} 行）`);
expect(lines[0]?.startsWith("/process "), "hello 应答带 /process 前缀");
let hello: Record<string, unknown> = {};
try {
  hello = JSON.parse(lines[0]?.slice("/process ".length) ?? "") as Record<string, unknown>;
} catch {
  // 解析失败走下面的断言
}
expect(hello.op === "hello" && hello.ok === true, "hello ok:true");
expect(hello.piVersion === PI_SDK_VERSION, `piVersion === ${PI_SDK_VERSION}（实际 ${String(hello.piVersion)}）`);
expect(hello.protocolVersion === 3, "protocolVersion === 3");
expect(
  lines[1] === 'never-opened {"id":"9","type":"response","command":"get_state","success":false,"error":"session not opened"}',
  "未打开的频道回失败应答（帧地址即频道地址，没有 /sessions/ 前缀）",
);
expect(code === 0, `退出码 0（实际 ${String(code)}）`);
expect(stderr.includes("stdin EOF"), "EOF 收尾日志在 stderr");

// 首个随包技能：没有它，编译产物的 todos 扩展就宣传了一个不存在的技能。
expect(existsSync(distSkill), "dist/skills/todos/SKILL.md 随包");
let skillBody = "";
try {
  skillBody = readFileSync(distSkill, "utf8");
} catch {
  // 缺失已由上面的断言记败
}
expect(skillBody.startsWith("---\n") && skillBody.includes("name: todos"), "技能文件带 frontmatter 且名为 todos");

rmSync(home, { recursive: true, force: true });
if (failures > 0) {
  console.error(`[smoke:dist] ${failures} 项失败`);
  process.exit(1);
}
console.error("[smoke:dist] 全部通过");
