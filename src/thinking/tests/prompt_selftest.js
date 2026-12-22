// prompt 装配 / 工具装载 delta 纯函数自测（M14-b 起；系统提示专业化改造 commit 3/3 扩面）。
// 经 `harness run tests/prompt_selftest.js` 执行（ctest prompt）；结果以 {"kind":"selftest","suite":"prompt",...} raw JSON 写 stdout。
// 覆盖：九段 systemSections 齐全与顺序 / 字节确定性 / addendum 旋钮 / <harness> 通道声明 /
// environment 有无 project 信息 / tools 摘要（curated + 首句回落）/ project_context 段 /
// 32KiB 截断护栏（含代理对安全）/ 压缩重注入公告 / AGENTS*.md 夹具发现（根 + 多目录、
// 路径排序、截断联动、缺目录跳过、无文件省略）/ 运行时上下文尾部消息 /
// ToolStateTracker 增量 / provider toolDeltas / system-prompt/assemble waterfall。
import { exit, print } from "engine:runtime";
import { mkdir, remove, write_file } from "engine:fs";
import {
  HARNESS_SECTION_TEXT,
  HARNESS_TAG,
  PREAMBLE_TEXT,
  PROJECT_INSTRUCTIONS_CUSTOM_TYPE,
  PROJECT_INSTRUCTIONS_MAX_BYTES,
  PROJECT_INSTRUCTIONS_PREAMBLE_LINE,
  PROJECT_INSTRUCTIONS_TRUNCATED_NOTE,
  RUNTIME_CONTEXT_TAG,
  assembleSystemPrompt,
  buildRuntimeContextMessage,
  buildSystemPrompt,
  projectInstructionsAnnouncement,
  systemSections,
  toolsSection,
  truncateToUtf8Bytes,
} from "../business/prompt.js";
import {
  discoverProjectInstructions,
  isProjectInstructionsName,
  parsePathList,
} from "../business/project_context.js";
import { HARNESS_REMINDER_TAG } from "../business/reminders.js";
import { ToolStateTracker, buildToolDeltaMessage, toolDeltaBlocks } from "../business/toolstate.js";
import { buildAnthropicBody } from "../business/providers/anthropic.js";
import { hooks } from "../business/hooks.js";
import { HOOK_SYSTEM_PROMPT_ASSEMBLE } from "../business/agent_hooks.js";

const failures = [];
const checks = {};
function check(name, cond) {
  checks[name] = cond === true;
  if (!checks[name]) failures.push(name);
}

// ---- 1. buildSystemPrompt：给定顺序 / 确定性 / 空 section 跳过 ----

const sections = [
  { name: "a", text: "ALPHA" },
  { name: "b", text: "BETA" },
];
check("system_order_given", buildSystemPrompt(sections) === "ALPHA\n\nBETA");
check("system_order_reversed", buildSystemPrompt([...sections].reverse()) === "BETA\n\nALPHA");
check("system_deterministic", buildSystemPrompt(sections) === buildSystemPrompt(sections));
check(
  "system_empty_section_skipped",
  buildSystemPrompt([{ name: "a", text: "" }, { name: "b", text: "B" }]) === "B",
);
check("system_all_empty", buildSystemPrompt([{ name: "a", text: "" }]) === "");
check("system_none", buildSystemPrompt([]) === "");

// ---- 1. 九段 systemSections：齐全与顺序 / 字节确定性 / 旋钮段省略 ----

const fullOpts = {
  tools: [
    { name: "Read", description: "Read a file. Extra detail ignored." },
    { name: "probe_tool", description: "Does probe things. More words." },
  ],
  environment: {
    cwd: "/tmp/proj",
    platform: "macos-arm64",
    shell: "/bin/zsh",
    projectRoot: "/tmp/proj",
    projectDirs: ["/tmp/subA", "/tmp/subB"],
  },
  projectInstructions: [
    { path: "/tmp/proj/AGENTS.md", content: "ROOT-INSTRUCTIONS", truncated: false },
  ],
  append: "  CUSTOM-APPEND  ",
};
const full = systemSections(fullOpts);
const fullNames = full.map((s) => s.name);
check(
  "sections_full_order",
  JSON.stringify(fullNames) ===
    JSON.stringify([
      "preamble",
      "tools",
      "harness",
      "environment",
      "project_context",
      "discipline",
      "finishing",
      "context-management",
      "addendum",
    ]),
);
check("sections_preamble_identity", full[0].text === PREAMBLE_TEXT);

