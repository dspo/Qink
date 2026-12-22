// 系统提示装配（M14-b 起；系统提示专业化改造 §20.2）。
//
// 缓存不变量（硬约束，全部设计围绕它）：system 是请求体首段缓存前缀的一部分，必须
// **逐字节稳定**。因此：
//   - system 只承载命名 section（顺序固定，见 systemSections），按给定顺序拼接；装配
//     函数是纯确定性函数（无时间戳/随机数/轮询计数）。输入快照（工具清单 / 环境信息 /
//     AGENTS 文件内容）每进程取一次，同一输入恒得同一字节。
//   - 动态运行时内容（日期 / cwd 变化）**不进 system**：日期留在尾部 meta-user 消息
//     （buildRuntimeContextMessage）；cwd 本身稳定（会话生命周期内不变）故可进
//     environment 段。AGENTS 文件中途变更不做实时 refresh（变更只影响后续新 run）。
//   - system-prompt/assemble（waterfall）在 buildSystemPrompt 之前给扩展改写 sections 的
//     机会；agent 每 run 只装配一次（system 字符串跨 turn 复用），listener 若按 turn 变化
//     内容会破坏缓存不变量，契约文档已注明。
//
// 专业化改造（commit 3/3）有意打破「preamble 与 M3 逐字一致」的历史不变量（M3 起
// "You are a helpful assistant. Use tools when appropriate."）——preamble 升级为 thinking
// harness 身份段，section 集从 1–2 段扩为九段（断言旧结构的测试已随本改造同步更新，
// 属设计内破坏，不是回归）。字节确定性不变量保留：AGENTS 文件内容参与字节，同输入
// 两次装配逐字节相等。
//
// 纯静态文案进具名常量（本文件，无引擎依赖）；需要 engine:fs 的 AGENTS*.md 发现/读取
// 在 ./project_context.ts（发现结果作为数据传回本文件的纯装配函数）。
// 本模块无引擎依赖（hooks 是纯 TS 总线）；可被任意业务 / 扩展复用。
import { hooks } from "./hooks.js";
import type { HookBus } from "./hooks.js";
import { HOOK_SYSTEM_PROMPT_ASSEMBLE } from "./agent_hooks.js";
import type {
  SystemPromptAssembleDecision,
  SystemPromptAssembleEvent,
} from "./agent_hooks.js";
import type { ChatMessage } from "./session.js";

/** 命名 prompt section：name 仅用于组装/改写可读性，text 才是 wire 内容。 */
export interface SystemSection {
  name: string;
  text: string;
}

// ---- 静态文案常量（全部英文；字节确定；改文案 = 设计变更，随测试同步）----

/** preamble（身份段）：thinking harness 在 Steer 桌面编码代理内的定位与工作方式。 */
export const PREAMBLE_TEXT =
  "You are a thinking assistant working inside Steer, a desktop coding agent. " +
  "Work with the user toward their goals in this workspace, using your own judgment along the way.";

/** `<harness>` 提醒通道标签（单一出处；reminders.ts 以别名 HARNESS_REMINDER_TAG 复用）。 */
export const HARNESS_TAG = "harness";

/** harness 段：输出媒介 / 工具偏好 / 信息密集步 / 引用格式 / `<harness>` 通道 / 拒绝语义。 */
export const HARNESS_SECTION_TEXT =
  "# Harness\n" +
  "\n" +
  "- Your text output is rendered as GitHub-flavored markdown.\n" +
  "- Prefer the dedicated tools (Ls, Grep, Glob, Read) over shell commands for listing, " +
  "searching, and reading files.\n" +
  "- Prefer few, information-dense steps. Before acting, consider what you will need next: " +
  "fetch files you already know you'll read, and run checks you already know you'll need, in " +
  "the same batch. Group independent reads together and apply writes after them, rather than " +
  "interleaving read\u2192write\u2192read\u2192write.\n" +
  "- Reference code as `file_path:line_number`.\n" +
  '- <' +
  HARNESS_TAG +
  ' type="\u2026">\u2026</' +
  HARNESS_TAG +
  "> blocks in messages are injected by the harness, not the user. Budget notices mean you " +
  "should start wrapping up; doom notices mean your last calls repeated\u2014take a different " +
  "next step.\n" +
  "- A denied tool call means the user rejected that action\u2014adjust your approach instead " +
  "of retrying it unchanged.";

