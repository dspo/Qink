/**
 * `zu` 的 argv 分发表：子命令 → 各自的模块。
 *
 * `zu`（无参数）= `zu run`（协议 sidecar；宿主拉起路径）；stdin 是 TTY 时
 * 先打一行 stderr 提示再进 run。未知子命令 exit 2，附合法清单与「是不是
 * 想要 …?」建议（编辑距离最近的合法项）。help/version 是纯展示，退出码 0。
 */

import { runDispatch } from "./headless";
import { runLaunch } from "./launch";
import { AGENT_KEYS } from "./picker";
import { runModels } from "./models";
import { enterRunCwd } from "../pi-env";
import { runRunProtocol } from "../run";
import { runSend } from "./send";
import { PI_SDK_VERSION } from "../version";

/**
 * zu 自身版本——**构建期注入**（pi-harness/scripts/build.mjs 经 bun build
 * --define 写入，推导与 main 的 bundle git-tag 单一事实源同用
 * script/bundle/version.ts，th_A7YDBQ：源码硬编码会跟 bundle 版本号分叉）。
 * dev 直跑（bun src/main.ts）没有 define，回落 "dev"。
 */
declare const ZU_BUILD_VERSION: string | undefined;

export function zuVersion(): string {
  return typeof ZU_BUILD_VERSION !== "undefined" ? ZU_BUILD_VERSION : "dev";
}

/** 分发表认的子命令（help/version 是展示别名，不算业务子命令）。 */
export const ZU_SUBCOMMANDS = ["run", "launch", "models", "send", "dispatch"] as const;

export type ZuSubcommand = (typeof ZU_SUBCOMMANDS)[number];

const DISPLAY_SUBCOMMANDS = [...ZU_SUBCOMMANDS, "help", "version"] as const;

export function zuVersionLine(): string {
  return `zu ${zuVersion()} (pi-coding-agent ${PI_SDK_VERSION})`;
}

export function zuUsageText(): string {
  return [
    "zu — pi-coding-agent 的进程门户",
    "",
    "用法：zu <子命令> [参数]",
    "",
    "子命令：",
    "  run        协议 sidecar（默认；宿主经 stdin/stdout 行协议驱动）",
    "  launch     启动 agent CLI（" + AGENT_KEYS.join("|") + "），注入凭据与模型配置",
    "             旗标：--agent <a> --provider <p> --model <id> --cwd <dir>",
    "                   --pty --socket/-S <path>（仅 --pty）",
    "             `--` 之后的参数原样传给被启的 agent",
    "             真终端下未同时显式 --provider+--model 时出引导 picker：",
    "             显式旗标跳对应步（-- claude 只跳 agent 步），缺省仅预选",
    "  models     [--agent a] [--json] 列出协议过滤后的 provider×model 与凭据徽标",
    "  send       [--session <id|latest|<agent>>] [--clear-buffer] <text…>",
    "             向 --pty 会话的输入区注入一段文本（clearBuffer 先清输入区）",
    "  dispatch   headless 一次性派遣（--json/--subagent/--model/--max-turns…）",
    "  help       本说明；version 版本行",
    "",
    "无参数 = run。交互式启动用 zu launch（真终端下出 picker）。",
  ].join("\n");
}

/**
 * 与输入最像的合法子命令：编辑距离 ≤ 2 才建议（3 个字母的子命令，阈值 2
 * 已经很宽容）；并列时取先出现的。纯函数，单测覆盖。
 */
export function nearestSubcommand(input: string, valid: readonly string[] = DISPLAY_SUBCOMMANDS): string | undefined {
  let best: string | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of valid) {
    const distance = editDistance(input.toLowerCase(), candidate);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = candidate;
    }
  }
  return bestDistance <= 2 ? best : undefined;
}

/** Levenshtein 编辑距离（两行 DP，无外部依赖）。 */
function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const substitution = previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1);
      current.push(Math.min(previous[j]! + 1, current[j - 1]! + 1, substitution));
    }
    previous = current;
  }
  return previous[b.length]!;
}

/** 未知子命令的 stderr 报告（人话面向用户，exit 2）。 */
export function unknownSubcommandMessage(input: string): string {
  const lines = [`未知的 zu 子命令：${input}`, `合法子命令：${DISPLAY_SUBCOMMANDS.join(", ")}`];
  const suggestion = nearestSubcommand(input);
  if (suggestion !== undefined) lines.push(`是不是想要 ${suggestion}?`);
  return lines.join("\n");
}

/**
 * 分发入口：argv[0] 是子命令（缺省 = run）。返回进程退出码（run 模式的
 * Promise 不 resolve，由 shutdown 的 process.exit 收尾）。
 *
 * run（含裸 zu）先进家目录再起协议：default 会话的 cwd 是进程工作目录，旧宿主
 * 把 sidecar 的工作目录设成家目录，现在归它自己设（pi-env.ts 的 enterRunCwd）。
 */
export async function routeZuArgv(argv: string[]): Promise<number> {
  const head = argv[0];
  if (head === undefined) {
    // 裸 `zu` = run；只提示不分发，协议 stdin 一到就位即接管。
    if (process.stdin.isTTY) {
      process.stderr.write("已进入 run 协议模式；交互启动用 zu launch，子命令见 zu -h\n");
    }
    enterRunCwd();
    return runRunProtocol([]);
  }
  const rest = argv.slice(1);
  switch (head) {
    case "run":
      // 参数不合法时 runRunProtocol 自己拒（exit 2）——那条路不动工作目录
      if (rest.length === 0) enterRunCwd();
      return runRunProtocol(rest);
    case "launch":
      return runLaunch(rest);
    case "models":
      return runModels(rest);
    case "send":
      return runSend(rest);
    case "dispatch":
      return runDispatch(rest);
    case "-h":
    case "--help":
    case "help":
      process.stdout.write(`${zuUsageText()}\n`);
      return 0;
    case "--version":
    case "version":
      process.stdout.write(`${zuVersionLine()}\n`);
      return 0;
    default:
      process.stderr.write(`${unknownSubcommandMessage(head)}\n`);
      return 2;
  }
}
