/**
 *  slash.ts 的移植：composer 的斜杠命令。命令表的大头在会话自己
 * 广告的命令（get_commands，扩展/模板/技能）；宿主本地执行的只留这条线上
 * 做得到的五个：/model（开模型菜单）、/thinking（循环档位）、/compact
 * （Pi 原生 compact 命令）、/quit（经外壳通道关本 sheet）、/rename
 * （Pi 原生 set_session_name，harness 路由为 custom 标题来源）。nsh 的 /clear、
 * /new、/resume 依赖外壳的视图与搜索通道（docs/pi-harness-frontend.md §5.3），
 * 这条线上不画。
 * 其余一律原样进 prompt，由 Pi 自己的分发器决定。本地命令的描述不在模块求值
 * 时取——那时 main.tsx 的 followSystemLocale() 还没跑，非中文系统会拿到中文；
 * 在 slashCandidates() 调用时按当前语言现取，切换 locale 即生效。
 */
import { signal } from "@preact/signals-core";
import { closeSheet } from "../bridge/shell";
import { K, t } from "../ui/i18n";
import { compactSession, noteSession, renameSession, send, setThinkingLevel, viewFor, type SessionThinkingLevel } from "../store/sessions";

/** `/model` 命令落到模型菜单：开一次，然后清掉请求 */
export const openModelMenuRequest = signal<string | null>(null);

export type SlashOutcome = { kind: "local" } | { kind: "prompt" };

export interface SlashCommand {
  name: string;
  description: string;
  kind: "local" | "prompt";
}

/** 没有活会话档位梯时 pi 的固定循环序（低到高） */
const THINKING_ORDER: SessionThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** 会话自己的梯优先（按模型 clamp 过的），没有才用固定序 */
function nextThinkingLevel(sessionId: string, level: string): SessionThinkingLevel {
  const ladder = (viewFor(sessionId)?.configOptions.find((option) => option.id === "thought_level")?.options ?? [])
    .map((option) => option.value as SessionThinkingLevel)
    .filter(Boolean);
  if (ladder.length > 0) {
    const at = ladder.indexOf(level as SessionThinkingLevel);
    return ladder[(at + 1) % ladder.length] ?? ladder[0];
  }
  const at = THINKING_ORDER.indexOf(level as SessionThinkingLevel);
  return THINKING_ORDER[(at + 1) % THINKING_ORDER.length];
}

/** 本地命令只有名字与类别：描述在取候选时按当前语言现取（模块求值时语言未就绪） */
const LOCAL_COMMANDS: Array<{ name: string; kind: "local" }> = [
  { name: "model", kind: "local" },
  { name: "thinking", kind: "local" },
  { name: "compact", kind: "local" },
  { name: "quit", kind: "local" },
  { name: "rename", kind: "local" },
];

/** 本地命令的一条，描述按当前语言现取 */
function localCommand(name: string): SlashCommand {
  return {
    name,
    description:
      name === "model" ? t(K.slash.model)
      : name === "thinking" ? t(K.slash.thinking)
      : name === "quit" ? t(K.slash.quit)
      : name === "rename" ? t(K.slash.rename)
      : t(K.slash.compact),
    kind: "local",
  };
}

/**
 * 子序列模糊分（term 与 name 都已是小写）：term 的字符按序出现在 name 里才
 * 匹配（缺一处即 null）。命中本身计 1 分；连续命中（上一个命中位 +1）加 3、
 * 词首（名字开头或 `-/_.` 分隔之后）加 4、整串前缀再加 6——前缀是补全场景
 * 的主路径，分差要压得过散命中。
 */
export function slashFuzzyScore(name: string, term: string): number | null {
  if (!term) return 0;
  let score = 0;
  let at = 0;
  let previous = -2;
  for (const ch of term) {
    const found = name.indexOf(ch, at);
    if (found === -1) return null;
    score += 1;
    if (found === previous + 1) score += 3;
    if (found === 0 || /[-_.]/.test(name[found - 1] ?? "")) score += 4;
    previous = found;
    at = found + 1;
  }
  if (name.startsWith(term)) score += 6;
  return score;
}

