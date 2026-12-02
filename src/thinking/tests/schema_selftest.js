// 编译型 JSON-Schema 校验器纯函数自测（M14-a）：type（含类型数组）/ required / 嵌套
// properties / items / enum / const / additionalProperties（false 与 schema）/ 数值/长度/条数
// 边界 / pattern / nullable / 多错误收集 / 未知关键字忽略 / 验证器复用 / 宽松 schema 容错。
// 经 `harness run tests/schema_selftest.js` 执行（ctest schema）；结果以
// {"kind":"selftest","suite":"schema",...} raw JSON 写 stdout。
// 沙箱内可执行本身即证明实现无 eval/new Function（QuickJS 关闭动态代码生成）。
import { exit, print } from "engine:runtime";
import { compile, validateValue } from "../business/schema.js";

const failures = [];
const checks = {};
function check(name, cond) {
  checks[name] = cond === true;
  if (!checks[name]) failures.push(name);
}

// ---- 1. type：单类型 / 不匹配路径与期望文案 ----

const strSchema = compile({ type: "string" });
const badType = strSchema(42);
check("type_string_ok", strSchema("hi").valid === true);
check(
  "type_mismatch_error",
  badType.valid === false && badType.errors.length === 1 &&
    badType.errors[0] === "/: expected string, got number",
);
check("type_integer_ok", compile({ type: "integer" })(7).valid === true);
check("type_integer_rejects_fraction", compile({ type: "integer" })(7.5).valid === false);
check(
  "type_object_rejects_array",
  compile({ type: "object" })([]).errors[0] === "/: expected object, got array",
);
check(
  "type_object_rejects_null",
  compile({ type: "object" })(null).errors[0] === "/: expected object, got null",
);
check("type_boolean_ok", compile({ type: "boolean" })(false).valid === true);
check("type_null_ok", compile({ type: "null" })(null).valid === true);

// ---- 2. required / properties：根与嵌套路径 ----

const citySchema = compile({
  type: "object",
  properties: { city: { type: "string" }, days: { type: "integer" } },
  required: ["city"],
});
check("required_present_ok", citySchema({ city: "Paris" }).valid === true);
const missing = citySchema({ days: 2 });
check(
  "required_missing_error",
  missing.valid === false && missing.errors[0] === '/: missing required property "city"',
);
check(
  "property_nested_type_path",
  citySchema({ city: "Paris", days: "two" }).errors[0] === "/days: expected integer, got string",
);

const addressSchema = compile({
  type: "object",
  properties: {
    address: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    },
  },
});
check("nested_ok", addressSchema({ address: { city: "Paris" } }).valid === true);
check(
  "nested_missing_error",
  addressSchema({ address: {} }).errors[0] === '/address: missing required property "city"',
);

// ---- 3. items：逐元素校验 + 下标路径 ----

const intArray = compile({ type: "array", items: { type: "integer" } });
check("items_ok", intArray([1, 2, 3]).valid === true);
check(
  "items_error_index_path",
  intArray([1, "x", 3]).errors[0] === "/1: expected integer, got string",
);

// ---- 4. enum / const：JSON 深比较 ----

const enumSchema = compile({ enum: ["a", "b"] });
check("enum_ok", enumSchema("a").valid === true);
check(
  "enum_error",
  enumSchema("c").errors[0] === '/: expected one of ["a","b"], got "c"',
);
const enumObjects = compile({ enum: [{ a: 1, b: [2] }] });
check("enum_deep_equal_key_order", enumObjects({ b: [2], a: 1 }).valid === true);
check("enum_deep_equal_mismatch", enumObjects({ a: 1, b: [3] }).valid === false);

const constSchema = compile({ const: 42 });
check("const_ok", constSchema(42).valid === true);
check("const_error", constSchema(43).errors[0] === "/: expected constant 42, got 43");

// ---- 5. additionalProperties：false 拒绝 / schema 校验未声明属性 ----

const closed = compile({
  type: "object",
  properties: { a: { type: "number" } },
  additionalProperties: false,
});
check("additional_false_ok", closed({ a: 1 }).valid === true);
check(
  "additional_false_rejects_extra",
  closed({ a: 1, extra: 2 }).errors[0] === "/extra: additional property not allowed",
);
const typedExtra = compile({
  type: "object",
  properties: { a: { type: "number" } },
  additionalProperties: { type: "string" },
});
check("additional_schema_ok", typedExtra({ a: 1, b: "ok" }).valid === true);
check(
  "additional_schema_validates",
  typedExtra({ a: 1, b: 2 }).errors[0] === "/b: expected string, got number",
);

