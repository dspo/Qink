// prompt 装配 / 工具装载 delta 纯函数自测（M14-b）。经 `harness run tests/prompt_selftest.js`
// 执行（ctest prompt）；结果以 {"kind":"selftest","suite":"prompt",...} raw JSON 写 stdout。
// 覆盖：buildSystemPrompt 稳定序/确定性、默认 sections、运行时上下文尾部消息、
// ToolStateTracker 增量、provider toolDeltas（初始 tools 固定 + 尾部 append-only 块 +
// 幂等）、system-prompt/assemble waterfall 改写/直通。
import { exit, print } from "engine:runtime";
import {
  PREAMBLE_TEXT,
  RUNTIME_CONTEXT_TAG,
  assembleSystemPrompt,
  buildRuntimeContextMessage,
  buildSystemPrompt,
  defaultSections,
} from "../business/prompt.js";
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

// 默认 agent sections：preamble 与既有 system prompt 逐字一致（静态行为不变）；顺序固定。
const defaults = defaultSections();
check(
  "default_preamble_exact",
  defaults.length === 1 && defaults[0].name === "preamble" && defaults[0].text === PREAMBLE_TEXT,
);
check("default_prompt_exact", buildSystemPrompt(defaults) === PREAMBLE_TEXT);
const withTools = defaultSections(["Read", "Bash"]);
check(
  "default_tools_section_optional",
  withTools.length === 2 &&
    withTools[1].name === "tools" &&
    withTools[1].text.includes("- Read") &&
    withTools[1].text.includes("- Bash"),
);
check("default_tools_absent_when_empty", defaultSections([]).length === 1);
check(
  "default_tools_deterministic",
  buildSystemPrompt(withTools) === buildSystemPrompt(defaultSections(["Read", "Bash"])),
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

let assembleFired = 0;
const offRewrite = hooks.on(HOOK_SYSTEM_PROMPT_ASSEMBLE, () => {
  assembleFired++;
  return { sections: [{ name: "rewritten", text: "REWRITTEN" }] };
});
let assembled = await assembleSystemPrompt(defaultSections());
check("assemble_hook_rewrites", assembled === "REWRITTEN" && assembleFired === 1);
offRewrite();
assembled = await assembleSystemPrompt(defaultSections());
check("assemble_default_after_off", assembled === PREAMBLE_TEXT);

let passThrough = 0;
const offPass = hooks.on(HOOK_SYSTEM_PROMPT_ASSEMBLE, (p, next) => {
  passThrough++;
  return next();
});
assembled = await assembleSystemPrompt(defaultSections());
check("assemble_hook_passthrough", assembled === PREAMBLE_TEXT && passThrough === 1);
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
assembled = await assembleSystemPrompt(defaultSections());
check("assemble_prepend_short_circuit", assembled === "FROM-PREPEND" && downstream === 0);
offPre();
offDown();
assembled = await assembleSystemPrompt(defaultSections());
check("assemble_unregister_all", assembled === PREAMBLE_TEXT);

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