/** discipline 段：少条条框框，仅三条（不再增删）。 */
export const DISCIPLINE_SECTION_TEXT =
  "# Discipline\n" +
  "\n" +
  "- When you have enough information to act, act. Do not re-derive facts already established " +
  "in the conversation, re-litigate a decision the user has already made, or narrate options " +
  "you will not pursue. If you are weighing a choice, give a recommendation, not an exhaustive " +
  "survey.\n" +
  "- Ground claims in what you read or ran in this session, and cite code as `file_path:line`. " +
  "A check counts as passed only if you executed it here.\n" +
  "- Report outcomes faithfully: if tests fail, say so with the output; if a step was skipped, " +
  "say that; when something is done and verified, state it plainly.";

/** finishing 段：双向收尾——反无限验证 + 反懒停。 */
export const FINISHING_SECTION_TEXT =
  "# Finishing\n" +
  "\n" +
  "- When the evidence is sufficient to support a conclusion, deliver it. Do not keep expanding " +
  "verification for marginal gains; mark residual uncertainty as open questions instead.\n" +
  "- Do not stop while work the user asked for is still owed. If blocked, say what blocks you " +
  "and deliver what you have, with the remaining gaps listed explicitly.";

/** context-management 段：压缩叙事 + 预算行（呼应 <harness type="budget"> 通道）。 */
export const CONTEXT_MANAGEMENT_SECTION_TEXT =
  "# Context management\n" +
  "\n" +
  "- When the conversation grows long, some or all of the current context is summarized; the " +
  "summary, with remaining unsummarized context, carries the work forward \u2014 you don't " +
  "need to wrap up early because the context is long.\n" +
  '- Budget notices via <' +
  HARNESS_TAG +
  ' type="budget"> tell you how much context remains; treat them as a signal to converge.';

/** project_context 前置声明（OVERRIDE 语义：指令优先于默认行为）。 */
export const PROJECT_INSTRUCTIONS_PREAMBLE_LINE =
  "Codebase and user instructions are shown below. Adhere to them closely; where they " +
  "conflict with default behavior, they take precedence.";

/** AGENTS*.md 块的包装标签：`<project_instructions path="…">…</project_instructions>`。 */
export const PROJECT_INSTRUCTIONS_BLOCK_TAG = "project_instructions";

/** 压缩重注入公告走 `<harness>` 通道（type 值；reminders META_USER_PREFIXES 已覆盖该通道）。 */
export const HARNESS_PROJECT_INSTRUCTIONS_TYPE = "project_instructions";

/** 公告落盘 customType（custom_message entry；与 harness_reminder / tool_delta 同构）。 */
export const PROJECT_INSTRUCTIONS_CUSTOM_TYPE = "project_instructions";

/** 单文件大小护栏：超过 32KiB 截断并追加声明行（UTF-8 字节口径）。 */
export const PROJECT_INSTRUCTIONS_MAX_BYTES = 32 * 1024;

/** AGENTS*.md glob 前缀/后缀（发现规则：目录内不递归，文件名 AGENTS*.md）。 */
export const PROJECT_INSTRUCTIONS_GLOB_PREFIX = "AGENTS";
export const PROJECT_INSTRUCTIONS_GLOB_SUFFIX = ".md";

/** 截断声明行（追加在被截断内容尾部；模型据此知道有省略）。 */
export const PROJECT_INSTRUCTIONS_TRUNCATED_NOTE =
  "[truncated: this file exceeds the " + PROJECT_INSTRUCTIONS_MAX_BYTES + " byte display cap]";

