#!/usr/bin/env node
// 脚本化的 Pi 测试后端：按真实线协议（docs/pi-harness-protocol.md）说话，
// 让真实前端页面脱离模型与凭据做端到端验证。只依赖运行环境自带的能力（node
// 内置模块或 Web 标准 API），用 node 直接运行；宿主用环境变量 STEER_PI_HARNESS
// 指向它。pi-app 的设计样板页另有一种用法：在浏览器里 import 本文件、用
// createHarness 在页面进程内起同一份后端（不落 stdin/stdout）。
//
// 与真实实现（pi-harness/src/mux.ts、runtime.ts、subagent-mirror.ts）的行为对照（线协议
// v3，docs/pi-harness-protocol.md）：
//   - 一行一帧：「地址 + 空格 + JSON」，UTF-8；地址就是频道地址（Pi 的会话 id），没有
//     /sessions/ 前缀，无空格整帧是公共频道（地址 ""，落 default 会话）；stdout 只有
//     协议，日志走 stderr；
//   - 控制路由 /process：只剩 hello；
//   - 宿主路由 /host：channel.open / channel.close 的应答与 channel.state 状态通知
//     （装载各阶段 state:"loading" + data.boot；运行态 state 为 foldSessionState 的折叠
//     + lastActiveAt + data.live，装载载荷随行保留——照 mux.ts 的 lastBoot，页面重载
//     后订阅即读得到；取代旧 progress / activity；status 已删）。open 幂等：
//     先按序重放在途一轮的事件行（agent_start 起记、agent_settled 止清空，8 MiB 上限，
//     对照 runtime.ts 的 recordTurnLine/turnReplayLines），再重发未决界面请求，
//     最后应答 channel.open；每次成功的 open 按地址计数并记 stderr（[mux] open <地址>
//     #<n>，与 [mux] close 同家族），宿主自检据此断言「切回重载后频道又收一次 open」；
//   - 频道 <id>：只服务 open 过的会话，未 open 的回 Pi 形状的
//     失败应答（与 mux.replySessionFailure 同形）；
//   - `<captainId>/<runId>` 是**只读镜像地址**（subagent-mirror.ts，
//     决策记录 Q46）：镜像在复用器表里独立占一项，open 不带 loading、close 立即
//     释放且不碰 captain，channel.state 从名册记录现算，写面统一回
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
//   - abort 立即应答（真实 runtime 等 session.abort() 落定——内部 waitForIdle——
//     才应答；停车提问不理会 abort，所以真后端在提问落定之前不应答）；
//   - confirm / input 剧本的界面请求发在助手消息之前、不包在工具执行里：真实
//     后端的这类请求来自工具执行期间的扩展；
//   - 子代理中止的「稍后落定」由名册读取触发（Q45）：真后端由 runner 返回时
//     `settle()`，这里没有 runner。可观测语义两边同构（已 started 的行受理后应答
//     仍是 running、能力位当场收回、queued 行同步落定），只是终态写入的时机不同。
//   - 镜像没有子会话对象：不发 Pi 事件行（幂等 open 无东西可重放），页面转录靠
//     get_entries 快照；get_state 不返 sessionFile（本后端不落盘），但与真后端同样
//     恒带 readOnly: true。
//
// 剧本按 prompt 的 message 前缀选择，文本完全确定（不含随机）：
//   默认 / text:     纯文本一轮（标题、列表、表格、围栏代码块、行内代码）
//   tools:           真实 bash 工具（echo build ok）
//   bash-fail:       bash 非零退出（isError + appendStatus 的退出码文本）
//   bash-truncated:  bash 输出被截断（details.truncation + fullOutputPath + 提示行）
//   bash-stream:     执行期间发 tool_execution_update 累计快照
//   bash-chain:      bash 长命令（单行多个 && 串起来的构建链，重定向 + tail + 清理）
//   bash-heredoc:    bash 多行命令（python 字面脚本的 heredoc，统计 data-testid 输出 JSON）
//   read:            真实 read 工具（截断分支 + details.truncation）
//   edit:            真实 edit 工具（details = { diff, patch, firstChangedLine }）
//   write:           真实 write 工具（details 缺省）
//   confirm: / input:  回答前先发一条 confirm / input 界面请求
//   select: / editor:  同上，分别是 select（三选一）与 editor（带预填的多行）
//   custom:          用户消息之后、助手消息之前发一条真实的 entry_appended
//                    （扩展自定义条目，形状照 appendCustomEntry），其余与默认剧本一致
//   ask:             模型发起结构化提问（zu.ask 公告经 entry_appended 推卡），
//                    停车等 _zu/ask/answer，落定后写 zu.ask.answer 收据再收尾。
//                    单纯 abort 不结算停车提问（照真后端，见 askBody）；用户新消息
//                    接管（_zu/interrupt）以 supersede 哨兵结算：收据 + pending ack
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
//   bg:              模型把命令放到后台跑（background_bash → task_output → 再起一个
//                    自己会结束的 → task_stop），看后台命令行从运行到结束的四种落点；
//                    假后端不真的执行命令，按命令形状演一段带 ANSI 色与 \r 进度行的输出
//   subagent-fail:   往同一份名册再种一条 status "failed" 的运行（终态条目照
//                    zu.delivery 的 settled/aborted 同路），给「失败红点」留一条
//                    确定性的行：其只读页签的 handle.failed 必亮、busy 不亮
//   dispatch:        模型经 dispatch 工具一轮落四个调用，看全派发卡的四种落点：
//                    spawn（正在派发→已派发·运行中）、spawn wait=true（已派发·
//                    已完成）、abort（已停止）、未知 agent（isError 失败）；
//                    zu.dispatch/zu.delivery 条目与名册同源（_zu/subagents/*）
//   fail:            以 stopReason "error" 结束并带 errorMessage
//   long:            持续流出约 20 秒，用来测中止
//   bulk:            一轮里落 45 对 user/assistant 消息（无流式延迟），填充长转录
//                    供虚拟化滚动回归（时间戳逐一递增，身份键不撞）
//   mermaid:         助手回复含 mermaid 围栏，图源夹带 themeCSS 信标指令，
//                    供「图渲染不出网」断言
//   thinking:        思考流式段（段落与紧列表交替的 Markdown）后同消息文本
//                    收尾，供思考泳道排版验收（列表条目继承根部基调）
//   /skill:<name> …  skill 命令：名字是 SKILL_NAME（scripted-skill）时用户消息
//                    按 SDK 展开形落账（_expandSkillCommand 原样形状，展开即
//                    appendMessageEntry 的那条），正文与快照同文——自检据此断言
//                    「页面只显示命令与参数」；别的名字原样透传（未知技能 SDK
//                    不展开），给「透传即普通消息」留一条确定性的行
// 工具场景的 result/details 逐字段对照 Pi 1.5.0 内置工具源码
// （dist/core/tools 的 bash.js / read.js / edit.js / edit-diff.js / write.js）。
//
// 另有一种按会话 id 的夹具：id 以 gallery 开头的会话（样板页的富数据会话，
// docs/pi-app-v2-design.md §13）在创建时落一条覆盖全部行型的转录预设（工具
// 回合、ask 既定答案、计划备注、子代理交付、skill 展开形、压缩边界、模型切换
// ——条目形状复用上述剧本的夹具常量），模型目录与 provider 清单换成三
// provider 六模型（deepseek 显示名与 id 同串，供「同名只画一行」的分支），
// 装载进度的 resources 阶段带 tools/mcps/subagents 三新面与多条诊断，
// _zu/loadout/*、_zu/context/composition、_zu/files/suggest、compact 等样板页
// 会发的命令给足确定数据。非样板会话的一切行为不变（进度载荷逐字节同形）。

// ── 环境与常量 ─────────────────────────────────────────────────────

/**
 * 这份后端有两种宿主：node 进程（stdin 帧，自检与脚本测试走这条）与浏览器页面
 * （pi-app 的设计样板页在进程内嵌 createHarness，见文件头的夹具说明）。后者没有
 * process / Buffer，取环境与量字节都走这两个与宿主无关的入口。
 */
function scriptEnv() {
  if (typeof process !== "undefined" && process.env) return process.env;
  return globalThis.__STEER_SCRIPT_ENV__ ?? {};
}

/** 默认会话的 cwd：node 下取进程工作目录，浏览器里没有这个概念，落根目录 */
function defaultCwd() {
  return typeof process !== "undefined" && typeof process.cwd === "function" ? process.cwd() : "/";
}

/** UTF-8 字节数：与 utf8ByteLength(字符串) 逐一等价（孤立代理项都按 U+FFFD 计 3 字节） */
const utf8Encoder = new TextEncoder();
function utf8ByteLength(text) {
  return utf8Encoder.encode(text).length;
}

/** 每段增量之间的间隔（毫秒）。用函数读，测试在 spawn 前改环境即可生效 */
function scriptDelayMs() {
  const parsed = Number(scriptEnv().STEER_SCRIPT_DELAY_MS);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 20;
}

/** STEER_SCRIPT_HISTORY=1 时，get_entries 返回两条预置的历史条目 */
function historyEnabled() {
  return scriptEnv().STEER_SCRIPT_HISTORY === "1";
}

/** 协议版本：与 contracts/src/frame.ts 的 PROTOCOL_VERSION 一致（3 = 频道化：地址即频道地址，频道 op 走 /host） */
const PROTOCOL_VERSION = 3;

/** 在途一轮事件行缓存的上限（与 pi-harness/src/runtime.ts 一致），超限放弃重放 */
const MAX_TURN_BUFFER_BYTES = 8 * 1024 * 1024;

const PROCESS_ROUTE = "/process";
const HOST_ROUTE = "/host";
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
  totalBytes: utf8ByteLength(BASH_FULL_OUTPUT),
  outputLines: 2000,
  outputBytes: utf8ByteLength(BASH_TRUNCATED_OUTPUT),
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

// 长命令：单行、多个 && 串起来的真实构建链（cd → 装依赖 → 类型检查 → 跑测试
// 并重定向日志 → tail 日志 → 清理）。零退出、多行输出——供「收拢只露首行、
// 展开折行仍可读、宽窄三档不横向溢出」的目视评审与渲染断言。
export const BASH_CHAIN_COMMAND =
  'cd packages/web && bun install --frozen-lockfile && bunx tsc --noEmit > /tmp/web-typecheck.log 2>&1 && bun test > /tmp/web-test.log 2>&1 && echo "== typecheck ==" && tail -n 2 /tmp/web-typecheck.log && echo "== tests ==" && tail -n 6 /tmp/web-test.log && rm /tmp/web-typecheck.log /tmp/web-test.log';
export const BASH_CHAIN_OUTPUT = [
  "== typecheck ==",
  "no errors — packages/web 编译干净",
  "== tests ==",
  "✓ compose 提交后清空草稿",
  "✓ compose 流式里排队插话",
  "✓ compose 中止回收附件",
  "",
  "17 pass, 0 fail",
].join("\n");
export const BASH_CHAIN_CLOSING_TEXT = "链式命令已执行完成（依赖、类型检查、测试全绿），这是收尾文本。";
export const BASH_CHAIN_STRUCTURED = { output: BASH_CHAIN_OUTPUT, truncated: false, exit_code: 0, wall_time_seconds: 1.8 };

// 多行命令（python 字面脚本）：`python3 - <<'PY' … PY` 的 heredoc——换行与缩进
// 都在 command 参数原文里，供「展开原样保留换行缩进、收拢只露首个非空行」的
// 断言；脚本 10–20 行、带缩进与空行，输出几行 JSON。
export const BASH_HEREDOC_COMMAND = [
  "python3 - <<'PY'",
  "import json",
  "from pathlib import Path",
  "",
  "total = 0",
  "per_file = {}",
  'for path in sorted(Path("src").rglob("*.tsx")):',
  '    count = sum(line.count("data-testid=") for line in path.read_text(encoding="utf-8").splitlines())',
  "    if count:",
  "        per_file[str(path)] = count",
  "        total += count",
  "",
  'print(json.dumps({"total": total, "files": per_file}, ensure_ascii=False, indent=2))',
  "PY",
].join("\n");
export const BASH_HEREDOC_OUTPUT = [
  "{",
  '  "total": 87,',
  '  "files": {',
  '    "src/session/page/session-page.tsx": 31,',
  '    "src/session/trace/tool-row.tsx": 24,',
  '    "src/ui/list.tsx": 32',
  "  }",
  "}",
].join("\n");
export const BASH_HEREDOC_CLOSING_TEXT = "统计脚本已执行完成，data-testid 的分布就是上面的 JSON，这是收尾文本。";
export const BASH_HEREDOC_STRUCTURED = { output: BASH_HEREDOC_OUTPUT, truncated: false, exit_code: 0, wall_time_seconds: 0.3 };

// 多行命令（shell 脚本）：`set -euo pipefail` + for 循环 + 条件的巡检脚本，
// 输出带 `== dir` 分段。只在样板会话的转录预设里出场（没有对应的前缀剧本）。
export const BASH_SCRIPT_COMMAND = [
  "set -euo pipefail",
  "for dir in pi-app framework editor; do",
  '  if [ -d "$dir/src" ]; then',
  '    echo "== $dir =="',
  '    find "$dir/src" -type f | wc -l',
  "  else",
  '    echo "== $dir == (no src, skip)"',
  "  fi",
  "done",
  'echo "== all done =="',
].join("\n");
export const BASH_SCRIPT_OUTPUT = ["== pi-app ==", "214", "== framework ==", "96", "== editor ==", "38", "== all done =="].join("\n");
export const BASH_SCRIPT_STRUCTURED = { output: BASH_SCRIPT_OUTPUT, truncated: false, exit_code: 0, wall_time_seconds: 0.2 };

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
  totalBytes: utf8ByteLength(READ_FULL_CONTENT),
  outputLines: 2000,
  outputBytes: utf8ByteLength(READ_TRUNCATED_CONTENT),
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
  "bash-chain": BASH_CHAIN_CLOSING_TEXT,
  "bash-heredoc": BASH_HEREDOC_CLOSING_TEXT,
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
  "bash-chain": {
    content: [{ type: "text", text: BASH_CHAIN_OUTPUT }],
    structuredContent: BASH_CHAIN_STRUCTURED,
    isError: false,
  },
  "bash-heredoc": {
    content: [{ type: "text", text: BASH_HEREDOC_OUTPUT }],
    structuredContent: BASH_HEREDOC_STRUCTURED,
    isError: false,
  },
  // bash-script 只进样板会话的转录预设（无前缀剧本），TOOL_INVOCATIONS /
  // TOOL_CLOSING_TEXTS 因此没有它的键
  "bash-script": {
    content: [{ type: "text", text: BASH_SCRIPT_OUTPUT }],
    structuredContent: BASH_SCRIPT_STRUCTURED,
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
  "bash-chain": { name: "bash", args: { command: BASH_CHAIN_COMMAND }, updates: [] },
  "bash-heredoc": { name: "bash", args: { command: BASH_HEREDOC_COMMAND }, updates: [] },
  read: { name: "read", args: { path: READ_PATH }, updates: [] },
  edit: { name: "edit", args: { path: EDIT_ARGS.path, edits: EDIT_ARGS.edits }, updates: [] },
  write: { name: "write", args: { path: WRITE_PATH, content: WRITE_CONTENT }, updates: [] },
};

/** confirm / input 剧本 */
const CONFIRM_TITLE = "确认继续？";
const CONFIRM_MESSAGE = "这是 confirm 剧本的确认框。";
const INPUT_TITLE = "请输入内容";
const INPUT_PLACEHOLDER = "在这里输入";
const SELECT_TITLE = "选一个部署目标";
const SELECT_OPTIONS = ["本地开发环境", "预发布环境", "生产环境"];
const EDITOR_TITLE = "改一下提交说明";
const EDITOR_PREFILL = "修复：空列表上的 reduce 抛错";
const EDITOR_OK_TEXT = "已按你的修改更新。";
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
/** supersede 哨兵（对照 interactions.ts 的 SUPERSEDE_RESPONSE）：收据与等待者拿到的同一个值 */
export const ASK_SUPERSEDE_RESPONSE = { action: "supersede" };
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
/**
 * `_zu/todos/write` 的 runId 定向拒受理原话（照 pi-harness/src/subagents.ts 的
 * appendToRunPlan——进应答 error，假后端不一致自检就看不到真机同款）。
 */
const SUBAGENT_RUN_NOT_LIVE_ERROR = "run is not live";
const SUBAGENT_RUN_PLAN_ADD_ONLY_ERROR = 'only "add" ops are supported for a run\'s plan';
/**
 * per-dispatch 覆写（`_zu/subagents/dispatch` 的 model/thinking）的字段校验：
 * 逐字照 pi-harness/src/loadout.ts 的 validateSubagentOverrideFields（同词表、
 * 同合法值、同错误原话），坏值不受理、不起运行。
 */
function scriptedOverrideFieldError(model, thinking) {
  if (model !== undefined && (typeof model !== "string" || !model.includes("/"))) {
    return `override 模型必须是 "provider/model-id" 形式，收到 "${String(model)}"`;
  }
  if (thinking !== undefined && (typeof thinking !== "string" || !ALL_THINKING_LEVELS.includes(thinking))) {
    return `override thinking 档位 "${String(thinking)}" 无效（可选 off/minimal/low/medium/high/xhigh/max）`;
  }
  return null;
}
/** 完成消息（formatCompletionBatch 的单运行形状）：进对话上下文的那一条 */
export const SUBAGENTS_COMPLETION_TEXT = `Subagent results:\n\n## ${SUBAGENTS_RUN_SETTLED} · worker · settled\nTask: ${SUBAGENTS_TASK_SETTLED}\nOutput:\n${SUBAGENTS_OUTPUT}`;
export const SUBAGENTS_CLOSING_TEXT = "名册已同步，这是子代理剧本的收尾文本。";

// ── dispatch: 剧本（模型经 dispatch 工具派发子代理：四个调用看全卡的四种落点）──
// runId/task 与真后端逐字段对齐（pi-harness/src/subagents.ts 的 registerTool 与
// unknownAgent）；runId 定死供测试断言（同 runId 重跑先撤旧记录再落新，幂等）。

