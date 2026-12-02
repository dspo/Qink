// M19 spill/artifact store 自测：
//   - 小输出原样返回（locator=null, spilled=false）；
//   - 大输出全文落盘 + 内联 head/tail 预览 + spill:// locator，readSpill 逐字节取回；
//   - 内容寻址确定性（同内容 → 同 locator）；
//   - 存储失败保持原内联（绝不丢数据）；locator 非法/缺文件抛可捕获错误；
//   - dispatch 集成：超内联预算 → 预览+locator（isError/details/rich content 保留），
//     存储失败回落原文；spill_read 工具往返，且取回结果不再二次 spill；可关开关回退截断。
// 经 `harness run tests/spill_selftest.js` 执行（ctest spill）；
// 结果以 {"kind":"selftest","suite":"spill",...} raw JSON 写 stdout。
import { exit, print } from "engine:runtime";
import * as fs from "engine:fs";
import { hooks } from "../business/hooks.js";
import { HOOK_RESULT, dispatch, defineTool, setToolOutputBudget } from "../business/tools.js";
import {
  DEFAULT_SPILL_MAX_INLINE_CHARS,
  configureSpill,
  getSpillDir,
  isSpillEnabled,
  parseSpillLocator,
  readSpill,
  setSpillEnabled,
  spillOutput,
} from "../business/spill.js";
import "../business/tools/spill.js"; // spill_read（side-effect 注册）

const failures = [];
const checks = {};
function check(name, cond) {
  checks[name] = cond === true;
  if (!checks[name]) failures.push(name);
}

function threw(fn) {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}

const dir = "/tmp/tjs-spill-selftest-" + Date.now() + "-" + Math.floor(Math.random() * 1e9);
fs.mkdir(dir);

// 全文（头/中/尾各带唯一 marker；中间 marker 必须落在预览省略区）。
const FULL =
  "HEAD-MARKER|" +
  "a".repeat(2000) +
  "|MIDDLE-MARKER|" +
  "b".repeat(2000) +
  "|TAIL-MARKER";

// ---- 1. 缺省：未配置目录 → dispatch 集成不生效；小输出原样 ----

check("default_inline_budget", DEFAULT_SPILL_MAX_INLINE_CHARS === 30000);
check("disabled_before_configure", isSpillEnabled() === false && getSpillDir() === null);
const small = spillOutput("hello", { spillDir: dir, maxInlineChars: 100 });
check(
  "small_unchanged",
  small.inline === "hello" && small.locator === null && small.spilled === false &&
    small.originalChars === 5,
);
const exact = spillOutput("x".repeat(100), { spillDir: dir, maxInlineChars: 100 });
check("exact_budget_unchanged", exact.spilled === false && exact.inline.length === 100);

// ---- 2. 大输出：全文落盘 + 预览 + locator ----

const first = spillOutput(FULL, { spillDir: dir, maxInlineChars: 100 });
const id = first.locator === null ? "" : parseSpillLocator(first.locator);
check(
  "large_spilled",
  first.spilled === true && first.locator !== null && first.originalChars === FULL.length,
);
check("locator_scheme", /^spill:\/\/[0-9a-f]{64}$/.test(first.locator || ""));
check(
  "inline_preview",
  first.inline.startsWith("HEAD-MARKER|") && first.inline.includes("TAIL-MARKER") &&
    !first.inline.includes("MIDDLE-MARKER") &&
    first.inline.includes("[... full output spilled: " + first.locator) &&
    first.inline.includes("(" + FULL.length + " chars)") &&
    first.inline.includes("spill_read"),
);
check("file_exists", id !== "" && fs.read_file(dir + "/" + id + ".txt") === FULL);
check("read_spill_full", readSpill(first.locator, { spillDir: dir }) === FULL);

// 内容寻址确定性：同内容 → 同 locator（内联字节可复现 → 缓存前缀稳定）。
const second = spillOutput(FULL, { spillDir: dir, maxInlineChars: 100 });
check(
  "deterministic_locator",
  second.locator === first.locator && second.inline === first.inline,
);

// ---- 3. 存储失败：原样返回（不丢数据）----

const blocker = dir + "/blocker";
fs.write_file(blocker, "not a directory");
const failed = spillOutput(FULL, { spillDir: blocker + "/sub", maxInlineChars: 100 });
check(
  "storage_failure_keeps_original",
  failed.spilled === false && failed.locator === null && failed.inline === FULL &&
    failed.originalChars === FULL.length,
);

// ---- 4. locator 解析 / 读取错误面 ----

check("parse_valid", parseSpillLocator("spill://" + "a".repeat(64)) === "a".repeat(64));
check("parse_rejects_missing_scheme", threw(() => parseSpillLocator("abc")));
check("parse_rejects_short_id", threw(() => parseSpillLocator("spill://abc")));
check("parse_rejects_traversal", threw(() => parseSpillLocator("spill://../" + "a".repeat(61))));
check("parse_rejects_uppercase", threw(() => parseSpillLocator("spill://" + "A".repeat(64))));
check("read_rejects_invalid", threw(() => readSpill("nope", { spillDir: dir })));
check(
  "read_missing_throws",
  threw(() => readSpill("spill://" + "0".repeat(64), { spillDir: dir })),
);