// <harness> 通道声明（commit 2 通道在 system 里声明；常量与 reminders 单一出处互认）。
check("harness_tag_shared_constant", HARNESS_TAG === "harness" && HARNESS_REMINDER_TAG === HARNESS_TAG);
check(
  "harness_channel_declared",
  HARNESS_SECTION_TEXT.includes("<" + HARNESS_TAG + ' type="') &&
    HARNESS_SECTION_TEXT.includes("</" + HARNESS_TAG + "> blocks in messages are injected by the harness") &&
    HARNESS_SECTION_TEXT.includes("Budget notices") &&
    HARNESS_SECTION_TEXT.includes("doom notices"),
);
check(
  "harness_static_content",
  HARNESS_SECTION_TEXT.startsWith("# Harness\n") &&
    HARNESS_SECTION_TEXT.includes("GitHub-flavored markdown") &&
    HARNESS_SECTION_TEXT.includes("file_path:line_number") &&
    HARNESS_SECTION_TEXT.includes("denied tool call"),
);

// tools 段：curated 摘要优先，未收录工具回落 description 首句；固定尾行。
const toolsSec = toolsSection(fullOpts.tools);
check(
  "tools_curated_summary",
  toolsSec.name === "tools" && toolsSec.text.includes("- Read: Read a file (numbered lines"),
);
check(
  "tools_first_sentence_fallback",
  toolsSec.text.includes("- probe_tool: Does probe things."),
);
check(
  "tools_availability_tail",
  toolsSec.text.endsWith("\n\nAdditional tools may be available."),
);

// environment 段：行序 cwd → project root → project directories → platform → shell；
// 缺省行整行省略；全空 → 段省略。
const envSec = full.find((s) => s.name === "environment");
check(
  "environment_full_lines",
  envSec.text ===
    "# Environment\n\n" +
      "- cwd: /tmp/proj\n" +
      "- project root: /tmp/proj\n" +
      "- project directories:\n" +
      "  - /tmp/subA\n" +
      "  - /tmp/subB\n" +
      "- platform: macos-arm64\n" +
      "- shell: /bin/zsh",
);
const envNoProject = systemSections({ environment: { cwd: "/w", platform: "linux-x86_64" } });
const envNoProjectSec = envNoProject.find((s) => s.name === "environment");
check(
  "environment_without_project",
  envNoProjectSec !== undefined &&
    envNoProjectSec.text === "# Environment\n\n- cwd: /w\n- platform: linux-x86_64",
);
check(
  "environment_absent_when_empty",
  systemSections({ environment: {} }).every((s) => s.name !== "environment"),
);

// project_context 段：OVERRIDE 前置声明 + path 属性块；无 AGENTS 文件 → 段省略。
const pcSec = full.find((s) => s.name === "project_context");
check(
  "project_context_override_and_block",
  pcSec.text.startsWith(PROJECT_INSTRUCTIONS_PREAMBLE_LINE + "\n\n") &&
    pcSec.text.includes('<project_instructions path="/tmp/proj/AGENTS.md">\nROOT-INSTRUCTIONS\n</project_instructions>'),
);
check(
  "project_context_absent_when_empty",
  systemSections({}).every((s) => s.name !== "project_context"),
);

// addendum：trim 后追加在最后；无 → 段省略。
const addendum = full[full.length - 1];
check(
  "addendum_last_and_trimmed",
  addendum.name === "addendum" && addendum.text === "CUSTOM-APPEND",
);
check("addendum_absent_when_empty", systemSections({}).every((s) => s.name !== "addendum"));

