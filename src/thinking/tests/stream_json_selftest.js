// 流式工具参数 JSON 容错层纯函数自测（M20）：repairPartialJson 闭合残缺尾部/丢弃垃圾/
// 合法输入原样返回；parseToolArgs 严格优先 → 修复回退 → 不可救拒绝（空输入 → {}）。
// 经 `harness run tests/stream_json_selftest.js` 执行（ctest stream_json）；
// 结果以 {"kind":"selftest","suite":"stream-json",...} raw JSON 写 stdout。
// 纯函数无引擎依赖：本文件只做断言，失败退出码非零（ctest 直接可见）。
import { exit, print } from "engine:runtime";
import { ToolCallAccumulator, parseToolArgs, previewToolArgs, repairPartialJson } from "../business/stream-json.js";

const failures = [];
const checks = {};
function check(name, cond) {
  checks[name] = cond === true;
  if (!checks[name]) failures.push(name);
}

// ---- 1. repairPartialJson：已合法输入原样返回（含空白/数字写法）----

check("balanced_object_unchanged", repairPartialJson('{"a":1}') === '{"a":1}');
check(
  "balanced_nested_unchanged",
  repairPartialJson('{"a":[1,{"b":"x"}],"c":true}') === '{"a":[1,{"b":"x"}],"c":true}',
);
check("balanced_whitespace_unchanged", repairPartialJson(' { "a" : 1 } ') === ' { "a" : 1 } ');
check("balanced_scalar_unchanged", repairPartialJson("123") === "123");
check("empty_unchanged", repairPartialJson("") === "");

// ---- 2. repairPartialJson：闭合未完成的字符串 / 数组 / 对象（含嵌套逆序闭合）----

check("close_object", repairPartialJson('{"a":1') === '{"a":1}');
check("close_array", repairPartialJson("[1,2") === "[1,2]");
check("close_nested_reverse", repairPartialJson('{"a":[1,{"b":2') === '{"a":[1,{"b":2}]}');
check("close_string_value", repairPartialJson('{"path":"/tmp/x') === '{"path":"/tmp/x"}');
check("close_string_inside_array", repairPartialJson('["a","b') === '["a","b"]');
// 转义引号不是终止符；EOF 悬空反斜杠/半截 \uXXXX 丢弃后闭合
check("escaped_quote_not_terminator", repairPartialJson('{"s":"a\\"b') === '{"s":"a\\"b"}');
check("trailing_backslash_dropped", repairPartialJson('{"s":"x\\') === '{"s":"x"}');
check("incomplete_unicode_escape_dropped", repairPartialJson('{"s":"x\\u12') === '{"s":"x"}');
check("invalid_escape_truncated", repairPartialJson('{"s":"x\\q","t":1}') === '{"s":"x"}');

// ---- 3. repairPartialJson：丢弃尾部垃圾（悬空逗号 / 半截键 / 无值键值对 / 裸垃圾）----

check("dangling_comma_object", repairPartialJson('{"a":1,') === '{"a":1}');
check("dangling_comma_array", repairPartialJson("[1,2,") === "[1,2]");
check("trailing_comma_closed_object", repairPartialJson('{"a":1,}') === '{"a":1}');
check("trailing_comma_closed_array", repairPartialJson("[1,]") === "[1]");
check("half_key_dropped", repairPartialJson('{"a":1,"b') === '{"a":1}');
check("key_without_colon_dropped", repairPartialJson('{"a":1,"b"') === '{"a":1}');
check("key_without_value_dropped", repairPartialJson('{"a":1,"b":') === '{"a":1}');
check("garbage_value_dropped", repairPartialJson('{"a":1,"b":???') === '{"a":1}');
check("trailing_garbage_after_value", repairPartialJson('{"a":1}x') === '{"a":1}');
check("partial_literal_completed", repairPartialJson('{"a":tru') === '{"a":true}');
check("partial_fraction_dropped", repairPartialJson('{"a":12.') === '{"a":12}');
check("partial_exponent_dropped", repairPartialJson('{"a":1e+') === '{"a":1}');

// ---- 4. repairPartialJson：不可救 / 确定性 / 永不抛 ----