// ---- 6. 数值 / 长度 / 条数边界与 exclusive 变体 ----

const range = compile({ type: "number", minimum: 1, maximum: 5 });
check("bounds_ok", range(3).valid === true);
check("bounds_min", range(0).errors[0] === "/: expected >= 1, got 0");
check("bounds_max", range(6).errors[0] === "/: expected <= 5, got 6");
const exclusive = compile({ type: "number", exclusiveMinimum: 1, exclusiveMaximum: 5 });
check("exclusive_ok", exclusive(2).valid === true);
check("exclusive_min", exclusive(1).errors[0] === "/: expected > 1, got 1");
check("exclusive_max", exclusive(5).errors[0] === "/: expected < 5, got 5");

const lengths = compile({ type: "string", minLength: 2, maxLength: 3 });
check("length_ok", lengths("abc").valid === true && lengths("ab").valid === true);
check("min_length", lengths("a").errors[0] === "/: expected length >= 2, got 1");
check("max_length", lengths("abcd").errors[0] === "/: expected length <= 3, got 4");

const counts = compile({ type: "array", minItems: 2, maxItems: 3 });
check("counts_ok", counts([1, 2]).valid === true && counts([1, 2, 3]).valid === true);
check("min_items", counts([1]).errors[0] === "/: expected at least 2 items, got 1");
check("max_items", counts([1, 2, 3, 4]).errors[0] === "/: expected at most 3 items, got 4");

// ---- 7. pattern（RegExp，无 flags；非全局故重复 test 稳定）----

const pattern = compile({ type: "string", pattern: "^[a-z]+$" });
check("pattern_ok", pattern("abc").valid === true);
check(
  "pattern_error",
  pattern("ABC").valid === false && pattern("ABC").errors[0].includes("does not match pattern"),
);
check("pattern_reuse_stable", pattern("abc").valid === true && pattern("abc").valid === true);

// ---- 8. type 数组 / nullable ----

const nullableString = compile({ type: ["string", "null"] });
check("type_array_string", nullableString("x").valid === true);
check("type_array_null", nullableString(null).valid === true);
check(
  "type_array_error",
  nullableString(1).errors[0] === "/: expected string | null, got number",
);
const nullable = compile({ type: "string", nullable: true });
check("nullable_null_ok", nullable(null).valid === true);
check("nullable_still_checks_type", nullable(1).valid === false);

// ---- 9. 多错误一次收集（不短路）+ 未知关键字忽略 ----

const multi = compile({
  type: "object",
  properties: { a: { type: "string" }, b: { type: "integer" } },
  required: ["c"],
});
const multiResult = multi({ a: 1, b: "x" });
check(
  "multiple_errors_collected",
  multiResult.valid === false && multiResult.errors.length === 3 &&
    multiResult.errors.includes("/a: expected string, got number") &&
    multiResult.errors.includes("/b: expected integer, got string") &&
    multiResult.errors.includes('/: missing required property "c"'),
);

check(
  "unknown_keyword_ignored",
  compile({ type: "string", "x-custom": { anything: true } })("ok").valid === true &&
    compile({ title: "no constraints", description: "d" })(12345).valid === true,
);

// ---- 10. 宽松 schema：true/false/非对象；验证器复用无状态 ----

check("schema_true_accepts", compile(true)({ any: 1 }).valid === true);
check("schema_false_rejects", compile(false)("x").valid === false);
check("schema_non_object_accepts", compile("loose-shape")({ a: 1 }).valid === true);
const reused = compile({ type: "string" });
const first = reused(1);
const second = reused(2);
check(
  "validator_reuse_independent",
  first !== second && first.errors.length === 1 && second.errors.length === 1 &&
    first.errors !== second.errors,
);
check(
  "no_dynamic_codegen",
  !String(compile).includes("new Function") && !String(compile).includes("eval("),
);

// ---- 11. validateValue 便捷入口 ----

check("validate_value_valid", validateValue({ type: "number" }, 3).valid === true);
check("validate_value_invalid", validateValue({ type: "number" }, "x").valid === false);

const ok = failures.length === 0;
print(JSON.stringify({ kind: "selftest", suite: "schema", ok, failures, ...checks }));
exit(ok ? 0 : 1);