// 最小输入：仅五段静态（preamble/harness/discipline/finishing/context-management）。
const minimal = systemSections();
check(
  "sections_minimal_set",
  JSON.stringify(minimal.map((s) => s.name)) ===
    JSON.stringify(["preamble", "harness", "discipline", "finishing", "context-management"]),
);
check(
  "static_sections_verbatim",
  minimal[2].text.startsWith("# Discipline\n") &&
    minimal[3].text.startsWith("# Finishing\n") &&
    minimal[4].text.startsWith("# Context management\n") &&
    minimal[4].text.includes('type="budget"'),
);

// 字节确定性：同输入两次装配逐字节相等（AGENTS 内容参与字节 → 夹具用固定内容）。
check(
  "sections_byte_deterministic",
  JSON.stringify(buildSystemPrompt(full)) === JSON.stringify(buildSystemPrompt(systemSections(fullOpts))),
);
const fullText = buildSystemPrompt(full);
check(
  "sections_joined_with_blank_lines",
  fullText === full.map((s) => s.text).join("\n\n") && !fullText.includes("\n\n\n"),
);

// ---- 2. buildRuntimeContextMessage：尾部 meta-user 消息（非 system）----

const runtime = buildRuntimeContextMessage({ date: "2026-01-02", cwd: "/tmp/proj" });
check("runtime_role_user", runtime.role === "user");
check("runtime_is_string_content", typeof runtime.content === "string");
check(
  "runtime_carries_date",
  typeof runtime.content === "string" && runtime.content.includes("date: 2026-01-02"),
);
check(
  "runtime_carries_cwd",
  typeof runtime.content === "string" && runtime.content.includes("cwd: /tmp/proj"),
);
check(
  "runtime_uses_tag",
  typeof runtime.content === "string" &&
    runtime.content.includes("<" + RUNTIME_CONTEXT_TAG + ">") &&
    runtime.content.includes("</" + RUNTIME_CONTEXT_TAG + ">"),
);
check(
  "runtime_deterministic",
  JSON.stringify(runtime) === JSON.stringify(buildRuntimeContextMessage({ date: "2026-01-02", cwd: "/tmp/proj" })),
);
check(
  "runtime_partial_opts_cwd_only",
  typeof buildRuntimeContextMessage({ cwd: "/x" }).content === "string" &&
    buildRuntimeContextMessage({ cwd: "/x" }).content.includes("cwd: /x") &&
    !buildRuntimeContextMessage({ cwd: "/x" }).content.includes("date:"),
);

// 尾部消息：runtime 作为 messages 最后一条时，wire 上仍是最后 user 消息内容；system 不含它。
const runtimeBody = buildAnthropicBody({
  model: "m",
  system: "SYS-PREFIX",
  tools: [],
  messages: [{ role: "user", content: "hello" }, runtime],
});
const runtimeSystem = runtimeBody.system.map((b) => b.text).join("");
check("runtime_not_in_system", !runtimeSystem.includes(RUNTIME_CONTEXT_TAG));
const runtimeWireMsgs = runtimeBody.messages;
const runtimeTail = runtimeWireMsgs[runtimeWireMsgs.length - 1];
const runtimeTailText = runtimeTail.content.map((b) => b.text || "").join("");
check(
  "runtime_tail_user_message",
  runtimeTail.role === "user" && runtimeTailText.includes("date: 2026-01-02"),
);
check("runtime_merged_with_input", runtimeWireMsgs.length === 1 && runtimeTailText.includes("hello"));

// ---- 3. ToolStateTracker：added / removed / changed 增量（纯函数）----

function tool(name, description) {
  return { name, description: description || name, input_schema: { type: "object" } };
}
const initialTools = [tool("alpha"), tool("beta")];
const tracker = new ToolStateTracker(initialTools);
check("tracker_initial_fixed", tracker.initialTools.length === 2 && tracker.initialTools[0].name === "alpha");
check("tracker_not_diverged_initially", tracker.diverged === false);

