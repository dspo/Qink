/**
 * 测试预载：测试不碰开发机上的真实状态目录，也不读真实的 agent 目录。
 *
 * zuStateDir() 先认 STEER_STATE_DIR（应用拉起后端时注入，指向 ~/.steer），没有
 * 才按 agent 目录派生。开发机的 shell 若也导出了它，起真会话的测试就会把后台
 * 任务、计划写进真实状态目录——任务 id 顺着已有记录往后排，断言隔次就红。
 * 所有测试文件加载前把它摘掉：状态根一律按用例自己的临时目录派生，用例之间
 * 互不相干。确实要验证环境变量取值的用例（settings）自己设、自己还。
 *
 * 缺省的 agent 目录同理（PI_CODING_AGENT_DIR 没设时是 ~/.pi/agent，里面有密钥）：
 * 指到一个临时目录，没显式传 agent 目录的调用落在这里，按它派生的状态根
 * （<agent 目录>/../zu）也落在同一个临时目录里。
 *
 * 也不继承开发机的模型凭据（issues-1209 issue_6 / issue_8）：ANTHROPIC_API_KEY
 * 之类的 provider 环境变量会让 SDK 把带凭据的内置 provider 当作可用模型——
 * 空模型目录的冒烟读到内置目录，真 SDK 测试里假 provider 的模型被默认模型
 * 顶掉（子会话零输出）。清理名单见 test-env.ts。
 *
 * 根目录的 `bun test` 不经过 pi-harness/bunfig.toml，所以根 bunfig.toml 也挂
 * 了本文件。
 */
import { afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sanitizeTestEnv } from "./test-env";

sanitizeTestEnv();

const home = mkdtempSync(join(tmpdir(), "steer-test-home-"));
const agent = join(home, "agent");
mkdirSync(agent, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agent;
// bun test 的 worker 退出时不保证触发进程的 exit 事件：每个测试文件收尾时清空
// 内容（目录本身留着，同 worker 的后续文件照常往里写）
afterAll(() => {
  for (const name of readdirSync(home)) {
    rmSync(join(home, name), { recursive: true, force: true });
  }
  mkdirSync(agent, { recursive: true });
});