export const DISPATCH_SCOUT_AGENT = "scout";
export const DISPATCH_SCOUT_TASK = "把 src 下所有 clamp 的调用点列成清单";
export const DISPATCH_SCOUT_RUN_ID = "run-dispatch-scout";
/** ① 的 execution_end 文本（照真后端 `dispatched ${run.agent} as ${run.runId}`） */
export const DISPATCH_SCOUT_RESULT_TEXT = `dispatched scout as ${DISPATCH_SCOUT_RUN_ID}`;
export const DISPATCH_WORKER_AGENT = "worker";
export const DISPATCH_WORKER_TASK = "按清单补齐 clamp 的边界测试";
export const DISPATCH_WORKER_RUN_ID = "run-dispatch-worker";
/** ② wait=true 的 execution_end 文本（照真后端：settled 的 output） */
export const DISPATCH_WORKER_OUTPUT = "clamp 的边界测试补齐了：空区间、反转区间与单点区间各一条，全部通过。";
export const DISPATCH_GHOST_AGENT = "ghost";
export const DISPATCH_GHOST_TASK = "试一个不存在的代理";
/**
 * 未知 agent 的报错原文（照 pi-harness/src/subagents.ts 的 unknownAgent：名字 +
 * 可用名单 join；默认名单 worker/scout/planner/reviewer）。
 */
export const DISPATCH_UNKNOWN_AGENT_ERROR = `unknown agent: ${DISPATCH_GHOST_AGENT}; available: worker, scout, planner, reviewer`;
export const DISPATCH_CLOSING_TEXT = "四个派发调用都落定了，这是 dispatch 剧本的收尾文本。";
/** 样板会话预设里三条 dispatch 样例后的收尾文本 */
export const DISPATCH_GALLERY_CLOSING_TEXT = "派发的三条例子都落定了，这是样板会话的派发样例收尾。";
/**
 * 剧本的时间常量（STEER_SCRIPT_DELAY_MS=20 档的原值，ms）：① 的「正在派发」
 * 可见窗、② wait=true 的执行期、③④ 的短停。实际停顿按延迟档缩放
 * （dispatchDelayMs：2ms 档约 1/10，0 档即走），常量本身供测试断言与文档。
 */
export const DISPATCH_SPAWN_VISIBLE_MS = 1200;
export const DISPATCH_WAIT_SETTLE_MS = 5000;
export const DISPATCH_SETTLE_MS = 400;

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

/**
 * 脚本化的 provider 清单（`_zu/providers/list`，与真后端同形）：只有 id 与
 * 显示名。显示名故意与 id 不同——夹具与自检据此区分「第一行显示名、第二行
 * id」。另列一个目录里当前没有模型的 provider：清单不按凭据过滤。
 */
export const SCRIPTED_PROVIDERS = [
  { id: "scripted", name: "Scripted（剧本后端）" },
  { id: "anthropic", name: "Anthropic" },
];

// ── 样板会话（gallery）夹具 ─────────────────────────────────────────
// pi-app 的设计样板页（docs/pi-app-v2-design.md §13）用 gallery 开头的会话 id
// 开会话：get_entries 给一份覆盖全部行型的转录预设，模型目录、provider 显示名、
// 装载六面、上下文组成、命令清单都给足数据。转录预设完全确定（无随机、不取
// Date.now()——时间戳从 GALLERY_BASE_MS 逐步推进），C++ 自检可用同一会话断言。
// 唯一的例外是名册里 run 的时刻：取 now 相对值（见 GALLERY_RUNNING_FOR_MS）。

/** 样板会话的判别：会话 id 以 gallery 开头即样板会话 */
export function isGallerySession(id) {
  return typeof id === "string" && id.startsWith("gallery");
}

/** 预设时间轴的起点与步长：条目时间戳逐一递增，值完全确定 */
export const GALLERY_BASE_MS = 1_764_515_200_000;
const GALLERY_STEP_MS = 1_000;

/** 样板会话的会话名（get_state.sessionName 与 zu.session_title 条目同值） */
export const GALLERY_SESSION_NAME = "重写 clamp 的边界测试";

/**
 * 样板会话的模型目录：三个 provider 各两台。首台是会话的当前模型（get_state
 * 返回非默认模型），也是转录预设里 model_change 之后各条助手消息的产出者。
 */