let delta = tracker.update(initialTools);
check("tracker_no_change", delta.changed === false && delta.added.length === 0 && delta.removed.length === 0);
check("tracker_static_not_diverged", tracker.diverged === false);

const gamma = tool("gamma");
delta = tracker.update([...initialTools, gamma]);
check(
  "tracker_added",
  delta.changed === true &&
    delta.added.length === 1 &&
    delta.added[0].name === "gamma" &&
    delta.removed.length === 0,
);
check("tracker_added_diverged", tracker.diverged === true);
check(
  "tracker_initial_never_mutates",
  tracker.initialTools.length === 2 && !tracker.initialTools.some((t) => t.name === "gamma"),
);
check("tracker_current_updated", tracker.currentTools.some((t) => t.name === "gamma"));

delta = tracker.update([initialTools[0], gamma]);
check(
  "tracker_removed",
  delta.changed === true && delta.removed.join(",") === "beta" && delta.added.length === 0,
);

// 同名重定义：先移除旧名，再追加新声明。
const gammaV2 = tool("gamma", "gamma v2");
delta = tracker.update([initialTools[0], gammaV2]);
check(
  "tracker_changed_definition",
  delta.changed === true &&
    delta.removed.includes("gamma") &&
    delta.added.length === 1 &&
    delta.added[0].description === "gamma v2",
);

const stable = tracker.update([initialTools[0], gammaV2]);
check("tracker_idempotent", stable.changed === false);

// ---- 4. delta 内容块：removals 在前、additions 在后；无增量 → null ----

const blocks = toolDeltaBlocks([gammaV2], ["beta"]);
check(
  "delta_blocks_order",
  blocks.length === 2 && blocks[0].type === "tool_removal" && blocks[0].name === "beta" &&
    blocks[1].type === "tool_addition" && blocks[1].name === "gamma",
);
check(
  "delta_blocks_addition_fields",
  blocks[1].description === "gamma v2" &&
    JSON.stringify(blocks[1].input_schema) === JSON.stringify({ type: "object" }),
);
check("delta_message_null_when_empty", buildToolDeltaMessage([], []) === null);
const deltaMessage = buildToolDeltaMessage([gammaV2], ["beta"]);
check(
  "delta_message_user_role",
  deltaMessage !== null && deltaMessage.role === "user" && Array.isArray(deltaMessage.content) &&
    deltaMessage.content.length === 2,
);

// ---- 5. provider toolDeltas：初始 tools 固定 + 尾部 append-only 块 + 幂等 ----

const initial = [tool("alpha"), tool("beta")];
const staticBody = buildAnthropicBody({
  model: "m",
  system: "SYS",
  tools: initial,
  messages: [{ role: "user", content: "hi" }],
});
const staticBody2 = buildAnthropicBody({
  model: "m",
  system: "SYS",
  tools: initial,
  messages: [{ role: "user", content: "hi" }],
});
check("static_body_byte_identical", JSON.stringify(staticBody) === JSON.stringify(staticBody2));
check(
  "static_body_no_delta_blocks",
  !JSON.stringify(staticBody.messages).includes("tool_addition") &&
    !JSON.stringify(staticBody.messages).includes("tool_removal"),
);

const fixedBody = buildAnthropicBody({
  model: "m",
  system: "SYS",
  tools: [tool("only-gamma")],
  messages: [{ role: "user", content: "hi" }],
  toolDeltas: { initialTools: initial, additions: [], removals: [] },
});
check("delta_tools_use_initial", JSON.stringify(fixedBody.tools) === JSON.stringify(staticBody.tools));
check(
  "delta_tools_breakpoint_on_last",
  fixedBody.tools[fixedBody.tools.length - 1].cache_control.type === "ephemeral",
);

