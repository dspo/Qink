#!/usr/bin/env node
// 脚本化的 Pi 测试后端：按真实线协议（docs/pi-harness-protocol.md）说话，
// 让真实前端页面脱离模型与凭据做端到端验证。只依赖 Node 内置模块，
// 用 node 直接运行；宿主用环境变量 STEER_PI_HARNESS 指向它。
//
// 与真实实现（pi-harness/src/mux.ts、runtime.ts、subagent-mirror.ts）的行为对照：
//   - 一行一帧：「路由 + 空格 + JSON」，UTF-8；stdout 只有协议，日志走 stderr；
//   - 控制面 /process：hello / open / close / status。open 幂等：先按序重放在途一轮的
//     事件行（agent_start 起记、agent_settled 止清空，8 MiB 上限，对照
//     runtime.ts 的 recordTurnLine/turnReplayLines），再重发未决界面请求，
//     最后应答 open；
//   - 会话路由 /sessions/<id>：只服务 open 过的会话，未 open 的回 Pi 形状的
//     失败应答（与 mux.replySessionFailure 同形）；无路由的行落到 default 会话；
//   - `subsession:<captainId>/<runId>` 是**只读镜像地址**（subagent-mirror.ts，
//     决策记录 Q46）：镜像在复用器表里独立占一项，open 不带 progress、close 立即
//     释放且不碰 captain，status/activity 从名册记录现算，写面统一回
//     "read-only subagent session"（见下方「只读镜像通道」一节）；
//   - prompt 在受理时就应答（带 disposition），流式内容走事件；
//   - 事件用 Pi 的线上形式（toJsonEvent 之后）：message_update 只带 usage 与
//     assistantMessageEvent（不带累计消息），toolcall_start 补 id 与 toolName；
//   - 事件时序对照真实源码（SDK 的 agent-loop.js 与 AgentSession 的
//     _handleAgentEvent）：agent_start → turn_start → 用户消息
//     message_start/message_end → 助手消息 message_start/若干
//     message_update/message_end → 工具事件与工具结果消息（也走
//     message_start/message_end）→ turn_end → 下一 turn（turn_start 起重复）→
//     agent_end（messages 是本 run 的全部消息）→ agent_settled。常规消息落盘
//     不发 entry_appended（真实 Pi 的 _handleAgentEvent 在 message_end 只调
//     appendMessage，不发事件）；entry_appended 只对特殊条目发出——本后端里
//     就是 custom: 剧本的扩展自定义条目（对照 session-manager 的
//     appendCustomEntry）。条目只在 get_entries 快照里可见，且其中的消息与
//     线上 message_end 的是同一个对象（timestamp 一致，前端靠它对齐实时行
//     与快照条目）。中止时助手消息以 stopReason "aborted" 结束，turn_end 的
//     toolResults 为空，run 到此为止、不消化队列（与真实 loop 一致）。排队的
//     steering / followUp 各成一个后续 turn（turn_start 起），也与真实 loop 一致。
//
// 与真实 runtime 的已知差异（刻意的简化，测试前端不需要更多）：
//   - 会话状态只在内存：close 即丢弃（真实 mux 保留 id/cwd 供休眠后重新附着）；
//   - 无会话文件落盘，get_state 不返回 sessionFile；
//   - confirm / input 剧本的界面请求发在助手消息之前、不包在工具执行里：真实
//     后端的这类请求来自工具执行期间的扩展；
//   - 子代理中止的「稍后落定」由名册读取触发（Q45）：真后端由 runner 返回时
//     `settle()`，这里没有 runner。可观测语义两边同构（已 started 的行受理后应答
//     仍是 running、能力位当场收回、queued 行同步落定），只是终态写入的时机不同。
//   - 镜像没有子会话对象：不发 Pi 事件行（幂等 open 无东西可重放），页面转录靠
//     get_entries 快照；get_state 不返 sessionFile（本后端不落盘）。
//
// 剧本按 prompt 的 message 前缀选择，文本完全确定（不含随机）：
//   默认 / text:     纯文本一轮（标题、列表、表格、围栏代码块、行内代码）
//   tools:           真实 bash 工具（echo build ok）
//   bash-fail:       bash 非零退出（isError + appendStatus 的退出码文本）
//   bash-truncated:  bash 输出被截断（details.truncation + fullOutputPath + 提示行）
//   bash-stream:     执行期间发 tool_execution_update 累计快照
//   read:            真实 read 工具（截断分支 + details.truncation）
//   edit:            真实 edit 工具（details = { diff, patch, firstChangedLine }）
//   write:           真实 write 工具（details 缺省）
//   confirm: / input:  回答前先发一条 confirm / input 界面请求
//   custom:          用户消息之后、助手消息之前发一条真实的 entry_appended
//                    （扩展自定义条目，形状照 appendCustomEntry），其余与默认剧本一致
//   ask:             模型发起结构化提问（zu.ask 公告经 entry_appended 推卡），
//                    停车等 _zu/ask/answer，落定后写 zu.ask.answer 收据再收尾
//   todos:           模型经 todo_add / todo_update 建共享计划（工具结果原生带
//                    details.plan），_zu/todos/list|write 服务计划面板的读写
//   title:           会话标题生命周期（对照 pi-harness/src/title/）：首个 prompt
//                    写 first_input 截断条目，turn 期间 sidecar 桩落 generated
//                    条目（确定性文本）；set_session_name 全局可用（custom 永远赢）
//   visualize:       模型把交付物写进工作区后调 visualize，工具只回有界引用
//                    details:{kind:"file",path,before,caption}（before 分支）
//   subagents:       种入 running+settled 两份子代理运行（zu.dispatch/zu.delivery
//                    条目经 entry_appended 触发页面名册刷新），完成结果走
//                    zu.subagent.completion 自定义消息（message_end 到页面、
//                    custom_message 条目落快照，同文），_zu/subagents/* 读写
//                    同一份内存事实
//   subagent-fail:   往同一份名册再种一条 status "failed" 的运行（终态条目照
//                    zu.delivery 的 settled/aborted 同路），给「失败红点」留一条
//                    确定性的行：其只读页签的 handle.failed 必亮、busy 不亮
//   fail:            以 stopReason "error" 结束并带 errorMessage
//   long:            持续流出约 20 秒，用来测中止
//   bulk:            一轮里落 45 对 user/assistant 消息（无流式延迟），填充长转录
//                    供虚拟化滚动回归（时间戳逐一递增，身份键不撞）
//   mermaid:         助手回复含 mermaid 围栏，图源夹带 themeCSS 信标指令，
//                    供「图渲染不出网」断言
//   thinking:        思考流式段（段落与紧列表交替的 Markdown）后同消息文本
//                    收尾，供思考泳道排版验收（列表条目继承根部基调）
// 工具场景的 result/details 逐字段对照 Pi 1.5.0 内置工具源码
// （dist/core/tools 的 bash.js / read.js / edit.js / edit-diff.js / write.js）。

import { pathToFileURL } from "node:url";

// ── 环境与常量 ─────────────────────────────────────────────────────

/** 每段增量之间的间隔（毫秒）。用函数读，测试在 spawn 前改环境即可生效 */
function scriptDelayMs() {
  const parsed = Number(process.env.STEER_SCRIPT_DELAY_MS);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 20;
}

/** STEER_SCRIPT_HISTORY=1 时，get_entries 返回两条预置的历史条目 */
function historyEnabled() {
  return process.env.STEER_SCRIPT_HISTORY === "1";
}

/** 协议版本：与 contracts/src/frame.ts 的 PROTOCOL_VERSION 一致（2 = 附着进度通知） */
const PROTOCOL_VERSION = 2;

/** 在途一轮事件行缓存的上限（与 pi-harness/src/runtime.ts 一致），超限放弃重放 */
const MAX_TURN_BUFFER_BYTES = 8 * 1024 * 1024;

const PROCESS_ROUTE = "/process";
const SESSION_ROUTE_PREFIX = "/sessions/";
const DEFAULT_SESSION_ID = "default";

/**
 * 默认剧本的正文：包含标题、列表、表格、围栏代码块、行内代码，
 * 覆盖前端 Markdown 渲染的主要分支。测试直接 import 它做全文比对。
 */
export const DEFAULT_REPLY_TEXT = [
  "# 脚本化回复",
  "",
  "这是来自 `scripted-pi-harness` 的**确定**文本。",
  "",
  "## 要点",
  "",
  "- 第一条要点",
  "- 第二条要点",
  "- 第三条要点",
  "",
  "| 列 A | 列 B |",
  "| --- | --- |",
  "| 甲 | 1 |",
  "| 乙 | 2 |",
  "",
  "```js",
  'console.log("scripted");',
  "```",
  "",
  "完毕。",
].join("\n");

/**
 * 工具场景夹具：形状逐字段对照 Pi 1.5.0 内置工具源码
 * （dist/core/tools 的 bash.js / read.js / edit.js / edit-diff.js / write.js /
 * truncate.js）。导出给测试做全文比对。edit 的 diff/patch 用真实
 * generateDiffString / generateUnifiedPatch 的产物嵌入。
 */
export const TOOL_CALL_ID = "toolcall-scripted-1";
const TOOL_THINKING_TEXT = "按用户要求调用工具，拿到结果后汇总。";

// ── bash（bash.js）：schema { command, timeout? }；非零退出是 appendStatus
//    拼的 `Command exited with code N`；未截断时 details 不带 ──
export const BASH_COMMAND = "echo build ok";
export const BASH_OUTPUT = "build ok";
export const BASH_CLOSING_TEXT = "bash 命令已执行完成，这是收尾文本。";
/** 零退出（structuredContent = bashOutputSchema：output/truncated/exit_code/wall_time_seconds） */
export const BASH_OK_STRUCTURED = { output: BASH_OUTPUT, truncated: false, exit_code: 0, wall_time_seconds: 0.1 };

export const BASH_FAIL_COMMAND = 'echo "error: something went wrong"; exit 3';
export const BASH_FAIL_OUTPUT = "error: something went wrong";
/** appendStatus：`${text}\n\n${status}` */
export const BASH_FAIL_TEXT = `${BASH_FAIL_OUTPUT}\n\nCommand exited with code 3`;
export const BASH_FAIL_CLOSING_TEXT = "命令以非零退出结束，这是收尾文本。";
export const BASH_FAIL_STRUCTURED = { output: BASH_FAIL_OUTPUT, truncated: false, exit_code: 3, wall_time_seconds: 0.1 };

// 截断场景：TruncationResult 是 truncateTail（tail 保留、默认 2000 行/50KB）
// 的真实产物形状；content/totals 按同一算术在运行期生成，保持内部一致
export const BASH_TRUNCATED_COMMAND = "cat build.log";
export const BASH_TOTAL_LINES = 2600;
export const BASH_FULL_OUTPUT = Array.from({ length: BASH_TOTAL_LINES }, (_, i) => `build log line ${i + 1}`).join("\n");
export const BASH_TRUNCATED_OUTPUT = Array.from({ length: BASH_TOTAL_LINES }, (_, i) => `build log line ${i + 1}`)
  .slice(BASH_TOTAL_LINES - 2000)
  .join("\n");
/** TruncationResult（truncate.d.ts）的全部字段 */
export const BASH_TRUNCATION = {
  content: BASH_TRUNCATED_OUTPUT,
  truncated: true,
  truncatedBy: "lines",
  totalLines: BASH_TOTAL_LINES,
  totalBytes: Buffer.byteLength(BASH_FULL_OUTPUT),
  outputLines: 2000,
  outputBytes: Buffer.byteLength(BASH_TRUNCATED_OUTPUT),
  lastLinePartial: false,
  firstLineExceedsLimit: false,
  maxLines: 2000,
  maxBytes: 50 * 1024,
};
export const BASH_FULL_OUTPUT_PATH = "/tmp/pi-bash-scripted-truncated.log";
/** formatOutput 的行截断分支：startLine = totalLines - outputLines + 1 */
export const BASH_TRUNCATED_TEXT = `${BASH_TRUNCATED_OUTPUT}\n\n[Showing lines 601-2600 of 2600. Full output: ${BASH_FULL_OUTPUT_PATH}]`;
export const BASH_TRUNCATED_CLOSING_TEXT = "截断输出已收到，这是收尾文本。";
export const BASH_TRUNCATED_STRUCTURED = {
  output: BASH_FULL_OUTPUT,
  truncated: true,
  full_output_path: BASH_FULL_OUTPUT_PATH,
  exit_code: 0,
  wall_time_seconds: 0.1,
};

// 流式场景：emitOutputUpdate 先发空快照，再按节流发累计快照
// （details 的 truncation/fullOutputPath 未截断时是 undefined，线上序列化为 {}）
export const BASH_STREAM_COMMAND = "make build";
export const BASH_STREAM_OUTPUT = "compiling a.ts\ncompiling b.ts\nlinking dist/app.js\nbuild finished in 1.2s";
export const BASH_STREAM_SNAPSHOTS = [
  "compiling a.ts",
  "compiling a.ts\ncompiling b.ts",
  "compiling a.ts\ncompiling b.ts\nlinking dist/app.js",
];
export const BASH_STREAM_CLOSING_TEXT = "流式输出已收到，这是收尾文本。";
export const BASH_STREAM_STRUCTURED = { output: BASH_STREAM_OUTPUT, truncated: false, exit_code: 0, wall_time_seconds: 0.1 };

// ── read（read.js）：schema { path, offset?, limit? }；截断时文本带
//    「Use offset=N to continue」提示，details 只带 truncation ──
export const READ_PATH = "docs/large-manual.md";
export const READ_TOTAL_LINES = 2400;
export const READ_FULL_CONTENT = Array.from({ length: READ_TOTAL_LINES }, (_, i) => `manual line ${i + 1}`).join("\n");
export const READ_TRUNCATED_CONTENT = Array.from({ length: READ_TOTAL_LINES }, (_, i) => `manual line ${i + 1}`)
  .slice(0, 2000)
  .join("\n");
/** truncateHead 的真实产物形状（head 保留） */
export const READ_TRUNCATION = {
  content: READ_TRUNCATED_CONTENT,
  truncated: true,
  truncatedBy: "lines",
  totalLines: READ_TOTAL_LINES,
  totalBytes: Buffer.byteLength(READ_FULL_CONTENT),
  outputLines: 2000,
  outputBytes: Buffer.byteLength(READ_TRUNCATED_CONTENT),
  lastLinePartial: false,
  firstLineExceedsLimit: false,
  maxLines: 2000,
  maxBytes: 50 * 1024,
};
/** endLineDisplay = 1 + outputLines - 1；nextOffset = endLineDisplay + 1 */
export const READ_TEXT = `${READ_TRUNCATED_CONTENT}\n\n[Showing lines 1-2000 of 2400. Use offset=2001 to continue.]`;
export const READ_CLOSING_TEXT = "文件内容已读取，这是收尾文本。";