check("garbage_only_unrecoverable", repairPartialJson("not json at all") === "");
check("bare_symbol_unrecoverable", repairPartialJson("@@@") === "");
// 修复结果只要非空就必须是可解析 JSON（结构补全的正确性总断言）
const repairable = [
  '{"a":1',
  "[1,2",
  '{"a":[1,{"b":2',
  '{"path":"/tmp/x',
  '{"s":"a\\"b',
  '{"a":1,',
  '{"a":1,"b',
  '{"a":1,"b":',
  '{"a":tru',
  '{"a":12.',
  '{"a":1}x',
  '{"a":1,}',
  "[1,]",
];
let repairedParses = true;
for (const input of repairable) {
  const repaired = repairPartialJson(input);
  try {
    JSON.parse(repaired);
  } catch {
    repairedParses = false;
    failures.push("repaired_not_parseable:" + input);
  }
}
check("repaired_outputs_parseable", repairedParses);
check(
  "repair_deterministic",
  repairable.every((input) => repairPartialJson(input) === repairPartialJson(input)),
);
// 恶意/畸形输入：容错层自身绝不上抛
const hostile = [
  '{"a":"\\',
  '{"a":"\\u',
  '{"a":"\\uD800',
  "[[[[[[[[[[",
  "{{{{{{{{{{",
  '{"a":',
  '{"a":',
  "[}",
  "{]",
  "truex",
  "-",
  "-.",
  "1e",
  "\u0000\u0001",
  '{"a":"\u0001"}',
  "[".repeat(4096),
  "{".repeat(4096),
];
let neverThrows = true;
for (const input of hostile) {
  try {
    repairPartialJson(input);
  } catch {
    neverThrows = false;
    failures.push("repair_threw:" + JSON.stringify(input.slice(0, 16)));
  }
}
check("repair_never_throws", neverThrows);

// ---- 5. parseToolArgs：空输入 / 严格路径 / 修复路径 / 拒绝路径 ----

function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

check("empty_args_empty_object", deepEqual(parseToolArgs(""), { ok: true, value: {} }));
check("whitespace_args_empty_object", deepEqual(parseToolArgs("  \n\t "), { ok: true, value: {} }));

const strict = parseToolArgs('{"city":"Paris","n":2,"ok":true,"none":null}');
check(
  "strict_path_value",
  strict.ok === true &&
    deepEqual(strict.value, { city: "Paris", n: 2, ok: true, none: null }),
);

const repairedArray = parseToolArgs('{"a":[1,2');
check("repair_path_array", repairedArray.ok === true && deepEqual(repairedArray.value, { a: [1, 2] }));

const repairedString = parseToolArgs('{"path":"/tmp/x');
check(
  "repair_path_truncated_string",
  repairedString.ok === true && deepEqual(repairedString.value, { path: "/tmp/x" }),
);

const repairedComma = parseToolArgs('{"a":1,"b":2,');
check(
  "repair_path_dangling_comma",
  repairedComma.ok === true && deepEqual(repairedComma.value, { a: 1, b: 2 }),
);

const rejectedText = parseToolArgs("not json at all");
check("reject_garbage", rejectedText.ok === false);
check("reject_garbage_error_nonempty", rejectedText.ok === false && rejectedText.error.length > 0);
check("reject_garbage_no_value", rejectedText.ok === false && !("value" in rejectedText));

const rejectedSymbols = parseToolArgs("@@@");
check("reject_symbols", rejectedSymbols.ok === false);
check(
  "strict_result_not_mutated",
  parseToolArgs('{"a":1}').ok === true && deepEqual(parseToolArgs('{"a":1}').value, { a: 1 }),
);

// ---- 5. ToolCallAccumulator：并行/交错工具调用按 contentIndex 归并 ----

{
  const acc = new ToolCallAccumulator();
  acc.start(0, "call_a", "get_weather");
  acc.start(1, "call_b", "get_weather");
  acc.delta(0, '{"city":');
  acc.delta(1, '{"city":"Rome"}');
  acc.delta(0, '"Paris"}');
  acc.end(1);
  acc.end(0);
  const fin = acc.finish();
  check(
    "acc_parallel_interleaved",
    fin.length === 2 &&
      fin[0].contentIndex === 0 &&
      fin[0].id === "call_a" &&
      fin[0].argsJson === '{"city":"Paris"}' &&
      fin[1].contentIndex === 1 &&
      fin[1].id === "call_b" &&
      fin[1].argsJson === '{"city":"Rome"}',
  );
}
{
  const acc = new ToolCallAccumulator();
  acc.start(2, "call_c", "f");
  acc.delta(2, '{"z":3');
  acc.delta(9, "ignored"); // 未知 index 的 delta 忽略
  acc.end(9); // 未知 index 的 end 忽略
  const fin = acc.finish();
  check(
    "acc_unclosed_flushed_and_unknown_ignored",
    fin.length === 1 && fin[0].id === "call_c" && fin[0].argsJson === '{"z":3',
  );
}

// ---- 6. 流式参数预览：previewToolArgs + ToolCallAccumulator.preview ----