const changeBody = buildAnthropicBody({
  model: "m",
  system: "SYS",
  // 调用方当前工具集（不应进入 wire tools）
  tools: [tool("alpha"), gamma],
  messages: [{ role: "user", content: "hi" }],
  toolDeltas: { initialTools: initial, additions: [gamma], removals: ["beta"] },
});
check("delta_body_tools_fixed", JSON.stringify(changeBody.tools) === JSON.stringify(staticBody.tools));
const changeTail = changeBody.messages[changeBody.messages.length - 1];
const changeTypes = changeTail.content.map((b) => b.type);
const changeNames = changeTail.content.map((b) => b.name);
check(
  "delta_body_tail_blocks",
  changeTail.role === "user" && changeTypes.includes("tool_removal") && changeTypes.includes("tool_addition"),
);
check("delta_body_tail_names", changeNames.includes("beta") && changeNames.includes("gamma"));
check(
  "delta_body_removal_before_addition",
  changeTypes.indexOf("tool_removal") < changeTypes.indexOf("tool_addition"),
);
check(
  "delta_body_breakpoint_on_tail",
  changeTail.content[changeTail.content.length - 1].cache_control.type === "ephemeral",
);
check(
  "delta_body_tools_prefix_identical",
  JSON.stringify(changeBody.tools) === JSON.stringify(staticBody.tools),
);

// 幂等：调用方已 materialize 同一 delta（尾部 user 消息）→ 不重复追加。
const materialized = buildAnthropicBody({
  model: "m",
  system: "SYS",
  tools: [tool("alpha"), gamma],
  messages: [
    { role: "user", content: "hi" },
    buildToolDeltaMessage([gamma], ["beta"]),
  ],
  toolDeltas: { initialTools: initial, additions: [gamma], removals: ["beta"] },
});
const materializedTypes = materialized.messages
  .flatMap((m) => m.content.map((b) => b.type));
check(
  "delta_materialized_no_duplicate",
  materializedTypes.filter((t) => t === "tool_removal").length === 1 &&
    materializedTypes.filter((t) => t === "tool_addition").length === 1,
);

// ---- 6. system-prompt/assemble（waterfall）：改写 / 直通 / 解绑 ----

const defaultPromptText = buildSystemPrompt(systemSections());
let assembleFired = 0;
const offRewrite = hooks.on(HOOK_SYSTEM_PROMPT_ASSEMBLE, () => {
  assembleFired++;
  return { sections: [{ name: "rewritten", text: "REWRITTEN" }] };
});
let assembled = await assembleSystemPrompt(systemSections());
check("assemble_hook_rewrites", assembled === "REWRITTEN" && assembleFired === 1);
offRewrite();
assembled = await assembleSystemPrompt(systemSections());
check("assemble_default_after_off", assembled === defaultPromptText);

let passThrough = 0;
const offPass = hooks.on(HOOK_SYSTEM_PROMPT_ASSEMBLE, (p, next) => {
  passThrough++;
  return next();
});
assembled = await assembleSystemPrompt(systemSections());
check("assemble_hook_passthrough", assembled === defaultPromptText && passThrough === 1);
offPass();

// prepend 改写 + 普通直通：改写者不调 next() → 短路下游（finalNext 不执行）。
let downstream = 0;
const offDown = hooks.on(HOOK_SYSTEM_PROMPT_ASSEMBLE, (p, next) => {
  downstream++;
  return next();
});
const offPre = hooks.on(
  HOOK_SYSTEM_PROMPT_ASSEMBLE,
  () => ({ sections: [{ name: "pre", text: "FROM-PREPEND" }] }),
  { prepend: true },
);
assembled = await assembleSystemPrompt(systemSections());
check("assemble_prepend_short_circuit", assembled === "FROM-PREPEND" && downstream === 0);
offPre();
offDown();
assembled = await assembleSystemPrompt(systemSections());
check("assemble_unregister_all", assembled === defaultPromptText);

// ---- 7. 32KiB 截断护栏（纯函数）：未超限原样；超限截断 + 声明行；代理对安全 ----

