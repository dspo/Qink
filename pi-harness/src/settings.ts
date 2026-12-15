/**
 * 应用的 `settings.json`，装配层只读。
 *
 * 应用是唯一的写者，位置 `~/.steer/settings.json`；装配层只需要扩展开关。
 * 读取刻意宽容：文件缺失、写了一半或是坏的（应用原子写，但手工编辑也
 * 算合理输入）绝不能阻止会话启动——一律当作「没有扩展被关掉」。
 *
 * 同一状态根将来也给子代理存储用（`zuStateDir(agentDir)/subagents`），所以
 * 派生逻辑共享。
 *
 * 环境变量按本项目的 `STEER_*` 约定改名：旧时代的 `ZU_STATE_DIR` 已
 * 不再读取，应用拉起后端时应注入 `STEER_STATE_DIR`。
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ZuExtensionSettings } from "./registry";

/** 应用在状态目录里的设置文件名。 */
export const ZU_SETTINGS_FILE = "settings.json";

/** 聊天容器的会话目录名（状态根下）：open 不带 cwd 时的回退落点 */
export const CHAT_DIR_NAME = "__chat__";

/**
 * 应用的状态根，正常是 `~/.steer`。应用拉起后端时注入 `STEER_STATE_DIR`；
 * agent 目录派生是独立运行与旧调用方的兜底。
 */
export function zuStateDir(agentDir: string = getAgentDir()): string {
  const explicit = process.env.STEER_STATE_DIR?.trim();
  return explicit ? explicit : join(agentDir, "..", "zu");
}

/**
 * 聊天容器的会话工作目录：`<STEER_STATE_DIR 或 ~/.steer>/__chat__`。
 *
 * channel.open 的 params.cwd 为空时的回退（宿主的聊天 sheet 不替 sidecar 算 cwd，
 * WebAppSheet 传空串）：旧宿主 PiSessionLink::open 展开后自己拼 `stateRoot()/__chat__`
 * 再传给后端，v3 起归 harness——复用器的 open 路径在 params.cwd 为空时调它。
 * 与 zuStateDir 同源读 STEER_STATE_DIR；没注入时聊天容器落 ~/.steer 而不是
 * zuStateDir 的 agent 目录派生（宿主的状态根缺省就是 ~/.steer，两边对得上）。
 */
export function chatCwd(): string {
  const explicit = process.env.STEER_STATE_DIR?.trim();
  return join(explicit ? explicit : join(homedir(), ".steer"), CHAT_DIR_NAME);
}

/**
 * 每个会话建立时读一次扩展开关。
 *
 * 只解释 `disabledExtensions`：一个数组，字符串条目是扩展名。其余情况
 * （文件缺失、JSON 坏了、字段不是数组、条目不是字符串）一律忽略而不抛——
 * 未知键留在 `raw` 里，留给将来读自己设置键的扩展。
 *
 * `stateDir` 缺省按 `agentDir` 派生；已经自己推导过状态根的调用方（子代理
 * runner 的 `host.stateDir`）显式传入，保证开关与计划存储读自同一个根。
 */
export async function readZuSettings(
  agentDir: string = getAgentDir(),
  stateDir: string = zuStateDir(agentDir),
): Promise<ZuExtensionSettings> {
  const raw = readRawSettings(join(stateDir, ZU_SETTINGS_FILE));
  const disabled = new Set<string>();
  const listed = raw["disabledExtensions"];
  if (Array.isArray(listed)) {
    for (const name of listed) {
      if (typeof name === "string" && name.trim().length > 0) disabled.add(name.trim());
    }
  }
  return { disabled, raw };
}

/** 文件作为一个对象；成不了对象时给 `{}`。 */
function readRawSettings(path: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  return parsed as Record<string, unknown>;
}
