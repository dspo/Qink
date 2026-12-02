// 工具输出截断纯函数 + dispatch 集成自测（M14-a）：head/tail/middle 字符预算、maxLines
// 行预算、omission marker、短输入原样返回、代理对切点安全、确定性；dispatch 对超大 output
// 截断（isError/details 保留、原 details 展开 + truncated/originalChars 标记），
// post-execute hook 与 tools/result 观察面分别看到完整结果与最终结果；模块预算可调。
// 经 `harness run tests/truncate_selftest.js` 执行（ctest truncate）；结果以
// {"kind":"selftest","suite":"truncate",...} raw JSON 写 stdout。
import { exit, print } from "engine:runtime";
import { hooks } from "../business/hooks.js";
import {
  DEFAULT_TOOL_OUTPUT_MAX_CHARS,
  HOOK_POST_EXECUTE,
  HOOK_RESULT,
  defineTool,
  dispatch,
  getToolOutputBudget,
  setToolOutputBudget,
} from "../business/tools.js";
import { DEFAULT_MAX_CHARS, truncateText } from "../business/truncate.js";

const failures = [];
const checks = {};
function check(name, cond) {
  checks[name] = cond === true;
  if (!checks[name]) failures.push(name);
}

// 孤立 UTF-16 代理检测（截断不得劈开 emoji 等代理对）。
function hasLoneSurrogate(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

// ---- 1. 短输入 / 空输入：原样返回，truncated=false ----

const short = truncateText("hello");
check(
  "short_unchanged",
  short.text === "hello" && short.truncated === false && short.originalChars === 5,
);
const empty = truncateText("");
check("empty_unchanged", empty.text === "" && empty.truncated === false && empty.originalChars === 0);
const exact = truncateText("abcdefghij", { maxChars: 10 });
check("exact_budget_unchanged", exact.text === "abcdefghij" && exact.truncated === false);
const shortLines = truncateText("a\nb", { maxLines: 5 });
check("short_lines_unchanged", shortLines.text === "a\nb" && shortLines.truncated === false);

// ---- 2. 字符预算：head / tail / middle + marker ----

const ten = "abcdefghij";
const head = truncateText(ten, { maxChars: 4, mode: "head" });
check(
  "head_chars",
  head.text === "abcd\n[... 6 characters truncated ...]" && head.truncated === true &&
    head.originalChars === 10,
);
const tail = truncateText(ten, { maxChars: 4, mode: "tail" });
check(
  "tail_chars",
  tail.text === "[... 6 characters truncated ...]\nghij" && tail.truncated === true,
);
const middle = truncateText(ten, { maxChars: 4, mode: "middle" });
check(
  "middle_chars",
  middle.text === "ab\n[... 6 characters truncated ...]\nij" && middle.truncated === true,
);
const defaultMode = truncateText(ten, { maxChars: 4 });
check("default_mode_middle", defaultMode.text === middle.text);

// ---- 3. 行预算：head / tail / middle ----

const lines10 = ["L0", "L1", "L2", "L3", "L4", "L5", "L6", "L7", "L8", "L9"].join("\n");
const lineHead = truncateText(lines10, { maxLines: 3, mode: "head" });
check(
  "head_lines",
  lineHead.text === "L0\nL1\nL2\n[... 21 characters truncated ...]" &&
    lineHead.truncated === true && !lineHead.text.includes("L3"),
);
const lineTail = truncateText(lines10, { maxLines: 2, mode: "tail" });
check(
  "tail_lines",
  lineTail.text === "[... 24 characters truncated ...]\nL8\nL9" && lineTail.truncated === true,
);
const lineMiddle = truncateText(lines10, { maxLines: 4, mode: "middle" });
check(
  "middle_lines",
  lineMiddle.text === "L0\nL1\n[... 19 characters truncated ...]\nL8\nL9" &&
    lineMiddle.truncated === true && !lineMiddle.text.includes("L5"),
);

// ---- 4. 代理对安全：切点不产生孤立代理 ----

const emoji = "😀".repeat(4); // 8 个 UTF-16 码元
const emojiHead = truncateText(emoji, { maxChars: 3, mode: "head" });
const emojiTail = truncateText(emoji, { maxChars: 3, mode: "tail" });
const emojiMiddle = truncateText(emoji, { maxChars: 4, mode: "middle" });
check(
  "surrogate_head_safe",
  emojiHead.text.startsWith("😀") && !hasLoneSurrogate(emojiHead.text) &&
    emojiHead.text.includes("characters truncated"),
);
check("surrogate_tail_safe", emojiTail.text.endsWith("😀") && !hasLoneSurrogate(emojiTail.text));
check("surrogate_middle_safe", !hasLoneSurrogate(emojiMiddle.text));

// ---- 5. 缺省预算 / 非法参数容错 / 确定性 ----

const huge = "x".repeat(DEFAULT_MAX_CHARS + 1);
const hugeResult = truncateText(huge);
check(
  "default_budget",
  DEFAULT_MAX_CHARS === 30000 && hugeResult.truncated === true &&
    hugeResult.text.startsWith("x") && hugeResult.text.endsWith("x") &&
    hugeResult.text.includes("[... 1 characters truncated ...]"),
);
const tolerated = truncateText("hello", { maxChars: -1, maxLines: -2, mode: "bogus" });
check("invalid_options_fall_back", tolerated.text === "hello" && tolerated.truncated === false);
check(
  "deterministic",
  JSON.stringify(truncateText(lines10, { maxChars: 12, maxLines: 5 })) ===
    JSON.stringify(truncateText(lines10, { maxChars: 12, maxLines: 5 })),
);

// ---- 6. dispatch 集成：hooks 看完整结果、模型看截断结果 ----

const BIG = "A".repeat(40000) + "TAIL-MARKER";
defineTool({
  name: "tjs_huge_output",
  description: "returns a huge output",
  input_schema: { type: "object", properties: {} },
  execute: async () => ({ output: BIG, isError: true, details: { exitCode: 7 } }),
});
defineTool({
  name: "tjs_small_output",
  description: "returns a small output",
  input_schema: { type: "object", properties: {} },
  execute: async () => ({ output: "small-ok" }),
});

let postHookChars = -1;
let resultHookChars = -1;
const offPost = hooks.on(HOOK_POST_EXECUTE, (payload, next) => {
  postHookChars = payload.result.output.length;
  return next();
});
const offResult = hooks.on(HOOK_RESULT, (payload) => {
  resultHookChars = payload.result.output.length;
});

const bigResult = await dispatch("tjs_huge_output", {});
offPost();
offResult();

check(
  "dispatch_truncates_output",
  bigResult.isError === true && bigResult.output.length < BIG.length &&
    bigResult.output.startsWith("A") && bigResult.output.endsWith("TAIL-MARKER") &&
    bigResult.output.includes("characters truncated"),
);
check(
  "dispatch_marks_details",
  bigResult.details && bigResult.details.truncated === true &&
    bigResult.details.originalChars === BIG.length && bigResult.details.exitCode === 7,
);
check(
  "hooks_see_full_result",
  postHookChars === BIG.length && resultHookChars === bigResult.output.length,
);
check(
  "defaults_exposed",
  DEFAULT_TOOL_OUTPUT_MAX_CHARS === DEFAULT_MAX_CHARS && getToolOutputBudget() === 30000,
);

const smallResult = await dispatch("tjs_small_output", {});
check(
  "small_output_unchanged",
  smallResult.output === "small-ok" && smallResult.isError === false &&
    smallResult.details === undefined,
);

// ---- 7. 模块预算可调（非法值忽略）----
setToolOutputBudget(100);
const shrunk = await dispatch("tjs_huge_output", {});
check(
  "budget_configurable",
  shrunk.output.includes("characters truncated") && shrunk.output.length < 300 &&
    shrunk.details.originalChars === BIG.length,
);
setToolOutputBudget(-1);
setToolOutputBudget(Number.NaN);
check("invalid_budget_ignored", getToolOutputBudget() === 100);
setToolOutputBudget(DEFAULT_TOOL_OUTPUT_MAX_CHARS);

const ok = failures.length === 0;
print(JSON.stringify({ kind: "selftest", suite: "truncate", ok, failures, ...checks }));
exit(ok ? 0 : 1);