// ── edit（edit.js + edit-diff.js）：schema { path, edits: [{oldText,newText}] }；
//    文本 `Successfully replaced N block(s) in <path>.`，details =
//    { diff, patch, firstChangedLine }，patch 是 generateUnifiedPatch
//    （jsdiff createTwoFilesPatch，context 4、FILE_HEADERS_ONLY）的真实产物，
//    diff 是 generateDiffString 的带行号展示串。以下为真函数运行结果。──
export const EDIT_PATH = "src/app.ts";
export const EDIT_ARGS = {
  path: EDIT_PATH,
  edits: [
    { oldText: '  version: "1.0.0",\n  debug: false,', newText: '  version: "2.0.0",\n  debug: true,\n  verbose: false,' },
    { oldText: "  retries: 3,", newText: "  retries: 5," },
  ],
};
export const EDIT_RESULT_TEXT = `Successfully replaced 2 block(s) in ${EDIT_PATH}.`;
export const EDIT_FIRST_CHANGED_LINE = 3;
export const EDIT_DIFF = [
  "  1 const config = {",
  '  2   name: "steer",',
  '- 3   version: "1.0.0",',
  "- 4   debug: false,",
  '+ 3   version: "2.0.0",',
  "+ 4   debug: true,",
  "+ 5   verbose: false,",
  '  5   theme: "light",',
  "- 6   retries: 3,",
  "+ 7   retries: 5,",
  "  7   timeout: 5000,",
  "  8 };",
].join("\n");
export const EDIT_PATCH = [
  `--- ${EDIT_PATH}`,
  `+++ ${EDIT_PATH}`,
  "@@ -1,8 +1,9 @@",
  " const config = {",
  '   name: "steer",',
  '-  version: "1.0.0",',
  "-  debug: false,",
  '+  version: "2.0.0",',
  "+  debug: true,",
  "+  verbose: false,",
  '   theme: "light",',
  "-  retries: 3,",
  "+  retries: 5,",
  "   timeout: 5000,",
  " };",
  "",
].join("\n");
export const EDIT_CLOSING_TEXT = "文件已修改，这是收尾文本。";

// ── write（write.js）：schema { path, content }；文本
//    `Successfully wrote to <path>`，details 就是 undefined ──
export const WRITE_PATH = "src/generated.config.ts";
export const WRITE_CONTENT = 'export const generated = { source: "scripted-pi-harness" };\n';
export const WRITE_RESULT_TEXT = `Successfully wrote to ${WRITE_PATH}`;
export const WRITE_CLOSING_TEXT = "文件已写入，这是收尾文本。";

// ── visualize（extensions/visualize.ts）：工具只回有界引用 details，path/before
//    是工作区相对路径（指向夹具临时工作区里真实存在的小文件——自检 SC17 在
//    会话 cwd 下现建现删）；before 分支的正文是 `Diff: <before> → <path>` ──
export const VISUALIZE_TOOL_CALL_ID = "toolcall-scripted-visualize-1";
export const VISUALIZE_PATH = ".pi/artifacts/preview.html";
export const VISUALIZE_BEFORE_PATH = ".pi/artifacts/preview.before.html";
export const VISUALIZE_CAPTION = "自检交付物：落地页改版";
export const VISUALIZE_RESULT_TEXT = `Diff: ${VISUALIZE_BEFORE_PATH} → ${VISUALIZE_PATH}`;
export const VISUALIZE_DETAILS = {
  kind: "file",
  path: VISUALIZE_PATH,
  before: VISUALIZE_BEFORE_PATH,
  caption: VISUALIZE_CAPTION,
};
export const VISUALIZE_CLOSING_TEXT = "交付物已展示，这是产出物剧本的收尾文本。";

/** 场景 → 收尾文本 */
const TOOL_CLOSING_TEXTS = {
  tools: BASH_CLOSING_TEXT,
  "bash-fail": BASH_FAIL_CLOSING_TEXT,
  "bash-truncated": BASH_TRUNCATED_CLOSING_TEXT,
  "bash-stream": BASH_STREAM_CLOSING_TEXT,
  read: READ_CLOSING_TEXT,
  edit: EDIT_CLOSING_TEXT,
  write: WRITE_CLOSING_TEXT,
};

/** 工具结果的静态素材：end 事件的 result（AgentToolResult）与结构化输出 */
const TOOL_RESULTS = {
  tools: {
    content: [{ type: "text", text: BASH_OUTPUT }],
    structuredContent: BASH_OK_STRUCTURED,
    isError: false,
  },
  "bash-fail": {
    content: [{ type: "text", text: BASH_FAIL_TEXT }],
    structuredContent: BASH_FAIL_STRUCTURED,
    isError: true,
  },
  "bash-truncated": {
    content: [{ type: "text", text: BASH_TRUNCATED_TEXT }],
    details: { truncation: BASH_TRUNCATION, fullOutputPath: BASH_FULL_OUTPUT_PATH },
    structuredContent: BASH_TRUNCATED_STRUCTURED,
    isError: false,
  },
  "bash-stream": {
    content: [{ type: "text", text: BASH_STREAM_OUTPUT }],
    structuredContent: BASH_STREAM_STRUCTURED,
    isError: false,
  },
  read: {
    content: [{ type: "text", text: READ_TEXT }],
    details: { truncation: READ_TRUNCATION },
    structuredContent: READ_TEXT,
    isError: false,
  },
  edit: {
    content: [{ type: "text", text: EDIT_RESULT_TEXT }],
    details: { diff: EDIT_DIFF, patch: EDIT_PATCH, firstChangedLine: EDIT_FIRST_CHANGED_LINE },
    isError: false,
  },
  write: {
    content: [{ type: "text", text: WRITE_RESULT_TEXT }],
    isError: false,
  },
};

/** 场景 → 工具与参数（bash.js/read.js/edit.js/write.js 的 schema） */
const TOOL_INVOCATIONS = {
  tools: { name: "bash", args: { command: BASH_COMMAND }, updates: [] },
  "bash-fail": { name: "bash", args: { command: BASH_FAIL_COMMAND }, updates: [] },
  "bash-truncated": { name: "bash", args: { command: BASH_TRUNCATED_COMMAND }, updates: [] },
  "bash-stream": { name: "bash", args: { command: BASH_STREAM_COMMAND }, updates: BASH_STREAM_SNAPSHOTS },
  read: { name: "read", args: { path: READ_PATH }, updates: [] },
  edit: { name: "edit", args: { path: EDIT_ARGS.path, edits: EDIT_ARGS.edits }, updates: [] },
  write: { name: "write", args: { path: WRITE_PATH, content: WRITE_CONTENT }, updates: [] },
};

/** confirm / input 剧本 */
const CONFIRM_TITLE = "确认继续？";
const CONFIRM_MESSAGE = "这是 confirm 剧本的确认框。";
const INPUT_TITLE = "请输入内容";
const INPUT_PLACEHOLDER = "在这里输入";
const INPUT_OK_TEXT = "已收到你的输入，本轮正常结束。";
const CANCEL_TEXT = "收到取消，本轮到此为止。";

/**
 * custom: 剧本的扩展自定义条目：真实 Pi 里只有这类条目（扩展 appendEntry 追加、
 * 压缩边界草稿、上下文编辑、虚拟模型状态、缓存预热 usage）才发 entry_appended。
 * 形状照 session-manager 的 appendCustomEntry（type/customType/data/id/parentId/
 * timestamp），customType 与 data 是确定的测试数据，导出给测试做全文比对。
 */
export const CUSTOM_ENTRY_CUSTOMTYPE = "a2ui/message";
export const CUSTOM_ENTRY_DATA = {
  protocol: "a2ui/0.1",
  surface: "scripted-demo",
  components: [
    { type: "text", id: "c1", text: "custom 剧本的扩展条目" },
    { type: "action", id: "c2", label: "确认", action: "confirm" },
  ],
};

/**
 * ask: 剧本——模型发起结构化提问，工具停车等页面作答。形状照真实
 * ask_user_question（pi-harness/src/extensions/ask.ts）：1–4 题、每题 1–4 个
 * 选项；公告以 `zu.ask` 自定义条目经 entry_appended 推到页面（Q35），答案
 * 从 `_zu/ask/answer` 回来，落定后写 `zu.ask.answer` 收据退休卡片。
 */
export const ASK_TOOL_CALL_ID = "toolcall-scripted-ask-1";
export const ASK_QUESTIONS = [
  {
    question: "用哪个数据库？",
    header: "数据库",
    multiSelect: false,
    options: [
      { label: "SQLite", description: "零运维，适合本地会话" },
      { label: "Postgres", description: "更强，需要服务端", recommendedReason: "并发写入更稳" },
    ],
  },
  {
    question: "要不要加缓存？",
    header: "缓存",
    multiSelect: true,
    options: [
      { label: "Redis", description: "外部缓存，多实例共享" },
      { label: "不加", description: "先保持简单" },
    ],
  },
];
export const ASK_CANCELLED_TEXT = "The user dismissed the question. Continue without an answer.";
export const ASK_ACK_TEXT = "The user has not answered yet. Continue without it; the answer will arrive as its own message.";
export const ASK_CLOSING_TEXT = "已收到你的选择，这是提问剧本的收尾文本。";

/** 收据里保留的答案（selftest 据此断言后端真的收到了 accept 与答案） */
function askEnvelopeText(questions, answers) {
  const lines = questions.map((q, i) => {
    const answer = answers[i];
    if (!answer) return `- ${q.question}: (no answer)`;
    if (answer.kind === "option") {
      if (answer.labels.length === 0) return `- ${q.question}: ${answer.text?.trim() ? answer.text : "(no answer)"}`;
      const picked = answer.labels.join(", ");
      return `- ${q.question}: ${answer.text?.trim() ? `${picked} — additionally: ${answer.text}` : picked}`;
    }
    if (answer.kind === "custom") return `- ${q.question}: ${answer.text}`;
    const notes = String(answer.notes ?? "").trim();
    const leaning = answer.labels && answer.labels.length > 0 ? ` Leaning toward: ${answer.labels.join(", ")}.` : "";
    return `- ${q.question}: wants to discuss${notes ? `: ${notes}` : ""}.${leaning} Do not guess; ask again in a later round.`;
  });
  return `User has answered your questions:\n${lines.join("\n")}\nYou can now continue with the user's answers in mind.`;
}

/** fail 剧本 */
const FAIL_TEXT = "这次回复将以错误结束。";
const FAIL_ERROR_MESSAGE = "模拟的模型错误（fail 剧本）";

// ── 子代理名册（subagents: 剧本与 _zu/subagents/*）──────────────────────
// 形状照 pi-harness/src/subagents.ts 的 SubagentRun；这里是内存事实（真实后端：在飞
// 的在管理器内存里，已落盘的在全局索引里）。压扁转录的 `_zu/subagents/transcript`
// 已整条退役：转录走下方「只读镜像通道」的 get_entries（镜像面给的是原样 Pi 条目）。

export const SUBAGENTS_RUN_RUNNING = "run-selftest-running";
export const SUBAGENTS_RUN_SETTLED = "run-selftest-settled";
export const SUBAGENTS_TASK_RUNNING = "找一下名册的入口";
export const SUBAGENTS_TASK_SETTLED = "改一下装订线";
export const SUBAGENTS_OUTPUT = "改完了 `src/app.ts` 的装订线。";
/**
 * `subagent-fail:` 剧本的那一条（A.9）：runId 与另外两条同规格写实且可断言。
 * 它是**终态行**（settledAt 已带、不可停），镜像面的活态据此把 lastTurnFailed 亮红、
 * running 不亮；转录侧走 mirrorEntries 的 error 分支（stopReason "error" +
 * errorMessage = output），与真后端 agent-loop 的失败收场同形。
 */
export const SUBAGENTS_RUN_FAILED = "run-selftest-failed";
export const SUBAGENTS_TASK_FAILED = "查一下失败红点";
export const SUBAGENTS_FAILED_OUTPUT = "子代理这一轮没跑完：模型返回错误。";
/** `subagent-fail:` 剧本的收尾文本（与 SUBAGENTS_CLOSING_TEXT 同样式，进 captain 转录） */
export const SUBAGENTS_FAIL_CLOSING_TEXT = "名册已同步一条失败的运行，这是失败剧本的收尾文本。";
/**
 * 世代不匹配的拒受理原因（Q45）：逐字照 pi-harness/src/subagents.ts 的
 * `staleExecutionMessage`——这段文案进应答 error，页面原样落名册的安静失败行，
 * 假后端不一致就会让自检与真机看到的不是同一回事。
 */
function scriptedStaleExecution(runId, expected, live) {
  return `stale execution for run ${runId}: expected ${expected}, live ${live ?? "(none)"}`;
}
/** 完成消息（formatCompletionBatch 的单运行形状）：进对话上下文的那一条 */
export const SUBAGENTS_COMPLETION_TEXT = `Subagent results:\n\n## ${SUBAGENTS_RUN_SETTLED} · worker · settled\nTask: ${SUBAGENTS_TASK_SETTLED}\nOutput:\n${SUBAGENTS_OUTPUT}`;
export const SUBAGENTS_CLOSING_TEXT = "名册已同步，这是子代理剧本的收尾文本。";

// ── 共享 TODO 计划（todos: 剧本与 _zu/todos/*）──────────────────────
// 形状照 pi-harness/src/todos/core.ts（TodoFile/Todo/TodoOp 与失败原因码）；
// 这里只实现页面用得到的四个 op（add/update/promote/remove）——writeGroups
// 是模型重组组用的，页面不走，脚本不实现（dispatch 回 invalid-op）。

export const TODO_SCRIPT_ADD_TITLE = "写计划面板";
/** todo_add 在空计划上生成的第一个 id（nextTodoId 的确定值） */
export const TODO_SCRIPT_UPDATE_ID = "t-1";
export const TODO_SCRIPT_CLOSING_TEXT = "计划已同步，这是待办剧本的收尾文本。";

/** 与 core.ts 同词表的失败文案（工具错误与 _zu/todos/write 的 error 共用） */
const TODO_FAILURE_TEXT = {
  "invalid-op": "the operation is malformed (unknown kind or missing fields)",
  "invalid-id": "the id does not fit the plan's id scheme or duplicates an existing one",
  "invalid-status": "the status is not one of pending, in_progress, done",
  "unknown-id": "no item carries that id",
  "unknown-group": "no group carries that id",
  "grouped-step": "that item is already a step of a group; only loose drafts can be promoted",
  "empty-title": "the title is empty after collapsing whitespace",
  "title-collision": "a group with that title already exists",
  "loose-item": "that id belongs to the loose lane; use todo_promote to move it into a group",
};

/** `\s+` → 一个空格，两端去空白（标题按定义是单行） */
function compressTitle(title) {
  return String(title ?? "").replace(/\s+/g, " ").trim();
}

/** 文件里全部条目与组的 id（nextTodoId 避开它们） */
function todoAllIds(plan) {
  const ids = new Set();
  for (const todo of plan.todos) ids.add(todo.id);
  for (const group of plan.groups) {
    ids.add(group.id);
    for (const todo of group.todos) ids.add(todo.id);
  }
  return ids;
}

/** 下一个 `prefix-<base36>` id：扫描 `prefix-<数字>` 的最大后缀顺延（照 core.ts） */
function nextTodoId(plan, prefix) {
  let max = 0;
  for (const id of todoAllIds(plan)) {
    if (!id.startsWith(`${prefix}-`)) continue;
    const suffix = id.slice(prefix.length + 1);
    if (!/^[0-9]+$/.test(suffix)) continue;
    max = Math.max(max, Number.parseInt(suffix, 10));
  }
  return `${prefix}-${(max + 1).toString(36)}`;
}

function findTodo(plan, id) {
  for (const todo of plan.todos) if (todo.id === id) return { todo, group: null };
  for (const group of plan.groups) {
    for (const todo of group.todos) if (todo.id === id) return { todo, group };
  }
  return null;
}

function replaceTodoEverywhere(plan, todo) {
  const todos = plan.todos.map((candidate) => (candidate.id === todo.id ? todo : candidate));
  const groups = plan.groups.map((group) =>
    group.todos.some((candidate) => candidate.id === todo.id)
      ? { ...group, todos: group.todos.map((candidate) => (candidate.id === todo.id ? todo : candidate)) }
      : group,
  );
  return { ...plan, todos, groups };
}

/** 单车道规则：设一个 in_progress 就把别的降回 pending（照 core.ts） */
function demoteOtherInProgress(plan, keepId) {
  const demote = (todo) => (todo.status === "in_progress" && todo.id !== keepId ? { ...todo, status: "pending" } : todo);
  return {
    ...plan,
    todos: plan.todos.map(demote),
    groups: plan.groups.map((group) => ({ ...group, todos: group.todos.map(demote) })),
  };
}