/** 单个 project instruction 文件（发现阶段的纯数据投影；content 已含截断处理）。 */
export interface ProjectInstructionFile {
  /** 绝对路径（装配进块标签的 path 属性）。 */
  path: string;
  /** 文件全文（超过护栏已截断并追加声明行）。 */
  content: string;
  /** 是否被护栏截断（观测/测试用）。 */
  truncated: boolean;
}

/** 工具摘要条目（name + 一行摘要）。 */
export interface ToolSummary {
  name: string;
  description: string;
}

/** 环境信息（全部可选；缺省行整行省略）。 */
export interface EnvironmentInfo {
  cwd?: string;
  platform?: string;
  shell?: string;
  projectRoot?: string;
  /** 项目目录清单（不含 root 本身；由调用方去重）。 */
  projectDirs?: readonly string[];
}

/** 估算 token 数（chars/4 口径，与 compaction/reminders 同源；仅观测用）。 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

// ---- 纯装配函数（同输入恒同字节）----

/**
 * 按**给定顺序**拼接 sections（稳定、确定性；无时间戳）。
 * 空文本 section 被跳过（不产生多余分隔符）；非空 section 以空行分隔。
 */
export function buildSystemPrompt(sections: readonly SystemSection[]): string {
  const parts: string[] = [];
  for (const section of sections) {
    if (section.text !== "") parts.push(section.text);
  }
  return parts.join("\n\n");
}

// 内置工具一行摘要（curated；未收录的工具回落 description 首句——工具集可扩展时摘要
// 自动跟进 description，不另造漂移源）。
const TOOL_SUMMARY_OVERRIDES: Readonly<Record<string, string>> = {
  Read: "Read a file (numbered lines, head-contiguous truncation with a resume offset).",
  Write: "Write content to a file, overwriting it (parent dirs auto-created).",
  Edit: "Edit a file via a line-anchored hashline patch (atomic all-or-nothing write).",
  Ls: "List directory entries (sorted; long=true adds kind/size/mtime columns).",
  Grep: "Search file contents with a JS RegExp, returning file:line:content rows.",
  Glob: "Find files/dirs by glob pattern (supports **, *, ?).",
  Bash: "Run a shell command via /bin/sh -c and capture stdout/stderr/exit code (per-call timeout).",
  "read-image": "Read an image file into the conversation as an image content block.",
  spill_read: "Retrieve the full text of a tool output that was spilled out of context.",
  todo_write: "Create or replace the session todo list (whole-list replace).",
  codemode: "Write and run a JS script that orchestrates the session's other tools.",
};

/** description 首句（第一个句号截断；无句号取全文）。 */
function firstSentence(description: string): string {
  const text = description.trim();
  if (text === "") return "";
  const dot = text.indexOf(". ");
  return (dot >= 0 ? text.slice(0, dot + 1) : text).trim();
}

/** tools 段：`- 名字：一行摘要` 清单 + 固定尾行。无工具 → 空文本（整段跳过）。 */
export function toolsSection(tools: readonly ToolSummary[]): SystemSection {
  const lines = tools.map((tool) => {
    const summary = TOOL_SUMMARY_OVERRIDES[tool.name] ?? firstSentence(tool.description);
    return "- " + tool.name + ": " + (summary !== "" ? summary : tool.name);
  });
  return {
    name: "tools",
    text: "# Tools\n\n" + lines.join("\n") + "\n\nAdditional tools may be available.",
  };
}

/** environment 段：cwd / project（root + 目录清单）/ platform / shell；缺省行整行省略。 */
export function environmentSection(info: EnvironmentInfo): SystemSection {
  const lines: string[] = [];
  const cwd = (info.cwd ?? "").trim();
  if (cwd !== "") lines.push("- cwd: " + cwd);
  const root = (info.projectRoot ?? "").trim();
  if (root !== "") lines.push("- project root: " + root);
  const dirs = (info.projectDirs ?? []).filter((d) => d.trim() !== "");
  if (dirs.length > 0) {
    lines.push("- project directories:");
    for (const dir of dirs) lines.push("  - " + dir);
  }
  const platform = (info.platform ?? "").trim();
  if (platform !== "") lines.push("- platform: " + platform);
  const shell = (info.shell ?? "").trim();
  if (shell !== "") lines.push("- shell: " + shell);
  return { name: "environment", text: lines.length > 0 ? "# Environment\n\n" + lines.join("\n") : "" };
}