// ---- 5. dispatch 集成：spill / details / rich content / 存储失败 ----

configureSpill({ spillDir: dir, maxInlineChars: 200, enabled: true });
check("configured_enabled", isSpillEnabled() === true && getSpillDir() !== null);

const BIG = "HEAD-BIG|" + "c".repeat(5000) + "|TAIL-BIG";
const CONTENT = [{ type: "image", data: "AAAA", mimeType: "image/png" }];
defineTool({
  name: "tjs_spill_huge",
  description: "returns a huge output",
  input_schema: { type: "object", properties: {} },
  execute: async () => ({ output: BIG, isError: true, details: { exitCode: 7 }, content: CONTENT }),
});
defineTool({
  name: "tjs_spill_small",
  description: "returns a small output",
  input_schema: { type: "object", properties: {} },
  execute: async () => ({ output: "small-ok" }),
});

setToolOutputBudget(1000);
let observed = null;
const offHook = hooks.on(HOOK_RESULT, (payload) => {
  observed = payload.result;
});
const big = await dispatch("tjs_spill_huge", {});
offHook();

check(
  "dispatch_spills",
  big.isError === true && big.output.includes("[... full output spilled: spill://") &&
    big.output.startsWith("HEAD-BIG|") && big.output.includes("TAIL-BIG") &&
    !big.output.includes("c".repeat(4000)),
);
const bigLocator =
  big.details && typeof big.details.locator === "string" ? big.details.locator : null;
check(
  "dispatch_details_marked",
  big.details && big.details.exitCode === 7 && big.details.truncated === true &&
    big.details.spilled === true && big.details.originalChars === BIG.length &&
    bigLocator !== null,
);
check(
  "dispatch_content_intact",
  Array.isArray(big.content) && big.content.length === 1 && big.content[0].type === "image" &&
    big.content[0].data === "AAAA",
);
check("dispatch_observed_bounded", observed !== null && observed.output === big.output);
check(
  "spill_file_roundtrip",
  bigLocator !== null && readSpill(bigLocator, { spillDir: dir }) === BIG,
);

// spill_read 工具：预算足够 → 逐字节取回全文（不再二次 spill）。
setToolOutputBudget(100000);
const readBack = await dispatch("spill_read", { locator: bigLocator });
check(
  "spill_read_roundtrip",
  readBack.isError === false && readBack.output === BIG &&
    !readBack.output.includes("full output spilled"),
);
// 预算仍不足 → 走常规截断（工具 spillExempt，不产生新 locator）。
setToolOutputBudget(300);
const readBounded = await dispatch("spill_read", { locator: bigLocator });
check(
  "spill_read_budget_truncates",
  readBounded.isError === false && readBounded.output.startsWith("HEAD-BIG|") &&
    readBounded.output.includes("TAIL-BIG") &&
    readBounded.output.includes("characters truncated") &&
    !readBounded.output.includes("full output spilled") &&
    readBounded.details && readBounded.details.truncated === true &&
    readBounded.details.originalChars === BIG.length,
);
check(
  "spill_read_invalid_locator",
  (await dispatch("spill_read", { locator: "spill://bad" })).isError === true,
);
setToolOutputBudget(1000);

const smallDispatch = await dispatch("tjs_spill_small", {});
check(
  "dispatch_small_unchanged",
  smallDispatch.output === "small-ok" && smallDispatch.isError === false &&
    smallDispatch.details === undefined,
);

// 存储失败：dispatch 保持原内联全文（不是截断预览）。
configureSpill({ spillDir: blocker + "/sub", maxInlineChars: 200, enabled: true });
const dispatchFailed = await dispatch("tjs_spill_huge", {});
check(
  "dispatch_storage_failure_keeps_original",
  dispatchFailed.output === BIG && dispatchFailed.isError === true &&
    dispatchFailed.details && dispatchFailed.details.exitCode === 7 &&
    dispatchFailed.details.spilled === undefined,
);

// 开关关闭：回退 M14 纯截断（无 spill marker / locator）。
configureSpill({ spillDir: dir, maxInlineChars: 200, enabled: true });
setSpillEnabled(false);
const truncated = await dispatch("tjs_spill_huge", {});
check(
  "disable_falls_back_to_truncate",
  truncated.output.includes("characters truncated") &&
    !truncated.output.includes("full output spilled") &&
    truncated.details && truncated.details.spilled === undefined,
);
setSpillEnabled(true);

// 未配置目录 → 集成失效（纯库行为）。
configureSpill(null);
check("reset_disables", isSpillEnabled() === false && getSpillDir() === null);
setToolOutputBudget(30000);

fs.remove(dir);
const ok = failures.length === 0;
print(JSON.stringify({ kind: "selftest", suite: "spill", ok, failures, ...checks }));
exit(ok ? 0 : 1);