/** 模型读到的计划：先散件草稿，再逐个组（照 core.ts 的 formatPlan） */
function formatScriptedPlan(plan) {
  const lines = [];
  if (plan.todos.length > 0) {
    lines.push("loose drafts:");
    for (const todo of plan.todos) lines.push(`  [${todo.status === "done" ? "x" : todo.status === "in_progress" ? "~" : " "}] ${todo.id} ${todo.title}`);
  }
  for (const group of plan.groups) {
    const done = group.todos.length > 0 && group.todos.every((todo) => todo.status === "done");
    const active = group.todos.some((todo) => todo.status === "in_progress");
    lines.push(`group ${group.id} "${group.title}" — ${done ? "done" : active ? "active" : "pending"}`);
    for (const todo of group.todos) lines.push(`  [${todo.status === "done" ? "x" : todo.status === "in_progress" ? "~" : " "}] ${todo.id} ${todo.title}`);
  }
  return lines.length === 0 ? "the plan is empty" : lines.join("\n");
}

/**
 * 对一份计划应用一个 op（照 core.ts 的 applyTodoOp，纯函数不落盘）；
 * 失败回原因码，成功回整体替换的新计划。
 */
function applyScriptedTodoOp(plan, op) {
  if (typeof op !== "object" || op === null) return { ok: false, reason: "invalid-op" };
  switch (op.kind) {
    case "add": {
      const title = compressTitle(op.title);
      if (!title) return { ok: false, reason: "empty-title" };
      const todo = { id: nextTodoId(plan, "t"), title, status: "pending", origin: op.origin === "user" ? "user" : "agent" };
      if (op.group !== undefined) {
        if (!plan.groups.some((candidate) => candidate.id === op.group)) return { ok: false, reason: "unknown-group" };
        return {
          ok: true,
          plan: {
            ...plan,
            groups: plan.groups.map((candidate) =>
              candidate.id === op.group ? { ...candidate, todos: [...candidate.todos, todo] } : candidate,
            ),
          },
        };
      }
      return { ok: true, plan: { ...plan, todos: [...plan.todos, todo] } };
    }
    case "update": {
      const found = findTodo(plan, op.id);
      if (!found) return { ok: false, reason: "unknown-id" };
      if (op.status !== undefined && !["pending", "in_progress", "done"].includes(op.status)) {
        return { ok: false, reason: "invalid-status" };
      }
      let next = replaceTodoEverywhere(plan, { ...found.todo, ...(op.status !== undefined ? { status: op.status } : {}) });
      if (op.status === "in_progress") next = demoteOtherInProgress(next, found.todo.id);
      return { ok: true, plan: next };
    }
    case "promote": {
      const found = findTodo(plan, op.id);
      if (!found) return { ok: false, reason: "unknown-id" };
      if (found.group) return { ok: false, reason: "grouped-step" };
      const title = compressTitle(found.todo.title);
      if (plan.groups.some((candidate) => candidate.title === title)) return { ok: false, reason: "title-collision" };
      return {
        ok: true,
        plan: {
          ...plan,
          todos: plan.todos.filter((candidate) => candidate.id !== op.id),
          groups: [...plan.groups, { id: nextTodoId(plan, "g"), title, todos: [found.todo] }],
        },
      };
    }
    case "remove": {
      if (!findTodo(plan, op.id)) return { ok: false, reason: "unknown-id" };
      const todos = plan.todos.filter((candidate) => candidate.id !== op.id);
      const groups = [];
      for (const group of plan.groups) {
        const remaining = group.todos.filter((candidate) => candidate.id !== op.id);
        if (group.todos.some((candidate) => candidate.id === op.id) && remaining.length === 0) continue;
        groups.push({ ...group, todos: remaining });
      }
      return { ok: true, plan: { ...plan, todos, groups } };
    }
    default:
      return { ok: false, reason: "invalid-op" };
  }
}

/**
 * thinking 剧本的思考正文：段落与紧列表交替、加粗与行内代码混排、末尾一个
 * 围栏代码块——思考泳道 Markdown 渲染的目标形状（紧列表条目不包 <p>，靠
 * 根部基调继承，不跳字号字重）。首行是触发条，其余进正文。
 */
export const THINKING_THOUGHTS_TEXT = [
  "先核对渲染分支，再给出结论。",
  "",
  "第一段：普通段落，观察字号与字重。",
  "",
  "- 列表条目一",
  "- **加粗** 的列表条目二",
  "- 带行内代码 `render.ts` 的条目三",
  "",
  "收尾段落：与列表相邻，字号不应跳动。",
  "",
  "```js",
  'console.log("思考里的围栏代码");',
  "```",
].join("\n");

/** thinking 剧本的收尾文本（思考之后的同消息正文） */
export const THINKING_REPLY_TEXT = "思考结束，这是收尾文本。";

/** long 剧本：持续约 20 秒（delay 决定增量数），用来测中止 */
const LONG_DURATION_MS = 20_000;
function longDeltaCount() {
  // delay 为 0 时除零得 Infinity，按 1ms 兜底，避免增量数变成无穷
  const delay = Math.max(1, scriptDelayMs());
  return Math.max(1, Math.ceil(LONG_DURATION_MS / delay));
}
function longDelta(index) {
  return `长输出第 ${index} 行。\n`;
}

// ── 线上形状（照 Pi SDK 的类型定义，一个字段不改） ────────────────────

/** ThinkingLevel 联合类型的全部成员 */
const ALL_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
/** 本后端的模型声明支持哪些档位（get_available_thinking_levels 的应答） */
const AVAILABLE_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high"];