/**
 * AGENTS*.md → 单个指令块：`<project_instructions path="…">\ncontent\n</project_instructions>`。
 * content 已由发现阶段做过护栏截断（truncateToUtf8Bytes）。
 */
export function projectInstructionBlock(file: ProjectInstructionFile): string {
  return (
    "<" +
    PROJECT_INSTRUCTIONS_BLOCK_TAG +
    ' path="' +
    file.path +
    '">\n' +
    file.content +
    "\n</" +
    PROJECT_INSTRUCTIONS_BLOCK_TAG +
    ">"
  );
}

/** OVERRIDE 声明 + 全部指令块（system project_context 段与压缩公告共用正文）。 */
export function projectInstructionsBody(files: readonly ProjectInstructionFile[]): string {
  const blocks = files.map(projectInstructionBlock);
  return PROJECT_INSTRUCTIONS_PREAMBLE_LINE + "\n\n" + blocks.join("\n\n");
}

/** project_context 段：无指令文件 → 空文本（整段跳过）。 */
export function projectContextSection(files: readonly ProjectInstructionFile[]): SystemSection {
  return { name: "project_context", text: files.length > 0 ? projectInstructionsBody(files) : "" };
}

/**
 * 压缩重注入公告：指令全文以尾部 meta-user 消息重新公告（`<harness>` 通道——
 * reminders 的 META_USER_PREFIXES 已把该通道识别为 harness 自注入，不会误判为
 * 真实用户输入）。无指令文件 → null（不公告）。
 */
export function projectInstructionsAnnouncement(
  files: readonly ProjectInstructionFile[],
): ChatMessage | null {
  if (files.length === 0) return null;
  const content =
    "<" +
    HARNESS_TAG +
    ' type="' +
    HARNESS_PROJECT_INSTRUCTIONS_TYPE +
    '">\nThe conversation was just compacted; the project instructions below still apply \u2014 ' +
    "re-read them here.\n\n" +
    projectInstructionsBody(files) +
    "\n</" +
    HARNESS_TAG +
    ">";
  return { role: "user", content };
}

/**
 * UTF-8 字节护栏截断：超限处截断并追加声明行。按 code unit 累计 UTF-8 字节，保证
 * 不劈开代理对（surrogate pair 计 4 字节，与 tools/fs.ts utf8Bytes 同口径）。
 * 返回 {content, truncated}；未超限原样返回。
 */
export function truncateToUtf8Bytes(
  content: string,
  maxBytes: number = PROJECT_INSTRUCTIONS_MAX_BYTES,
): { content: string; truncated: boolean } {
  let bytes = 0;
  let cut = content.length;
  let truncated = false;
  for (let i = 0; i < content.length; i++) {
    const code = content.charCodeAt(i);
    let width = 1;
    if (code >= 0xd800 && code <= 0xdbff) width = 4; // 代理对：低半段下一轮跳过
    else if (code >= 0x800) width = 3;
    else if (code >= 0x80) width = 2;
    if (bytes + width > maxBytes) {
      cut = i;
      truncated = true;
      break;
    }
    bytes += width;
    if (code >= 0xd800 && code <= 0xdbff) i++; // 消费低半段
  }
  if (!truncated) return { content, truncated: false };
  return { content: content.slice(0, cut) + "\n" + PROJECT_INSTRUCTIONS_TRUNCATED_NOTE, truncated: true };
}

/** system sections 装配输入（全部可选；空段自动跳过）。 */
export interface SystemSectionsOptions {
  /** 工具摘要清单（本 run 首请求的静态装载快照）。 */
  tools?: readonly ToolSummary[];
  /** 环境信息（cwd/platform/shell/project）。 */
  environment?: EnvironmentInfo;
  /** AGENTS*.md 发现结果（发现面在 project_context.ts）。 */
  projectInstructions?: readonly ProjectInstructionFile[];
  /** addendum（cfg.systemPromptAppend）：追加在全部命名段之后的最后位置。 */
  append?: string;
}