const short = truncateToUtf8Bytes("SHORT-CONTENT");
check("truncate_short_untouched", short.content === "SHORT-CONTENT" && short.truncated === false);

const big = truncateToUtf8Bytes("x".repeat(PROJECT_INSTRUCTIONS_MAX_BYTES + 10));
check("truncate_big_flags_and_note", big.truncated === true && big.content.endsWith(PROJECT_INSTRUCTIONS_TRUNCATED_NOTE));
check(
  "truncate_big_shrunk",
  big.content === "x".repeat(PROJECT_INSTRUCTIONS_MAX_BYTES) + "\n" + PROJECT_INSTRUCTIONS_TRUNCATED_NOTE,
);

// ASCII 边界：恰 MAX 字节不截；MAX+1 截。
const exact = truncateToUtf8Bytes("a".repeat(PROJECT_INSTRUCTIONS_MAX_BYTES));
check("truncate_exact_boundary_kept", exact.truncated === false);
const overByOne = truncateToUtf8Bytes("a".repeat(PROJECT_INSTRUCTIONS_MAX_BYTES + 1));
check(
  "truncate_over_by_one",
  overByOne.truncated === true && overByOne.content.startsWith("a".repeat(PROJECT_INSTRUCTIONS_MAX_BYTES)),
);

// 代理对：😀 计 4 字节；截断点不得勈开代理对（结果不含孤立半对）。
const emoji = "\u{1F600}";
const emojiCount = Math.floor(PROJECT_INSTRUCTIONS_MAX_BYTES / 4) + 3;
const emojiCut = truncateToUtf8Bytes(emoji.repeat(emojiCount));
check("truncate_emoji_flags", emojiCut.truncated === true);
let loneSurrogate = false;
for (let i = 0; i < emojiCut.content.length; i++) {
  const code = emojiCut.content.charCodeAt(i);
  if (code >= 0xd800 && code <= 0xdbff) {
    const next = emojiCut.content.charCodeAt(i + 1);
    if (!(next >= 0xdc00 && next <= 0xdfff)) loneSurrogate = true;
  }
}
check("truncate_no_lone_surrogate", loneSurrogate === false);

// ---- 8. 压缩重注入公告：无文件 null；有文件 harness 通道包裹 + 完整文件块 ----

check("announcement_null_when_no_files", projectInstructionsAnnouncement([]) === null);
const annFiles = [{ path: "/p/AGENTS.md", content: "INSTR-BODY", truncated: false }];
const announcement = projectInstructionsAnnouncement(annFiles);
check(
  "announcement_wrapped_in_harness_channel",
  announcement !== null &&
    announcement.role === "user" &&
    announcement.content.startsWith('<harness type="project_instructions">') &&
    announcement.content.endsWith("</harness>"),
);
check(
  "announcement_carries_reread_and_body",
  announcement.content.includes("re-read them here") &&
    announcement.content.includes(PROJECT_INSTRUCTIONS_PREAMBLE_LINE) &&
    announcement.content.includes('<project_instructions path="/p/AGENTS.md">\nINSTR-BODY\n</project_instructions>'),
);
check("announcement_custom_type_constant", PROJECT_INSTRUCTIONS_CUSTOM_TYPE === "project_instructions");
check(
  "announcement_byte_deterministic",
  JSON.stringify(projectInstructionsAnnouncement(annFiles)) ===
    JSON.stringify(projectInstructionsAnnouncement(annFiles)),
);

// ---- 9. AGENTS*.md 夹具发现：根 + 多子目录、混合文件名、路径排序、截断联动 ----

