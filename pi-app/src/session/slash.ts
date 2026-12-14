/**
 * composer 的斜杠命令。命令表的大头在会话自己
 * 广告的命令（get_commands，扩展/模板/技能）；宿主本地执行的只留这条线上
 * 做得到的五个：/model（开模型菜单；带 provider/id 参数直调 set_model）、
 * /thinking（循环档位；带参数 set 到指定档）、/compact
 * （Pi 原生 compact 命令；可附自定义指令，Pi TUI parity）、/quit（经外壳通道关本 sheet）、/rename
 * （Pi 原生 set_session_name，harness 路由为 custom 标题来源）。参考设计里的 /clear、
 * /new、/resume 依赖外壳的视图与搜索通道（docs/pi-harness-frontend.md §5.3），
 * 这条线上不画。
 * 其余一律原样进 prompt，由 Pi 自己的分发器决定。本地命令的描述不在模块求值
 * 时取——那时 main.tsx 的 followSystemLocale() 还没跑，非中文系统会拿到中文；
 * 在 slashCommands()（补全源底表）与 runSlash() 调用时按当前语言现取，切换
 * locale 即生效。
 */
import { signal } from "@preact/signals-core";
import { closeSheet } from "../bridge/shell";
import { K, t } from "../ui/i18n";
import {
  chooseSessionModel,
  compactSession,
  noteSession,
  renameSession,
  send,
  setThinkingLevel,
  viewFor,
  type SessionThinkingLevel,
} from "../store/sessions";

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

/**
 * 会话自己的档位梯优先（按模型 clamp 过的 thought_level 选择器），没有才用
 * 固定序。/thinking 的参数候选（补全）与用法校验（runSlash）共用这一份梯，
 * 和循环档位的 nextThinkingLevel 同源。
 */
export function thinkingLevels(sessionId: string): SessionThinkingLevel[] {
  const ladder = (viewFor(sessionId)?.configOptions.find((option) => option.id === "thought_level")?.options ?? [])
    .map((option) => option.value as SessionThinkingLevel)
    .filter(Boolean);
  return ladder.length > 0 ? ladder : THINKING_ORDER;
}

/** 会话梯内循环到下一档 */
function nextThinkingLevel(sessionId: string, level: string): SessionThinkingLevel {
  const ladder = thinkingLevels(sessionId);
  const at = ladder.indexOf(level as SessionThinkingLevel);
  return ladder[(at + 1) % ladder.length] ?? ladder[0];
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
 * 全量命令清单（补全源的 options 底表）：本地命令加会话广告的命令（按名字
 * 去重，先到先得——本地天然在前）。模糊过滤与排序交给 CodeMirror 的
 * autocomplete 内核（fuzzy 匹配 + boost），这里只负责枚举与去重。描述仍按
 * 当前语言现取（模块求值时语言未就绪）。
 */
export function slashCommands(sessionId?: string | null): SlashCommand[] {
  const advertised = (sessionId ? viewFor(sessionId)?.commands ?? [] : []).map((command) => ({
    name: command.name,
    description: command.description ?? "",
    kind: "prompt" as const,
  }));
  const seen = new Set<string>();
  return [
    ...LOCAL_COMMANDS.map((command) => localCommand(command.name)),
    ...advertised.filter((command) => !LOCAL_COMMANDS.some((local) => local.name === command.name)),
  ].filter((command) => (seen.has(command.name) ? false : (seen.add(command.name), true)));
}

/**
 * 斜杠命令的参数：命令名后必须隔一段空白才算参数（`/model x` → "x"；
 * `/modelx` → ""，是未知命令不是带参 model），取命令名之后的全量文本再 trim。
 */
function slashArgument(text: string, name: string): string {
  if (!text.toLowerCase().startsWith(`/${name}`)) return "";
  const rest = text.slice(1 + name.length);
  return /^\s/.test(rest) ? rest.trim() : "";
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
  } else if (name === "model" || name === "thinking") {
    // 带参走参数纪律：/model <arg> 的 arg 是 provider/id 全名（参数补全插进
    // 来的就是全名）——直接调换模型（set_model），失败（后端死/拒绝）照
    // /rename 的模式落一条 note，别让输入凭空消失；形状不对（没有斜杠）落
    // 用法注记，不进 prompt。/thinking <arg> 的档位必须在会话自己的梯里
    // （configOptions 优先，缺省固定梯）——合法直接 set；非法落用法注记
    // （带当前梯）。无参保持原行为：走 runLocal 开模型菜单/循环档位（零变化）
    const arg = slashArgument(text, name);
    if (arg) {
      if (name === "model") {
        const slash = arg.indexOf("/");
        const provider = slash > 0 ? arg.slice(0, slash).trim() : "";
        const modelId = slash > 0 ? arg.slice(slash + 1).trim() : "";
        if (provider && modelId) {
          void chooseSessionModel(sessionId, provider, modelId).then((ok) => {
            if (!ok) noteSession(sessionId, t(K.slash.modelFailed));
          });
        } else {
          noteSession(sessionId, t(K.slash.modelUsage));
        }
      } else {
        const level = arg.toLowerCase();
        const ladder = thinkingLevels(sessionId);
        if (ladder.includes(level as SessionThinkingLevel)) {
          void setThinkingLevel(sessionId, level as SessionThinkingLevel);
        } else {
          noteSession(sessionId, t(K.slash.thinkingUsage, { levels: ladder.join(" / ") }));
        }
      }
      return { kind: "local" };
    }
    await runLocal(sessionId, name);
    return { kind: "local" };
  } else if (name === "compact") {
    // Pi TUI parity（/compact [instructions]）：参数纪律与 /model 同款——
    // 命令名后隔空白才算指令，经 RPC customInstructions 透传给 harness 的
    // session.compact（摘要 LLM 调用带上用户指令）。裸 /compact 不带字段，
    // 现状不变。拒绝（空会话/已压缩等）照 SDK 契约落 view.error（页脚
    // QuietLine），不夹带排队语义
    const arg = slashArgument(text, "compact");
    await compactSession(sessionId, arg || undefined);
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
    default:
      return;
  }
}
