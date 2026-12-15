/**
 * zu 进程自配的 Pi 环境：agent 目录变量（PI_CODING_AGENT_DIR）与 run 的工作目录。
 *
 * PI_CODING_AGENT_DIR 是 Pi SDK（@earendil-works/pi-coding-agent）的变量，SDK 在
 * **import 时**就读它：dist/utils/tools-manager.js 顶层 `const TOOLS_DIR = getBinDir()`
 * 经 index.js → core/tools/index.js → grep.js / find.js 被静态引入，求值即落定；
 * 其余读点（ModelRegistry / AuthStorage / SettingsManager 的构造器缺省、
 * sdk.js 的 getAgentDir）都在调用时。ESM 的 import 会被提升，所以这份赋值必须放在
 * 一个**最先 import** 的独立模块里——main.ts 第一行 import 本模块，任何 SDK 模块都
 * 排在它后面（bun build 的 bundle 按同一求值序平铺，侧效模块不会被摇掉）。
 *
 * 宿主不再替它算（旧宿主 PiSessionLink::piHostEnv 已删，插件 shell 不注入）：缺省 =
 * STEER_PI_AGENT_DIR（宿主 / 用户 shell 可指），再缺省 ~/.pi/agent。已经显式设了的
 * PI_CODING_AGENT_DIR 原样保留——它是 SDK 自己的变量，优先于本项目的约定名。
 */

import { homedir } from "node:os";
import { join } from "node:path";

/** Pi SDK 读的 agent 目录变量（dist/config.js 的 ENV_AGENT_DIR，APP_NAME 为 pi 时） */
export const PI_AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";

/** 本项目约定名的覆盖键：只作为 PI_CODING_AGENT_DIR 缺省的来源，SDK 不认识它 */
export const STEER_PI_AGENT_DIR_ENV = "STEER_PI_AGENT_DIR";

/** ~/.pi/agent：SDK 自己的缺省（config.js getAgentDir），这里复述一遍是为了缺省可断言 */
export function defaultPiAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env[STEER_PI_AGENT_DIR_ENV]?.trim();
  return explicit ? explicit : join(homedir(), ".pi", "agent");
}

/**
 * 保证 PI_CODING_AGENT_DIR 有值（幂等）：已设就原样返回，没设把缺省写进去。
 * 本模块求值时调一次（必须先于任何 SDK import，见文件头）；测试传自己的 env 对象。
 */
export function ensurePiAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  const current = env[PI_AGENT_DIR_ENV]?.trim();
  if (current) return current;
  const dir = defaultPiAgentDir(env);
  env[PI_AGENT_DIR_ENV] = dir;
  return dir;
}

/**
 * run 子命令（裸 zu / zu run）的工作目录：default 会话的 cwd 就是进程工作目录——
 * 旧宿主把 sidecar 的工作目录设成家目录，现在它自己设。其他子命令（launch /
 * send / dispatch…）不动：它们按调用方的工作目录解释相对路径。
 */
export function enterRunCwd(): string {
  const home = homedir();
  process.chdir(home);
  return home;
}

ensurePiAgentDir();