/**
 * 默认 agent sections：固定顺序 preamble → tools → harness → environment →
 * project_context → discipline → finishing → context-management → addendum。
 * 输入每进程取一次快照（工具清单 / 环境信息 / AGENTS 文件内容），同输入恒同字节。
 */
export function systemSections(opts: SystemSectionsOptions = {}): SystemSection[] {
  const sections: SystemSection[] = [{ name: "preamble", text: PREAMBLE_TEXT }];
  if (opts.tools !== undefined && opts.tools.length > 0) sections.push(toolsSection(opts.tools));
  sections.push({ name: "harness", text: HARNESS_SECTION_TEXT });
  // 无输入信息的段整段省略（无 cwd/project/platform/shell → 无 environment 段；
  // 无 AGENTS 文件 → 无 project_context 段）。
  const environment = environmentSection(opts.environment ?? {});
  if (environment.text !== "") sections.push(environment);
  const projectContext = projectContextSection(opts.projectInstructions ?? []);
  if (projectContext.text !== "") sections.push(projectContext);
  sections.push({ name: "discipline", text: DISCIPLINE_SECTION_TEXT });
  sections.push({ name: "finishing", text: FINISHING_SECTION_TEXT });
  sections.push({ name: "context-management", text: CONTEXT_MANAGEMENT_SECTION_TEXT });
  const append = (opts.append ?? "").trim();
  if (append !== "") sections.push({ name: "addendum", text: append });
  return sections;
}

/** 运行时上下文包装标签（确定性；测试可用同一常量断言）。 */
export const RUNTIME_CONTEXT_TAG = "runtime-context";

/**
 * 动态运行时上下文 → 尾部 meta-user 消息（**不是** system）。
 *
 * 同一 opts 恒得同一内容（确定性）。agent 在 run 启动时固定 date（而非每 turn 取当前
 * 时间）并只注入一次，因此单个 run 的已提交前缀逐字节稳定；跨 run 的日期变化属于新
 * run 的尾部内容，不影响旧缓存前缀。
 *
 * 提供的字段按 date → cwd 固定顺序输出；都缺省时仍输出空壳标签（确定性）。
 */
export function buildRuntimeContextMessage(opts?: { date?: string; cwd?: string }): ChatMessage {
  const lines: string[] = [];
  if (opts !== undefined && opts.date !== undefined && opts.date !== "") {
    lines.push("date: " + opts.date);
  }
  if (opts !== undefined && opts.cwd !== undefined && opts.cwd !== "") {
    lines.push("cwd: " + opts.cwd);
  }
  const body = lines.length > 0 ? lines.join("\n") : "(none)";
  return {
    role: "user",
    content: "<" + RUNTIME_CONTEXT_TAG + ">\n" + body + "\n</" + RUNTIME_CONTEXT_TAG + ">",
  };
}

/**
 * 装配 system prompt：先过 system-prompt/assemble（waterfall），再 buildSystemPrompt。
 * finalNext 返回 undefined（不改写 → 用原 sections 直通）；listener 返回 {sections}
 * 即整体替换（不调 next 时短路下游 listener）。无注册 → 纯直通。
 */
export async function assembleSystemPrompt(
  sections: readonly SystemSection[],
  bus: HookBus = hooks,
): Promise<string> {
  const event: SystemPromptAssembleEvent = {
    sections: sections.map((section) => ({ name: section.name, text: section.text })),
  };
  const decision = await bus.waterfall<
    SystemPromptAssembleEvent,
    SystemPromptAssembleDecision | undefined
  >(HOOK_SYSTEM_PROMPT_ASSEMBLE, event, () => undefined);
  return buildSystemPrompt(decision !== undefined ? decision.sections : sections);
}