/** 本地命令的加权：同等匹配质量时宿主自家的五个先出（压得过散命中，压不过整串前缀） */
const LOCAL_WEIGHT = 4;

/**
 * 候选：本地命令加会话广告的命令（按名字去重，先到先得——本地天然在前）。
 * 空 term 返回全部（本地在前）；非空按模糊分降序（Array#sort 稳定，同分保持
 * 本地在前的原序）。大小写不敏感：term 与命令名都折小写再比。
 */
export function slashCandidates(query: string, sessionId?: string | null): SlashCommand[] {
  const term = query.replace(/^\//, "").trim().toLowerCase();
  const advertised = (sessionId ? viewFor(sessionId)?.commands ?? [] : []).map((command) => ({
    name: command.name,
    description: command.description ?? "",
    kind: "prompt" as const,
  }));
  const seen = new Set<string>();
  const all = [
    ...LOCAL_COMMANDS.map((command) => localCommand(command.name)),
    ...advertised.filter((command) => !LOCAL_COMMANDS.some((local) => local.name === command.name)),
  ].filter((command) => (seen.has(command.name) ? false : (seen.add(command.name), true)));
  if (!term) return all;
  const scored: Array<{ command: SlashCommand; score: number }> = [];
  for (const command of all) {
    const score = slashFuzzyScore(command.name.toLowerCase(), term);
    if (score === null) continue;
    scored.push({ command, score: score + (command.kind === "local" ? LOCAL_WEIGHT : 0) });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map((entry) => entry.command);
}

/** 跑一条斜杠草稿（带前导 /） */
export async function runSlash(sessionId: string, draft: string): Promise<SlashOutcome> {
  const text = draft.trim();
  const name = text.slice(1).split(/\s+/)[0]?.toLowerCase() ?? "";
  if (!name) return { kind: "prompt" };
  // /quit 与 Pi TUI 同款精确匹配（trim 后恰好 /quit 才触发）：关本 sheet，
  // 外壳的关闭路径随即释放会话 runtime（会话文件保留）。带参数或大小写不同
  // （/quit foo、/QUIT）不触发，落到末尾统一的 prompt 出口——Pi TUI 里它们
  // 也是落进 session.prompt，Pi SDK 不认识 quit，与其余未知斜杠同路
  if (name === "quit") {
    if (text === "/quit") {
      await closeSheet();
      return { kind: "local" };
    }
  } else if (name === "rename") {
    // 改名需要名字：有名字走 set_session_name（应答驱动回画）；没名字
    // 给用法提示，不进 prompt——残缺命令不该喂给模型。失败（后端死/
    // 拒绝）也落一条 note，别让用户的输入凭空消失
    const arg = text.replace(/^\/rename\s*/i, "").trim();
    if (arg) {
      void renameSession(sessionId, arg).then((ok) => {
        if (!ok) noteSession(sessionId, t(K.slash.renameFailed));
      });
    } else {
      noteSession(sessionId, t(K.slash.renameUsage));
    }
    return { kind: "local" };
  } else if (LOCAL_COMMANDS.some((command) => command.name === name)) {
    await runLocal(sessionId, name);
    return { kind: "local" };
  }
  send(text);
  return { kind: "prompt" };
}

async function runLocal(sessionId: string, name: string): Promise<void> {
  switch (name) {
    case "model":
      openModelMenuRequest.value = sessionId;
      return;
    case "thinking": {
      const level = viewFor(sessionId)?.thinkingLevel ?? "off";
      void setThinkingLevel(sessionId, nextThinkingLevel(sessionId, level));
      return;
    }
    case "compact":
      await compactSession(sessionId);
      return;
    default:
      return;
  }
}