check("preview_empty_is_empty_object", deepEqual(previewToolArgs(""), {}));
check("preview_partial_string_value", deepEqual(previewToolArgs('{"path":"/tmp/x'), { path: "/tmp/x" }));
check("preview_partial_object", deepEqual(previewToolArgs('{"a":1,"b":'), { a: 1 }));
check("preview_complete_unchanged", deepEqual(previewToolArgs('{"a":[1,2],"b":true}'), { a: [1, 2], b: true }));
check("preview_unparseable_undefined", previewToolArgs("@@@ not-json @@@") === undefined);
check("preview_partial_fraction", deepEqual(previewToolArgs('{"n":12.'), { n: 12 }));
// 预览返回的是 JSON.parse 的任意值（通常是对象）；标量/ null 照实透出，不是对象也不报错
check("preview_scalar_string", previewToolArgs('"abc') === "abc");
check("preview_scalar_number", previewToolArgs("12") === 12);
check("preview_null", previewToolArgs("null") === null);
// 逐片累积：每来一片预览都反映「此刻可解析参数」（不等到收束）
{
  const acc = new ToolCallAccumulator();
  acc.start(0, "call_p", "Write");
  check("acc_preview_before_delta_empty_object", deepEqual(acc.preview(0)?.args, {}));
  acc.delta(0, '{"path":');
  check("acc_preview_after_key_colon", deepEqual(acc.preview(0)?.args, {}));
  acc.delta(0, '"/tmp/mk"');
  check("acc_preview_after_path_value", deepEqual(acc.preview(0)?.args, { path: "/tmp/mk" }));
  acc.delta(0, ',"content":"Hello');
  const pv = acc.preview(0);
  check("acc_preview_mid_string",
    pv !== undefined && pv.id === "call_p" && pv.name === "Write" && pv.contentIndex === 0 &&
    deepEqual(pv.args, { path: "/tmp/mk", content: "Hello" }));
  acc.delta(0, '"}');
  acc.end(0);
  // 收束后预览仍可读（done 块），且与 parseToolArgs 的最终值一致
  const fin = acc.finish();
  const finalArgs = parseToolArgs(fin[0].argsJson);
  check("acc_preview_after_end_matches_parse",
    finalArgs.ok === true && deepEqual(acc.preview(0)?.args, finalArgs.value) &&
    deepEqual(acc.preview(0)?.args, { path: "/tmp/mk", content: "Hello" }));
  check("acc_preview_unknown_index_undefined", acc.preview(7) === undefined);
}
// 交错并行块：两个 contentIndex 的预览互不串扰
{
  const acc = new ToolCallAccumulator();
  acc.start(0, "c0", "A");
  acc.start(1, "c1", "B");
  acc.delta(0, '{"x":');
  acc.delta(1, '{"y":"R');
  check("acc_preview_interleaved_0", deepEqual(acc.preview(0)?.args, {}));
  check("acc_preview_interleaved_1", deepEqual(acc.preview(1)?.args, { y: "R" }));
  acc.delta(0, "1}");
  check("acc_preview_interleaved_0_done", deepEqual(acc.preview(0)?.args, { x: 1 }));
  check("acc_preview_interleaved_1_still", deepEqual(acc.preview(1)?.args, { y: "R" }));
}
// 不可解析前缀 → undefined；后续片段能变可解析（预览不是判决，只是尽力）
{
  const acc = new ToolCallAccumulator();
  acc.start(0, "bad", "F");
  acc.delta(0, "@@@");
  check("acc_preview_unparseable_undefined", acc.preview(0) === undefined);
  // 随后补齐成合法 JSON：预览恢复
  const acc2 = new ToolCallAccumulator();
  acc2.start(0, "ok", "F");
  acc2.delta(0, '{"a":1}');
  check("acc_preview_recovers_on_valid", deepEqual(acc2.preview(0)?.args, { a: 1 }));
}
// 一致性总断言：一组完整 JSON 逐字节喂进累加器，末次预览 == parseToolArgs 的最终值
{
  const docs = ['{"a":1}', '[1,2,3]', '{"nested":{"x":[true,null,"s"]},"n":-2.5}', '{"s":"a\"b\\c"}'];
  let allOk = true;
  for (const doc of docs) {
    const acc = new ToolCallAccumulator();
    acc.start(0, "c", "F");
    for (const ch of doc) acc.delta(0, ch); // 逐字节喂入：最细粒度的流式
    acc.end(0);
    const fin = acc.finish();
    const parsed = parseToolArgs(fin[0].argsJson);
    const pv = acc.preview(0);
    if (!parsed.ok || pv === undefined || !deepEqual(pv.args, parsed.value)) allOk = false;
  }
  check("preview_equals_parse_on_complete_docs", allOk);
}

const ok = failures.length === 0;
print(
  JSON.stringify({
    kind: "selftest",
    suite: "stream-json",
    ok,
    failures,
    ...checks,
  }),
);
exit(ok ? 0 : 1);