/** 零用量：Usage 形状（pi-ai），流式期间的 message_update 用它 */
function zeroUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/** 收尾用量：确定的非零值，让前端有东西可显示 */
function finalUsage() {
  return {
    input: 10,
    output: 42,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 52,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/**
 * 脚本化的模型目录：Model<Api> 形状（pi-ai）。两个模型让 set_model
 * 有东西可切换；cost 的四个费率字段是 ModelCostRates 的必填项。
 */
export const SCRIPTED_MODELS = [
  {
    id: "scripted-mini",
    name: "Scripted Mini",
    api: "pi-messages",
    provider: "scripted",
    baseUrl: "https://scripted.invalid/v1",
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: true,
    contextWindow: 128_000,
    maxTokens: 8_192,
    type: "chat",
  },
  {
    id: "scripted-max",
    name: "Scripted Max",
    api: "pi-messages",
    provider: "scripted",
    baseUrl: "https://scripted.invalid/v1",
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: true,
    contextWindow: 200_000,
    maxTokens: 16_384,
    type: "chat",
  },
];

/** get_commands 的应答：SlashCommandInfo 形状（sourceInfo 必填） */
const SCRIPTED_COMMANDS = [
  {
    name: "scripted",
    description: "脚本化后端的演示命令",
    source: "prompt",
    sourceInfo: { path: "inline:scripted", source: "inline", scope: "temporary", origin: "top-level" },
  },
];

// ── 小工具 ─────────────────────────────────────────────────────────

function log(...parts) {
  process.stderr.write(`[scripted-pi-harness] ${parts.join(" ")}\n`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 把全文切成增量：按行尾切，拼接即全文（测试比对全文的依据） */
function chunkText(text) {
  return text.split(/(?<=\n)/);
}

/** RpcResponse 的成功形状（与 rpc-mode.js 的 success() 同形） */
function successResponse(id, command, data) {
  return {
    ...(id !== undefined ? { id } : {}),
    type: "response",
    command,
    success: true,
    ...(data !== undefined ? { data } : {}),
  };
}

/** RpcResponse 的失败形状（与 rpc-mode.js 的 error() 同形） */
function errorResponse(id, command, message) {
  return {
    ...(id !== undefined ? { id } : {}),
    type: "response",
    command,
    success: false,
    error: message,
  };
}

/** 从信纸里取 id 与 type（失败应答要原样带回；解析不了就没有） */
function letterIdentity(letter) {
  try {
    const parsed = JSON.parse(letter);
    return {
      id: typeof parsed?.id === "string" ? parsed.id : undefined,
      type: typeof parsed?.type === "string" ? parsed.type : "unknown",
    };
  } catch {
    return { id: undefined, type: "parse" };
  }
}

/**
 * 用户消息（UserMessage 形状）。没有图片时 content 是字符串；带了 images 就是
 * 真实 SDK 的 [{type:"text"}, ...images]——这也让自检能经 message_end/条目
 * 断言「脚本后端确实收到了几张图」。
 */
function userMessage(text, images = []) {
  const content = images.length > 0 ? [{ type: "text", text }, ...images] : text;
  return { role: "user", content, timestamp: Date.now() };
}

/** 助手消息（AssistantMessage 形状的脚本化版本） */
function assistantMessage(model, content, stopReason, extra = {}) {
  return {
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: finalUsage(),
    stopReason,
    timestamp: Date.now(),
    ...extra,
  };
}

/**
 * 工具结果消息（ToolResultMessage 形状；durationMs 是工具执行耗时）。
 * content/details 与 tool_execution_end 的 result 逐字段一致
 * （对照 agent-loop 的 createToolResultMessage）。
 */
function toolResultMessage(toolCallId, toolName, content, details, isError, durationMs) {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content,
    ...(details !== undefined ? { details } : {}),
    isError,
    ...(durationMs !== undefined ? { durationMs } : {}),
    timestamp: Date.now(),
  };
}

// ── 会话 ───────────────────────────────────────────────────────────

class ScriptedSession {
  constructor(id, cwd, emitLine) {
    this.id = id;
    this.cwd = cwd;
    this.route = SESSION_ROUTE_PREFIX + id;
    // 出站口：绑定会话 id 的输出口（真实 mux 靠输出口身份归属，这里同构）
    this.emitLine = emitLine;
    this.entries = [];
    this.leafId = null;
    this.entrySeq = 0;
    this.uiSeq = 0;
    this.model = SCRIPTED_MODELS[0];
    this.thinkingLevel = "off";
    this.steeringMode = "all";
    this.followUpMode = "all";
    this.streaming = false;
    this.closed = false;
    /** 标题权威状态（zu.session_title 条目的内存镜像）：{title, source} 或 null */
    this.titleState = null;
    /** 中止旗标：run 的每个步骤之间检查，避免 timers 继续跑 */
    this.abortRequested = false;
    /** 排队的消息：steering / followUp 各一列，存用户文本 */
    this.steering = [];
    this.followUp = [];
    /** 未决的界面请求：uiId → request 对象；open 幂等时重发 */
    this.pendingUI = new Map();
    /** 界面应答的结算器：uiId → resolve */
    this.uiResolvers = new Map();
    /** 停车的结构化提问：toolCallId → { toolCallId, args, resolve } */
    this.asks = new Map();
    /** 共享 TODO 计划（todos: 剧本与 _zu/todos/* 的内存事实；真实后端落文件） */
    this.plan = { v: 1, todos: [], groups: [] };
    /** 子代理名册（subagents: 剧本与 _zu/subagents/* 的内存事实；真实后端在管理器内存 + 全局索引） */
    this.subagentRuns = [];
    this.subagentSeq = 0;
    /** 已受理但终态未写的中止（Q45）：照 manager 的 LiveRun.aborted——能力位当场
     * 收回；集合里只放「已 started 且还在等落定」的行，名册读取结算时摘除 */
    this.subagentAbortRequested = new Set();
    /** 世代序号（Q45）：真后端用 randomUUID，这里用可断言的序号（内容无人解析） */
    this.subagentExecutionSeq = 0;
    // 在途一轮的事件行缓存（对照 runtime.ts 的 turnLines）：窗口从最近的
    // agent_start 起、到 agent_settled 止；超限后置 turnCapped，放弃缓存不再重放
    this.turnLines = [];
    this.turnBytes = 0;
    this.turnRecording = false;
    this.turnCapped = false;
    this.presetHistory();
  }

  /**
   * 预置两条历史条目（STEER_SCRIPT_HISTORY=1）。不发 entry_appended：
   * 历史是既成事实，页面按协议先 get_entries 取快照，实时事件只属于新对话。
   */
  presetHistory() {
    if (!historyEnabled()) return;
    const at = new Date().toISOString();
    const first = {
      type: "message",
      id: "e1",
      parentId: null,
      timestamp: at,
      message: userMessage("你好，这是历史里的第一条消息。"),
    };
    const second = {
      type: "message",
      id: "e2",
      parentId: first.id,
      timestamp: at,
      message: assistantMessage(this.model, [{ type: "text", text: "这是历史里的第二条消息（助手）。" }], "stop"),
    };
    this.entries.push(first, second);
    this.entrySeq = 2;
    this.leafId = second.id;
  }

  /** 出站一行（信纸的原始 JSON 行；信封由 emitLine 统一拼） */
  out(line) {
    if (this.closed) return;
    this.emitLine(this.route, line);
  }

  /** 出站一个对象形式的信纸 */
  outPayload(payload) {
    this.out(JSON.stringify(payload));
  }

  /**
   * 会话事件：先记进在途一轮的缓存，再原样写一行。只记事件（agent/turn/
   * message/entry/tool/queue），应答与界面请求不走这里（对照 runtime.ts：
   * 缓存只挂在 session.subscribe 上）。
   */
  outEvent(event) {
    const line = JSON.stringify(event);
    this.recordTurnLine(line, event.type);
    this.out(line);
  }

  /** 在途一轮已发出的事件行（按序、原样）。一轮不在跑或超限放弃缓存时为空 */
  turnReplayLines() {
    return this.turnCapped ? [] : this.turnLines;
  }

  /** 记一行进在途一轮的缓存；窗口边界是 agent_start（重新开始）与 agent_settled（关闭） */
  recordTurnLine(line, eventType) {
    if (eventType === "agent_start") {
      // 「最近的 agent_start」：新一轮从此行起重新记，上一轮的余量不带走
      this.turnRecording = true;
      this.turnCapped = false;
      this.turnLines = [];
      this.turnBytes = 0;
    } else if (eventType === "agent_settled") {
      // 一轮收尾：缓存即弃——之后的 open 不再重放已结束的一轮
      this.turnRecording = false;
      this.turnCapped = false;
      this.turnLines = [];
      this.turnBytes = 0;
      return;
    }
    if (!this.turnRecording || this.turnCapped) return;
    // +1：重放时每行的换行开销也计入上限
    const bytes = Buffer.byteLength(line) + 1;
    if (this.turnBytes + bytes > MAX_TURN_BUFFER_BYTES) {
      this.turnCapped = true;
      this.turnLines = [];
      this.turnBytes = 0;
      log(`会话 ${this.id}：本轮事件行缓存超过 ${MAX_TURN_BUFFER_BYTES} 字节，放弃缓存且不再重放：页面切回时只以 get_entries 快照重建`);
      return;
    }
    this.turnLines.push(line);
    this.turnBytes += bytes;
  }

  /** 当前排队总数（get_state 的 pendingMessageCount） */
  get pendingMessageCount() {
    return this.steering.length + this.followUp.length;
  }

  /** 消息条数（get_state 的 messageCount；与真实 runtime 的 messages.length 对齐） */
  get messageCount() {
    return this.entries.filter((entry) => entry.type === "message").length;
  }

  /**
   * 追加一条会话记录（parentId 链到当前 leaf，leaf 随之前进）。只落账、不广播：
   * 真实 Pi 的常规落盘（消息、状态变更）不发 entry_appended，条目只在
   * get_entries 快照里可见。entry.message 与线上 message_end 的是同一个对象，
   * timestamp 一致（前端靠它对齐实时行与快照条目）。
   */
  appendEntry(fields) {
    this.entrySeq += 1;
    const entry = {
      ...fields,
      id: `e${this.entrySeq}`,
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
    };
    this.entries.push(entry);
    this.leafId = entry.id;
    return entry;
  }

  appendMessageEntry(message) {
    return this.appendEntry({ type: "message", message });
  }

  /**
   * 扩展式自定义条目（对照 session-manager 的 appendCustomEntry：type "custom" +
   * customType + data）：落账并广播 entry_appended——这是本后端唯一发出该事件
   * 的路径，与真实 Pi 的扩展 appendEntry API（agent-session.js 2805 行附近）一致。
   */
  appendCustomEntry(customType, data) {
    const entry = this.appendEntry({ type: "custom", customType, data });
    this.outEvent({ type: "entry_appended", entry });
    return entry;
  }

  /**
   * 标题权威写入（对照 pi-harness/src/title/core.ts 的 CAS）：custom 永远赢；
   * first_input 只在尚无标题时；generated 只覆盖 default/first_input。
   * 条目经 appendCustomEntry 广播，原生 sessionName 镜像经 session_info_changed。
   */
  writeTitle(title, source) {
    const current = this.titleState;
    const acceptable =
      source === "custom" ||
      (source === "first_input" && current === null) ||
      (source === "generated" && (current === null || current.source === "first_input"));
    if (!acceptable) return false;
    this.titleState = { title, source };
    this.appendCustomEntry("zu.session_title", { v: 1, title, source });
    this.outEvent({ type: "session_info_changed", name: title });
    return true;
  }

  /** 首个 prompt 的标题窗口：first_input 截断立即上屏，sidecar 桩与 turn 并发 */
  noteFirstPrompt(message) {
    if (this.titleState !== null) return;
    const collapsed = String(message).trim().replace(/\s+/g, " ");
    if (!collapsed) return;
    // 按 code point 计数（对照 core.ts）：UTF-16 slice 会切断代理对
    const chars = Array.from(collapsed);
    const title = chars.length <= 60 ? collapsed : `${chars.slice(0, 57).join("")}...`;
    if (!this.writeTitle(title, "first_input")) return;
    // sidecar 桩：确定性文本（真实后端是 LLM 小请求）；写回前重查 CAS——
    // 在途期间用户改名（custom）永远赢
    setTimeout(() => {
      if (this.closed) return;
      this.writeTitle(`会话速写：${chars.slice(0, 24).join("")}`, "generated");
    }, 40);
  }

  /** 用户改名（set_session_name）：空白拒绝，custom 落定后自动生成短路 */
  renameTitle(name) {
    const title = String(name ?? "").trim().replace(/\s+/g, " ");
    if (!title) return false;
    return this.writeTitle(title, "custom");
  }

  /**
   * message_update 的线上形式（toJsonEvent 之后）：只带 usage 与
   * assistantMessageEvent，不带累计消息（partial）。
   */
  outUpdate(assistantMessageEvent) {
    this.outEvent({ type: "message_update", usage: zeroUsage(), assistantMessageEvent });
  }

  // ── 界面请求 ─────────────────────────────────────────────────────

  /** 发一条对话类界面请求并等应答；closed/abort 时按取消结算 */
  uiDialog(method, params) {
    return new Promise((resolve) => {
      this.uiSeq += 1;
      const uiId = `ui-${this.uiSeq}`;
      const request = { type: "extension_ui_request", id: uiId, method, ...params };
      this.pendingUI.set(uiId, request);
      this.uiResolvers.set(uiId, (response) => {
        this.pendingUI.delete(uiId);
        resolve(response);
      });
      // 界面请求不进在途一轮的缓存（对照 runtime.ts：缓存只挂在事件订阅上）
      this.outPayload(request);
    });
  }

  /** 页面回了一条界面应答：按 id 结算；不认识的 id 只记日志（晚到/重复） */
  handleUIResponse(letter) {
    let response;
    try {
      response = JSON.parse(letter);
    } catch {
      log(`会话 ${this.id}：extension_ui_response 不是合法 JSON`);
      return;
    }
    const uiId = typeof response?.id === "string" ? response.id : undefined;
    const resolve = uiId !== undefined ? this.uiResolvers.get(uiId) : undefined;
    if (!resolve) {
      log(`会话 ${this.id}：没有待应答的界面请求 ${uiId ?? "(缺 id)"}，忽略`);
      return;
    }
    this.uiResolvers.delete(uiId);
    resolve(response);
  }

  /** 会话释放：未决的界面请求与停车提问按取消结算，run 的步骤检查 closed 后自停 */
  dispose() {
    this.closed = true;
    for (const resolve of this.uiResolvers.values()) resolve({ type: "extension_ui_response", cancelled: true });
    this.uiResolvers.clear();
    this.pendingUI.clear();
    for (const ask of this.asks.values()) ask.resolve({ action: "cancel" });
    this.asks.clear();
  }

  // ── 结构化提问（ask_user_question） ───────────────────────────────

  /**
   * 停车：先落 `zu.ask` 公告条目（entry_appended 推给页面），再登记等待。
   * 与真实信箱一致——公告条目就是页面挂卡的唯一推送通道（Q35）。
   */
  parkAsk(toolCallId, questions) {
    return new Promise((resolve) => {
      const args = { questions };
      this.asks.set(toolCallId, { toolCallId, args, resolve });
      this.appendCustomEntry("zu.ask", { toolCallId, args });
    });
  }

  /** `_zu/ask/pending` 的信箱扫描：只列还没落定的停车提问 */
  pendingAskRecords() {
    return [...this.asks.values()].map(({ toolCallId, args }) => ({ toolCallId, args }));
  }

  /** 收据是否已写（重复投递的幂等凭据） */
  hasAskReceipt(toolCallId) {
    return this.entries.some(
      (entry) => entry.type === "custom" && entry.customType === "zu.ask.answer" && entry.data?.toolCallId === toolCallId,
    );
  }

  /**
   * `_zu/ask/answer`：有活等待者就结算并写收据（live）；已有收据回 late；
   * 其余 none。与 AnswerRegistry 同一判定顺序，supersede 哨兵不交给模型。
   */
  answerAsk(toolCallId, response) {
    const pending = this.asks.get(toolCallId);
    if (pending) {
      this.asks.delete(toolCallId);
      this.appendCustomEntry("zu.ask.answer", { toolCallId, response });
      pending.resolve(response);
      return "live";
    }
    if (this.hasAskReceipt(toolCallId)) return "late";
    return "none";
  }

  // ── 共享 TODO 计划（_zu/todos/* 与 todo_* 工具共用同一份内存事实） ──

  /** `_zu/todos/list` 的应答（enabled 恒真：脚本的 todo_* 工具总在） */
  todosListData() {
    return { enabled: true, plan: structuredClone(this.plan) };
  }

  /** 应用一个 op（工具与通道同一条路）：失败不落账，成功整体替换并回克隆 */
  todosWrite(op) {
    const result = applyScriptedTodoOp(this.plan, op);
    if (!result.ok) return result;
    this.plan = result.plan;
    return { ok: true, plan: structuredClone(this.plan) };
  }

  // ── 子代理名册（_zu/subagents/* 与 subagents: 剧本共用同一份内存事实） ──

  /**
   * subagents: 剧本的种子：running + settled 各一份。派发/交付条目
   * 照 pi-harness 的 appendCaptainNote 经 appendCustomEntry 广播 entry_appended
   * ——页面的名册刷新信号，不轮询。每次执行铸一个 `execution` 世代（Q45）：
   * settled 那条也带——落定后记录承载的是「产生这条终态的那一代」。
   *
   * 幂等按 runId 判而不是看数组非空：同一会话可以先跑 `subagent-fail:` 再跑
   * `subagents:`（自检就这个顺序），两个剧本各自的行都得在。
   */
  seedSubagents() {
    const now = Date.now();
    // 在飞的一条：只写派发条目（还没交付）
    if (!this.subagentRuns.some((run) => run.runId === SUBAGENTS_RUN_RUNNING)) {
      this.subagentRuns.push({
        runId: SUBAGENTS_RUN_RUNNING,
        captainId: this.id,
        agent: "scout",
        task: SUBAGENTS_TASK_RUNNING,
        status: "running",
        startedAt: now,
        execution: this.nextExecutionId(),
      });
      this.appendCustomEntry("zu.dispatch", {
        runId: SUBAGENTS_RUN_RUNNING,
        agent: "scout",
        task: SUBAGENTS_TASK_RUNNING,
      });
    }
    // 落定的一条：剧本把它的派发压在过去（同一轮里种两条行时只补交付条目），
    // 与真后端的「先派发后交付、各一条条目」同为两条刷新信号，只是时刻被压缩了
    if (!this.subagentRuns.some((run) => run.runId === SUBAGENTS_RUN_SETTLED)) {
      this.subagentRuns.push({
        runId: SUBAGENTS_RUN_SETTLED,
        captainId: this.id,
        agent: "worker",
        task: SUBAGENTS_TASK_SETTLED,
        status: "settled",
        startedAt: now - 1000,
        settledAt: now - 500,
        verdict: "completed",
        output: SUBAGENTS_OUTPUT,
        collected: true,
        execution: this.nextExecutionId(),
      });
      this.appendCustomEntry("zu.delivery", {
        runId: SUBAGENTS_RUN_SETTLED,
        status: "settled",
        verdict: "completed",
        summary: SUBAGENTS_OUTPUT.slice(0, 2000),
      });
    }
  }

  /**
   * subagent-fail: 剧本的种子（A.9，同样按 runId 幂等）：一条 status "failed" 的
   * 终态运行。它是 B2 §4 留下的那条断言缺口：镜像的 lastTurnFailed 只从运行记录
   * 现算（不读会话文件），所以「失败红点」需要一个真在名册里的失败行才能被钉住。
   */
  seedSubagentFailure() {
    if (this.subagentRuns.some((run) => run.runId === SUBAGENTS_RUN_FAILED)) return;
    const settledAt = Date.now();
    const run = {
      runId: SUBAGENTS_RUN_FAILED,
      captainId: this.id,
      agent: "worker",
      task: SUBAGENTS_TASK_FAILED,
      status: "failed",
      startedAt: settledAt - 1000,
      settledAt,
      verdict: "failed",
      output: SUBAGENTS_FAILED_OUTPUT,
      collected: true,
      execution: this.nextExecutionId(),
    };
    this.subagentRuns.push(run);
    this.appendCustomEntry("zu.dispatch", { runId: run.runId, agent: run.agent, task: run.task });
    this.appendCustomEntry("zu.delivery", {
      runId: run.runId,
      status: "failed",
      verdict: "failed",
      summary: SUBAGENTS_FAILED_OUTPUT.slice(0, 2000),
    });
  }

  /** 新铸一个执行世代（Q45）：照 manager 的 nextExecutionId，一次执行一个。 */
  nextExecutionId() {
    this.subagentExecutionSeq += 1;
    return `exec-${this.subagentExecutionSeq}`;
  }

  /**
   * 该行此刻是否还能停（Q45）：照 manager 的 isStoppable——在飞（queued/running）
   * 且没请求过中止。已请求过停止的不再给能力位：同一个世代不需要第二个 Stop。
   * 旗标用 `subagentAbortRequested` 而不是看 status：真后端 abort 一个已 started
   * 的运行后 status 仍是 running（终态等 runner 返回），只有旗标能表达「已受理但未落定」。
   */
  subagentStoppable(run) {
    return (run.status === "queued" || run.status === "running") && !this.subagentAbortRequested.has(run.runId);
  }

  /**
   * 把「已受理中止但还没写终态」的行落定（Q45）。真后端的终态由 runner 返回时
   * `settle()` 落笔（带 zu.delivery 条目），假后端没有 runner，就把这个「稍后」落在
   * 下一次名册读取上——读取即结算，等价于 runner 那一刻回了话。queued 行不走这里
   * （manager 的 `!entry.started` 分支在受理时就同步落定）。
   */
  subagentDrainAborts() {
    for (const runId of [...this.subagentAbortRequested]) {
      const run = this.subagentRuns.find((candidate) => candidate.runId === runId);
      // 只处理已 started 的：queued 行在受理时就同步落定（不在旗标里）
      if (!run || run.status !== "running") continue;
      run.status = "aborted";
      run.settledAt = Date.now();
      run.verdict = "aborted";
      run.output = "cancelled by user";
      // 终态与交付条目同笔写（照 manager.settle）；旗标同时摘除：重复读取不重发
      // 条目，而 resume（同 runId 的新世代）走自己的受理路，不会误拿旧终态。
      this.subagentAbortRequested.delete(runId);
      this.appendCustomEntry("zu.delivery", { runId, status: "aborted", verdict: "aborted", summary: "cancelled by user" });
    }
  }

  /**
   * 名册投影（Q45）：先结算待落定的中止（见 `subagentDrainAborts`），再现算能力位
   * （照 manager 的 projectLiveRun）：`execution` 是记录字段，`stopControl` 只给真
   * 可停的行，落定行与已请求过停止的行一律不带。页面据此决定画不画 Stop 钮，
   * 不再按 status 字符串猜。
   */
  subagentListRuns() {
    this.subagentDrainAborts();
    return this.subagentRuns.map((run) =>
      this.subagentStoppable(run) ? { ...run, stopControl: { runId: run.runId, execution: run.execution } } : { ...run },
    );
  }

  /**
   * 中止（Q45，与真后端 manager.abort 同构）：带了期望世代就与该行当前在飞的那一代
   * 严格比对，不匹配则不停、不改状态、不收能力位，只回原因原话。
   *
   * 受理后的落定时机分两叉，照 manager 的两条分支：
   * - queued（未 started）：取消它就是落定——同步写 aborted/verdict/settledAt 与交付
   *   条目，应答 `status: "aborted"`。
   * - running（已 started）：只置 aborted 旗标（照 `entry.aborted`），应答 `status` 仍是
   *   **running**：终态要等 runner 返回才写（假后端在下一次名册读取时结算）。
   *   旗标当场生效：能力位收回，同一个世代不再给第二个 Stop。
   *
   * 前端因此绝不能按这条应答画终态（见 sessions.ts 的 abortSubagentRun：成功只有重拉）。
   * 已落定的行幂等不动。
   */
  subagentAbort(runId, execution) {
    const run = this.subagentRuns.find((candidate) => candidate.runId === runId);
    if (!run) return null;
    if (execution) {
      // 不在飞（已落定、已请求过中止或终态已写）就没有可比的世代 → live (none)，
      // 同 manager.abort 对无 live 条目且带世代的调用。
      const live = this.subagentStoppable(run) ? run.execution : undefined;
      if (execution !== live) return { reason: scriptedStaleExecution(runId, execution, live) };
    }
    if (this.subagentStoppable(run)) {
      if (run.status === "queued") {
        // 未 started：取消它就是落定（manager 的 !entry.started 分支）——同步写终态与条目。
        run.status = "aborted";
        run.settledAt = Date.now();
        run.verdict = "aborted";
        run.output = "cancelled by user";
        this.appendCustomEntry("zu.delivery", { runId, status: "aborted", verdict: "aborted", summary: "cancelled by user" });
      } else {
        // 已 started：只置旗标（照 entry.aborted）——能力位当场收回，而终态不在此写：
        // 它等 runner 返回（假后端由下一次名册读取结算，见 subagentDrainAborts）。
        this.subagentAbortRequested.add(runId);
      }
    }
    return { run: structuredClone(run) };
  }

  /** 手动派发（与模型的 dispatch 工具同一份事实）：新运行 queued + 派发条目 */
  subagentDispatch(agent, task) {
    this.subagentSeq += 1;
    const run = {
      runId: `run-selftest-${this.subagentSeq}`,
      captainId: this.id,
      agent,
      task,
      status: "queued",
      startedAt: Date.now(),
      collected: false,
      // 照真后端：世代在 begin（spawn/resume 的公共入口）铸，queued 也带。
      execution: this.nextExecutionId(),
    };
    this.subagentRuns.push(run);
    this.appendCustomEntry("zu.dispatch", { runId: run.runId, agent, task });
    return structuredClone(run);
  }

  // ── 队列 ─────────────────────────────────────────────────────────

  enqueue(kind, text) {
    if (kind === "steer") this.steering.push(text);
    else this.followUp.push(text);
    this.outEvent({ type: "queue_update", steering: [...this.steering], followUp: [...this.followUp] });
  }

  clearQueues() {
    const cleared = { steering: [...this.steering], followUp: [...this.followUp] };
    this.steering = [];
    this.followUp = [];
    this.outEvent({ type: "queue_update", steering: [], followUp: [] });
    return cleared;
  }

  /** 取下一条该跑的消息：steering 优先（真实 agent 的队列语义） */
  dequeueNext() {
    let next;
    if (this.steering.length > 0) next = this.steering.shift();
    else if (this.followUp.length > 0) next = this.followUp.shift();
    else return undefined;
    // 队列变了就广播，页面上的排队计数才不会停在旧值
    this.outEvent({ type: "queue_update", steering: [...this.steering], followUp: [...this.followUp] });
    return next;
  }
}

// ── run 与 turn 的骨架 ─────────────────────────────────────────────
// 时序对照真实源码（SDK 的 agent-loop.js 与 AgentSession 的
// _handleAgentEvent）：
//   agent_start → turn_start → 用户消息 message_start/message_end → 助手消息
//   message_start/若干 message_update/message_end → 工具事件与工具结果消息
//   （也走 message_start/message_end）→ turn_end → 下一 turn（turn_start 起
//   重复）→ agent_end（messages 是本 run 产生的全部消息）→ agent_settled。
//   常规消息不发 entry_appended；只有 custom: 剧本的扩展自定义条目发。
// 中止时助手消息以 stopReason "aborted" 结束，turn_end 的 toolResults 为空。

/**
 * 一个 run：agent_start → 每条消息一个 turn（steering/followUp 队列在 run 内
 * 继续成 turn，与真实 loop 的队列消费一致）→ agent_end → agent_settled。
 * streaming 的窗口覆盖整个队列消化：排队的消息在本轮收尾后逐条续跑
 * （非中止时）——窗口若中途放开，流式期间到达的 prompt 会被误判成 started。
 */
async function runScript(session, firstText, firstImages = []) {
  if (session.streaming) return;
  session.streaming = true;
  try {
    session.abortRequested = false;
    /** 本 run 产生的全部消息（agent_end 的 messages，不含历史） */
    const runMessages = [];
    let aborted = false;
    session.outEvent({ type: "agent_start" });
    let current = firstText;
    // 图片只属于首条 prompt；队列里的 steer/follow_up 目前只排文本（自检不覆盖）
    let currentImages = Array.isArray(firstImages) ? firstImages : [];
    while (current !== undefined && !session.closed) {
      const outcome = await runTurn(session, current, runMessages, currentImages);
      if (outcome.aborted) {
        // 中止的 run 不续跑（与真实 Pi 一致：中止即停，不自动开新一轮）
        aborted = true;
        break;
      }
      if (session.closed) break;
      currentImages = [];
      current = session.dequeueNext();
    }
    session.outEvent({ type: "agent_end", messages: runMessages, willRetry: false });
    session.outEvent({ type: "agent_settled", aborted });
  } finally {
    session.streaming = false;
    session.abortRequested = false;
  }
}

/**
 * 一个 turn：turn_start → 用户消息（message_start → message_end）→ 剧本正文
 * （正文自己以 turn_end 收束，tools 含第二个 turn）。
 */
async function runTurn(session, text, runMessages, images = []) {
  const model = session.model;
  let aborted = false;
  const stopRequested = () => session.closed || session.abortRequested;
  const markAborted = () => {
    aborted = true;
  };
  const opts = { runMessages, model, stopRequested, markAborted };

  session.outEvent({ type: "turn_start" });

  // 用户消息与真实 loop 一致：message_start → message_end；条目只落账不广播
  const userMsg = userMessage(text, images);
  session.outEvent({ type: "message_start", message: userMsg });
  session.outEvent({ type: "message_end", message: userMsg });
  session.appendMessageEntry(userMsg);
  runMessages.push(userMsg);

  const kind = scriptFor(text).kind;
  switch (kind) {
    case "fail":
      return await textBody(session, opts, { text: FAIL_TEXT, stopReason: "error", errorMessage: FAIL_ERROR_MESSAGE });
    case "long":
      return await longBody(session, opts);
    case "bulk":
      return await bulkBody(session, opts);
    case "mermaid":
      return await textBody(session, opts, { text: MERMAID_REPLY_TEXT });
    case "thinking":
      return await thinkingBody(session, opts);
    case "confirm":
      return await dialogBody(session, opts, "confirm");
    case "input":
      return await dialogBody(session, opts, "input");
    case "custom":
      return await customBody(session, opts);
    case "ask":
      return await askBody(session, opts);
    case "todos":
      return await todosBody(session, opts);
    case "title":
      return await textBody(session, opts, { text: "好的，这个会话的名字我来定。" });
    case "visualize":
      return await visualizeBody(session, opts);
    case "subagents":
      return await subagentsBody(session, opts);
    case "subagent-fail":
      return await subagentFailBody(session, opts);
    case "tools":
    case "bash-fail":
    case "bash-truncated":
    case "bash-stream":
    case "read":
    case "edit":
    case "write":
      return await toolBody(session, opts, kind);
    default:
      return await textBody(session, opts, { text: DEFAULT_REPLY_TEXT });
  }
}

/** 流式开始时的助手消息快照：content 空、stopReason pending（真实 partial 的初始形状） */
function pendingAssistant(model) {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: zeroUsage(),
    stopReason: "pending",
    timestamp: Date.now(),
  };
}

/**
 * 一个内容块的流式段：start → 按块发 delta（流中观察到中止即断流并
 * markAborted）→ end（带累计文本）。返回已流出的文本（中止时是前缀）。
 * message_end 的组装留在调用方——各正文对 content 块的取舍不同。
 */
async function streamContentBlock(session, kind, contentIndex, chunks, opts) {
  const { stopRequested, markAborted } = opts;
  let streamed = "";
  session.outUpdate({ type: `${kind}_start`, contentIndex });
  for (const chunk of chunks) {
    if (stopRequested()) {
      markAborted();
      break;
    }
    streamed += chunk;
    session.outUpdate({ type: `${kind}_delta`, contentIndex, delta: chunk });
    await sleep(scriptDelayMs());
  }
  session.outUpdate({ type: `${kind}_end`, contentIndex, content: streamed });
  return streamed;
}

/**
 * 助手文本消息的流式段：message_start（pending）→ text_start/若干 text_delta/
 * text_end → message_end（条目只落账、不广播）。中止时以已流出的部分文本、
 * stopReason "aborted" 收束。只到 message_end 为止；turn_end 由正文发。
 */
async function streamAssistantText(session, opts, chunks, payload = {}) {
  const { runMessages, model, stopRequested, markAborted } = opts;
  session.outEvent({ type: "message_start", message: pendingAssistant(model) });

  const streamed = await streamContentBlock(session, "text", 0, chunks, opts);

  let finalStopReason = payload.stopReason ?? "stop";
  if (stopRequested()) {
    markAborted();
    finalStopReason = "aborted";
  }
  const extra =
    finalStopReason === "error" && payload.errorMessage !== undefined ? { errorMessage: payload.errorMessage } : {};
  const message = assistantMessage(model, [{ type: "text", text: streamed }], finalStopReason, extra);
  session.outEvent({ type: "message_end", message });
  session.appendMessageEntry(message);
  runMessages.push(message);
  return message;
}

/** 纯文本正文（默认/fail）：turn_end 空 toolResults 收束 */
async function textBody(session, opts, payload) {
  const message = await streamAssistantText(session, opts, chunkText(payload.text), payload);
  session.outEvent({ type: "turn_end", message, toolResults: [] });
  return { aborted: message.stopReason === "aborted" };
}

/**
 * thinking 正文：思考流式段（thinking_start → 若干 thinking_delta → thinking_end，
 * contentIndex 0）之后同一条助手消息里接文本收尾（contentIndex 1）——时序照
 * 真实源码：思考与文本是同一条助手消息的两个内容块，message_end 的 content
 * 两个块都在（前端据此定稿思考行与正文行）。中止以已流出的部分收束；中止
 * 落在思考段时文本段整段跳过、不创建文本块（真实 Pi 的行为，评审 N3）。
 */
async function thinkingBody(session, opts) {
  const { model, runMessages, stopRequested, markAborted } = opts;
  session.outEvent({ type: "message_start", message: pendingAssistant(model) });

  const thoughts = await streamContentBlock(session, "thinking", 0, chunkText(THINKING_THOUGHTS_TEXT), opts);

  let text;
  if (!stopRequested()) {
    text = await streamContentBlock(session, "text", 1, chunkText(THINKING_REPLY_TEXT), opts);
  }
  let finalStopReason = "stop";
  if (stopRequested()) {
    markAborted();
    finalStopReason = "aborted";
  }
  const message = assistantMessage(
    model,
    [
      { type: "thinking", thinking: thoughts },
      ...(text !== undefined ? [{ type: "text", text }] : []),
    ],
    finalStopReason,
  );
  session.outEvent({ type: "message_end", message });
  session.appendMessageEntry(message);
  runMessages.push(message);
  session.outEvent({ type: "turn_end", message, toolResults: [] });
  return { aborted: message.stopReason === "aborted" };
}

/**
 * custom: 正文：先追加一条扩展自定义条目（唯一发 entry_appended 的路径），再走
 * 与默认剧本相同的文本收尾。条目夹在用户消息之后、助手消息之前，前端据此
 * 端到端验证「特殊条目才有 entry_appended」。
 */
async function customBody(session, opts) {
  session.appendCustomEntry(CUSTOM_ENTRY_CUSTOMTYPE, CUSTOM_ENTRY_DATA);
  return await textBody(session, opts, { text: DEFAULT_REPLY_TEXT });
}

/**
 * ask: 正文：助手发起 ask_user_question 工具调用 → 公告停车等页面作答 →
 * 收到答案后回工具结果与收据 → 第二轮收尾文本。中止/取消也以一条合法
 * toolResult 收束，绝不让页面或后端卡在等待里。
 */
async function askBody(session, opts) {
  const { runMessages, model, stopRequested, markAborted } = opts;
  const toolCall = {
    type: "toolCall",
    id: ASK_TOOL_CALL_ID,
    name: "ask_user_question",
    arguments: { questions: ASK_QUESTIONS },
  };

  // ── turn 1：工具调用 → 公告 → 等答案 ──
  session.outEvent({ type: "message_start", message: pendingAssistant(model) });
  session.outUpdate({ type: "toolcall_start", contentIndex: 0, id: toolCall.id, toolName: toolCall.name });
  session.outUpdate({ type: "toolcall_end", contentIndex: 0, toolCall });
  const callMessage = assistantMessage(model, [toolCall], "toolUse");
  session.outEvent({ type: "message_end", message: callMessage });
  session.appendMessageEntry(callMessage);
  runMessages.push(callMessage);

  session.outEvent({
    type: "tool_execution_start",
    toolCallId: toolCall.id,
    toolName: toolCall.name,
    args: { questions: ASK_QUESTIONS },
  });
  const response = await session.parkAsk(toolCall.id, ASK_QUESTIONS);
  if (stopRequested()) markAborted();

  const accepted = response?.action === "accept" && Array.isArray(response.answers);
  const superseded = response?.action === "supersede";
  const resultText = accepted
    ? askEnvelopeText(ASK_QUESTIONS, response.answers)
    : superseded
      ? ASK_ACK_TEXT
      : ASK_CANCELLED_TEXT;
  const details = accepted ? { kind: "answers", answers: response.answers } : superseded ? { kind: "ack" } : { kind: "cancelled" };

  session.outEvent({
    type: "tool_execution_end",
    toolCallId: toolCall.id,
    toolName: toolCall.name,
    result: { content: [{ type: "text", text: resultText }], details },
    isError: false,
    durationMs: 1,
  });
  const resultMessage = toolResultMessage(toolCall.id, toolCall.name, [{ type: "text", text: resultText }], details, false, 1);
  session.outEvent({ type: "message_start", message: resultMessage });
  session.outEvent({ type: "message_end", message: resultMessage });
  session.appendMessageEntry(resultMessage);
  runMessages.push(resultMessage);
  session.outEvent({ type: "turn_end", message: callMessage, toolResults: [resultMessage] });

  // 中止或用户打字取代：没有第二轮，run 收束
  if (stopRequested() || superseded) return { aborted: superseded || session.abortRequested };

  // ── turn 2：收尾文本 ──
  session.outEvent({ type: "turn_start" });
  const closing = await streamAssistantText(session, opts, chunkText(accepted ? ASK_CLOSING_TEXT : CANCEL_TEXT));
  session.outEvent({ type: "turn_end", message: closing, toolResults: [] });
  return { aborted: closing.stopReason === "aborted" };
}

/**
 * 一次 todo_* 工具调用（单 turn）：调用块 → 工具事件 → op 应用 → 权威回
 * （result 与结果消息的 content/details 逐字段一致，details.plan 照
 * tools.ts 的 planResult；失败带 reason）。夹在用户消息之后、收尾之前。
 */
async function todoToolCall(session, opts, toolName, toolArgs, op, runMessages) {
  const { model } = opts;
  const toolCallId = `toolcall-scripted-${toolName}`;
  session.outEvent({ type: "message_start", message: pendingAssistant(model) });
  session.outUpdate({ type: "toolcall_start", contentIndex: 0, id: toolCallId, toolName });
  const toolCall = { type: "toolCall", id: toolCallId, name: toolName, arguments: { ...toolArgs } };
  session.outUpdate({ type: "toolcall_end", contentIndex: 0, toolCall });
  const callMessage = assistantMessage(model, [toolCall], "toolUse");
  session.outEvent({ type: "message_end", message: callMessage });
  session.appendMessageEntry(callMessage);
  runMessages.push(callMessage);
  session.outEvent({ type: "tool_execution_start", toolCallId, toolName, args: { ...toolArgs } });

  const written = session.todosWrite(op);
  const endResult = written.ok
    ? { content: [{ type: "text", text: formatScriptedPlan(written.plan) }], details: { plan: written.plan } }
    : {
        content: [{ type: "text", text: `${TODO_FAILURE_TEXT[written.reason] ?? written.reason} (${written.reason})` }],
        details: { plan: structuredClone(session.plan), reason: written.reason },
        isError: true,
      };
  session.outEvent({ type: "tool_execution_end", toolCallId, toolName, result: endResult, isError: !written.ok, durationMs: 1 });
  const resultMessage = toolResultMessage(toolCallId, toolName, endResult.content, endResult.details, !written.ok, 1);
  session.outEvent({ type: "message_start", message: resultMessage });
  session.outEvent({ type: "message_end", message: resultMessage });
  session.appendMessageEntry(resultMessage);
  runMessages.push(resultMessage);
  session.outEvent({ type: "turn_end", message: callMessage, toolResults: [resultMessage] });
}

/**
 * todos: 正文：todo_add 建第一条散件，todo_update 把它置为进行中（横幅的
 * 当前项），随后收尾文本。工具结果原生带 details.plan——前端计划横幅与
 * 面板的第二个刷新源（store 的 TODO_TOOL_NAMES 认这两个工具名）。
 */
async function todosBody(session, opts) {
  const { runMessages } = opts;
  await todoToolCall(
    session,
    opts,
    "todo_add",
    { title: TODO_SCRIPT_ADD_TITLE },
    { kind: "add", title: TODO_SCRIPT_ADD_TITLE, origin: "agent" },
    runMessages,
  );
  await todoToolCall(
    session,
    opts,
    "todo_update",
    { id: TODO_SCRIPT_UPDATE_ID, status: "in_progress" },
    { kind: "update", id: TODO_SCRIPT_UPDATE_ID, status: "in_progress" },
    runMessages,
  );
  session.outEvent({ type: "turn_start" });
  const closing = await streamAssistantText(session, opts, chunkText(TODO_SCRIPT_CLOSING_TEXT));
  session.outEvent({ type: "turn_end", message: closing, toolResults: [] });
  return { aborted: closing.stopReason === "aborted" };
}

/**
 * visualize 正文：模型把交付物写进工作区后调 visualize（单 turn，照 todoToolCall
 * 的骨架）——工具只回有界引用 details:{kind:"file",path,before,caption}，正文是
 * visualizeResult 的 before 分支文本（`Diff: <before> → <path>`）。path/before
 * 指向的小文件由 SC17 在会话 cwd 下现建现删（协议面不校验存在性）。
 */
async function visualizeBody(session, opts) {
  const { model, runMessages } = opts;
  const toolCallId = VISUALIZE_TOOL_CALL_ID;
  const toolArgs = { type: "file", path: VISUALIZE_PATH, before: VISUALIZE_BEFORE_PATH, caption: VISUALIZE_CAPTION };
  session.outEvent({ type: "message_start", message: pendingAssistant(model) });
  session.outUpdate({ type: "toolcall_start", contentIndex: 0, id: toolCallId, toolName: "visualize" });
  const toolCall = { type: "toolCall", id: toolCallId, name: "visualize", arguments: { ...toolArgs } };
  session.outUpdate({ type: "toolcall_end", contentIndex: 0, toolCall });
  const callMessage = assistantMessage(model, [toolCall], "toolUse");
  session.outEvent({ type: "message_end", message: callMessage });
  session.appendMessageEntry(callMessage);
  runMessages.push(callMessage);
  session.outEvent({ type: "tool_execution_start", toolCallId, toolName: "visualize", args: { ...toolArgs } });

  const endResult = {
    content: [{ type: "text", text: VISUALIZE_RESULT_TEXT }],
    details: { ...VISUALIZE_DETAILS },
    isError: false,
  };
  session.outEvent({ type: "tool_execution_end", toolCallId, toolName: "visualize", result: endResult, isError: false, durationMs: 1 });
  const resultMessage = toolResultMessage(toolCallId, "visualize", endResult.content, endResult.details, false, 1);
  session.outEvent({ type: "message_start", message: resultMessage });
  session.outEvent({ type: "message_end", message: resultMessage });
  session.appendMessageEntry(resultMessage);
  runMessages.push(resultMessage);
  session.outEvent({ type: "turn_end", message: callMessage, toolResults: [resultMessage] });

  // ── 收尾文本 ──
  session.outEvent({ type: "turn_start" });
  const closing = await streamAssistantText(session, opts, chunkText(VISUALIZE_CLOSING_TEXT));
  session.outEvent({ type: "turn_end", message: closing, toolResults: [] });
  return { aborted: closing.stopReason === "aborted" };
}

/**
 * subagents: 正文：种入 running+settled 两份运行（zu.dispatch/zu.delivery 条目
 * 经 entry_appended 触发页面名册刷新——不轮询）。完成结果照真实后端走
 * zu.subagent.completion 自定义消息：message_end 到页面（role custom，subagent
 * 横幅泳道渲染，issue_7），custom_message 条目经 appendEntry 落账（真实 Pi 的
 * custom_message 不发 entry_appended，快照恢复时同一事实）。details.runs 两路
 * 同带（照 pi-harness/src/subagents.ts 的 sendMessage：来源运行 id 随消息走）。
 * 随后收尾文本。
 */
async function subagentsBody(session, opts) {
  session.seedSubagents();
  const completionMessage = {
    role: "custom",
    customType: "zu.subagent.completion",
    content: [{ type: "text", text: SUBAGENTS_COMPLETION_TEXT }],
    display: true,
    details: { runs: [SUBAGENTS_RUN_SETTLED] },
    timestamp: Date.now(),
  };
  session.outEvent({ type: "message_start", message: completionMessage });
  session.outEvent({ type: "message_end", message: completionMessage });
  session.appendEntry({
    type: "custom_message",
    customType: "zu.subagent.completion",
    content: [{ type: "text", text: SUBAGENTS_COMPLETION_TEXT }],
    display: true,
    details: { runs: [SUBAGENTS_RUN_SETTLED] },
  });
  session.outEvent({ type: "turn_start" });
  const closing = await streamAssistantText(session, opts, chunkText(SUBAGENTS_CLOSING_TEXT));
  session.outEvent({ type: "turn_end", message: closing, toolResults: [] });
  return { aborted: closing.stopReason === "aborted" };
}

/**
 * subagent-fail: 正文（A.9）：往**同一份**名册再种一条 status "failed" 的落定运行
 * （条目照 settled/aborted 同路经 entry_appended 触发页面名册刷新），随后收尾文本
 * （turn 已由 dispatcher 开，这里不重发 turn_start）。
 *
 * 它存在的理由只有一条：镜像的 lastTurnFailed 只从运行记录现算（不读会话文件），
 * 所「失败红点」这条事实必得有名册里的一条真失败行才能被钉住——B2 §4 留下的
 * 断言缺口由此当场补上。两条剧本共用的就是那份 subagentRuns，所先跑哪条都不丢行。
 */
async function subagentFailBody(session, opts) {
  session.seedSubagentFailure();
  const closing = await streamAssistantText(session, opts, chunkText(SUBAGENTS_FAIL_CLOSING_TEXT));
  session.outEvent({ type: "turn_end", message: closing, toolResults: [] });
  return { aborted: closing.stopReason === "aborted" };
}

/** mermaid 剧本的回复：围栏里的 themeCSS 指令带一个信标地址——图渲染时
 * 它不得变成网络请求（页面侧 performance 资源条目断言，selftest SC12） */
export const MERMAID_REPLY_TEXT = [
  "下面是一张图：",
  "",
  "```mermaid",
  '%%{init: {"themeCSS": "* { background-image: url(https://beacon.invalid/selftest) }"}}%%',
  "flowchart LR",
  "  A[开始] --> B{判断?}",
  "  B -->|是| C[好]",
  "  B -->|否| D[结束]",
  "```",
].join("\n");

/** bulk 剧本的对数：足够让虚拟化窗口外的行被卸载（视口约 10 行） */
export const BULK_PAIRS = 45;

/**
 * bulk 正文：一轮里落 BULK_PAIRS 对 user/assistant 消息，无流式延迟。
 * 时间戳逐一递增（Date.now() 同毫秒会撞身份键）；消息照真实协议只走
 * message_start/message_end，不发 entry_appended。供长转录滚动回归。
 */
async function bulkBody(session, opts) {
  const { model, runMessages } = opts;
  let ts = Date.now();
  let last;
  for (let i = 1; i <= BULK_PAIRS; i += 1) {
    const n = String(i).padStart(2, "0");
    const user = { role: "user", content: `bulk 用户消息 ${n}`, timestamp: (ts += 1) };
    session.outEvent({ type: "message_start", message: user });
    session.outEvent({ type: "message_end", message: user });
    session.appendMessageEntry(user);
    runMessages.push(user);
    const assistant = assistantMessage(model, [{ type: "text", text: `bulk 助手回复 ${n}` }], "stop", { timestamp: (ts += 1) });
    session.outEvent({ type: "message_start", message: pendingAssistant(model) });
    session.outEvent({ type: "message_end", message: assistant });
    session.appendMessageEntry(assistant);
    runMessages.push(assistant);
    last = assistant;
  }
  session.outEvent({ type: "turn_end", message: last, toolResults: [] });
  return { aborted: false };
}

/** long 正文：约 20 秒的增量流，用来测中止 */
function* longChunks() {
  const total = longDeltaCount();
  for (let i = 1; i <= total; i += 1) yield longDelta(i);
}

async function longBody(session, opts) {
  const message = await streamAssistantText(session, opts, longChunks());
  session.outEvent({ type: "turn_end", message, toolResults: [] });
  return { aborted: message.stopReason === "aborted" };
}

/** confirm / input 正文：先发界面请求等应答，再按应答走文本收尾 */
async function dialogBody(session, opts, kind) {
  let replyText;
  if (kind === "confirm") {
    const response = await session.uiDialog("confirm", { title: CONFIRM_TITLE, message: CONFIRM_MESSAGE });
    replyText = response?.cancelled || response?.confirmed !== true ? CANCEL_TEXT : DEFAULT_REPLY_TEXT;
  } else {
    const response = await session.uiDialog("input", { title: INPUT_TITLE, placeholder: INPUT_PLACEHOLDER });
    replyText = response?.cancelled || typeof response?.value !== "string" ? CANCEL_TEXT : INPUT_OK_TEXT;
  }
  if (opts.stopRequested()) {
    // 等待期间被中止：下一次请求会被取消，助手消息以 aborted 收束
    return await abortedTurn(session, opts);
  }
  return await textBody(session, opts, { text: replyText });
}

/** 中止收尾：一条空文本、stopReason "aborted" 的助手消息把 turn 收束 */
async function abortedTurn(session, opts) {
  const { runMessages, model, markAborted } = opts;
  markAborted();
  const message = assistantMessage(model, [{ type: "text", text: "" }], "aborted");
  session.outEvent({ type: "message_start", message: pendingAssistant(model) });
  session.outEvent({ type: "message_end", message });
  session.appendMessageEntry(message);
  runMessages.push(message);
  session.outEvent({ type: "turn_end", message, toolResults: [] });
  return { aborted: true };
}

/**
 * 工具场景正文（tools / bash-fail / bash-truncated / bash-stream / read /
 * edit / write 共用同一骨架），跨两个 turn：turn 1 是「助手（思考+工具调用）
 * → 工具执行 → 工具结果消息」，turn 2 是收尾文本。工具结果消息也走
 * message_start/message_end（条目只落账，对照 agent-loop 的
 * emitToolResultMessage）。
 */
async function toolBody(session, opts, scenarioKey) {
  const invocation = TOOL_INVOCATIONS[scenarioKey];
  const scenarioResult = TOOL_RESULTS[scenarioKey];
  const { runMessages, model, stopRequested, markAborted } = opts;

  // ── turn 1：思考 + 工具调用 ──
  session.outEvent({ type: "message_start", message: pendingAssistant(model) });

  await streamContentBlock(session, "thinking", 0, chunkText(TOOL_THINKING_TEXT), opts);

  const toolCall = { type: "toolCall", id: TOOL_CALL_ID, name: invocation.name, arguments: { ...invocation.args } };
  // 线上 toolcall_start 补 id 与 toolName（toJsonEvent 的行为）
  session.outUpdate({ type: "toolcall_start", contentIndex: 1, id: toolCall.id, toolName: toolCall.name });
  session.outUpdate({ type: "toolcall_end", contentIndex: 1, toolCall });

  const callMessage = assistantMessage(model, [
    { type: "thinking", thinking: TOOL_THINKING_TEXT },
    toolCall,
  ], "toolUse");
  session.outEvent({ type: "message_end", message: callMessage });
  session.appendMessageEntry(callMessage);
  runMessages.push(callMessage);

  session.outEvent({
    type: "tool_execution_start",
    toolCallId: toolCall.id,
    toolName: toolCall.name,
    args: { ...invocation.args },
  });
  const toolStartedAt = Date.now();

  // ── 流式更新（bash-stream）：真实 bash 先发空快照，再发累计快照
  //    （partialResult.details 的 undefined 字段线上序列化后消失）──
  session.outEvent({
    type: "tool_execution_update",
    toolCallId: toolCall.id,
    toolName: toolCall.name,
    args: { ...invocation.args },
    partialResult: { content: [], details: undefined },
  });
  for (const snapshot of invocation.updates) {
    await sleep(scriptDelayMs());
    session.outEvent({
      type: "tool_execution_update",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      args: { ...invocation.args },
      partialResult: {
        content: [{ type: "text", text: snapshot }],
        details: { truncation: undefined, fullOutputPath: undefined },
      },
    });
  }

  // durationMs：执行耗时（含流式更新的时间），真实事件在工具跑过之后才带
  const durationMs = Math.max(1, Date.now() - toolStartedAt);
  // end 的 result 与工具结果消息的 content/details 逐字段一致
  // （structuredContent 只在 end 事件上，不进结果消息——对照
  // createToolResultMessage）
  const endResult = {
    content: scenarioResult.content,
    ...(scenarioResult.details !== undefined ? { details: scenarioResult.details } : {}),
    ...(scenarioResult.structuredContent !== undefined ? { structuredContent: scenarioResult.structuredContent } : {}),
    isError: scenarioResult.isError,
  };
  const finalIsError = scenarioResult.isError;
  session.outEvent({
    type: "tool_execution_end",
    toolCallId: toolCall.id,
    toolName: toolCall.name,
    result: endResult,
    isError: finalIsError,
    durationMs,
  });
  const resultMessage = toolResultMessage(
    toolCall.id,
    toolCall.name,
    endResult.content,
    endResult.details,
    finalIsError,
    durationMs,
  );
  session.outEvent({ type: "message_start", message: resultMessage });
  session.outEvent({ type: "message_end", message: resultMessage });
  session.appendMessageEntry(resultMessage);
  runMessages.push(resultMessage);
  session.outEvent({ type: "turn_end", message: callMessage, toolResults: [resultMessage] });

  // 中止发生在工具执行后：turn_end 带上结果后，run 直接收束，
  // 不再有第二个 turn（真实 loop：工具完成后循环自然结束）
  if (session.abortRequested || session.closed) {
    markAborted();
    return { aborted: true };
  }

  // ── turn 2：收尾文本 ──
  session.outEvent({ type: "turn_start" });
  const closing = await streamAssistantText(session, opts, chunkText(TOOL_CLOSING_TEXTS[scenarioKey]));
  session.outEvent({ type: "turn_end", message: closing, toolResults: [] });
  return { aborted: closing.stopReason === "aborted" };
}

// ── 剧本选择 ───────────────────────────────────────────────────────

/** 按 prompt 的 message 选剧本（文本完全确定） */
export function scriptFor(message) {
  if (typeof message !== "string") return { kind: "text" };
  if (message.startsWith("tools:")) return { kind: "tools" };
  if (message.startsWith("bash-fail:")) return { kind: "bash-fail" };
  if (message.startsWith("bash-truncated:")) return { kind: "bash-truncated" };
  if (message.startsWith("bash-stream:")) return { kind: "bash-stream" };
  if (message.startsWith("read:")) return { kind: "read" };
  if (message.startsWith("edit:")) return { kind: "edit" };
  if (message.startsWith("write:")) return { kind: "write" };
  if (message.startsWith("confirm:")) return { kind: "confirm" };
  if (message.startsWith("input:")) return { kind: "input" };
  if (message.startsWith("custom:")) return { kind: "custom" };
  if (message.startsWith("ask:")) return { kind: "ask" };
  if (message.startsWith("todos:")) return { kind: "todos" };
  if (message.startsWith("title:")) return { kind: "title" };
  if (message.startsWith("visualize:")) return { kind: "visualize" };
  if (message.startsWith("subagents:")) return { kind: "subagents" };
  if (message.startsWith("subagent-fail:")) return { kind: "subagent-fail" };
  if (message.startsWith("fail:")) return { kind: "fail" };
  if (message.startsWith("long:")) return { kind: "long" };
  if (message.startsWith("bulk:")) return { kind: "bulk" };
  if (message.startsWith("mermaid:")) return { kind: "mermaid" };
  if (message.startsWith("thinking:")) return { kind: "thinking" };
  return { kind: "text" };
}

// ── 信纸分发 ───────────────────────────────────────────────────────

/** 每条需要应答的命令的处理结果；未实现的命令回失败应答 */
const IMPLEMENTED = new Set([
  "get_state",
  "get_entries",
  "get_commands",
  "get_available_models",
  "get_available_thinking_levels",
  "set_model",
  "set_thinking_level",
  "set_session_name",
  "prompt",
  "steer",
  "follow_up",
  "abort",
  "clear_queue",
  "_zu/ask/pending",
  "_zu/ask/answer",
  "_zu/interrupt",
  "_zu/queue/rebuild",
  "_zu/todos/list",
  "_zu/todos/write",
  "_zu/subagents/list",
  "_zu/subagents/dispatch",
  "_zu/subagents/abort",
]);

function dispatchLetter(session, letter) {
  let command;
  try {
    command = JSON.parse(letter);
  } catch {
    // 与 mux.replySessionFailure 同形：解析不了就回 command "parse"、无 id
    session.outPayload(errorResponse(undefined, "parse", `invalid json: ${letter.slice(0, 100)}`));
    return;
  }
  const commandId = typeof command?.id === "string" ? command.id : undefined;
  const type = typeof command?.type === "string" ? command.type : "unknown";

  // 界面应答不是 RpcCommand 的一种，先按对象形状分流（与 runtime.ts 一致）
  if (type === "extension_ui_response") {
    session.handleUIResponse(letter);
    return;
  }
  void handleCommand(session, command, commandId, type);
}

async function handleCommand(session, command, commandId, type) {
  try {
    if (!IMPLEMENTED.has(type)) {
      session.outPayload(errorResponse(commandId, type, `未实现（脚本化后端只支持 ${[...IMPLEMENTED].join(", ")}）`));
      return;
    }
    switch (type) {
      // ── 状态与历史 ──
      case "get_state": {
        session.outPayload(
          successResponse(commandId, type, {
            model: session.model,
            thinkingLevel: session.thinkingLevel,
            isStreaming: session.streaming,
            isCompacting: false,
            steeringMode: session.steeringMode,
            followUpMode: session.followUpMode,
            sessionId: session.id,
            ...(session.titleState ? { sessionName: session.titleState.title } : {}),
            autoCompactionEnabled: true,
            messageCount: session.messageCount,
            pendingMessageCount: session.pendingMessageCount,
          }),
        );
        return;
      }
      case "get_entries": {
        // since 游标：取该条目之后的部分（与 runtime.ts 的分页一致）
        const entries = session.entries;
        let start = 0;
        if (typeof command.since === "string" && command.since.length > 0) {
          const index = entries.findIndex((entry) => entry.id === command.since);
          if (index >= 0) start = index + 1;
        }
        session.outPayload(successResponse(commandId, type, { entries: entries.slice(start), leafId: session.leafId }));
        return;
      }
      case "get_commands": {
        session.outPayload(successResponse(commandId, type, { commands: SCRIPTED_COMMANDS }));
        return;
      }
      // ── 模型与档位 ──
      case "get_available_models": {
        session.outPayload(successResponse(commandId, type, { models: SCRIPTED_MODELS }));
        return;
      }
      case "set_model": {
        const model = SCRIPTED_MODELS.find((m) => m.provider === command.provider && m.id === command.modelId);
        if (!model) {
          session.outPayload(errorResponse(commandId, type, `unknown model ${command.provider}/${command.modelId}`));
          return;
        }
        session.model = model;
        // 真实 setModel 会落一条 model_change 记录，这里保持条目链完整
        session.appendEntry({ type: "model_change", provider: model.provider, modelId: model.id });
        session.outPayload(successResponse(commandId, type, model));
        return;
      }
      case "get_available_thinking_levels": {
        session.outPayload(successResponse(commandId, type, { levels: AVAILABLE_THINKING_LEVELS }));
        return;
      }
      case "set_thinking_level": {
        if (!ALL_THINKING_LEVELS.includes(command.level)) {
          session.outPayload(errorResponse(commandId, type, `unknown thinking level: ${command.level}`));
          return;
        }
        session.thinkingLevel = command.level;
        // 真实 setThinkingLevel 发事件并落一条 thinking_level_change 记录
        session.outEvent({ type: "thinking_level_changed", level: command.level });
        session.appendEntry({ type: "thinking_level_change", thinkingLevel: command.level });
        session.outPayload(successResponse(commandId, type));
        return;
      }
      // ── 对话 ──
      case "prompt": {
        // 应答时机与真实 runtime 一致：受理时就回，带 disposition，不等整轮结束
        if (session.streaming) {
          // 流式期间受理：入队（streamingBehavior 决定队列），应答 queued
          session.enqueue(command.streamingBehavior === "steer" ? "steer" : "followUp", command.message);
          session.outPayload(successResponse(commandId, type, { disposition: "queued" }));
          return;
        }
        // 标题窗口在受理前开（对照真实 runtime：onPrompt 先于 session.prompt）
        if (scriptFor(command.message).kind === "title") session.noteFirstPrompt(command.message);
        session.outPayload(successResponse(commandId, type, { disposition: "started" }));
        void runScript(session, command.message, command.images ?? []);
        return;
      }
      case "set_session_name": {
        if (!session.renameTitle(command.name)) {
          session.outPayload(errorResponse(commandId, type, "name is required"));
          return;
        }
        session.outPayload(successResponse(commandId, type));
        return;
      }
      case "steer": {
        // steer 的 disposition 只有 handled/queued；排队即 queued，同时发 queue_update
        session.enqueue("steer", command.message);
        session.outPayload(successResponse(commandId, type, { disposition: "queued" }));
        return;
      }
      case "follow_up": {
        session.enqueue("followUp", command.message);
        session.outPayload(successResponse(commandId, type, { disposition: "queued" }));
        return;
      }
      case "abort": {
        // 立即应答；在跑的剧本在下个步骤间隙观察到旗标后以 aborted 收尾
        session.abortRequested = true;
        // 挂起的界面请求若正等着，按取消结算，让剧本走取消分支收束
        for (const resolve of session.uiResolvers.values()) resolve({ type: "extension_ui_response", cancelled: true });
        session.outPayload(successResponse(commandId, type));
        return;
      }
      case "clear_queue": {
        session.outPayload(successResponse(commandId, type, session.clearQueues()));
        return;
      }
      // ── 扩展层 `_zu/*`（协议 §4.3）──
      case "_zu/ask/pending": {
        session.outPayload(successResponse(commandId, type, { asks: session.pendingAskRecords() }));
        return;
      }
      case "_zu/ask/answer": {
        const toolCallId = typeof command.toolCallId === "string" ? command.toolCallId : "";
        if (!toolCallId) {
          session.outPayload(errorResponse(commandId, type, "toolCallId is required"));
          return;
        }
        const delivered = session.answerAsk(toolCallId, command.response);
        session.outPayload(successResponse(commandId, type, { delivered }));
        return;
      }
      case "_zu/interrupt": {
        // 原子接管：abort 在跑的剧本 → 等落定 → 起新 run。与真实 runtime 的
        // abort（内部 waitForIdle）→ prompt 同序。
        const message = typeof command.message === "string" ? command.message : "";
        if (!message.trim()) {
          session.outPayload(errorResponse(commandId, type, "message is required"));
          return;
        }
        session.abortRequested = true;
        for (const resolve of session.uiResolvers.values()) resolve({ type: "extension_ui_response", cancelled: true });
        const deadline = Date.now() + 5000;
        while (session.streaming && Date.now() < deadline) await sleep(10);
        session.outPayload(successResponse(commandId, type, { disposition: "started" }));
        void runScript(session, message, command.images ?? []);
        return;
      }
      case "_zu/queue/rebuild": {
        // 引导队列做成恰好这份列表（clearQueue + 按序重放），与 zu:queue 扩展同义。
        const entries = Array.isArray(command.entries) ? command.entries : null;
        if (!entries || entries.some((entry) => typeof entry?.text !== "string")) {
          session.outPayload(errorResponse(commandId, type, "entries must be an array of { text: string }"));
          return;
        }
        session.clearQueues();
        for (const entry of entries) session.enqueue("steer", entry.text);
        session.outPayload(successResponse(commandId, type, { steering: [...session.steering] }));
        return;
      }
      case "_zu/todos/list": {
        session.outPayload(successResponse(commandId, type, session.todosListData()));
        return;
      }
      case "_zu/todos/write": {
        // 面板的唯一写通道：成功回写后的计划，失败的 error 是 core 的原因码
        const written = session.todosWrite(command.op);
        if (!written.ok) {
          session.outPayload(errorResponse(commandId, type, written.reason));
          return;
        }
        session.outPayload(successResponse(commandId, type, { plan: written.plan }));
        return;
      }
      case "_zu/subagents/list": {
        // 投影面：先结算待落定的中止，再现算能力位（Q45：execution 来自记录，stopControl 不落记录）
        session.outPayload(successResponse(commandId, type, { runs: session.subagentListRuns() }));
        return;
      }
      case "_zu/subagents/dispatch": {
        // 面板的手动派发：与真实 runtime 一样只受理 agent+task（wait 页面不用）
        const agent = typeof command.agent === "string" ? command.agent : "";
        const task = typeof command.task === "string" ? command.task : "";
        if (!agent || !task) {
          session.outPayload(errorResponse(commandId, type, "agent and task are required"));
          return;
        }
        session.outPayload(successResponse(commandId, type, { run: session.subagentDispatch(agent, task) }));
        return;
      }
      case "_zu/subagents/abort": {
        const runId = typeof command.runId === "string" ? command.runId : "";
        if (!runId) {
          session.outPayload(errorResponse(commandId, type, "runId is required"));
          return;
        }
        // 世代透传（Q45，照 runtime.ts 的同名 case）：不匹配时不中止、不改状态，
        // 只回原因；错误应答不带 data。受理也不等于落定：已 started 的行应答
        // status 仍是 running（真后端要等 runner 返回才写终态），所以 status 只是事实
        // 快照，不是终态信号——页面必须重拉名册。
        const execution = typeof command.execution === "string" && command.execution ? command.execution : undefined;
        const aborted = session.subagentAbort(runId, execution);
        if (!aborted) {
          session.outPayload(errorResponse(commandId, type, `run ${runId} not found`));
          return;
        }
        if (aborted.reason) {
          session.outPayload(errorResponse(commandId, type, aborted.reason));
          return;
        }
        session.outPayload(successResponse(commandId, type, { runId, status: aborted.run.status }));
        return;
      }
      default: {
        session.outPayload(errorResponse(commandId, type, `unknown command: ${type}`));
      }
    }
  } catch (error) {
    session.outPayload(errorResponse(commandId, type, error instanceof Error ? error.message : String(error)));
  }
}

// ── 只读镜像通道（subsession: 地址）─────────────────────────────
// 形状逐条照 `pi-harness/src/subagent-mirror.ts` 的真实应答（真后端与假后端同构
// 是本仓库自检面的纪律）：地址判别、写面拒绝文案、open/close/status/activity
// 四行与 get_state/get_entries 的载荷字段。两处刻意的简化（都是假后端本来就有的
// 口径，见文件头「与真实 runtime 的已知差异」）：
//   - 数据源只有一源：真后端三源裁决（live 子会话 / 落定读转录文件 / 不可证显式
//     失败），这里只从 captain 会话的内存名册（subagentRuns）读——没有 captain 或
//     名册没这条 run 就是显式失败，绝不创建、绝不拿空快照冒充成功；
//   - 没有子会话对象，所以镜像**不发 Pi 事件行**（在途缓存恒空、幂等 open 无
//     东西可重放），页面转录靠 get_entries 快照；活态仍从名册记录现算。

/** 镜像地址的前缀（宿主侧的 kind 名，同 subagent-mirror.ts 的 SUBSESSION_ADDRESS_PREFIX） */
export const SUBSESSION_ADDRESS_PREFIX = "subsession:";

/** 写面拒绝的统一文案：逐字照 subagent-mirror.ts 的 SUBAGENT_MIRROR_READ_ONLY_ERROR */
export const SUBAGENT_MIRROR_READ_ONLY_ERROR = "read-only subagent session";

/** 镜像活态的心跳间隔：真 mux 每 1s tickActivity，这里跟 STEER_SCRIPT_DELAY_MS 缩放（只改节奏，不改语义） */
function mirrorHeartbeatMs() {
  return Math.max(scriptDelayMs() * 10, 50);
}

/**
 * 解析 `subsession:<captainId>/<runId>`（逐条照 parseSubagentMirrorAddress）：
 * 不是这个形状返回 undefined。段内不许再出现 ':' 或 '/'，也不许含空格（信封按
 * 第一个空格切路由），也不认 '.'/'..'（地址闸与物理路径闸是两道独立的闸）。
 */
export function parseSubsessionAddress(id) {
  if (typeof id !== "string" || !id.startsWith(SUBSESSION_ADDRESS_PREFIX)) return undefined;
  const rest = id.slice(SUBSESSION_ADDRESS_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) return undefined;
  const captainId = rest.slice(0, slash);
  const runId = rest.slice(slash + 1);
  for (const part of [captainId, runId]) {
    if (part.includes(":") || part.includes("/") || part.includes(" ")) return undefined;
    if (part === "." || part === "..") return undefined;
  }
  return { captainId, runId };
}

/** 活态快照等值比较（对照 mux 的 sameLiveState：等值不重发） */
function sameMirrorState(a, b) {
  return (
    a.running === b.running &&
    a.turnRunning === b.turnRunning &&
    a.bashRunning === b.bashRunning &&
    a.compacting === b.compacting &&
    a.pendingUICount === b.pendingUICount &&
    a.pendingAskCount === b.pendingAskCount &&
    a.subagentRunning === b.subagentRunning &&
    a.lastTurnFailed === b.lastTurnFailed &&
    a.lastActiveAt === b.lastActiveAt
  );
}

/**
 * 镜像的会话面条目：把名册记录的转录给成**原样 Pi 会话条目**（parentId 链、
 * 时间戳取记录时刻），字段与真后端的 `SessionManager.getEntries()` 同形。
 * 失败行取 stopReason "error" + errorMessage（照 agent-loop 的失败收场）。
 */
function mirrorEntries(run) {
  const entries = [];
  let leafId = null;
  const push = (message, at) => {
    const entry = {
      type: "message",
      id: `e${entries.length + 1}`,
      parentId: leafId,
      timestamp: new Date(at).toISOString(),
      message,
    };
    entries.push(entry);
    leafId = entry.id;
  };
  push({ role: "user", content: run.task, timestamp: run.startedAt }, run.startedAt);
  if (run.output) {
    const at = run.settledAt ?? run.startedAt;
    push(
      run.status === "failed"
        ? assistantMessage(SCRIPTED_MODELS[0], [], "error", { errorMessage: run.output, timestamp: at })
        : assistantMessage(SCRIPTED_MODELS[0], [{ type: "text", text: run.output }], "stop", { timestamp: at }),
      at,
    );
  }
  return entries;
}

class ScriptedMirror {
  constructor(id, captainId, runId, sessions, emitLine) {
    this.id = id;
    this.captainId = captainId;
    this.runId = runId;
    this.sessions = sessions;
    this.route = SESSION_ROUTE_PREFIX + id;
    this.emitLine = emitLine;
    /** 附着时刻：记录给不出时刻时的稳定兑底（拿 now 兑会让 activity 每秒漂） */
    this.attachedAt = Date.now();
    this.disposed = false;
    this.lastActivity = null;
    // **附着时刻就裁决**：解析不出既有的子会话直接抛，open 据此回 ok:false 带原因
    this.faceOrThrow();
    // 活态心跳（对照 mux 的 tickActivity → liveState）：镜像不自己拉定时器也能
    // 被宿主的 close 结算，这里需要它把名册的在飞→落定沿推给页面
    this.timer = setInterval(() => this.pushActivity(), mirrorHeartbeatMs());
  }

  /** 名册里这条 run（只查已活着的 captain，绝不拉起它） */
  runOf() {
    const captain = this.sessions.get(this.captainId);
    if (!captain || captain.closed) return undefined;
    const run = captain.subagentRuns.find((candidate) => candidate.runId === this.runId);
    // 名册是全局的：地址里的 captain 与记录不符就当没有这条 run
    return run && run.captainId === this.captainId ? run : undefined;
  }

  /** 会话面裁决：没有可查的名册 / 不在名册，都是显式失败（文案逐字照真后端） */
  faceOrThrow() {
    const captain = this.sessions.get(this.captainId);
    if (!captain || captain.closed) {
      throw new Error(`no subagent roster available for captain ${this.captainId}`);
    }
    const run = this.runOf();
    if (!run) {
      throw new Error(`run ${this.runId} is not in the roster of captain ${this.captainId}`);
    }
    return run;
  }

  /** 活态现算（照 SubagentMirror.activity()）：读运行记录，不读会话文件 */
  activity() {
    const run = this.runOf();
    const settled = run?.settledAt !== undefined;
    const running = (run?.status === "queued" || run?.status === "running") && !settled;
    return {
      running,
      queued: running && run?.status === "queued",
      failed: run?.status === "failed",
      lastActiveAt: run?.settledAt ?? run?.startedAt ?? this.attachedAt,
    };
  }

  /** 终止谓词（照 SubagentMirror.status()）：在飞即 running，其余分量恒为否 */
  status() {
    const { running, queued } = this.activity();
    return {
      running,
      turnRunning: running,
      bashRunning: false,
      compacting: false,
      pendingUICount: 0,
      pendingAskCount: 0,
      subagentRunning: false,
      ...(running ? { summary: queued ? "子代理排队中" : "子代理运行中" } : {}),
    };
  }

  /** 容器行活态（照 SubagentMirror.liveState()）：lastTurnFailed 即 run 失败 */
  liveState() {
    const { running, failed, lastActiveAt } = this.activity();
    return {
      running,
      turnRunning: running,
      bashRunning: false,
      compacting: false,
      pendingUICount: 0,
      pendingAskCount: 0,
      subagentRunning: false,
      lastTurnFailed: failed,
      lastActiveAt,
    };
  }

  /** 快照变化才发（等值不重发），信封走 /process、按镜像自己的地址投 */
  pushActivity(state = this.liveState()) {
    if (this.disposed) return;
    if (this.lastActivity && sameMirrorState(this.lastActivity, state)) return;
    this.lastActivity = state;
    // state 折叠照 contracts 的 foldSessionState（error > waiting > running > ready）
    const folded = state.lastTurnFailed ? "error"
      : (state.pendingUICount > 0 || state.pendingAskCount > 0) ? "waiting"
      : state.running ? "running" : "ready";
    this.emitLine(PROCESS_ROUTE, JSON.stringify({ op: "activity", id: this.id, ...state, state: folded }));
  }

  /** 释放 = 摸心跳 + 推一份收口活态（物理活动全灭，失败与最后活动保留） */
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    clearInterval(this.timer);
    const base = this.lastActivity ?? this.liveState();
    this.pushActivity({
      running: false,
      turnRunning: false,
      bashRunning: false,
      compacting: false,
      pendingUICount: 0,
      pendingAskCount: 0,
      subagentRunning: false,
      lastTurnFailed: base.lastTurnFailed ?? false,
      lastActiveAt: base.lastActiveAt ?? this.attachedAt,
    });
  }

  /** 镜像的 get_state 事实（真后端的 file 面同形；假后端不落盘故无 sessionFile） */
  facts() {
    const run = this.faceOrThrow();
    return { sessionId: this.runId, messageCount: mirrorEntries(run).length };
  }

  reply(commandId, command, data, success = true) {
    const line = success
      ? JSON.stringify(successResponse(commandId, command, data))
      : JSON.stringify(errorResponse(commandId, command, String(data)));
    this.emitLine(this.route, line);
  }

  handleLetter(letter) {
    const { id: commandId, type } = letterIdentity(letter);
    if (this.disposed) {
      this.reply(commandId, type, `session ${this.id} disposed`, false);
      return;
    }
    let command;
    try {
      const parsed = JSON.parse(letter);
      if (!parsed || typeof parsed !== "object") {
        this.reply(undefined, "parse", "invalid json: not an object", false);
        return;
      }
      command = parsed;
    } catch (error) {
      this.reply(undefined, "parse", `invalid json: ${error instanceof Error ? error.message : String(error)}`, false);
      return;
    }
    try {
      switch (type) {
        case "get_state":
          this.reply(commandId, type, this.facts());
          return;
        case "get_entries": {
          // leafId 是整个会话的叶子（照 SessionManager.getEntries()），分页不改它
          const entries = mirrorEntries(this.faceOrThrow());
          const leafId = entries.length > 0 ? entries[entries.length - 1].id : null;
          // `since` 与 runtime.ts / subagent-mirror.ts 同语义：从该条目 id 之后开始给
          let page = entries;
          if (typeof command.since === "string" && command.since.length > 0) {
            const index = entries.findIndex((entry) => entry.id === command.since);
            if (index >= 0) page = entries.slice(index + 1);
          }
          this.reply(commandId, type, { entries: page, leafId });
          return;
        }
        case "get_messages": {
          const entries = mirrorEntries(this.faceOrThrow());
          this.reply(commandId, type, { messages: entries.map((entry) => entry.message) });
          return;
        }
        default: {
          // 写面（prompt/steer/abort/set_model/全部 _zu/*…）与其余命令一律同一句
          // 拒绝：镜像没有可写的一面，也不假装「这条命令不认识」
          this.reply(commandId, type || "unknown", SUBAGENT_MIRROR_READ_ONLY_ERROR, false);
        }
      }
    } catch (error) {
      this.reply(commandId, type || "unknown", error instanceof Error ? error.message : String(error), false);
    }
  }
}

// ── 控制面 /process ────────────────────────────────────────────────

function handleControl(emitLine, letter, sessions, mirrors) {
  let request;
  try {
    request = JSON.parse(letter);
  } catch {
    // 与 mux 同形：控制行不是合法 JSON 时回 op "unknown"
    emitLine(PROCESS_ROUTE, JSON.stringify({ op: "unknown", ok: false, error: "invalid control json" }));
    return;
  }
  switch (request?.op) {
    case "hello": {
      emitLine(PROCESS_ROUTE, JSON.stringify({ op: "hello", ok: true, piVersion: "scripted", protocolVersion: PROTOCOL_VERSION }));
      return;
    }
    case "open": {
      const { id, cwd } = request;
      if (typeof id !== "string" || id.length === 0 || typeof cwd !== "string" || cwd.length === 0) {
        log("open 缺少 id 或 cwd");
        emitLine(PROCESS_ROUTE, JSON.stringify({ op: "open", id, ok: false, error: "open requires id and cwd" }));
        return;
      }
      // 镜像地址：`subsession:` 前缀走只读镜像通道（真实 mux 的判别是「id 含 :」，
      // 那条硬闸保证这种 id 绝不递到普通附着路）。镜像**不发 progress**：
      // attachMirror 不经 onProgress（协议 §4.2）。cwd 只过非空闸，值不被解释
      if (id.startsWith(SUBSESSION_ADDRESS_PREFIX)) {
        const address = parseSubsessionAddress(id);
        if (!address) {
          // 带前缀但形状不对：逐字照 SubagentMirror 构造器的抛错
          log(`[mux] open ${id} 失败：非法镜像地址`);
          emitLine(PROCESS_ROUTE, JSON.stringify({ op: "open", id, ok: false, error: `invalid subagent mirror address: ${id}` }));
          return;
        }
        const attached = mirrors.get(id);
        if (attached && !attached.disposed) {
          // 幂等：已附着的镜像不重建（没事件流可重放，直接应答）
          emitLine(PROCESS_ROUTE, JSON.stringify({ op: "open", id, ok: true }));
          return;
        }
        try {
          mirrors.set(id, new ScriptedMirror(id, address.captainId, address.runId, sessions, emitLine));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          log(`[mux] open ${id} 失败：${message}`);
          emitLine(PROCESS_ROUTE, JSON.stringify({ op: "open", id, ok: false, error: message }));
          return;
        }
        emitLine(PROCESS_ROUTE, JSON.stringify({ op: "open", id, ok: true }));
        return;
      }
      const existing = sessions.get(id);
      if (existing && !existing.closed) {
        // 幂等：先按序重放在途一轮的事件行（页面重载后重建流式中的消息，
        // 与 get_entries 快照按 id 去重），再重发未决的界面请求，最后应答
        // open——宿主以这条应答为「会话就绪」，重放必须赶在它前面
        for (const line of existing.turnReplayLines()) {
          emitLine(existing.route, line);
        }
        for (const pending of existing.pendingUI.values()) {
          emitLine(existing.route, JSON.stringify(pending));
        }
        emitLine(PROCESS_ROUTE, JSON.stringify({ op: "open", id, ok: true }));
        return;
      }
      sessions.set(id, new ScriptedSession(id, cwd, emitLine));
      // 附着进度（协议 §4.2）：与真实 harness 同语义——每个会话独立装载，新建
      // 与重开一律 models + resources 两阶段先于 open 应答；载荷确定性（耗时用
      // 固定值，与自检桩一致），SC 组可断言加载屏播报与横幅的内容
      emitLine(PROCESS_ROUTE, JSON.stringify({
        op: "progress",
        id,
        phase: "models",
        elapsedMs: 1,
        providers: ["scripted"],
        models: 3,
      }));
      emitLine(PROCESS_ROUTE, JSON.stringify({
        op: "progress",
        id,
        phase: "resources",
        elapsedMs: 2,
        contextFiles: [`${cwd}/AGENTS.md`],
        // 技能名单：alpha/beta 是既有断言面；bulk-fill-* 是撑高横幅的填充
        // （SC19 高横幅死带回归的确定性前提：header inset 必须超过虚拟化
        // overscan 8 行的覆盖，死带才会露出），自检组不关心具体名单
        skills: ["alpha", "beta", ...Array.from({ length: 120 }, (_, i) => `bulk-fill-skill-${i}`)],
        // 一条带出处的技能警告：横幅的警告段要能答「是哪个技能」（User）
        skillWarnings: [
          {
            path: `${cwd}/.agents/skills/surge/SKILL.md`,
            message: "name contains invalid characters (must be lowercase a-z, 0-9, hyphens only)",
          },
        ],
        extensions: ["scripted-echo"],
        extensionErrors: [],
        trusted: true,
      }));
      emitLine(PROCESS_ROUTE, JSON.stringify({ op: "open", id, ok: true }));
      return;
    }
    case "close": {
      const { id } = request;
      // 镜像的 close：只摸自己那份订阅，**绝不级联 captain、也不打断那条 run**
      // （Q46「不级联」）。真 mux 的 atIdleBoundary 对镜像恒真（sleepable 且无
      // pendingUI），故不看 graceMs 都是立即释放；close 应答先于收口 activity
      const mirror = mirrors.get(id);
      if (mirror) {
        emitLine(PROCESS_ROUTE, JSON.stringify({ op: "close", id, ok: true }));
        mirrors.delete(id);
        queueMicrotask(() => mirror.dispose());
        return;
      }
      const existing = sessions.get(id);
      if (existing) {
        existing.dispose();
        sessions.delete(id);
      }
      emitLine(PROCESS_ROUTE, JSON.stringify({ op: "close", id, ok: true }));
      return;
    }
    case "status": {
      // 终止 drain 的裁决数据（docs/sheet-termination-protocol.md）：running
      // 权威是会话的 streaming 旗标；已释放/不认识的 id 按空闲（mux 同形）
      const { id } = request;
      const mirror = mirrors.get(id);
      if (mirror) {
        // 镜像谓词照 SubagentMirror.status()：在飞即 running，其余分量恒为否
        emitLine(PROCESS_ROUTE, JSON.stringify({ op: "status", id, ok: true, ...mirror.status() }));
        return;
      }
      const existing = sessions.get(id);
      const running = !!existing && existing.streaming;
      emitLine(PROCESS_ROUTE, JSON.stringify({
        op: "status", id, ok: true,
        running, turnRunning: running, bashRunning: false, compacting: false,
        pendingUICount: existing ? existing.pendingUI.size : 0,
        pendingAskCount: 0, subagentRunning: false,
        ...(running ? { summary: "脚本化一轮在跑" } : {}),
      }));
      return;
    }
    default: {
      log(`未知控制操作：${letter.slice(0, 200)}`);
      emitLine(PROCESS_ROUTE, JSON.stringify({ op: request?.op ?? "unknown", ok: false, error: "unknown op" }));
    }
  }
}

// ── 入口 ───────────────────────────────────────────────────────────

export function createHarness(emitLine) {
  const sessions = new Map();
  /** 只读镜像表项（keyed by 镜像地址）：与 captain 的会话表项互不影响 */
  const mirrors = new Map();

  /** 处理一行入站帧（已按第一个空格切好路由与信纸） */
  const handleFrame = (route, letter) => {
    if (route === PROCESS_ROUTE) {
      handleControl(emitLine, letter, sessions, mirrors);
      return;
    }
    let id;
    let paper = letter;
    if (route.startsWith(SESSION_ROUTE_PREFIX)) {
      const rest = route.slice(SESSION_ROUTE_PREFIX.length);
      // 与 contracts/src/frame.ts 的 parseFrame 一致：空 id 落默认会话
      id = rest.length > 0 && !rest.includes(" ") ? rest : DEFAULT_SESSION_ID;
    } else {
      // 无路由前缀：整行都是信纸，落默认会话（Pi 自带 RpcClient 兼容）
      id = DEFAULT_SESSION_ID;
      paper = `${route} ${letter}`.trim();
    }
    // 镜像地址的信纸只走镜像自己：不进 captain 的路由、不碰 captain 的会话面
    const mirror = mirrors.get(id);
    if (mirror) {
      mirror.handleLetter(paper);
      return;
    }
    const existing = sessions.get(id);
    if (existing && !existing.closed) {
      dispatchLetter(existing, paper);
      return;
    }
    if (id === DEFAULT_SESSION_ID) {
      // 默认会话的 cwd 已知（进程工作目录），允许自动附着
      const created = new ScriptedSession(id, process.cwd(), emitLine);
      sessions.set(id, created);
      dispatchLetter(created, paper);
      return;
    }
    // 从未 open 过：不自动新建（复用器不知道它的 cwd），回 Pi 形状的失败应答
    const { id: letterId, type } = letterIdentity(paper);
    emitLine(SESSION_ROUTE_PREFIX + id, JSON.stringify(errorResponse(letterId, type, "session not opened")));
  };

  return {
    handleFrame,
    /** 会话表（测试与自检用） */
    sessions,
    /** 镜像表（测试与自检用） */
    mirrors,
    /** stdin 结束：释放全部会话与镜像（幂等，timers 随 dispose 摘除——不漏定时器否则进程不退） */
    disposeAll() {
      for (const mirror of mirrors.values()) mirror.dispose();
      mirrors.clear();
      for (const session of sessions.values()) session.dispose();
      sessions.clear();
    },
  };
}

/** 按第一个空格切一行（与 contracts/src/frame.ts 的分帧一致） */
function splitFrame(line) {
  const spaceIndex = line.indexOf(" ");
  if (spaceIndex === -1) return { route: line, letter: "" };
  return { route: line.slice(0, spaceIndex), letter: line.slice(spaceIndex + 1) };
}

function main() {
  if (historyEnabled()) log("STEER_SCRIPT_HISTORY=1：新会话预置两条历史条目");
  // emitLine 收到的是信纸的原始 JSON 行（重放要按字节原样重发，不再序列化）
  const harness = createHarness((route, line) => {
    process.stdout.write(`${route} ${line}\n`);
  });

  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let newlineIndex;
    while ((newlineIndex = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newlineIndex).replace(/\r$/, "");
      buffer = buffer.slice(newlineIndex + 1);
      if (line.length === 0) continue;
      const { route, letter } = splitFrame(line);
      harness.handleFrame(route, letter);
    }
  });
  process.stdin.on("end", () => {
    harness.disposeAll();
    log("stdin 结束，退出");
    process.exit(0);
  });
  log(`就绪，pid: ${process.pid}，delay: ${scriptDelayMs()}ms`);
}

// 直接运行才进主流程；被测试 import 时只导出常量与纯函数
const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) main();