const FX = "prompt_selftest_fx";
remove(FX); // 上次运行残留清理（不存在 = no-op）
check("fixture_mkdir_root", mkdir(FX + "/root/subA") === true);
check("fixture_mkdir_subB", mkdir(FX + "/root/subB") === true);
write_file(FX + "/root/AGENTS.local.md", "ROOT-LOCAL-MARK\n");
write_file(FX + "/root/AGENTS.md", "ROOT-MARK\n");
write_file(FX + "/root/NOTES.md", "not-an-agents-file\n");
write_file(FX + "/root/subA/AGENTS.md", "SUBA-MARK\n");
write_file(FX + "/root/subB/AGENTS.local.md", "SUBB-LOCAL-MARK\n");
write_file(FX + "/root/subB/AGENTS.md", "x".repeat(PROJECT_INSTRUCTIONS_MAX_BYTES + 500) + "OVERSIZE-TAIL\n");

const discovered = discoverProjectInstructions({
  projectRoot: FX + "/root",
  projectDirs: FX + "/root/subA, " + FX + "/root/subB",
});
check("discover_finds_all_five", discovered.length === 5);
check(
  "discover_absolute_paths",
  discovered.every((f) => f.path.startsWith("/") && f.path.endsWith(".md")),
);
// 确定性顺序：全路径字符串排序（AGENTS.local.md < AGENTS.md；subA < subB；不递归）。
const shortName = (f) => f.path.split("/").slice(-2).join("/");
check(
  "discover_sorted_order",
  JSON.stringify(discovered.map(shortName)) ===
    JSON.stringify([
      "root/AGENTS.local.md",
      "root/AGENTS.md",
      "subA/AGENTS.md",
      "subB/AGENTS.local.md",
      "subB/AGENTS.md",
    ]),
);
// read_file 行式语义：尾随换行不保留（行 '\n' 连接）。
check(
  "discover_contents",
  discovered.find((f) => shortName(f) === "root/AGENTS.md").content === "ROOT-MARK" &&
    discovered.find((f) => shortName(f) === "root/AGENTS.local.md").content === "ROOT-LOCAL-MARK" &&
    discovered.find((f) => shortName(f) === "subA/AGENTS.md").content === "SUBA-MARK",
);
check(
  "discover_skips_non_agents",
  discovered.every((f) => shortName(f) !== "root/NOTES.md"),
);
const oversize = discovered.find((f) => shortName(f) === "subB/AGENTS.md");
check(
  "discover_truncation_guard",
  oversize.truncated === true &&
    oversize.content.includes(PROJECT_INSTRUCTIONS_TRUNCATED_NOTE) &&
    !oversize.content.includes("OVERSIZE-TAIL") &&
    discovered.find((f) => shortName(f) === "root/AGENTS.md").truncated === false,
);

// 缺失目录静默跳过；无 AGENTS 文件 → 空清单（systemSections 面上该段省略）。
const withMissingDir = discoverProjectInstructions({
  projectRoot: FX + "/root",
  projectDirs: FX + "/does-not-exist",
});
check("discover_missing_dir_skipped", withMissingDir.length === 2);
check(
  "discover_empty_dir_empty_list",
  discoverProjectInstructions({ projectRoot: FX + "/missing-dir" }).length === 0,
);
check(
  "section_omitted_when_no_agents_files",
  systemSections({ projectInstructions: discoverProjectInstructions({ projectRoot: FX + "/missing-dir" }) }).every(
    (s) => s.name !== "project_context",
  ),
);

// 发现面辅助纯函数：glob 判定与路径清单解析。
check(
  "glob_name_predicate",
  isProjectInstructionsName("AGENTS.md") &&
    isProjectInstructionsName("AGENTS.local.md") &&
    !isProjectInstructionsName("AGENTS.txt") &&
    !isProjectInstructionsName("MYAGENTS.md") &&
    !isProjectInstructionsName("agents.md"),
);
check(
  "parse_path_list",
  JSON.stringify(parsePathList(" a , b ,, c ")) === JSON.stringify(["a", "b", "c"]) &&
    parsePathList("").length === 0 &&
    parsePathList(undefined).length === 0,
);

remove(FX); // 清理夹具

const ok = failures.length === 0;
print(
  JSON.stringify({
    kind: "selftest",
    suite: "prompt",
    ok,
    failures,
    ...checks,
  }),
);
exit(ok ? 0 : 1);