export const GALLERY_MODELS = [
  {
    id: "claude-sonnet-4-5",
    name: "Claude Sonnet 4.5",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    input: ["text", "image"],
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    reasoning: true,
    contextWindow: 200_000,
    maxTokens: 64_000,
    type: "chat",
  },
  {
    id: "claude-opus-4-8",
    name: "Claude Opus 4.8",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    input: ["text", "image"],
    cost: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
    reasoning: true,
    contextWindow: 200_000,
    maxTokens: 32_000,
    type: "chat",
  },
  {
    id: "deepseek-chat",
    name: "DeepSeek Chat",
    api: "openai-completions",
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com/v1",
    input: ["text"],
    cost: { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 128_000,
    maxTokens: 8_192,
    type: "chat",
  },
  {
    id: "deepseek-reasoner",
    name: "DeepSeek Reasoner",
    api: "openai-completions",
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com/v1",
    input: ["text"],
    cost: { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0 },
    reasoning: true,
    contextWindow: 128_000,
    maxTokens: 8_192,
    type: "chat",
  },
  {
    id: "qwen3-max",
    name: "Qwen3 Max",
    api: "openai-completions",
    provider: "bailian",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: true,
    contextWindow: 131_072,
    maxTokens: 16_384,
    type: "chat",
  },
  {
    id: "qwen3-coder-plus",
    name: "Qwen3 Coder Plus",
    api: "openai-completions",
    provider: "bailian",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 1_000_000,
    maxTokens: 65_536,
    type: "chat",
  },
];

/**
 * 样板会话的 provider 清单：显示名与目录的 provider 一一对应。deepseek 的
 * 显示名故意等于 id——模型选择器据此演示「同名同 id 只画一行」的分支。
 */
export const GALLERY_PROVIDERS = [
  { id: "anthropic", name: "Anthropic" },
  { id: "deepseek", name: "deepseek" },
  { id: "bailian", name: "百炼" },
];

/** 样板会话里 model_change 条目的切换目标（当前模型在目录里的位置） */
export const GALLERY_MODEL_CHANGE = { provider: "anthropic", modelId: "claude-sonnet-4-5" };

/**
 * 样板会话的富 Markdown 助手正文：列表、围栏代码块、表格、行内与块级公式、
 * mermaid 围栏——正文渲染的主要分支一条不缺（对照设计样板页 SAMPLE 的分支集）。
 */
export const GALLERY_MARKDOWN_REPLY = [
  "## clamp 的改动思路",
  "",
  "边界测试按 **三类非法输入** 组织，先给结论，再逐条展开：",
  "",
  "- `min > max`：区间为空，按向下界语义返回 `min`",
  "- `NaN` 入参：原样返回，不静默改成 0",
  "- 区间端点相等：常数函数，任何输入都返回该端点",
  "",
  "核心实现保持一行：",
  "",
  "```ts",
  "export function clamp(value: number, min: number, max: number): number {",
  "  if (Number.isNaN(value)) return value;",
  "  const lo = Math.min(min, max);",
  "  const hi = Math.max(min, max);",
  "  return Math.min(Math.max(value, lo), hi);",
  "}",
  "```",
  "",
  "各分支的期望值：",
  "",
  "| 输入 | min | max | 期望 |",
  "| --- | --- | --- | --- |",
  "| `5` | 10 | 2 | `10` |",
  "| `NaN` | 0 | 1 | `NaN` |",
  "| `-3` | -2 | 8 | `-2` |",
  "",
  "误差模型用行内公式 $\\varepsilon = |x - \\mathrm{clamp}(x)|$ 描述，展开成块级：",
  "",
  "$$",
  "\\mathrm{clamp}(x, a, b) = \\min\\bigl(\\max(x, \\min(a, b)), \\max(a, b)\\bigr)",
  "$$",
  "",
  "测试矩阵的覆盖关系如下图：",
  "",
  "```mermaid",
  "flowchart LR",
  "  A[clamp 测试] --> B{区间非法?}",
  "  B -->|是| C[期望 min]",
  "  B -->|否| D{NaN 输入?}",
  "  D -->|是| E[期望 NaN]",
  "  D -->|否| F[常规夹取]",
  "```",
  "",
  "以上结论对应「脚本化回复」的编排，完毕。",
].join("\n");

/** 样板会话里 model_change 之前的产出者（切给 claude 之前的 deepseek 台） */
const GALLERY_PRE_SWITCH_MODEL = { provider: "deepseek", modelId: "deepseek-chat" };

/** 样板会话的 skill 调用：SDK 展开形落账（expandScriptedSkill 的输入） */
export const GALLERY_SKILL_COMMAND = "/skill:scripted-skill review 一下这次改动";

/** 样板会话里已落定的提问答案（zu.ask.answer 收据与工具结果共用同一份） */
export const GALLERY_ASK_RESPONSE = {
  action: "accept",
  answers: [{ kind: "option", labels: ["SQLite"] }, { kind: "option", labels: ["Redis", "不加"] }],
};

/** 样本会话里用户经计划面板补进共享 TODO 计划的条目标题（zu.plan.note 的素材） */
export const GALLERY_PLAN_NOTE_TITLE = "计划面板的验收清单";

/**
 * 计划备注的正文：拼接逐字对齐 pi-harness/src/todos/steer.ts 的
 * noteFor（add）+ formatPlanNotes——真实后端用户编辑计划时进对话的那条
 * zu.plan.note 自定义消息就是这一形。
 */
export function galleryPlanNoteText(title) {
  return [
    "The user just edited the shared TODO plan:",
    `- added "${title}"`,
    "Re-read the plan (todo_list) before you continue.",
  ].join("\n");
}

/** 样板会话的压缩摘要条目素材（tokensBefore 与转录体量同量级的确定值） */
export const GALLERY_COMPACTION_SUMMARY =
  "前面的对话从梳理仓库结构开始，确认了 clamp 改动范围：先修非法区间与 NaN 的边界，" +
  "再补测试矩阵。更早的条目已折叠进本摘要，其后是保留的原文。";
export const GALLERY_COMPACTION_TOKENS_BEFORE = 18_432;

/**
 * 样板会话的 toolCall id：同会话多个工具卡按 id 区分，逐一可断言。真实后端里
 * toolCall id 每次调用唯一，页面也按它把执行事件并进对应的卡——所以预设里的
 * 每一个都必须与实时剧本的常量（ASK_TOOL_CALL_ID 等）不同：否则样板页上再跑
 * 一次同名剧本，新的调用会被并进预设里那张旧卡，眼前什么都不出现
 */
export const GALLERY_TOOL_CALL_IDS = {
  bashOk: "toolcall-gallery-bash-ok",
  bashFail: "toolcall-gallery-bash-fail",
  bashTruncated: "toolcall-gallery-bash-truncated",
  bashChain: "toolcall-gallery-bash-chain",
  bashHeredoc: "toolcall-gallery-bash-heredoc",
  bashScript: "toolcall-gallery-bash-script",
  bgServer: "toolcall-gallery-bg-server",
  bgBuild: "toolcall-gallery-bg-build",
  read: "toolcall-gallery-read",
  edit: "toolcall-gallery-edit",
  write: "toolcall-gallery-write",
  ask: "toolcall-gallery-ask",
  todoAdd: "toolcall-gallery-todo_add",
  todoUpdate: "toolcall-gallery-todo_update",
  visualize: "toolcall-gallery-visualize",
  dispatchScout: "toolcall-gallery-dispatch-scout",
  dispatchWorker: "toolcall-gallery-dispatch-worker",
  dispatchGhost: "toolcall-gallery-dispatch-ghost",
};

/** 样板会话的子代理世代：与名册种子一一对应（exec-N，与 nextExecutionId 同格式） */
export const GALLERY_EXECUTIONS = { running: "exec-1", settled: "exec-2" };

/** 样板会话在飞 run 的已跑时长（ms）：名册时刻取 now 相对值——时长是计划节头行
 *  状态文字的一部分，挂在转录那条预设时间轴（2025-12）上会显示成一年多。名册不在
 *  转录条目里，get_entries 快照的确定性不受影响。 */
export const GALLERY_RUNNING_FOR_MS = 42_000;

/** 样板会话 scout 的计划投影：只读计划体的样例（一组三步，走到第二步）——计划节
 *  里 agent → todos 两级视图的样例数据。worker 那条不带计划（只有头行的样例）。 */
export const GALLERY_SCOUT_PLAN = {
  v: 1,
  todos: [],
  groups: [
    {
      id: "g-scout",
      title: "摸清失败红点的来路",
      todos: [
        { id: "scout-1", title: "读失败用例与最近两次改动", status: "done", origin: "agent" },
        { id: "scout-2", title: "定位红点的触发路径", status: "in_progress", origin: "agent" },
        { id: "scout-3", title: "汇报来路与修复建议", status: "pending", origin: "agent" },
      ],
    },
  ],
};

/** 样板会话的 @ 文件补全候选：固定的相对路径清单（枚举序） */
export const GALLERY_SUGGEST_PATHS = [
  "AGENTS.md",
  "README.md",
  "docs/pi-harness-protocol.md",
  "docs/pi-app-v2-design.md",
  "pi-app/src/store/sessions.ts",
  "pi-app/src/store/transcript.ts",
  "pi-app/src/session/slash.ts",
  "script/scripted-pi-harness.mjs",
  "script/scripted-pi-harness.test.mjs",
  "src/session/page/session-page.tsx",
  "src/components/markdown/index.tsx",
];

/** 样板里的用户家目录（来源缩写里的 `~` 指它；不是真用户） */
const DEMO_HOME = "/Users/demo";

/** 程序内置的提供方（照 pi-harness/src/loadout.ts 的 BUILTIN_ORIGIN） */
const BUILTIN_ORIGIN = Object.freeze({ scope: "builtin", kind: "builtin", id: "builtin" });

/** 约定位置（目录、配置文件）作为一个提供方：id 是绝对路径，label 是缩写 */
function ecosystemOrigin(path, scope, label) {
  return { scope, kind: "ecosystem", id: path, label, detail: path };
}

/** 扩展注册的东西（工具、MCP server）归到注册它的扩展 */
function extensionOrigin(path) {
  return { scope: "builtin", kind: "extension", id: path };
}

/**
 * 非样板会话技能面的填充（alpha/beta 供自检读名字，bulk-fill-* 把装载块撑到
 * 数百 px）的来源：都在用户的一个技能目录里——「几十个技能的组」的观感样例
 */
function fillSkillOrigins() {
  const origin = ecosystemOrigin(`${DEMO_HOME}/.pi/agent/skills`, "user", "~/.pi/agent/skills");
  return Object.fromEntries(["alpha", "beta", ...Array.from({ length: 120 }, (_, i) => `bulk-fill-skill-${i}`)].map((name) => [name, { ...origin }]));
}

/**
 * 样板会话的装载六面目录（_zu/loadout/get 的底稿，真实后端是 attach 时捕捉的
 * 发现事实）。paths 给技能与子代理的文件全路径；mcps 带 per-server 工具目录
 * （双粒度）；origins 给五面的来源（作用域 → 提供方分组用，照 loadout.ts 的
 * captureLoadoutCatalog 口径）——用户作用域下技能有两个提供方（约定目录
 * `~/.agents/skills` 与一个 npm 包），工具面内置作用域下核心工具与三个宿主
 * 扩展并列，其余作用域各只有一个提供方（页面不单列那一行）。cwd 进 context
 * 路径，其余固定。
 */
export function galleryLoadoutCatalog(cwd) {
  const userMcpConfig = `${DEMO_HOME}/.pi/agent/mcp.json`;
  const echoPath = `${cwd}/.pi/extensions/scripted-echo.ts`;
  return {
    context: [`${cwd}/AGENTS.md`, `${cwd}/pi-app/AGENTS.md`],
    skills: ["scripted-skill", "surge", "daily", "commit-lint"],
    paths: {
      skills: {
        "scripted-skill": "/tmp/scripted-skills/scripted-skill/SKILL.md",
        surge: "/Users/demo/.agents/skills/surge/SKILL.md",
        daily: "/Users/demo/.zcode/cli/plugins/cache/official/daily/0.5.3/skills/daily/SKILL.md",
        "commit-lint": `${cwd}/.agents/skills/commit-lint/SKILL.md`,
      },
      subagents: {
        scout: "builtin:scout",
        worker: `${cwd}/.pi/agents/worker.md`,
        planner: `${cwd}/.pi/agents/planner.md`,
      },
    },
    tools: ["read", "edit", "write", "bash", "grep", "find", "ls", "todo_add", "todo_update", "todo_list", "ask_user_question", "visualize"],
    mcps: ["github", "sqlite"],
    mcpTools: {
      github: ["mcp__github__create_issue", "mcp__github__list_issues", "mcp__github__search_code"],
      sqlite: ["mcp__sqlite__query", "mcp__sqlite__list_tables"],
    },
    extensions: [
      "<inline:zu:visualize>",
      "<inline:zu:ask>",
      "<inline:zu:todos>",
      "<inline:zu:queue>",
      "<inline:zu:context>",
      "<inline:zu:title>",
      echoPath,
    ],
    subagents: ["scout", "worker", "planner"],
    origins: {
      skills: {
        // 宿主带来的测试素材：没有安装位置 → 内置
        "scripted-skill": BUILTIN_ORIGIN,
        surge: ecosystemOrigin(`${DEMO_HOME}/.agents/skills`, "user", "~/.agents/skills"),
        // 插件 cache 里的技能：包（npm）提供
        daily: { scope: "user", kind: "package", id: "npm:@zcode-official/daily@0.5.3", label: "@zcode-official/daily", via: "npm" },
        "commit-lint": ecosystemOrigin(`${cwd}/.agents/skills`, "project", ".agents/skills"),
      },
      tools: {
        ...Object.fromEntries(["read", "edit", "write", "bash", "grep", "find", "ls"].map((name) => [name, BUILTIN_ORIGIN])),
        ...Object.fromEntries(["todo_add", "todo_update", "todo_list"].map((name) => [name, extensionOrigin("<inline:zu:todos>")])),
        ask_user_question: extensionOrigin("<inline:zu:ask>"),
        visualize: extensionOrigin("<inline:zu:visualize>"),
      },
      mcps: {
        github: ecosystemOrigin(userMcpConfig, "user", "~/.pi/agent/mcp.json"),
        sqlite: ecosystemOrigin(userMcpConfig, "user", "~/.pi/agent/mcp.json"),
      },
      extensions: {
        ...Object.fromEntries(
          ["<inline:zu:visualize>", "<inline:zu:ask>", "<inline:zu:todos>", "<inline:zu:queue>", "<inline:zu:context>", "<inline:zu:title>"].map((name) => [name, BUILTIN_ORIGIN]),
        ),
        [echoPath]: ecosystemOrigin(`${cwd}/.pi/extensions`, "project", ".pi/extensions"),
      },
      subagents: {
        scout: BUILTIN_ORIGIN,
        worker: ecosystemOrigin(`${cwd}/.pi/agents`, "project", ".pi/agents"),
        planner: ecosystemOrigin(`${cwd}/.pi/agents`, "project", ".pi/agents"),
      },
    },
  };
}

/**
 * 装载面的锁定集（照 loadout.ts 的 isLockedExtensionPath：宿主 inline 锁定，
 * 唯一例外 zu:title）。锁定项不可移除，set 拒绝。技能面也带一个锁定样例
 * （scripted-skill 是剧本自检的素材，删了它 ask 卡形状就没人担保）——真实
 * 后端技能没有锁定语义，这是样板页演示锁行的刻意伸展。
 */
function galleryLockedNames(face) {
  if (face === "extensions") {
    return ["<inline:zu:visualize>", "<inline:zu:ask>", "<inline:zu:todos>", "<inline:zu:queue>", "<inline:zu:context>"];
  }
  if (face === "skills") return ["scripted-skill"];
  return [];
}

/** 子代理 override 的样例（worker 定到 opus + high effort）：_zu/loadout/get 的现值 */
export const GALLERY_SUBAGENT_OVERRIDES = { worker: { model: "anthropic/claude-opus-4-8", thinking: "high" } };

/** 目录模型 → value（provider/id）→ 支持档（照 loadout.ts 的 modelLevelsOf 语义） */
function scriptedModelLevels(models) {
  const ladder = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  const levels = {};
  for (const model of models) {
    levels[`${model.provider}/${model.id}`] = model.reasoning ? ladder.slice(0, 5) : ["off"];
  }
  return levels;
}

// ── skill 命令（agent-session.js 的 _expandSkillCommand）：样例技能的目录事实
//    与展开函数。真实 SDK 在 prompt() 里把 /skill:<name> <args> 原地展开成
//    `<skill name location> + 说明行 + 空行 + 正文 + </skill>`（可选 `\n\n+参数`），
//    落盘与回放的用户消息都是展开文本；这里照同一段拼接逐字复刻，属性值原样
//    插入不做转义。样例只此一份（名字对不上就透传原文，与 SDK 的未知技能同路）。
export const SKILL_NAME = "scripted-skill";
export const SKILL_LOCATION = "/tmp/scripted-skills/scripted-skill/SKILL.md";
export const SKILL_BASE_DIR = "/tmp/scripted-skills/scripted-skill";
export const SKILL_BODY = [
  "按仓库的提交规范起草 commit message。",
  "1. 读 git diff 与近期提交",
  "2. 只写一行主题，正文补要点",
].join("\n");

/**
 * /skill: 命令的 SDK 展开形：名字对上 SKILL_NAME 才展开（切法逐字对齐
 * `_expandSkillCommand`：名字取第一个空格之前、参数取其余并 trim），否则原样
 * 返回。导出给测试做全文比对——页面自检的「只显示命令与参数」断言以此为准。
 */
export function expandScriptedSkill(text) {
  if (!text.startsWith("/skill:")) return text;
  const spaceIndex = text.indexOf(" ");
  const name = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
  const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();
  if (name !== SKILL_NAME) return text;
  const skillBlock = `<skill name="${SKILL_NAME}" location="${SKILL_LOCATION}">\nReferences are relative to ${SKILL_BASE_DIR}.\n\n${SKILL_BODY}\n</skill>`;
  return args ? `${skillBlock}\n\n${args}` : skillBlock;
}

/** get_commands 的应答：SlashCommandInfo 形状（sourceInfo 必填）。三类汇齐——
 *  prompt 模板、扩展命令、技能广告——与真实 runtime 的 get_commands 同构 */
const SCRIPTED_COMMANDS = [
  {
    name: "scripted",
    description: "脚本化后端的演示命令",
    source: "prompt",
    sourceInfo: { path: "inline:scripted", source: "inline", scope: "temporary", origin: "top-level" },
  },
  {
    name: "review-notes",
    description: "按仓库评审清单过一遍当前 diff",
    source: "prompt",
    sourceInfo: { path: "inline:review-notes", source: "inline", scope: "temporary", origin: "top-level" },
  },
  {
    // 扩展命令（source "extension"）：宿主 inline 与用户包各一条
    name: "export-session",
    description: "导出当前会话为 Markdown",
    source: "extension",
    sourceInfo: { path: "/tmp/scripted-extensions/export-session.ts", source: "local", scope: "user", origin: "top-level" },
  },
  {
    name: "a2ui-demo",
    description: "发一条 A2UI 声明式界面",
    source: "extension",
    sourceInfo: { path: "<inline:zu:a2ui>", source: "inline", scope: "temporary", origin: "top-level" },
  },
  {
    // skill 命令的广告（source "skill"）：SDK 的命令广告与 /skill: 展开读的是
    // 同一份技能目录——页面的乐观行凭这条把「参数先行」的显示提前到认领之前
    name: `skill:${SKILL_NAME}`,
    description: "脚本化技能（/skill: 剧本用）",
    source: "skill",
    sourceInfo: { path: SKILL_LOCATION, source: "local", scope: "project", origin: "top-level" },
  },
  {
    name: "skill:surge",
    description: "网络与代理的应急诊断手册",
    source: "skill",
    sourceInfo: { path: "/Users/demo/.agents/skills/surge/SKILL.md", source: "local", scope: "user", origin: "top-level" },
  },
  {
    name: "skill:commit-lint",
    description: "按仓库规范校验提交说明",
    source: "skill",
    sourceInfo: { path: `${defaultCwd()}/.agents/skills/commit-lint/SKILL.md`, source: "local", scope: "project", origin: "top-level" },
  },
];

// ── 小工具 ─────────────────────────────────────────────────────────

/** 日志：node 下写 stderr（stdout 只有协议）；浏览器里落控制台 */
function log(...parts) {
  const line = `[scripted-pi-harness] ${parts.join(" ")}`;
  if (typeof process !== "undefined" && process.stderr) process.stderr.write(`${line}\n`);
  else console.error(line);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** `_zu/interrupt` 等上一轮落定的上限；结算停车提问后正常只需几毫秒，到顶是兜底 */
const INTERRUPT_IDLE_TIMEOUT_MS = 5000;

/** 上限（毫秒）：测试经 STEER_SCRIPT_INTERRUPT_TIMEOUT_MS 调短 */
function interruptIdleTimeoutMs() {
  const parsed = Number(scriptEnv().STEER_SCRIPT_INTERRUPT_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : INTERRUPT_IDLE_TIMEOUT_MS;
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
    // 出站地址：v3 起就是会话 id 本身（没有 /sessions/ 前缀）
    this.address = id;
    // 出站口：绑定会话 id 的输出口（真实 mux 靠输出口身份归属，这里同构）
    this.emitLine = emitLine;
    // 容器行活态（对照 mux 的 pushActivity / tickActivity）：每次出站刷新 lastActiveAt，
    // 心跳拍快照、与上次推的等值不重发；lastTurnFailed 以最后一条助手 message_end 的
    // stopReason === "error" 为准，agent_start 清位（与真实 mux 同规则）
    this.lastActiveAt = Date.now();
    this.lastTurnFailed = false;
    this.lastActivity = null;
    this.activityTimer = setInterval(() => this.pushActivity(), activityHeartbeatMs());
    /** 最近一次附着的装载载荷（channel.state 的 data.boot）：跨休眠保留（照 mux 的 lastBoot），
     * 活态报告随行带上——页面重载后 onBootFacts 订阅即读现值，热重开的装载块画得出上一轮装载 */
    this.lastBoot = undefined;
    this.entries = [];
    this.leafId = null;
    this.entrySeq = 0;
    this.uiSeq = 0;
    // 模型目录与 provider 清单：样板会话用 gallery 夹具，其余会话用剧本夹具
    //（现值/应答由 session.models / session.providers 出，互不串台）
    this.models = isGallerySession(id) ? GALLERY_MODELS : SCRIPTED_MODELS;
    this.providers = isGallerySession(id) ? GALLERY_PROVIDERS : SCRIPTED_PROVIDERS;
    this.model = this.models[0];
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
    /** 后台 bash 任务（bg: 剧本、样板会话与 _zu/tasks/* 的内存事实；真实后端见
     * pi-harness/src/bgtasks.ts）。键是 taskId；每条带滴答计时器 */
    this.bgTasks = new Map();
    this.bgSeq = 0;
    /** 已受理但终态未写的中止（Q45）：照 manager 的 LiveRun.aborted——能力位当场
     * 收回；集合里只放「已 started 且还在等落定」的行，名册读取结算时摘除 */
    this.subagentAbortRequested = new Set();
    /** 世代序号（Q45）：真后端用 randomUUID，这里用可断言的序号（内容无人解析） */
    this.subagentExecutionSeq = 0;
    // ── 初始化 loadout（issue_21 的脚本化面）：pending 移除集 + MCP 工具粒度
    //    移除集 + subagent override，首条 prompt 受理时定稿（editable 翻假）
    this.loadoutCatalog = galleryLoadoutCatalog(cwd);
    this.gallerySession = isGallerySession(id);
    this.loadoutRemoved = { context: new Set(), skills: new Set(), tools: new Set(), mcps: new Set(), extensions: new Set(), subagents: new Set() };
    this.loadoutRemovedTools = new Set();
    // 已设置的 override（worker 定到 opus + high effort）：样板页 effort 选项的数据源。
    // 只种给样板会话——普通会话（自检、开发走查的 fresh session）一打开就是
    // 「0 处待定改动」，页脚装载钮不带计数
    this.loadoutOverrides = new Map(isGallerySession(id) ? Object.entries(GALLERY_SUBAGENT_OVERRIDES) : []);
    this.loadoutEditable = true;
    /** _zu/context/composition 的修订号：每次应答单调递增（消费方按它丢旧） */
    this.compositionRevision = 0;
    // 在途一轮的事件行缓存（对照 runtime.ts 的 turnLines）：窗口从最近的
    // agent_start 起、到 agent_settled 止；超限后置 turnCapped，放弃缓存不再重放
    this.turnLines = [];
    this.turnBytes = 0;
    this.turnRecording = false;
    this.turnCapped = false;
    this.presetHistory();
    if (isGallerySession(id)) this.presetGallery();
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

  /**
   * 样板会话（gallery）的富转录预设：会话创建时把一条覆盖全部行型的对话落进
   * 条目链（不发 entry_appended——历史是既成事实，页面按协议先 get_entries 取
   * 快照，与 presetHistory 同一纪律）。条目形状全部复用各剧本的夹具常量与构造
   * 函数（TOOL_RESULTS / EDIT_ARGS / ASK_QUESTIONS / expandScriptedSkill / …），
   * 只是时间戳换成 GALLERY_BASE_MS 起的确定值——消息 timestamp 是行身份键
   * （user:<ts>/assistant:<ts>），逐条递增不撞；条目 timestamp 与消息同刻。
   *
   * 这条纪律对后台任务同样成立：种子只动任务表，它的四条历史条目也经下面的
   * push 落链（seedBackgroundTasks）——构造期不往会话路由发任何一帧，页面的
   * 第一批会话帧只会是 open-ok 之后的事（样板页先订阅再 open，发早了它真收得到）。
   */
  presetGallery() {
    const preSwitch = this.models.find((m) => m.provider === GALLERY_PRE_SWITCH_MODEL.provider && m.id === GALLERY_PRE_SWITCH_MODEL.modelId);
    const current = this.models.find((m) => m.provider === GALLERY_MODEL_CHANGE.provider && m.id === GALLERY_MODEL_CHANGE.modelId);
    if (!preSwitch || !current) return;
    this.model = current;
    this.titleState = { title: GALLERY_SESSION_NAME, source: "custom" };

    let at = GALLERY_BASE_MS;
    const nextMs = () => {
      at += GALLERY_STEP_MS;
      return at;
    };
    /** 一条条目落链：id 顺延 entrySeq，parentId 链到当前 leaf，时间戳确定 */
    const push = (fields, ms) => {
      this.entrySeq += 1;
      const entry = {
        ...fields,
        id: `e${this.entrySeq}`,
        parentId: this.leafId,
        timestamp: new Date(ms).toISOString(),
      };
      this.entries.push(entry);
      this.leafId = entry.id;
      return entry;
    };
    /** 消息条目：夹具函数铸形，时间戳换成确定值（extra 后置覆盖） */
    const userEntry = (text, ms) => push({ type: "message", message: { ...userMessage(text), timestamp: ms } }, ms);
    const assistantEntry = (model, content, stopReason, ms, extra = {}) =>
      push({ type: "message", message: assistantMessage(model, content, stopReason, { ...extra, timestamp: ms }) }, ms);
    const toolResultEntry = (toolCallId, toolName, content, details, isError, durationMs, ms) =>
      push(
        { type: "message", message: { ...toolResultMessage(toolCallId, toolName, content, details, isError, durationMs), timestamp: ms } },
        ms,
      );
    /** 一次工具回合：助手（思考+调用）→ 结果消息，形状照 toolBody 的消息面 */
    const toolTurn = (model, toolCallId, toolName, args, result, ms) => {
      const callMs = nextMs();
      assistantEntry(model, [{ type: "thinking", thinking: TOOL_THINKING_TEXT }, { type: "toolCall", id: toolCallId, name: toolName, arguments: { ...args } }], "toolUse", callMs);
      const resultMs = nextMs();
      toolResultEntry(toolCallId, toolName, result.content, result.details, result.isError === true, 12, resultMs);
      return resultMs;
    };
    /** 工具回合的收尾文本行 */
    const closing = (model, text) => assistantEntry(model, [{ type: "text", text }], "stop", nextMs());

    // ── 压缩前的旧对话（会被 compaction 折叠，presence 只为链条完整）──
    const firstMs = nextMs();
    userEntry("先看看仓库结构，梳理一下 clamp 相关的模块。", firstMs);
    // 会话标题：用户早时改的名（custom 来源），快照恢复与 get_state 同值
    push({ type: "custom", customType: "zu.session_title", data: { v: 1, title: GALLERY_SESSION_NAME, source: "custom" } }, nextMs());
    closing(preSwitch, "仓库结构看过了：clamp 在 src/utils/clamp.ts，测试在 tests/clamp.test.ts。");
    const secondUserMs = nextMs();
    const keptFrom = userEntry("好，按这个范围继续。", secondUserMs);
    closing(preSwitch, "好的，我按非法区间与 NaN 两条线推进。");
    // 压缩边界：firstKeptEntryId 之前的条目被摘要掉（visibleBranch 的裁决）——
    // 保留从第二条用户消息起的原文，更早的一轮折进摘要
    const compactionMs = nextMs();
    push(
      {
        type: "compaction",
        summary: GALLERY_COMPACTION_SUMMARY,
        firstKeptEntryId: keptFrom.id,
        tokensBefore: GALLERY_COMPACTION_TOKENS_BEFORE,
      },
      compactionMs,
    );

    // ── 压缩之后：富 Markdown 正文（思考块 + 列表/代码/表格/公式/mermaid）──
    userEntry("总结一下 clamp 的改动思路，排版规范一点。", nextMs());
    assistantEntry(
      preSwitch,
      [
        { type: "thinking", thinking: THINKING_THOUGHTS_TEXT },
        { type: "text", text: GALLERY_MARKDOWN_REPLY },
      ],
      "stop",
      nextMs(),
    );

    // 模型切换：分隔行落在切换后第一条助手行上方（reducer 的 reduceModelChange）
    const switchMs = nextMs();
    push({ type: "model_change", provider: GALLERY_MODEL_CHANGE.provider, modelId: GALLERY_MODEL_CHANGE.modelId }, switchMs);

    // ── 工具回合：bash 成功 / 失败（exit 3）/ 截断、read 截断、edit、write ──
    userEntry("跑一下构建确认没问题。", nextMs());
    toolTurn(current, GALLERY_TOOL_CALL_IDS.bashOk, "bash", { command: BASH_COMMAND }, TOOL_RESULTS.tools, nextMs());
    closing(current, BASH_CLOSING_TEXT);
    userEntry("失败与截断的分支也各来一次。", nextMs());
    toolTurn(current, GALLERY_TOOL_CALL_IDS.bashFail, "bash", { command: BASH_FAIL_COMMAND }, TOOL_RESULTS["bash-fail"], nextMs());
    closing(current, BASH_FAIL_CLOSING_TEXT);
    toolTurn(current, GALLERY_TOOL_CALL_IDS.bashTruncated, "bash", { command: BASH_TRUNCATED_COMMAND }, TOOL_RESULTS["bash-truncated"], nextMs());
    closing(current, BASH_TRUNCATED_CLOSING_TEXT);
    // 长命令与多行脚本（&& 长链 / python heredoc / shell 脚本）：三行相邻排布，
    // 供宽窄三档、深浅两主题视评审 execute 行的收拢与展开
    userEntry("长命令与多行脚本也各来一次。", nextMs());
    toolTurn(current, GALLERY_TOOL_CALL_IDS.bashChain, "bash", { command: BASH_CHAIN_COMMAND }, TOOL_RESULTS["bash-chain"], nextMs());
    toolTurn(current, GALLERY_TOOL_CALL_IDS.bashHeredoc, "bash", { command: BASH_HEREDOC_COMMAND }, TOOL_RESULTS["bash-heredoc"], nextMs());
    toolTurn(current, GALLERY_TOOL_CALL_IDS.bashScript, "bash", { command: BASH_SCRIPT_COMMAND }, TOOL_RESULTS["bash-script"], nextMs());
    // 后台命令两条（与任务表同源）：一条开发服务器还在跑，一条构建已结束
    this.seedBackgroundTasks(push, nextMs);
    toolTurn(current, GALLERY_TOOL_CALL_IDS.bgServer, "background_bash", { command: BG_SERVER_COMMAND }, { content: [{ type: "text", text: `started ${BG_SERVER_TASK}: ${BG_SERVER_COMMAND}` }], details: { task: this.bgTaskSnapshotOf(BG_SERVER_TASK) } }, nextMs());
    toolTurn(current, GALLERY_TOOL_CALL_IDS.bgBuild, "background_bash", { command: BG_BUILD_COMMAND }, { content: [{ type: "text", text: `${BG_BUILD_TASK} · exited (code 0)` }], details: { task: this.bgTaskSnapshotOf(BG_BUILD_TASK) } }, nextMs());
    // 在跑的那条：清单里的起跑时刻取「现在之前一会儿」（名册种子同款），行上的活
    // 时长才是像样的数——上面落账的条目与工具结果保持确定值，不受影响
    this.bgTasks.get(BG_SERVER_TASK).record.startedAt = Date.now() - GALLERY_RUNNING_FOR_MS;
    toolTurn(current, GALLERY_TOOL_CALL_IDS.read, "read", { path: READ_PATH }, TOOL_RESULTS.read, nextMs());
    closing(current, READ_CLOSING_TEXT);
    userEntry("把版本号升一下，并生成一份配置。", nextMs());
    toolTurn(current, GALLERY_TOOL_CALL_IDS.edit, "edit", { path: EDIT_ARGS.path, edits: EDIT_ARGS.edits }, TOOL_RESULTS.edit, nextMs());
    closing(current, EDIT_CLOSING_TEXT);
    toolTurn(current, GALLERY_TOOL_CALL_IDS.write, "write", { path: WRITE_PATH, content: WRITE_CONTENT }, TOOL_RESULTS.write, nextMs());
    closing(current, WRITE_CLOSING_TEXT);

    // ── 结构化提问（ask: 剧本的既定答案）：公告 → 收据 → 结果消息 → 收尾 ──
    userEntry("数据库与缓存这两件事直接问我吧。", nextMs());
    const askCallMs = nextMs();
    assistantEntry(current, [{ type: "toolCall", id: GALLERY_TOOL_CALL_IDS.ask, name: "ask_user_question", arguments: { questions: ASK_QUESTIONS } }], "toolUse", askCallMs);
    push({ type: "custom", customType: "zu.ask", data: { toolCallId: GALLERY_TOOL_CALL_IDS.ask, args: { questions: ASK_QUESTIONS } } }, nextMs());
    push({ type: "custom", customType: "zu.ask.answer", data: { toolCallId: GALLERY_TOOL_CALL_IDS.ask, response: GALLERY_ASK_RESPONSE } }, nextMs());
    const askEnvelope = askEnvelopeText(ASK_QUESTIONS, GALLERY_ASK_RESPONSE.answers);
    toolResultEntry(GALLERY_TOOL_CALL_IDS.ask, "ask_user_question", [{ type: "text", text: askEnvelope }], { kind: "answers", answers: GALLERY_ASK_RESPONSE.answers }, false, 1, nextMs());
    closing(current, ASK_CLOSING_TEXT);

    // ── 共享 TODO 计划：todo_add / todo_update 工具卡 + 用户编辑的 zu.plan.note ──
    userEntry("把这两步排进共享计划。", nextMs());
    const emptyPlan = { v: 1, todos: [], groups: [] };
    const added = applyScriptedTodoOp(emptyPlan, { kind: "add", title: TODO_SCRIPT_ADD_TITLE, origin: "agent" });
    const updated = applyScriptedTodoOp(added.plan, { kind: "update", id: TODO_SCRIPT_UPDATE_ID, status: "in_progress" });
    toolTurn(current, GALLERY_TOOL_CALL_IDS.todoAdd, "todo_add", { title: TODO_SCRIPT_ADD_TITLE }, { content: [{ type: "text", text: formatScriptedPlan(added.plan) }], details: { plan: added.plan } }, nextMs());
    toolTurn(current, GALLERY_TOOL_CALL_IDS.todoUpdate, "todo_update", { id: TODO_SCRIPT_UPDATE_ID, status: "in_progress" }, { content: [{ type: "text", text: formatScriptedPlan(updated.plan) }], details: { plan: updated.plan } }, nextMs());
    push(
      {
        type: "custom_message",
        customType: "zu.plan.note",
        content: [{ type: "text", text: galleryPlanNoteText(GALLERY_PLAN_NOTE_TITLE) }],
        display: true,
      },
      nextMs(),
    );
    closing(current, TODO_SCRIPT_CLOSING_TEXT);
    // 计划的现值 = 模型的两次调用 + 用户面板补的那条（_zu/todos/list 的应答源）
    const noted = applyScriptedTodoOp(updated.plan, { kind: "add", title: GALLERY_PLAN_NOTE_TITLE, origin: "user" });
    this.plan = noted.plan;

    // ── 交付物展示（visualize）与子代理交付（zu.dispatch/zu.delivery + completion）──
    userEntry("把落地页的改版展示出来。", nextMs());
    const visualizeMs = nextMs();
    assistantEntry(current, [{ type: "toolCall", id: GALLERY_TOOL_CALL_IDS.visualize, name: "visualize", arguments: { type: "file", path: VISUALIZE_PATH, before: VISUALIZE_BEFORE_PATH, caption: VISUALIZE_CAPTION } }], "toolUse", visualizeMs);
    toolResultEntry(GALLERY_TOOL_CALL_IDS.visualize, "visualize", [{ type: "text", text: VISUALIZE_RESULT_TEXT }], { ...VISUALIZE_DETAILS }, false, 1, nextMs());
    closing(current, VISUALIZE_CLOSING_TEXT);

    // ── Dispatch 工具行（三条已落定的样例，先于子代理交付横幅——因果是：模型
    //    派 scout（还在跑）、spawn worker 且 wait=true 拿到了产出、再试一个不
    //    存在的 agent 吃了失败；随后那组 zu.dispatch/zu.delivery/completion 是
    //    同一份事实的名册刷新信号与交付横幅）。task 与名册种子的 task 完全相等
    //    （关联规则③），details.run.runId 与名册同 id（关联规则①）。
    //    details.run 是转录内容：startedAt 用预设时间轴的确定值（两次构建逐字节
    //    一致，不取 Date.now()），captainId 取本会话。 ──
    const dispatchScoutRun = {
      runId: SUBAGENTS_RUN_RUNNING,
      captainId: this.id,
      agent: "scout",
      task: SUBAGENTS_TASK_RUNNING,
      status: "running",
      startedAt: GALLERY_BASE_MS + 60_000,
      collected: false,
      execution: GALLERY_EXECUTIONS.running,
    };
    const dispatchWorkerRun = {
      runId: SUBAGENTS_RUN_SETTLED,
      captainId: this.id,
      agent: "worker",
      task: SUBAGENTS_TASK_SETTLED,
      status: "settled",
      startedAt: GALLERY_BASE_MS + 90_000,
      settledAt: GALLERY_BASE_MS + 125_000,
      verdict: "completed",
      output: SUBAGENTS_OUTPUT,
      collected: true,
      execution: GALLERY_EXECUTIONS.settled,
    };
    userEntry("派个 scout 查调用点，再让 worker 等结果收尾；顺带试试不存在的代理。", nextMs());
    toolTurn(
      current,
      GALLERY_TOOL_CALL_IDS.dispatchScout,
      "dispatch",
      { agent: "scout", task: SUBAGENTS_TASK_RUNNING },
      { content: [{ type: "text", text: `dispatched scout as ${SUBAGENTS_RUN_RUNNING}` }], details: { run: dispatchScoutRun } },
      nextMs(),
    );
    closing(current, "scout 已在跑，我让 worker 等它要的结果再收尾。");
    toolTurn(
      current,
      GALLERY_TOOL_CALL_IDS.dispatchWorker,
      "dispatch",
      { agent: "worker", task: SUBAGENTS_TASK_SETTLED, wait: true },
      { content: [{ type: "text", text: SUBAGENTS_OUTPUT }], details: { run: dispatchWorkerRun } },
      nextMs(),
    );
    closing(current, "worker 交付了；名单外的名字只会失败，也落一条给你看。");
    toolTurn(
      current,
      GALLERY_TOOL_CALL_IDS.dispatchGhost,
      "dispatch",
      { agent: "ghost", task: DISPATCH_GHOST_TASK },
      { content: [{ type: "text", text: DISPATCH_UNKNOWN_AGENT_ERROR }], details: {}, isError: true },
      nextMs(),
    );
    closing(current, DISPATCH_GALLERY_CLOSING_TEXT);
    userEntry("派个 scout 摸一遍失败红点的来路，再让 worker 收个尾。", nextMs());
    push({ type: "custom", customType: "zu.dispatch", data: { runId: SUBAGENTS_RUN_RUNNING, agent: "scout", task: SUBAGENTS_TASK_RUNNING } }, nextMs());
    push(
      {
        type: "custom",
        customType: "zu.delivery",
        data: { runId: SUBAGENTS_RUN_SETTLED, status: "settled", verdict: "completed", summary: SUBAGENTS_OUTPUT.slice(0, 2000) },
      },
      nextMs(),
    );
    push(
      {
        type: "custom_message",
        customType: "zu.subagent.completion",
        content: [{ type: "text", text: SUBAGENTS_COMPLETION_TEXT }],
        display: true,
        details: { runs: [SUBAGENTS_RUN_SETTLED] },
      },
      nextMs(),
    );
    closing(current, SUBAGENTS_CLOSING_TEXT);
    // 名册与交付条目同源（照 seedSubagents 的记录形状），世代用 GALLERY_EXECUTIONS。
    // 时刻不挂预设时间轴，取 now 相对值（时长要上计划节的头行，见
    // GALLERY_RUNNING_FOR_MS）；scout 带计划投影，worker 不带
    this.subagentExecutionSeq = 2;
    this.subagentRuns.push(
      {
        runId: SUBAGENTS_RUN_RUNNING,
        captainId: this.id,
        agent: "scout",
        task: SUBAGENTS_TASK_RUNNING,
        status: "running",
        startedAt: Date.now() - GALLERY_RUNNING_FOR_MS,
        plan: GALLERY_SCOUT_PLAN,
        execution: GALLERY_EXECUTIONS.running,
      },
      {
        runId: SUBAGENTS_RUN_SETTLED,
        captainId: this.id,
        agent: "worker",
        task: SUBAGENTS_TASK_SETTLED,
        status: "settled",
        startedAt: Date.now() - 95_000,
        settledAt: Date.now() - 60_000,
        verdict: "completed",
        output: SUBAGENTS_OUTPUT,
        collected: true,
        execution: GALLERY_EXECUTIONS.settled,
      },
    );

    // ── skill 调用（SDK 展开形落账）与扩展自定义条目（custom: 剧本同款）──
    const skillMs = nextMs();
    userEntry(expandScriptedSkill(GALLERY_SKILL_COMMAND), skillMs);
    closing(current, "review 完了：边界用例补齐，风险集中在 visualize 的路径校验。");
    userEntry("再看看扩展自定义条目的展示。", nextMs());
    push({ type: "custom", customType: CUSTOM_ENTRY_CUSTOMTYPE, data: CUSTOM_ENTRY_DATA }, nextMs());
    closing(current, "扩展条目已收到，这是样板会话的收尾。");
  }

  // ── 初始化 loadout（_zu/loadout/* 的脚本化面）──────────────────────

  /** 投影给页面（_zu/loadout/get 与 set 成功应答同形；形状照 loadout.ts 的 projection） */
  loadoutProjection() {
    const face = (id) => {
      const available = [...this.loadoutCatalog[id]];
      // 非样板会话的技能面补既有断言面与填充（v1 时它们在 resources 的技能名单里）：
      // alpha/beta 供自检读名字，bulk-fill-* 把转录开头的装载块撑到数百 px——
      // SC19 高横幅死带回归的确定性前提。v2 的装载块画的是投影，不在投影里画不到
      if (id === "skills" && !this.gallerySession) {
        available.push("alpha", "beta", ...Array.from({ length: 120 }, (_, i) => `bulk-fill-skill-${i}`));
      }
      const removed = this.loadoutRemoved[id];
      const locked = galleryLockedNames(id).filter((name) => available.includes(name));
      const paths = id === "skills" ? this.loadoutCatalog.paths?.skills : id === "subagents" ? this.loadoutCatalog.paths?.subagents : undefined;
      // 来源只给五面（上下文不带）；非样板会话的填充技能补上自己的来源
      let origins = id === "context" ? undefined : this.loadoutCatalog.origins?.[id];
      if (origins && id === "skills" && !this.gallerySession) origins = { ...fillSkillOrigins(), ...origins };
      return {
        available,
        items: available.filter((name) => !removed.has(name)),
        removed: [...removed],
        locked,
        ...(paths ? { paths: { ...paths } } : {}),
        ...(origins ? { origins } : {}),
      };
    };
    const overrides = {};
    for (const [name, value] of this.loadoutOverrides) overrides[name] = { ...value };
    return {
      editable: this.loadoutEditable,
      faces: {
        context: face("context"),
        skills: face("skills"),
        tools: face("tools"),
        mcps: {
          ...face("mcps"),
          tools: { ...this.loadoutCatalog.mcpTools },
          removedTools: [...this.loadoutRemovedTools],
        },
        extensions: face("extensions"),
        subagents: { ...face("subagents"), overrides, levels: scriptedModelLevels(this.models) },
      },
    };
  }

  /** 首条 prompt 受理即定稿（照 runtime 的 applyLoadoutBeforePrompt：成败都翻旗） */
  finalizeLoadout() {
    this.loadoutEditable = false;
  }

  /**
   * 应用一次 set 的增量编辑（形状与拒绝路径照 loadout.ts 的 apply 折叠实现）：
   * 先整条校验再提交，失败不留半截状态。mcps 名字吃两粒度（server 或
   * "server/工具短名"），锁定项拒绝，override 校验 model 形式与 thinking 档位。
   */
  loadoutApply(edit) {
    if (!edit || typeof edit !== "object") return { ok: false, error: "edit 必须是对象" };
    const faces = ["context", "skills", "tools", "mcps", "extensions", "subagents"];
    const planned = [];
    for (const faceId of faces) {
      const faceEdit = edit[faceId];
      if (faceEdit === undefined) continue;
      if (!faceEdit || typeof faceEdit !== "object") return { ok: false, error: `${faceId} 必须是 { remove?: string[], add?: string[] }` };
      const catalog = new Set(this.loadoutCatalog[faceId]);
      for (const name of Array.isArray(faceEdit.remove) ? faceEdit.remove : []) {
        if (typeof name !== "string") return { ok: false, error: `${faceId} 的 remove 必须是字符串数组` };
        if (faceId === "mcps") {
          const parsed = this.planMcpName(name);
          if (!parsed.ok) return parsed;
          planned.push({ faceId, name: parsed.server, remove: true, ...(parsed.tool ? { tool: parsed.tool } : {}) });
          continue;
        }
        if (!catalog.has(name)) return { ok: false, error: `未知的 ${faceId} 名字 "${name}"` };
        if (galleryLockedNames(faceId).includes(name)) return { ok: false, error: `"${name}" 是锁定项，不可移除` };
        planned.push({ faceId, name, remove: true });
      }
      for (const name of Array.isArray(faceEdit.add) ? faceEdit.add : []) {
        if (typeof name !== "string") return { ok: false, error: `${faceId} 的 add 必须是字符串数组` };
        if (faceId === "mcps") {
          const parsed = this.planMcpName(name);
          if (!parsed.ok) return parsed;
          planned.push({ faceId, name: parsed.server, remove: false, ...(parsed.tool ? { tool: parsed.tool } : {}) });
          continue;
        }
        if (!catalog.has(name)) return { ok: false, error: `未知的 ${faceId} 名字 "${name}"` };
        planned.push({ faceId, name, remove: false });
      }
    }
    const overridesEdit = edit.subagents?.overrides;
    if (overridesEdit !== undefined && (!overridesEdit || typeof overridesEdit !== "object")) {
      return { ok: false, error: "subagents.overrides 必须是 { [name]: { model?, thinking? } | null }" };
    }
    const plannedOverrides = [];
    for (const [name, value] of Object.entries(overridesEdit ?? {})) {
      if (!this.loadoutCatalog.subagents.includes(name)) return { ok: false, error: `override 未知的子代理 "${name}"` };
      if (value !== null && value !== undefined) {
        if (typeof value !== "object") return { ok: false, error: `override "${name}" 必须是 { model?, thinking? } | null` };
        const fieldError = scriptedOverrideFieldError(value.model, value.thinking);
        if (fieldError) return { ok: false, error: fieldError };
      }
      plannedOverrides.push([name, value ?? null]);
    }
    for (const { faceId, name, remove, tool } of planned) {
      if (tool) {
        if (remove) this.loadoutRemovedTools.add(`${name}/${tool}`);
        else this.loadoutRemovedTools.delete(`${name}/${tool}`);
        continue;
      }
      if (remove) this.loadoutRemoved[faceId].add(name);
      else this.loadoutRemoved[faceId].delete(name);
    }
    for (const [name, value] of plannedOverrides) {
      if (value === null) this.loadoutOverrides.delete(name);
      else {
        const merged = { ...this.loadoutOverrides.get(name), ...value };
        if (merged.model === undefined && merged.thinking === undefined) this.loadoutOverrides.delete(name);
        else this.loadoutOverrides.set(name, merged);
      }
    }
    return { ok: true };
  }

  /** mcps 面一个名字的两粒度解析（照 loadout.ts 的 planMcpName） */
  planMcpName(name) {
    if (this.loadoutCatalog.mcps.includes(name)) return { ok: true, server: name };
    const slash = name.indexOf("/");
    if (slash > 0) {
      const server = name.slice(0, slash);
      const tool = name.slice(slash + 1);
      if (this.loadoutCatalog.mcps.includes(server)) {
        const known = this.loadoutCatalog.mcpTools?.[server] ?? [];
        // 全名的工具短名：`mcp__<server>__<tool>` 的余段（照 mcpToolShortName）
        const shortOf = (full) => {
          const rest = full.slice("mcp__".length);
          const index = rest.indexOf("__");
          return index > 0 ? rest.slice(index + 2) : undefined;
        };
        if (tool && known.some((full) => shortOf(full) === tool)) {
          return { ok: true, server, tool };
        }
        return { ok: false, error: `MCP server "${server}" 没有工具 "${tool}"` };
      }
    }
    return { ok: false, error: `未知的 mcps 名字 "${name}"` };
  }

  /** 出站一行（信纸的原始 JSON 行；信封由 emitLine 统一拼）。出站即活动（照 mux 的 out） */
  out(line) {
    if (this.closed) return;
    this.lastActiveAt = Date.now();
    this.emitLine(this.address, line);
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
    // lastTurnFailed 的裁决点（照 mux）：agent_start 清位，助手 message_end 定位
    if (event.type === "agent_start") this.lastTurnFailed = false;
    if (event.type === "message_end" && event.message?.role === "assistant") {
      this.lastTurnFailed = event.message.stopReason === "error";
    }
    this.out(line);
  }

  /**
   * 容器行活态快照（照 SessionRuntime.liveState()）：running 只折叠**物理在跑**的分量
   * （turn / 后台 bash / 在飞子代理），不含等人（界面请求、停车提问）——那两个走
   * state "waiting"（foldSessionState：error > waiting > running > ready）
   */
  liveState() {
    const running = this.streaming;
    const bashRunning = [...this.bgTasks.values()].some((live) => live.record.status === "running");
    const subagentRunning = this.subagentRuns.some(
      (run) => (run.status === "queued" || run.status === "running") && run.settledAt === undefined,
    );
    return {
      running: running || bashRunning || subagentRunning,
      turnRunning: running,
      bashRunning,
      compacting: false,
      pendingUICount: this.pendingUI.size,
      pendingAskCount: this.asks.size,
      subagentRunning,
      lastTurnFailed: this.lastTurnFailed,
      lastActiveAt: this.lastActiveAt,
    };
  }

  /**
   * 快照变化才发（等值不重发），channel.state 走 /host、按本会话的地址投；summary 给宿主的
   * 终止询问对话框。装载载荷随行（照 mux 的 pushActivity：data = { boot?, live }）——
   * lastBoot 跨休眠保留，宿主的 stateData 整份替换，不随行就等于把保留值丢了
   */
  pushActivity(state = this.liveState()) {
    if (this.lastActivity && sameLiveState(this.lastActivity, state)) return;
    this.lastActivity = state;
    const folded = foldSessionState(state);
    this.emitLine(HOST_ROUTE, JSON.stringify({
      op: "channel.state",
      address: this.id,
      state: folded,
      ...(state.running ? { summary: "脚本化一轮在跑" } : {}),
      lastActiveAt: state.lastActiveAt,
      data: { ...(this.lastBoot !== undefined ? { boot: this.lastBoot } : {}), live: state },
    }));
  }

  /** runtime 释放后的收口快照（照 mux 的 finalActivity）：物理活动全灭，失败与最后活动保留 */
  finalActivity(snapshot = this.liveState()) {
    const base = snapshot ?? this.lastActivity;
    return {
      running: false,
      turnRunning: false,
      bashRunning: false,
      compacting: false,
      pendingUICount: 0,
      pendingAskCount: 0,
      subagentRunning: false,
      lastTurnFailed: base?.lastTurnFailed ?? false,
      lastActiveAt: base?.lastActiveAt ?? this.lastActiveAt,
    };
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
    const bytes = utf8ByteLength(line) + 1;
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
    // 释放前取一次活态快照（照 mux 的 disposeRuntime）：收口快照的失败红点与最后活动
    // 时刻以它为底，不受下面清空的影响
    const snapshot = this.liveState();
    this.closed = true;
    // 活态心跳停掉（收口快照在最后补发）
    clearInterval(this.activityTimer);
    // 后台任务的滴答停掉（照真后端的进程退出全杀；这里不落条目——会话已关）
    for (const live of this.bgTasks.values()) {
      if (live.timer) clearTimeout(live.timer);
      live.timer = null;
      if (live.record.status === "running") {
        live.record.status = "killed";
        live.record.endedAt = Date.now();
      }
    }
    for (const resolve of this.uiResolvers.values()) resolve({ type: "extension_ui_response", cancelled: true });
    this.uiResolvers.clear();
    this.pendingUI.clear();
    for (const ask of this.asks.values()) ask.resolve({ action: "cancel" });
    this.asks.clear();
    // 收口快照（照 mux 的 disposeRuntime）：物理活动全灭，失败与最后活动保留
    this.pushActivity(this.finalActivity(snapshot));
  }

  // ── 后台 bash 任务（background_bash / task_output / task_stop 与 _zu/tasks/*）──
  //
  // 命令不真的执行（页面进程里没有 shell）：按命令的形状演一段确定的输出。
  // 含 watch / dev / serve / tail -f 的命令一直跑，每拍追加一行；其余滴
  // BG_SHORT_TICKS 拍后退出。命令末尾的 `exit N` 决定退出码（缺省 0）。输出里
  // 带 ANSI 色（绿/暗）与 \r 进度行，给终端预览验收用。记录形状逐字段照
  // pi-harness/src/bgtasks.ts 的 BackgroundTask。

  /**
   * 起一个后台任务：登记记录、落 zu.task（phase started）、开始滴答
   */
  bgStart(command, now = Date.now()) {
    const live = this.bgRegister(command, now);
    this.appendCustomEntry("zu.task", bgTaskData("started", live.record));
    this.bgSchedule(live);
    return { ...live.record };
  }

  /**
   * 登记一个后台任务（只动任务表）。不落条目、不发事件、不排滴答——落账与播报
   * 是 live 路径（bgStart / bgFinish）的事；样板预设只要这份状态，它的历史条目
   * 由自己按预设时间轴落链（见 seedBackgroundTasks）
   */
  bgRegister(command, now) {
    this.bgSeq += 1;
    const taskId = `bg-${this.bgSeq}`;
    // 会话标识：样板会话用定值（预设要两次构建逐字节一致，记录里不能嵌真 id）
    const sessionLabel = isGallerySession(this.id) ? "gallery" : this.id;
    const record = {
      taskId,
      sessionId: sessionLabel,
      command,
      cwd: this.cwd,
      status: "running",
      exitCode: null,
      startedAt: now,
      outputFile: `/tmp/steer-scripted/tasks/${sessionLabel}/${taskId}.log`,
      bytes: 0,
      droppedBytes: 0,
    };
    const live = { record, parts: [], tick: 0, modelCursor: 0, timer: null, exitCode: bgExitCodeOf(command), longRunning: BG_LONG_RUNNING_COMMAND.test(command) };
    this.bgTasks.set(taskId, live);
    return live;
  }

  /** 下一拍（延迟档与 dispatch 剧本同一把尺） */
  bgSchedule(live) {
    live.timer = setTimeout(() => this.bgTick(live), dispatchDelayMs(BG_TICK_MS));
  }

  /** 滴一拍：追加一行；短命令滴够拍数就自己结束 */
  bgTick(live) {
    if (this.closed || live.record.status !== "running") return;
    const line = bgLineOf(live);
    live.parts.push(line);
    live.record.bytes += utf8ByteLength(line);
    live.tick += 1;
    if (!live.longRunning && live.tick >= BG_SHORT_TICKS) {
      this.bgFinish(live, "exited", live.exitCode);
      return;
    }
    this.bgSchedule(live);
  }

  /** 落定（只动任务表）：停滴答、改记录 */
  bgSettle(live, status, exitCode, now) {
    if (live.timer) clearTimeout(live.timer);
    live.timer = null;
    live.record.status = status;
    live.record.exitCode = exitCode;
    live.record.endedAt = now;
  }

  /** 落定：改记录、落 zu.task（phase exited）与给模型的完成通知（不唤醒） */
  bgFinish(live, status, exitCode, now = Date.now()) {
    this.bgSettle(live, status, exitCode, now);
    this.appendCustomEntry("zu.task", bgTaskData("exited", live.record));
    // 完成通知照 subagents.ts 的 sendMessage：display 的自定义消息，message_end
    // 到页面、custom_message 条目落快照，两路同文
    const message = bgCompletionMessage(live.record, now);
    this.outEvent({ type: "message_start", message });
    this.outEvent({ type: "message_end", message });
    this.appendEntry(bgCompletionEntry(message));
  }

  /** 停任务（已在终态的原样返回）；未知 taskId 返回 undefined */
  bgStop(taskId) {
    const live = this.bgTasks.get(taskId);
    if (!live) return undefined;
    if (live.record.status === "running") this.bgFinish(live, "killed", null);
    return { ...live.record };
  }

  /**
   * 样板会话的任务种子：一条开发服务器在跑（预设落完真的会滴答——样板页上
   * 看得到输出实时增长），一条构建已结束（八行输出一次滴完再落定）。
   *
   * 只动任务表；四条历史条目经 `push` 按预设时间轴落链（时刻取确定值——两次
   * 构建逐字节一致）。不走 bgStart / bgFinish：预设是既成事实，不发事件（构造期
   * 页面还没 open，会话路由上一帧都不该有），也不取墙钟。条目形状与 live 路径
   * 共用同一组构造函数（bgTaskData / bgCompletionMessage）。
   */
  seedBackgroundTasks(push, nextMs) {
    const server = this.bgRegister(BG_SERVER_COMMAND, GALLERY_BASE_MS + 150_000);
    push({ type: "custom", customType: "zu.task", data: bgTaskData("started", server.record) }, nextMs());
    const build = this.bgRegister(BG_BUILD_COMMAND, GALLERY_BASE_MS + 151_000);
    push({ type: "custom", customType: "zu.task", data: bgTaskData("started", build.record) }, nextMs());
    for (let index = 0; index < BG_SHORT_TICKS; index += 1) {
      const line = bgLineOf(build);
      build.parts.push(line);
      build.record.bytes += utf8ByteLength(line);
      build.tick += 1;
    }
    this.bgSettle(build, "exited", build.exitCode, GALLERY_BASE_MS + 152_000);
    push({ type: "custom", customType: "zu.task", data: bgTaskData("exited", build.record) }, nextMs());
    push(bgCompletionEntry(bgCompletionMessage(build.record, GALLERY_BASE_MS + 152_000)), nextMs());
    // 在跑的那条：预设落完才开始滴答（之后的事件照常发出，不受预设静默影响）
    this.bgSchedule(server);
  }

  /**
   * 样板预设落账用的记录快照：转录里的工具结果只要一个静态的形状（不像 bg:
   * 剧本要跟随事实），给「在跑」与「已结束」两种定型的记录。
   */
  bgTaskSnapshotOf(taskId) {
    const live = this.bgTasks.get(taskId);
    if (!live) return undefined;
    return { ...live.record };
  }

  /** 任务记录快照；未知返回 undefined */
  bgTask(taskId) {
    const live = this.bgTasks.get(taskId);
    return live ? { ...live.record } : undefined;
  }

  /** 任务清单：最近的在前 */
  bgList() {
    return [...this.bgTasks.values()]
      .map((live) => ({ ...live.record }))
      .sort((a, b) => b.startedAt - a.startedAt || b.taskId.localeCompare(a.taskId, "en", { numeric: true }));
  }

  /** 模型侧读取（task_output）：自上次以来的新输出，游标按字符推进 */
  bgModelRead(taskId, maxBytes = 16 * 1024) {
    const live = this.bgTasks.get(taskId);
    if (!live) return undefined;
    const text = live.parts.join("").slice(live.modelCursor, live.modelCursor + maxBytes);
    live.modelCursor += text.length;
    return { text, task: { ...live.record }, terminal: live.record.status !== "running" };
  }

  /** 页面读取（_zu/tasks/read）：按字节偏移的原始字节（base64） */
  bgReadChunk(taskId, offset, maxBytes = 32 * 1024) {
    const live = this.bgTasks.get(taskId);
    if (!live) return undefined;
    const bytes = utf8Encoder.encode(live.parts.join(""));
    const take = Math.max(0, Math.min(bytes.length - offset, maxBytes));
    return {
      taskId,
      status: live.record.status,
      size: bytes.length,
      chunk: base64OfBytes(bytes.subarray(offset, offset + take)),
      nextOffset: take > 0 ? offset + take : offset,
      exitCode: live.record.exitCode,
      truncated: false,
    };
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

  /**
   * 用户的新消息接管本轮（对照 AnswerRegistry.supersedeAll）：每个停车提问以
   * supersede 哨兵结算——先写收据（提问退休，重开不再种成卡）再唤醒等待者，
   * ask 正文据此回 pending ack 的工具结果并结束本轮。`_zu/interrupt` 受理前必经
   * （真后端 runInterrupt 的第一步）：停车提问不理会 abort 旗标，不先结算它，
   * 「等上一轮落定」就永远等不到。
   */
  supersedeAsks() {
    const waiting = [...this.asks.entries()];
    this.asks.clear();
    for (const [toolCallId, ask] of waiting) {
      this.appendCustomEntry("zu.ask.answer", { toolCallId, response: { ...ASK_SUPERSEDE_RESPONSE } });
      ask.resolve({ ...ASK_SUPERSEDE_RESPONSE });
    }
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
   * dispatch: 剧本的落册（与 manager.spawn 同构的事实面）：新运行直接 running
   * （剧本里「已开始执行」才发 zu.dispatch，与真后端一致）+ 派发条目（页面的
   * 名册刷新信号）。runId 由剧本定死供断言；同 runId 重跑先撤旧记录再落新——
   * 真后端每次 spawn 铸新 runId，假后端用固定 id，替换语义保持剧本可重入。
   */
  subagentBeginScripted(agent, task, runId) {
    this.subagentRuns = this.subagentRuns.filter((candidate) => candidate.runId !== runId);
    const run = {
      runId,
      captainId: this.id,
      agent,
      task,
      status: "running",
      startedAt: Date.now(),
      collected: false,
      execution: this.nextExecutionId(),
    };
    this.subagentRuns.push(run);
    this.appendCustomEntry("zu.dispatch", { runId: run.runId, agent, task });
    return structuredClone(run);
  }

  /**
   * dispatch: 剧本里的落定（真后端 runner 返回时 settle() 的同笔事实）：改写名册
   * 行（status/settledAt/verdict/output，settled 的结果被 wait 认领 collected）+
   * 交付条目（status/verdict/summary 照 manager.settle）。返回落定后的记录副本
   * （dispatch 工具结果的 details.run，wait=true 的形状）。
   */
  subagentSettleScripted(runId, status, verdict, output) {
    const run = this.subagentRuns.find((candidate) => candidate.runId === runId);
    if (!run) return undefined;
    run.status = status;
    run.settledAt = Date.now();
    run.verdict = verdict;
    if (output !== undefined) run.output = output;
    if (status === "settled") run.collected = true;
    this.appendCustomEntry("zu.delivery", { runId, status, verdict, summary: (output ?? "").slice(0, 2000) });
    return structuredClone(run);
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

  /**
   * runId 定向的计划追加（`_zu/todos/write` 带 runId，照 manager.appendToRunPlan）：
   * 活检（queued/running 算 live，与真后端的在飞表同口径——已受理中止但未落定的
   * 行也还在飞）→ 世代比对（与 abort/inject 同纪律）→ 只收 add → 改该行存储的
   * plan（缺席按空计划起，与名册投影「无 plan」的降级同源）并回写入后的现状。
   * 没有真子会话可 steer：plan note 无处可发，条目已在名册行的 plan 里。
   */
  subagentPlanAppend(runId, op, execution) {
    const run = this.subagentRuns.find((candidate) => candidate.runId === runId);
    if (!run || (run.status !== "queued" && run.status !== "running")) {
      return { ok: false, error: SUBAGENT_RUN_NOT_LIVE_ERROR };
    }
    if (execution && run.execution !== execution) {
      return { ok: false, error: scriptedStaleExecution(runId, execution, run.execution) };
    }
    if (typeof op !== "object" || op === null || op.kind !== "add") {
      return { ok: false, error: SUBAGENT_RUN_PLAN_ADD_ONLY_ERROR };
    }
    const plan = run.plan ?? { v: 1, todos: [], groups: [] };
    const result = applyScriptedTodoOp(plan, op);
    if (!result.ok) return { ok: false, error: result.reason };
    run.plan = result.plan;
    return { ok: true, plan: structuredClone(run.plan) };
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

  const kind = scriptFor(text).kind;
  // skill 命令的用户消息按 SDK 的展开形落账：真实后端在 prompt() 里原地展开，
  // message_end 与会话文件里都是展开文本（agent-session.js 的 _expandSkillCommand
  // 先于一切排队/落盘）；其余剧本用户消息就是原文
  const persistedText = kind === "skill" ? expandScriptedSkill(text) : text;

  // 用户消息与真实 loop 一致：message_start → message_end；条目只落账不广播
  const userMsg = userMessage(persistedText, images);
  session.outEvent({ type: "message_start", message: userMsg });
  session.outEvent({ type: "message_end", message: userMsg });
  session.appendMessageEntry(userMsg);
  runMessages.push(userMsg);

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
    case "select":
      return await dialogBody(session, opts, "select");
    case "editor":
      return await dialogBody(session, opts, "editor");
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
    case "dispatch":
      return await dispatchBody(session, opts);
    case "bg":
      return await bgBody(session, opts);
    case "tools":
    case "bash-fail":
    case "bash-truncated":
    case "bash-stream":
    case "bash-chain":
    case "bash-heredoc":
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
 * 收到答案后回工具结果与收据 → 第二轮收尾文本。停车由三种方式结算，每种都以
 * 一条合法 toolResult 收束（对照 pi-harness 的 interactions.ts 与 ask.ts）：
 *   - 答案（`_zu/ask/answer` 的 accept）→ answers envelope，续第二轮；
 *   - supersede 哨兵（用户的新消息接管：`_zu/interrupt`，或页面经
 *     `_zu/ask/answer` 送来 action supersede）→ pending ack，本轮到此为止；
 *   - 取消（页面关卡 → cancelled；dispose 也唤醒等待者，但会话已关不再出帧）。
 * 单纯 abort **不**结算停车提问——照真后端：ask 的 execute 故意忽略 abort，被
 * 中断的一轮让提问保持待答，之后的答案仍经 live 投递落地（runtime.ts 的
 * gracefulDispose 注释、runtime-ask-dispose.test.ts）。挂起的界面请求不同，
 * 它们绑了 abort signal，abort 即取消。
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

  // 中止或用户打字取代：没有第二轮的收尾文本。被中止的 run 到此收束；被用户
  // 打字取代的 run 不算中止——接管本轮的新消息（受理时已入队）由 runScript
  // 接着当下一轮跑（照真实 loop：supersede 的 ack 之后轮到排队的新消息）
  if (stopRequested() || superseded) return { aborted: session.abortRequested };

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

/** dispatch: 剧本的一次停顿：小步睡（50ms），流中观察到中止立即收手（返回 false，
 *  调用方以 abortedTurn 收束——dialog/ask 同纪律）。步长固定，时序确定。 */
async function dispatchPause(opts, ms) {
  const step = 50;
  for (let waited = 0; waited < ms; waited += step) {
    if (opts.stopRequested()) return false;
    await sleep(Math.min(step, ms - waited));
  }
  return !opts.stopRequested();
}

// ── 后台 bash 剧本（bg:）的夹具 ──────────────────────────────────────────

/** bg: 剧本的收尾文本 */
export const BG_CLOSING_TEXT = "后台的两条命令都处理完了：构建自己结束，开发服务器按你的要求停掉。";

/** 后台任务的滴答间隔（人看档）；测试档按延迟尺缩短 */
export const BG_TICK_MS = 400;
/** 短命令滴几拍后自己结束 */
export const BG_SHORT_TICKS = 8;
/** 一直跑的命令（开发服务器、watcher）：命令里带这些词就不自己结束 */
const BG_LONG_RUNNING_COMMAND = /\b(watch|dev|serve|tail\s+-f)\b/;
/** bg: 剧本里先起的那个长跑命令（样板会话的运行中任务同它） */
export const BG_SERVER_COMMAND = "bun run dev";
/** bg: 剧本里随后起的、会自己结束的命令 */
export const BG_BUILD_COMMAND = "bun run build";
/** 剧本里的任务号（会话内从 1 起编） */
export const BG_SERVER_TASK = "bg-1";
export const BG_BUILD_TASK = "bg-2";

/** 命令末尾的 `exit N` 决定退出码；缺省 0 */
function bgExitCodeOf(command) {
  const match = /exit\s+(\d+)\s*$/.exec(command);
  return match ? Number(match[1]) : 0;
}

/**
 * 第 tick 拍追加的输出：长跑命令先出启动横幅再逐拍出请求行（带 ANSI 绿色与
 * 暗色）；短命令用 \r 进度行从 0% 走到 100%，再出收尾行。
 */
function bgLineOf(live) {
  const tick = live.tick;
  if (live.longRunning) {
    const banner = ["> vite v7.1.2  ready in 214 ms\n", "  ➜  Local:   http://localhost:5173/\n", "  ➜  Network: use --host to expose\n"];
    if (tick < banner.length) return banner[tick];
    return `\x1b[32m${tick % 5 === 0 ? "GET" : "POST"}\x1b[39m /api/items \x1b[1m${200 + (tick % 3) * 11}\x1b[22m \x1b[2m${3 + (tick % 7)}ms\x1b[22m\n`;
  }
  if (tick === 0) return "> tsc --noEmit && vite build\n";
  if (tick <= BG_SHORT_TICKS - 3) {
    const pct = Math.round(((tick - 1) / (BG_SHORT_TICKS - 4)) * 100);
    return `\r  building… ${String(pct).padStart(3, " ")}% `;
  }
  if (tick === BG_SHORT_TICKS - 2) return "\n\x1b[32m✓\x1b[39m built in 1.24s\n";
  return "\x1b[32m✓\x1b[39m 12 modules transformed.\n";
}

/** 完成通知的文本（照 bgtasks.ts 的 completionTextOf） */
function bgCompletionText(task) {
  const ended = task.status === "exited" ? `exit ${task.exitCode}` : "已停止";
  return `后台任务 ${task.taskId} 已结束：${ended} · ${task.command}`;
}

/** zu.task 条目的 data（起跑 started / 落定 exited）：live 路径与样板预设共用同一形状 */
function bgTaskData(phase, record) {
  return { v: 1, phase, task: { ...record } };
}

/**
 * 任务落定时给模型的完成通知：display 的自定义消息，message_end 到页面、
 * custom_message 条目落快照，两路同文（照 subagents.ts 的 sendMessage）
 */
function bgCompletionMessage(record, now) {
  return {
    role: "custom",
    customType: "zu.task.completion",
    content: [{ type: "text", text: bgCompletionText(record) }],
    display: true,
    details: { task: { ...record } },
    timestamp: now,
  };
}

/** 完成通知落进快照的条目字段（custom_message）；id / parentId / timestamp 由落账方补 */
function bgCompletionEntry(message) {
  return { type: "custom_message", customType: message.customType, content: message.content, display: message.display, details: message.details };
}

/** 字节 → base64：node 走 Buffer，页面进程走 btoa */
function base64OfBytes(bytes) {
  if (typeof process !== "undefined" && typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  let binary = "";
  for (let index = 0; index < bytes.length; index += 1) binary += String.fromCharCode(bytes[index]);
  return btoa(binary);
}

/** 延迟档缩放：STEER_SCRIPT_DELAY_MS=20（人看）全延时，2ms 档（测试）约 1/10，
 *  0 档即走。常量原值见 DISPATCH_*_MS。 */
function dispatchDelayMs(ms) {
  const scale = Math.min(1, Math.max(0, scriptDelayMs() / 20));
  return Math.round(ms * scale);
}

/**
 * 一次 dispatch 工具调用（消息对与事件照 todoToolCall 的骨架）：调用块 →
 * tool_execution_start →（start 钩子）→ 停一拍 →（settled 钩子）→
 * tool_execution_end + 结果消息。end 是 { content, details?, isError? }；钩子
 * 在停顿之后、结果事件之前落剧本事实（条目与名册的改写），顺序与真后端的
 * 「条目先到、工具结果后回」一致。执行中途被中止：abortedTurn 收束。
 */
async function dispatchToolCall(session, opts, toolCallId, args, plan, runMessages) {
  // 工具名缺省是 dispatch；bg: 剧本借同一副骨架落 background_bash / task_output / task_stop
  const toolName = plan.toolName ?? "dispatch";
  const { model } = opts;
  session.outEvent({ type: "message_start", message: pendingAssistant(model) });
  session.outUpdate({ type: "toolcall_start", contentIndex: 0, id: toolCallId, toolName });
  const toolCall = { type: "toolCall", id: toolCallId, name: toolName, arguments: { ...args } };
  session.outUpdate({ type: "toolcall_end", contentIndex: 0, toolCall });
  const callMessage = assistantMessage(model, [toolCall], "toolUse");
  session.outEvent({ type: "message_end", message: callMessage });
  session.appendMessageEntry(callMessage);
  runMessages.push(callMessage);
  session.outEvent({ type: "tool_execution_start", toolCallId, toolName, args: { ...args } });

  if (plan.start) plan.start();
  if (!(await dispatchPause(opts, dispatchDelayMs(plan.settleMs)))) return await abortedTurn(session, opts);
  if (plan.settled) plan.settled();

  const isError = plan.end.isError === true;
  const endDetails = typeof plan.end.details === "function" ? plan.end.details() : plan.end.details;
  const endResult = {
    content: plan.end.content,
    ...(endDetails !== undefined ? { details: endDetails } : {}),
    isError,
  };
  session.outEvent({ type: "tool_execution_end", toolCallId, toolName, result: endResult, isError, durationMs: 1 });
  const resultMessage = toolResultMessage(toolCallId, toolName, endResult.content, endResult.details, isError, 1);
  session.outEvent({ type: "message_start", message: resultMessage });
  session.outEvent({ type: "message_end", message: resultMessage });
  session.appendMessageEntry(resultMessage);
  runMessages.push(resultMessage);
  session.outEvent({ type: "turn_end", message: callMessage, toolResults: [resultMessage] });
  return { aborted: false };
}

/**
 * bg: 正文：模型把命令放到后台跑，一轮里看全后台命令行的四种落点——
 *   ① background_bash 起一个长跑命令（bun run dev）：execution_start 后落
 *      zu.task（started）、任务开始滴答，execution_end 回 started + { task }
 *      （此后行上是「运行中」+ 活时长 + 停止钮）；
 *   ② 停一拍让输出滴出来，task_output 读到新输出（文本是输出本身）；
 *   ③ 再起一个会自己结束的命令（bun run build）：等它滴完，结果带回
 *      exit 0 与 { task }（照真后端「起跑后 100ms 内已退出则一并带回」）；
 *   ④ task_stop 停掉 ①，名册同步 killed、落 zu.task（exited）与完成通知。
 * 随后收尾文本。任务与 _zu/tasks/* 读写同一份内存事实。
 */
async function bgBody(session, opts) {
  const { runMessages } = opts;
  const server = await dispatchToolCall(
    session,
    opts,
    "toolcall-scripted-bg-server",
    { command: BG_SERVER_COMMAND },
    {
      toolName: "background_bash",
      settleMs: 200,
      start: () => session.bgStart(BG_SERVER_COMMAND),
      end: {
        content: [{ type: "text", text: `started ${BG_SERVER_TASK}: ${BG_SERVER_COMMAND}` }],
        details: () => ({ task: session.bgTask(BG_SERVER_TASK) }),
      },
    },
    runMessages,
  );
  if (server.aborted) return server;

  if (!(await dispatchPause(opts, dispatchDelayMs(BG_TICK_MS * 4)))) return await abortedTurn(session, opts);
  const read = session.bgModelRead(BG_SERVER_TASK);
  const output = await dispatchToolCall(
    session,
    opts,
    "toolcall-scripted-bg-output",
    { taskId: BG_SERVER_TASK },
    {
      toolName: "task_output",
      settleMs: 300,
      end: { content: [{ type: "text", text: read.text }], details: () => ({ task: session.bgTask(BG_SERVER_TASK) }) },
    },
    runMessages,
  );
  if (output.aborted) return output;

  const build = await dispatchToolCall(
    session,
    opts,
    "toolcall-scripted-bg-build",
    { command: BG_BUILD_COMMAND },
    {
      toolName: "background_bash",
      settleMs: BG_TICK_MS * BG_SHORT_TICKS + 200,
      start: () => session.bgStart(BG_BUILD_COMMAND),
      end: {
        content: [{ type: "text", text: `${BG_BUILD_TASK} · exited (code 0)` }],
        details: () => ({ task: session.bgTask(BG_BUILD_TASK) }),
      },
    },
    runMessages,
  );
  if (build.aborted) return build;

  const stop = await dispatchToolCall(
    session,
    opts,
    "toolcall-scripted-bg-stop",
    { taskId: BG_SERVER_TASK },
    {
      toolName: "task_stop",
      settleMs: 300,
      settled: () => session.bgStop(BG_SERVER_TASK),
      end: { content: [{ type: "text", text: `stopped ${BG_SERVER_TASK}` }], details: () => ({ task: session.bgTask(BG_SERVER_TASK) }) },
    },
    runMessages,
  );
  if (stop.aborted) return stop;

  const message = await streamAssistantText(session, opts, chunkText(BG_CLOSING_TEXT));
  session.outEvent({ type: "turn_end", message, toolResults: [] });
  return { aborted: message.stopReason === "aborted" };
}

/**
 * dispatch: 正文：模型经 dispatch 工具一轮里依次落四个调用，看全卡上的四种落点——
 *   ① spawn scout（不带 wait）：execution_start 后停一拍（卡上「正在派发」可见），
 *      再落 zu.dispatch 条目 + 名册 running 行（与 _zu/subagents/* 同一份内存
 *      事实），execution_end 回 `dispatched scout as <runId>` + { run }——此后
 *      卡上有名册状态文字与 ↗；
 *   ② spawn worker、wait=true：start 立刻 zu.dispatch（running）→ 停一拍 →
 *      zu.delivery + 名册落定（wait 认领 collected），execution_end 文本是
 *      worker 的产出、details { run: settled }（照真后端 manager.wait+claim）；
 *   ③ abort ①的 scout：start → 停一拍 → end `aborted <runId>` +
 *      { runId, status: "aborted" }，名册同步 aborted、落 zu.delivery；
 *   ④ spawn 一个不存在的 agent：start → 停一拍 → end isError、details {}，文本
 *      照真后端 unknownAgent 的报错原文（DISPATCH_UNKNOWN_AGENT_ERROR）。
 * 随后收尾文本。名册与 _zu/subagents/* 读写同一份事实（subagents: 剧本同源）。
 */
async function dispatchBody(session, opts) {
  const { runMessages } = opts;
  const scout = await dispatchToolCall(
    session,
    opts,
    "toolcall-scripted-dispatch-spawn",
    { action: "spawn", agent: DISPATCH_SCOUT_AGENT, task: DISPATCH_SCOUT_TASK },
    {
      settleMs: DISPATCH_SPAWN_VISIBLE_MS,
      settled: () => session.subagentBeginScripted(DISPATCH_SCOUT_AGENT, DISPATCH_SCOUT_TASK, DISPATCH_SCOUT_RUN_ID),
      end: {
        content: [{ type: "text", text: DISPATCH_SCOUT_RESULT_TEXT }],
        // details.run：落册记录此刻的快照（真后端应答是当时的副本；不 clone 会
        // 被后面的 abort 追溯改写已落账的工具结果）
        details: () => {
          const live = session.subagentRuns.find((candidate) => candidate.runId === DISPATCH_SCOUT_RUN_ID);
          return { run: live ? structuredClone(live) : undefined };
        },
      },
    },
    runMessages,
  );
  if (scout.aborted) return scout;

  const worker = await dispatchToolCall(
    session,
    opts,
    "toolcall-scripted-dispatch-wait",
    { action: "spawn", agent: DISPATCH_WORKER_AGENT, task: DISPATCH_WORKER_TASK, wait: true },
    {
      settleMs: DISPATCH_WAIT_SETTLE_MS,
      start: () => session.subagentBeginScripted(DISPATCH_WORKER_AGENT, DISPATCH_WORKER_TASK, DISPATCH_WORKER_RUN_ID),
      settled: () => session.subagentSettleScripted(DISPATCH_WORKER_RUN_ID, "settled", "completed", DISPATCH_WORKER_OUTPUT),
      end: {
        content: [{ type: "text", text: DISPATCH_WORKER_OUTPUT }],
        details: () => {
          const live = session.subagentRuns.find((candidate) => candidate.runId === DISPATCH_WORKER_RUN_ID);
          return { run: live ? structuredClone(live) : undefined };
        },
      },
    },
    runMessages,
  );
  if (worker.aborted) return worker;

  const abort = await dispatchToolCall(
    session,
    opts,
    "toolcall-scripted-dispatch-abort",
    { action: "abort", runId: DISPATCH_SCOUT_RUN_ID },
    {
      settleMs: DISPATCH_SETTLE_MS,
      settled: () => session.subagentSettleScripted(DISPATCH_SCOUT_RUN_ID, "aborted", "aborted", "cancelled by user"),
      end: {
        content: [{ type: "text", text: `aborted ${DISPATCH_SCOUT_RUN_ID}` }],
        details: () => ({ runId: DISPATCH_SCOUT_RUN_ID, status: "aborted" }),
      },
    },
    runMessages,
  );
  if (abort.aborted) return abort;

  const ghost = await dispatchToolCall(
    session,
    opts,
    "toolcall-scripted-dispatch-fail",
    { action: "spawn", agent: DISPATCH_GHOST_AGENT, task: DISPATCH_GHOST_TASK },
    {
      settleMs: DISPATCH_SETTLE_MS,
      end: {
        content: [{ type: "text", text: DISPATCH_UNKNOWN_AGENT_ERROR }],
        details: {},
        isError: true,
      },
    },
    runMessages,
  );
  if (ghost.aborted) return ghost;

  session.outEvent({ type: "turn_start" });
  const closing = await streamAssistantText(session, opts, chunkText(DISPATCH_CLOSING_TEXT));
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

/** confirm / select / input / editor 正文：先发界面请求等应答，再按应答走文本收尾 */
async function dialogBody(session, opts, kind) {
  let replyText;
  const answered = (response) => !response?.cancelled && typeof response?.value === "string";
  if (kind === "confirm") {
    const response = await session.uiDialog("confirm", { title: CONFIRM_TITLE, message: CONFIRM_MESSAGE });
    replyText = response?.cancelled || response?.confirmed !== true ? CANCEL_TEXT : DEFAULT_REPLY_TEXT;
  } else if (kind === "select") {
    const response = await session.uiDialog("select", { title: SELECT_TITLE, options: SELECT_OPTIONS });
    replyText = answered(response) ? `部署目标定为：${response.value}` : CANCEL_TEXT;
  } else if (kind === "editor") {
    const response = await session.uiDialog("editor", { title: EDITOR_TITLE, prefill: EDITOR_PREFILL });
    replyText = answered(response) ? EDITOR_OK_TEXT : CANCEL_TEXT;
  } else {
    const response = await session.uiDialog("input", { title: INPUT_TITLE, placeholder: INPUT_PLACEHOLDER });
    replyText = answered(response) ? INPUT_OK_TEXT : CANCEL_TEXT;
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
 * 工具场景正文（tools / bash-fail / bash-truncated / bash-stream / bash-chain /
 * bash-heredoc / read / edit / write 共用同一骨架），跨两个 turn：turn 1 是「助手（思考+工具调用）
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
  if (message.startsWith("/skill:")) return { kind: "skill" };
  if (message.startsWith("tools:")) return { kind: "tools" };
  if (message.startsWith("bash-fail:")) return { kind: "bash-fail" };
  if (message.startsWith("bash-truncated:")) return { kind: "bash-truncated" };
  if (message.startsWith("bash-stream:")) return { kind: "bash-stream" };
  if (message.startsWith("bash-chain:")) return { kind: "bash-chain" };
  if (message.startsWith("bash-heredoc:")) return { kind: "bash-heredoc" };
  if (message.startsWith("read:")) return { kind: "read" };
  if (message.startsWith("edit:")) return { kind: "edit" };
  if (message.startsWith("write:")) return { kind: "write" };
  if (message.startsWith("confirm:")) return { kind: "confirm" };
  if (message.startsWith("input:")) return { kind: "input" };
  if (message.startsWith("select:")) return { kind: "select" };
  if (message.startsWith("editor:")) return { kind: "editor" };
  if (message.startsWith("custom:")) return { kind: "custom" };
  if (message.startsWith("ask:")) return { kind: "ask" };
  if (message.startsWith("todos:")) return { kind: "todos" };
  if (message.startsWith("title:")) return { kind: "title" };
  if (message.startsWith("visualize:")) return { kind: "visualize" };
  if (message.startsWith("subagents:")) return { kind: "subagents" };
  if (message.startsWith("subagent-fail:")) return { kind: "subagent-fail" };
  if (message.startsWith("dispatch:")) return { kind: "dispatch" };
  if (message.startsWith("bg:")) return { kind: "bg" };
  if (message.startsWith("fail:")) return { kind: "fail" };
  if (message.startsWith("long:")) return { kind: "long" };
  if (message.startsWith("bulk:")) return { kind: "bulk" };
  if (message.startsWith("mermaid:")) return { kind: "mermaid" };
  if (message.startsWith("thinking:")) return { kind: "thinking" };
  return { kind: "text" };
}

// ── 上下文组成与 @ 文件建议（_zu/context/composition、_zu/files/suggest）────────

/** 细类别 → 粗类别的固定投影（照 context/classify.ts 的 COARSE_OF） */
const COMPOSITION_COARSE_OF = {
  system_prompt: "system_prompt",
  tool_prompt: "system_tools",
  skills: "skills",
  instructions: "other",
  reminders: "other",
  system_tool_schemas: "system_tools",
  extension_tool_schemas: "system_tools",
  mcp_tool_schemas: "mcp_tools",
  compact_summary: "messages",
  messages: "messages",
};

/** 粗类别的展示序（照 classify.ts 的 COARSE_ORDER） */
const COMPOSITION_COARSE_ORDER = ["messages", "system_tools", "mcp_tools", "other", "skills", "system_prompt"];

/**
 * 上下文组成的脚本化夹具：细类别带下钻条目，粗投影按 COARSE_OF 汇总（比例按
 * chars 口径），cache 给一个稳定的命中率。数值确定；measuredAt/revision 是
 * 每次「现在测」的事实，不算内容。
 */
function scriptedComposition(session) {
  const fine = [
    { id: "system_prompt", items: [{ name: "preamble", tokens: 1200 }, { name: "rules", tokens: 700 }, { name: "docs", tokens: 500 }] },
    { id: "tool_prompt", items: [{ name: "tools", tokens: 900 }] },
    { id: "skills", items: [{ name: "scripted-skill", tokens: 400 }, { name: "surge", tokens: 320 }] },
    { id: "instructions", items: [{ name: "AGENTS.md", tokens: 600 }] },
    { id: "reminders", items: [{ name: "auto-compaction", tokens: 180 }] },
    { id: "system_tool_schemas", items: [{ name: "bash", tokens: 620 }, { name: "read", tokens: 540 }, { name: "edit", tokens: 580 }, { name: "write", tokens: 460 }, { name: "grep", tokens: 340 }] },
    { id: "extension_tool_schemas", items: [{ name: "todo_list", tokens: 380 }, { name: "visualize", tokens: 420 }] },
    { id: "mcp_tool_schemas", items: [{ name: "mcp__github__create_issue", tokens: 300 }, { name: "mcp__sqlite__query", tokens: 260 }] },
    { id: "messages", items: [{ name: "user", tokens: 6400 }, { name: "assistant", tokens: 8900 }, { name: "toolResult:bash", tokens: 3200 }, { name: "toolResult:read", tokens: 2400 }] },
  ].map((category) => ({
    ...category,
    tokens: category.items.reduce((sum, item) => sum + item.tokens, 0),
    chars: category.items.reduce((sum, item) => sum + item.tokens, 0) * 4,
  }));
  const coarseMap = new Map();
  for (const category of fine) {
    const coarseId = COMPOSITION_COARSE_OF[category.id];
    const existing = coarseMap.get(coarseId) ?? { tokens: 0, chars: 0 };
    existing.tokens += category.tokens;
    existing.chars += category.chars;
    coarseMap.set(coarseId, existing);
  }
  const coarse = COMPOSITION_COARSE_ORDER.filter((id) => coarseMap.has(id)).map((id) => ({ id, ...coarseMap.get(id) }));
  const estimatedTokens = fine.reduce((sum, category) => sum + category.tokens, 0);
  const contextWindow = session.model.contextWindow ?? 128_000;
  return {
    enabled: true,
    revision: session.compositionRevision,
    phase: "request",
    measuredAt: Date.now(),
    tokenMethod: "estimated",
    model: { providerId: session.model.provider, modelId: session.model.id, contextWindow },
    estimatedTokens,
    providerInputTokens: 52_310,
    providerContextTokens: 54_318,
    freeTokens: Math.max(0, contextWindow - estimatedTokens),
    categories: fine,
    coarse,
    cache: { hitRate: 0.86, read: 41_820, write: 6_790, input: 52_310 },
    contextUsage: { tokens: estimatedTokens, contextWindow, percent: Math.round((estimatedTokens / contextWindow) * 1000) / 10, usageTokens: 52_310 },
  };
}

/**
 * @ 文件建议（_zu/files/suggest）：固定相对路径清单上的大小写不敏感子序列
 * 匹配，排序照 files.ts 的分层（basename 命中 > 目录段命中 > 纯子序列，层内
 * 先短后字典序）。清单枚举序即 GALLERY_SUGGEST_PATHS（已是字典序）。
 */
function scriptedFileSuggest(query, limit) {
  const cap = typeof limit === "number" && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 50;
  const needle = String(query).toLowerCase();
  // 空查询 = 枚举序（照 files.ts：不排序不匹配），cap 收口
  if (!needle) return { paths: GALLERY_SUGGEST_PATHS.slice(0, cap), truncated: false };
  const matched = GALLERY_SUGGEST_PATHS.filter((path) => {
    let index = 0;
    for (const ch of needle) {
      index = path.toLowerCase().indexOf(ch, index);
      if (index === -1) return false;
      index += 1;
    }
    return true;
  });
  const basename = (path) => {
    const slash = path.lastIndexOf("/");
    return slash === -1 ? path : path.slice(slash + 1);
  };
  const rank = (path) => {
    const lower = path.toLowerCase();
    const base = basename(lower);
    if (base.startsWith(needle)) return 0;
    if (base.includes(needle)) return 1;
    if (lower.slice(0, lower.length - base.length).includes(needle)) return 2;
    return 3;
  };
  const paths = [...matched]
    .sort((a, b) => rank(a) - rank(b) || a.length - b.length || (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, cap);
  return { paths, truncated: false };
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
  "compact",
  "prompt",
  "steer",
  "follow_up",
  "abort",
  "clear_queue",
  "_zu/ask/pending",
  "_zu/ask/answer",
  "_zu/interrupt",
  "_zu/queue/rebuild",
  "_zu/providers/list",
  "_zu/todos/list",
  "_zu/todos/write",
  "_zu/subagents/list",
  "_zu/subagents/dispatch",
  "_zu/subagents/abort",
  "_zu/tasks/list",
  "_zu/tasks/read",
  "_zu/tasks/stop",
  "_zu/context/composition",
  "_zu/files/suggest",
  "_zu/loadout/get",
  "_zu/loadout/set",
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
            // 会话工作目录：真实 harness 的 get_state 补了 cwd（contracts ZuSessionState），
            // 页面从快照读 cwd；夹具同形
            cwd: session.cwd,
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
        session.outPayload(successResponse(commandId, type, { models: session.models }));
        return;
      }
      case "_zu/providers/list": {
        session.outPayload(successResponse(commandId, type, { providers: session.providers }));
        return;
      }
      case "set_model": {
        const model = session.models.find((m) => m.provider === command.provider && m.id === command.modelId);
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
        // 用户敲了自己的下一句：每个停车提问以 supersede 哨兵结算（对照真实
        // runtime——每条受理的 prompt 都先 supersedeAll，这条消息接管本轮）。
        // 停车提问不理会 abort 旗标，不先结算它，排队的新消息就要等到有人作答
        session.supersedeAsks();
        if (session.streaming) {
          // 流式期间受理：入队（streamingBehavior 决定队列），应答 queued。
          // 上一轮因上面的结算落定后，排队的新消息才开跑
          session.enqueue(command.streamingBehavior === "steer" ? "steer" : "followUp", command.message);
          session.outPayload(successResponse(commandId, type, { disposition: "queued" }));
          return;
        }
        // 标题窗口在受理前开（对照真实 runtime：onPrompt 先于 session.prompt）
        if (scriptFor(command.message).kind === "title") session.noteFirstPrompt(command.message);
        // 首条 prompt 受理即 loadout 定稿（issue_21）：成败都翻旗，此后 set 拒绝
        session.finalizeLoadout();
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
      case "compact": {
        // 压缩：摘要条目落账（entry_appended 是页面的唯一清信号，与真实
        // session.compact 同序——compaction_start → 条目 → compaction_end），
        // 应答带 CompactionResult 形状（summary/firstKeptEntryId/tokensBefore）。
        // 空会话按 SDK 的拒绝回失败；可重复压缩（再折一刀，保留尾段）。
        const keptCount = 4;
        const messages = session.entries.filter((entry) => entry.type === "message");
        if (messages.length === 0) {
          session.outPayload(errorResponse(commandId, type, "nothing to compact: session has no messages"));
          return;
        }
        session.outEvent({ type: "compaction_start", reason: "manual" });
        const keepFrom = Math.max(0, session.entries.length - keptCount);
        const firstKeptEntryId = session.entries[keepFrom].id;
        const tokensBefore = Math.ceil(utf8ByteLength(JSON.stringify(session.entries)) / 4);
        const keptBytes = utf8ByteLength(JSON.stringify(session.entries.slice(keepFrom)));
        const summary =
          `已把前 ${keepFrom} 条折叠成摘要，保留最近 ${session.entries.length - keepFrom} 条原文。` +
          (typeof command.customInstructions === "string" && command.customInstructions.trim()
            ? `（自定义指令：${command.customInstructions.trim()}）`
            : "");
        const entry = session.appendEntry({ type: "compaction", summary, firstKeptEntryId, tokensBefore });
        session.outEvent({ type: "entry_appended", entry });
        const result = { summary, firstKeptEntryId, tokensBefore, estimatedTokensAfter: Math.ceil(keptBytes / 4) };
        session.outEvent({ type: "compaction_end", reason: "manual", result, aborted: false, willRetry: false });
        session.outPayload(successResponse(commandId, type, result));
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
        // 立即应答；在跑的剧本在下个步骤间隙观察到旗标后以 aborted 收尾。
        // 停车的提问不在这里结算——照真后端（runtime.ts 的 abort 只调
        // session.abort()，不碰信箱；ask 的 execute 故意忽略 abort）：被中断的
        // 一轮让提问保持待答，之后的答案仍经 live 投递落地。要让它退休走
        // `_zu/interrupt`（supersede）或关会话（dispose）
        session.abortRequested = true;
        // 挂起的界面请求若正等着，按取消结算（真后端的界面请求绑 abort signal）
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
        // 原子接管：结算停车提问 → abort 在跑的剧本 → 等落定 → 起新 run。与真实
        // runtime 的 runInterrupt 同序（supersedeAll → abort → park → prompt）。
        // 第一步不能省：ask 的正文不理会 abort 旗标（见 askBody），不先结算它，
        // 下面「等落定」只能等到超时。
        const message = typeof command.message === "string" ? command.message : "";
        if (!message.trim()) {
          session.outPayload(errorResponse(commandId, type, "message is required"));
          return;
        }
        session.supersedeAsks();
        session.abortRequested = true;
        for (const resolve of session.uiResolvers.values()) resolve({ type: "extension_ui_response", cancelled: true });
        const deadline = Date.now() + interruptIdleTimeoutMs();
        while (session.streaming && Date.now() < deadline) await sleep(10);
        if (session.streaming || session.closed) {
          // 上一轮迟迟不落定：不回 started——runScript 见 streaming 会直接返回，
          // 那个 started 什么都不启动，页面却以为新的一轮起来了。照真后端
          // 「interrupt 未被受理」的失败应答
          session.outPayload(errorResponse(commandId, type, "interrupt 未被受理"));
          return;
        }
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
        // 面板的唯一写通道：成功回写后的计划，失败的 error 是 core 的原因码。
        // runId 定向（照 runtime.ts 同名 case）：非空 runId = 写一个在飞运行
        // 自己的计划（活检/世代比对/只收 add 归 subagentPlanAppend）；缺省走
        // captain 的计划，与旧行为一致。
        const runId = typeof command.runId === "string" ? command.runId : "";
        if (runId) {
          const execution = typeof command.execution === "string" && command.execution ? command.execution : undefined;
          const appended = session.subagentPlanAppend(runId, command.op, execution);
          if (!appended.ok) {
            session.outPayload(errorResponse(commandId, type, appended.error));
            return;
          }
          session.outPayload(successResponse(commandId, type, { plan: appended.plan }));
          return;
        }
        const written = session.todosWrite(command.op);
        if (!written.ok) {
          session.outPayload(errorResponse(commandId, type, written.reason));
          return;
        }
        session.outPayload(successResponse(commandId, type, { plan: written.plan }));
        return;
      }
      case "_zu/tasks/list": {
        session.outPayload(successResponse(commandId, type, { tasks: session.bgList() }));
        return;
      }
      case "_zu/tasks/read": {
        // 页面预览的拉取道：原始字节、base64（照 runtime.ts 的同名 case）
        const taskId = typeof command.taskId === "string" ? command.taskId : "";
        const offset = typeof command.offset === "number" && Number.isInteger(command.offset) && command.offset >= 0 ? command.offset : Number.NaN;
        if (!taskId || !Number.isInteger(offset)) {
          session.outPayload(errorResponse(commandId, type, "taskId and a non-negative integer offset are required"));
          return;
        }
        const maxBytes = typeof command.maxBytes === "number" && Number.isFinite(command.maxBytes) ? command.maxBytes : undefined;
        const chunk = session.bgReadChunk(taskId, offset, maxBytes);
        if (!chunk) {
          session.outPayload(errorResponse(commandId, type, `unknown task: ${taskId}`));
          return;
        }
        session.outPayload(successResponse(commandId, type, chunk));
        return;
      }
      case "_zu/tasks/stop": {
        const taskId = typeof command.taskId === "string" ? command.taskId : "";
        if (!taskId) {
          session.outPayload(errorResponse(commandId, type, "taskId is required"));
          return;
        }
        const task = session.bgStop(taskId);
        if (!task) {
          session.outPayload(errorResponse(commandId, type, `unknown task: ${taskId}`));
          return;
        }
        session.outPayload(successResponse(commandId, type, { task }));
        return;
      }
      case "_zu/subagents/list": {
        // 投影面：先结算待落定的中止，再现算能力位（Q45：execution 来自记录，stopControl 不落记录）
        session.outPayload(successResponse(commandId, type, { runs: session.subagentListRuns() }));
        return;
      }
      case "_zu/subagents/dispatch": {
        // 面板的手动派发：与真实 runtime 一样受理 agent+task（wait 页面不用）。
        // model/thinking 是本次派发的覆写（真后端只作用于这一个运行；假后端
        // 没有子会话，覆写无处消费）：校验与 loadout override 同词表同原话，
        // 坏值不受理、不起运行；模型还得在本会话的模型目录里（照 set_model）。
        const agent = typeof command.agent === "string" ? command.agent : "";
        const task = typeof command.task === "string" ? command.task : "";
        if (!agent || !task) {
          session.outPayload(errorResponse(commandId, type, "agent and task are required"));
          return;
        }
        const overrideError = scriptedOverrideFieldError(command.model, command.thinking);
        if (overrideError) {
          session.outPayload(errorResponse(commandId, type, overrideError));
          return;
        }
        if (command.model !== undefined && !session.models.some((m) => `${m.provider}/${m.id}` === command.model)) {
          session.outPayload(errorResponse(commandId, type, `override 模型 "${String(command.model)}" 不在模型目录里`));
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
      case "_zu/context/composition": {
        // existing-only 的 enabled:false 分支在本后端不存在（会话必在内存）；
        // 修订号每次单调递增，消费方按它丢旧
        session.compositionRevision += 1;
        session.outPayload(successResponse(commandId, type, scriptedComposition(session)));
        return;
      }
      case "_zu/files/suggest": {
        // composer @ 文件补全：cwd 不入参（路由自带），查询与上限形状不对按缺省走
        const query = typeof command.query === "string" ? command.query : "";
        const limit = typeof command.limit === "number" && Number.isFinite(command.limit) && command.limit > 0 ? Math.floor(command.limit) : undefined;
        session.outPayload(successResponse(commandId, type, scriptedFileSuggest(query, limit)));
        return;
      }
      case "_zu/loadout/get": {
        session.outPayload(successResponse(commandId, type, session.loadoutProjection()));
        return;
      }
      case "_zu/loadout/set": {
        // 已定稿整条拒绝（文案照 runtime.ts 的同名 case）；其余按六面折叠应用，
        // 成功回更新后的投影（页面的编辑权威就是这条应答）
        if (!session.loadoutEditable) {
          session.outPayload(errorResponse(commandId, type, "loadout 已定稿（首条消息已发送）：初始化只读，再改请新开会话"));
          return;
        }
        const applied = session.loadoutApply(command);
        if (!applied.ok) {
          session.outPayload(errorResponse(commandId, type, applied.error));
          return;
        }
        session.outPayload(successResponse(commandId, type, session.loadoutProjection()));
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

// ── 只读镜像通道（<captainId>/<runId> 地址）────────────────────────
// 形状逐条照 `pi-harness/src/subagent-mirror.ts` 的真实应答（真后端与假后端同构
// 是本仓库自检面的纪律）：地址判别、写面拒绝文案、open/close/channel.state
// 三行与 get_state/get_entries 的载荷字段。两处刻意的简化（都是假后端本来就有的
// 口径，见文件头「与真实 runtime 的已知差异」）：
//   - 数据源只有一源：真后端三源裁决（live 子会话 / 落定读转录文件 / 不可证显式
//     失败），这里只从 captain 会话的内存名册（subagentRuns）读——没有 captain 或
//     名册没这条 run 就是显式失败，绝不创建、绝不拿空快照冒充成功；
//   - 没有子会话对象，所以镜像**不发 Pi 事件行**（在途缓存恒空、幂等 open 无
//     东西可重放），页面转录靠 get_entries 快照；活态仍从名册记录现算。

/** 写面拒绝的统一文案：逐字照 subagent-mirror.ts 的 SUBAGENT_MIRROR_READ_ONLY_ERROR */
export const SUBAGENT_MIRROR_READ_ONLY_ERROR = "read-only subagent session";

/** 镜像地址的拼法（测试与自检用）：<captainId>/<runId> */
export function mirrorAddress(captainId, runId) {
  return `${captainId}/${runId}`;
}

/**
 * 解析镜像地址 `<captainId>/<runId>`（逐条照 parseSubagentMirrorAddress）：不是这个
 * 形状返回 undefined。段内不许再出现 ':' 或 '/'，也不许含空格（信封按第一个空格
 * 切地址），也不认 '.'/'..'（地址闸与物理路径闸是两道独立的闸）。
 */
export function parseSubsessionAddress(address) {
  if (typeof address !== "string") return undefined;
  const slash = address.indexOf("/");
  if (slash <= 0 || slash === address.length - 1) return undefined;
  const captainId = address.slice(0, slash);
  const runId = address.slice(slash + 1);
  for (const part of [captainId, runId]) {
    if (part.includes(":") || part.includes("/") || part.includes(" ")) return undefined;
    if (part === "." || part === "..") return undefined;
  }
  return { captainId, runId };
}

/** 镜像地址的判别：含 '/' 即按镜像地址解析（真实 mux 的判别同形：普通会话 id 是 uuid，不含 '/'） */
function isMirrorAddress(address) {
  return typeof address === "string" && address.includes("/");
}

/**
 * 活态快照等值比较（对照 mux 的 sameLiveState）：等值不重发。lastErrorMessage 不在
 * 比较面（随 lastTurnFailed 一起变）
 */
function sameLiveState(a, b) {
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

/** 展示态折叠（照 contracts 的 foldSessionState：error > waiting > running > ready） */
function foldSessionState(state) {
  if (state.lastTurnFailed) return "error";
  if (state.pendingUICount > 0 || state.pendingAskCount > 0) return "waiting";
  if (state.running) return "running";
  return "ready";
}

/**
 * 活态心跳间隔：真 mux 每 1s tickActivity 一次，这里跟 STEER_SCRIPT_DELAY_MS 缩放
 * （只改节奏，不改语义）
 */
function activityHeartbeatMs() {
  return Math.max(scriptDelayMs() * 10, 50);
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
    // 出站地址：v3 起就是镜像地址本身（没有 /sessions/ 前缀）
    this.address = id;
    this.emitLine = emitLine;
    /** 附着时刻：记录给不出时刻时的稳定兑底（拿 now 兑会让 activity 每秒漂） */
    this.attachedAt = Date.now();
    this.disposed = false;
    this.lastActivity = null;
    // **附着时刻就裁决**：解析不出既有的子会话直接抛，open 据此回 ok:false 带原因
    this.faceOrThrow();
    // 活态心跳（对照 mux 的 tickActivity → liveState）：镜像不自己拉定时器也能
    // 被宿主的 close 结算，这里需要它把名册的在飞→落定沿推给页面
    this.timer = setInterval(() => this.pushActivity(), activityHeartbeatMs());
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

  /**
   * 快照变化才发（等值不重发）：channel.state 走 /host、按镜像自己的地址投，
   * summary 照 SubagentMirror.status() 的人话（在飞才有）
   */
  pushActivity(state = this.liveState()) {
    if (this.disposed) return;
    if (this.lastActivity && sameLiveState(this.lastActivity, state)) return;
    this.lastActivity = state;
    const { queued } = this.activity();
    const summary = state.running ? (queued ? "子代理排队中" : "子代理运行中") : undefined;
    this.emitLine(HOST_ROUTE, JSON.stringify({
      op: "channel.state",
      address: this.id,
      state: foldSessionState(state),
      ...(summary !== undefined ? { summary } : {}),
      lastActiveAt: state.lastActiveAt,
      data: { live: state },
    }));
  }

  /** 释放 = 摸心跳 + 推一份收口活态（物理活动全灭，失败与最后活动保留） */
  dispose() {
    if (this.disposed) return;
    clearInterval(this.timer);
    const base = this.lastActivity ?? this.liveState();
    // 收口快照先发（pushActivity 在 disposed 后早退），再置 disposed——与真 mux 的
    // disposeRuntime 同序：收口 channel.state 先于 close 应答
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
    this.disposed = true;
  }

  /** 镜像的 get_state 事实（真后端的 file 面同形；假后端不落盘故无 sessionFile）。readOnly 恒为 true
   * 且由镜像一处盖戳（不靠数据源，照 subagent-mirror.ts）：页面据此走只读形态 */
  facts() {
    const run = this.faceOrThrow();
    return { sessionId: this.runId, messageCount: mirrorEntries(run).length, readOnly: true };
  }

  reply(commandId, command, data, success = true) {
    const line = success
      ? JSON.stringify(successResponse(commandId, command, data))
      : JSON.stringify(errorResponse(commandId, command, String(data)));
    this.emitLine(this.address, line);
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

// ── 控制路由 /process：只剩 hello ───────────────────────────────────

/** 控制行：hello 应答；不是合法 JSON 回 op "unknown"，其余控制负载按未知 op 拒（status 已随 v3 删除） */
function handleProcess(emitLine, letter) {
  let request;
  try {
    request = JSON.parse(letter);
  } catch {
    // 与 mux 同形：控制行不是合法 JSON 时回 op "unknown"
    emitLine(PROCESS_ROUTE, JSON.stringify({ op: "unknown", ok: false, error: "invalid control json" }));
    return;
  }
  if (request?.op === "hello") {
    emitLine(PROCESS_ROUTE, JSON.stringify({ op: "hello", ok: true, piVersion: "scripted", protocolVersion: PROTOCOL_VERSION }));
    return;
  }
  log(`未知控制操作：${letter.slice(0, 200)}`);
  emitLine(PROCESS_ROUTE, JSON.stringify({ op: request?.op ?? "unknown", ok: false, error: "unknown op" }));
}

// ── 宿主路由 /host：channel.open / channel.close ─────────────────────
// 应答词汇与 sidecar-sdk 的编排同形（真后端经 SDK 得到同一组形状）：回调 resolve →
// {op, address, ok:true}，抛错 → ok:false + 错误原话；不是合法 JSON / 未知 op 回
// "unknown host op"，地址不是字符串回 "address must be a string"。装载各阶段与运行态
// 都以 channel.state 通知先行（同一 stdout 顺序：宿主收到 ok:true 时已经看到它们）

function handleHost(emitLine, letter, sessions, mirrors, openCounts) {
  let request;
  let op;
  try {
    request = JSON.parse(letter);
    op = typeof request?.op === "string" ? request.op : null;
  } catch {
    request = {};
    op = null;
  }
  if (op !== "channel.open" && op !== "channel.close") {
    emitLine(HOST_ROUTE, JSON.stringify({ op, ok: false, error: "unknown host op" }));
    return;
  }
  const address = request.address;
  if (typeof address !== "string") {
    emitLine(HOST_ROUTE, JSON.stringify({ op, address, ok: false, error: "address must be a string" }));
    return;
  }
  const params = request.params && typeof request.params === "object" ? request.params : {};
  if (op === "channel.open") {
    openChannel(emitLine, address, params, sessions, mirrors, openCounts);
  } else {
    closeChannel(emitLine, address, params, sessions, mirrors);
  }
}

/**
 * channel.open：镜像地址（含 '/'）走只读镜像通道，其余走会话工厂。params 归应用
 * 解释——这里认 cwd 与 loadoutFinal；cwd 缺省回进程工作目录（真 mux 回 chatCwd()，
 * 夹具没有状态根的概念）。每次成功的 open 按地址计数并记 stderr 一行
 * （[mux] open <地址> #<n>，与 [mux] close 同家族）：新建与幂等重开都计——
 * 宿主自检据此断言「页面切回重载后频道又收了一次 open」，不用去猜重放的行
 */
function openChannel(emitLine, address, params, sessions, mirrors, openCounts) {
  const cwd = typeof params.cwd === "string" && params.cwd.length > 0 ? params.cwd : defaultCwd();
  // 成功的 open：按地址计数（新建与幂等重开都计）并记 stderr，再应答 ok
  const openOk = () => {
    const count = (openCounts.get(address) ?? 0) + 1;
    openCounts.set(address, count);
    log(`[mux] open ${address} #${count}`);
    emitLine(HOST_ROUTE, JSON.stringify({ op: "channel.open", address, ok: true }));
  };
  // 镜像地址：真实 mux 的判别是「地址含 '/'」（uuid 会话 id 不含），那条硬闸保证这种
  // 地址绝不递到普通附着路。镜像**不发 loading**：attachMirror 不经 onProgress（协议 §4.2）
  if (isMirrorAddress(address)) {
    const parsed = parseSubsessionAddress(address);
    if (!parsed) {
      // 含 '/' 但形状不对：逐字照 SubagentMirror 构造器的抛错
      log(`[mux] open ${address} 失败：非法镜像地址`);
      emitLine(HOST_ROUTE, JSON.stringify({ op: "channel.open", address, ok: false, error: `invalid subagent mirror address: ${address}` }));
      return;
    }
    const attached = mirrors.get(address);
    if (attached && !attached.disposed) {
      // 幂等：已附着的镜像不重建（没事件流可重放，直接应答）
      openOk();
      return;
    }
    try {
      mirrors.set(address, new ScriptedMirror(address, parsed.captainId, parsed.runId, sessions, emitLine));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`[mux] open ${address} 失败：${message}`);
      emitLine(HOST_ROUTE, JSON.stringify({ op: "channel.open", address, ok: false, error: message }));
      return;
    }
    openOk();
    return;
  }
  const existing = sessions.get(address);
  if (existing && !existing.closed) {
    // 幂等：先按序重放在途一轮的事件行（页面重载后重建流式中的消息，
    // 与 get_entries 快照按 id 去重），再重发未决的界面请求，最后应答
    // open——宿主以这条应答为「会话就绪」，重放必须赶在它前面
    for (const line of existing.turnReplayLines()) {
      emitLine(existing.address, line);
    }
    for (const pending of existing.pendingUI.values()) {
      emitLine(existing.address, JSON.stringify(pending));
    }
    openOk();
    return;
  }
  sessions.set(address, new ScriptedSession(address, cwd, emitLine));
  // loadoutFinal：样板页的富转录会话是既成事实的对话（首条消息早已受理），
  // 装载按定稿给——否则那条会话永远停在「首条消息前可编辑」。缺省不带这个
  // 开关时语义照旧：首条 prompt 受理才定稿
  if (params.loadoutFinal === true) sessions.get(address).finalizeLoadout();
  // 附着进度（协议 §4.2）：与真实 harness 同语义——每个会话独立装载，新建
  // 与重开一律 models + resources 两阶段先于 open 应答；载荷确定性（耗时用
  // 固定值，与自检桩一致），SC 组可断言加载屏播报与横幅的内容。样板会话
  // （gallery）按目录给三新面（tools/mcps/subagents）与多条诊断，非样板
  // 会话的载荷逐字节保持原样（C++ 自检断言它）
  const gallery = isGallerySession(address);
  emitLine(HOST_ROUTE, JSON.stringify({
    op: "channel.state",
    address,
    state: "loading",
    data: {
      boot: {
        phase: "models",
        elapsedMs: 1,
        providers: gallery ? GALLERY_PROVIDERS.map((provider) => provider.id) : ["scripted"],
        models: gallery ? GALLERY_MODELS.length : 3,
      },
    },
  }));
  const resourcesBoot = {
    phase: "resources",
    elapsedMs: 2,
    contextFiles: gallery ? [`${cwd}/AGENTS.md`, `${cwd}/pi-app/AGENTS.md`] : [`${cwd}/AGENTS.md`],
    // 技能名单：alpha/beta 是既有断言面；bulk-fill-* 是撑高横幅的填充
    // （SC19 高横幅死带回归的确定性前提：header inset 必须超过虚拟化
    // overscan 8 行的覆盖，死带才会露出），自检组不关心具体名单
    skills: ["alpha", "beta", ...Array.from({ length: 120 }, (_, i) => `bulk-fill-skill-${i}`)],
    // 一条带出处的技能警告：横幅的警告段要能答「是哪个技能」（User）
    skillWarnings: gallery
      ? [
          {
            path: `${cwd}/.agents/skills/surge/SKILL.md`,
            message: "name contains invalid characters (must be lowercase a-z, 0-9, hyphens only)",
          },
          {
            path: `${cwd}/.agents/skills/commit-lint/SKILL.md`,
            message: "frontmatter missing field: description",
          },
        ]
      : [
          {
            path: `${cwd}/.agents/skills/surge/SKILL.md`,
            message: "name contains invalid characters (must be lowercase a-z, 0-9, hyphens only)",
          },
        ],
    extensions: ["scripted-echo"],
    // 扩展诊断：样板页给两条（横幅与装载清单的红字），非样板保持空
    extensionErrors: gallery
      ? ["extension /tmp/scripted-extensions/export-session.ts failed to load: SyntaxError: unexpected token"]
      : [],
    trusted: true,
    // 装载六面的三新面（contracts ResourcesBootData，issue_21；旧宿主缺省）
    ...(gallery
      ? {
          tools: ["read", "edit", "write", "bash", "grep", "find", "ls", "todo_add", "todo_update", "todo_list", "ask_user_question", "visualize"],
          mcps: ["github", "sqlite"],
          subagents: ["scout", "worker", "planner"],
        }
      : {}),
  };
  // 装载载荷留在会话上：之后的活态报告随行带上（跨休眠保留，与 pushActivity 注释同款）
  sessions.get(address).lastBoot = resourcesBoot;
  emitLine(HOST_ROUTE, JSON.stringify({
    op: "channel.state",
    address,
    state: "loading",
    data: { boot: resourcesBoot },
  }));
  openOk();
}

/**
 * channel.close：params.graceMs 只记日志（夹具没有「优雅等待落定」的时序，一律立即
 * 释放；真 mux 的 busy + graceMs 路径由自检桩的 busy- 前缀驱动）
 */
function closeChannel(emitLine, address, params, sessions, mirrors) {
  log(`[mux] close ${address}，graceMs: ${params.graceMs ?? 0}`);
  // 镜像的 close：只摸自己那份订阅，**绝不级联 captain、也不打断那条 run**
  // （Q46「不级联」）。真 mux 的 atIdleBoundary 对镜像恒真（sleepable 且无
  // pendingUI），故不看 graceMs 都是立即释放；收口 channel.state 先于 close 应答
  //（与真 mux 的 disposeRuntime 同序）
  const mirror = mirrors.get(address);
  if (mirror) {
    mirrors.delete(address);
    mirror.dispose();
    emitLine(HOST_ROUTE, JSON.stringify({ op: "channel.close", address, ok: true }));
    return;
  }
  // 会话的 close：释放（收口 channel.state 先行）再应答——与真 mux 的 disposeRuntime 同序
  const existing = sessions.get(address);
  if (existing) {
    existing.dispose();
    sessions.delete(address);
  }
  emitLine(HOST_ROUTE, JSON.stringify({ op: "channel.close", address, ok: true }));
}

// ── 入口 ───────────────────────────────────────────────────────────

export function createHarness(emitLine) {
  const sessions = new Map();
  /** 只读镜像表项（keyed by 镜像地址）：与 captain 的会话表项互不影响 */
  const mirrors = new Map();
  /** 每个地址成功 open 的累计次数（新建与幂等重开都计；日志 [mux] open 的数据源） */
  const openCounts = new Map();

  /** 处理一行入站帧（已按第一个空格切好地址与信纸） */
  const handleFrame = (address, letter) => {
    if (address === PROCESS_ROUTE) {
      handleProcess(emitLine, letter);
      return;
    }
    if (address === HOST_ROUTE) {
      handleHost(emitLine, letter, sessions, mirrors, openCounts);
      return;
    }
    // 频道数据面：地址就是会话 id（与 contracts/src/frame.ts 的 parseFrame 一致：
    // 无空格整帧地址为 ""，落默认会话——Pi 自带 RpcClient 兼容）
    const id = address.length > 0 ? address : DEFAULT_SESSION_ID;
    // 镜像地址的信纸只走镜像自己：不进 captain 的路由、不碰 captain 的会话面
    const mirror = mirrors.get(id);
    if (mirror) {
      mirror.handleLetter(letter);
      return;
    }
    const existing = sessions.get(id);
    if (existing && !existing.closed) {
      dispatchLetter(existing, letter);
      return;
    }
    if (id === DEFAULT_SESSION_ID) {
      // 默认会话的 cwd 已知（进程工作目录），允许自动附着
      const created = new ScriptedSession(id, defaultCwd(), emitLine);
      sessions.set(id, created);
      dispatchLetter(created, letter);
      return;
    }
    // 从未 open 过：不自动新建（复用器不知道它的 cwd），回 Pi 形状的失败应答
    const { id: letterId, type } = letterIdentity(letter);
    emitLine(id, JSON.stringify(errorResponse(letterId, type, "session not opened")));
  };

  return {
    handleFrame,
    /** 会话表（测试与自检用） */
    sessions,
    /** 镜像表（测试与自检用） */
    mirrors,
    /** 每个地址成功 open 的累计次数（测试与自检用；进程内样板页读它，子进程跑法看 stderr 的 [mux] open） */
    openCounts,
    /** stdin 结束：释放全部会话与镜像（幂等，timers 随 dispose 摘除——不漏定时器否则进程不退） */
    disposeAll() {
      for (const mirror of mirrors.values()) mirror.dispose();
      mirrors.clear();
      for (const session of sessions.values()) session.dispose();
      sessions.clear();
    },
  };
}

/** 按第一个空格切一行（与 contracts/src/frame.ts 的 parseFrame 一致）：无空格整帧地址为 ""（公共频道） */
function splitFrame(line) {
  const spaceIndex = line.indexOf(" ");
  if (spaceIndex === -1) return { address: "", letter: line };
  return { address: line.slice(0, spaceIndex), letter: line.slice(spaceIndex + 1) };
}

function main() {
  if (historyEnabled()) log("STEER_SCRIPT_HISTORY=1：新会话预置两条历史条目");
  // emitLine 收到的是信纸的原始 JSON 行（重放要按字节原样重发，不再序列化）
  const harness = createHarness((address, line) => {
    process.stdout.write(`${address} ${line}\n`);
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
      const { address, letter } = splitFrame(line);
      harness.handleFrame(address, letter);
    }
  });
  process.stdin.on("end", () => {
    harness.disposeAll();
    log("stdin 结束，退出");
    process.exit(0);
  });
  log(`就绪，pid: ${process.pid}，delay: ${scriptDelayMs()}ms`);
}

// 直接运行才进主流程；被 import 时只导出常量与纯函数（浏览器里没有 process，
// 永不进主流程——样板页在进程内直接用 createHarness）。node:url 是 node 专属，
// 按需动态取：静态 import 会让这份文件在浏览器里连求值都过不去
if (typeof process !== "undefined" && process.argv[1] !== undefined) {
  const { pathToFileURL } = await import("node:url");
  if (import.meta.url === pathToFileURL(process.argv[1]).href) main();
}
