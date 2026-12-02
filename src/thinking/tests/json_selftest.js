// engine:json focused 自测（M5-a）：parse 句柄 + get 按 JSONPointer 取值（嵌套/数组索引/
// 各标量类型/null）、extract 批量、materialize 全量物化（与 JSON.parse 规范化 roundtrip
// 等值 + 类型正确）、RFC 6901 ~0/~1 转义、错误面（语法错误 / 指针不存在 / 非句柄 /
// 非字符串指针全部可捕获）。经 `harness run tests/json_selftest.js` 执行（e2e_test.py
// 断言）；结果以 {"kind":"jsonselftest",...} raw JSON 写 stdout（print）。
import { print } from "engine:runtime";
import { extract, get, materialize, parse } from "engine:json";

function throws(fn) {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}

const r = { kind: "jsonselftest" };

const SRC =
  '{"messages":[{"role":"user","content":"hi","scores":[1,2,3.5],"meta":null}],' +
  '"ok":true,"count":123456789012345,"neg":-42,"pi":3.25,"nested":{"a":{"b":{"c":"deep"}}}}';
const doc = parse(SRC);

// ---- get：指针取值 + 类型正确性 ----
r.getStr = get(doc, "/messages/0/content") === "hi";
r.getNested = get(doc, "/nested/a/b/c") === "deep";
r.getInt = get(doc, "/count") === 123456789012345;
r.getNeg = get(doc, "/neg") === -42;
r.getDouble = get(doc, "/pi") === 3.25 && get(doc, "/messages/0/scores/2") === 3.5;
r.getBool = get(doc, "/ok") === true;
r.getNull = get(doc, "/messages/0/meta") === null;
r.getArr = JSON.stringify(get(doc, "/messages/0/scores")) === "[1,2,3.5]";
const nestedObj = get(doc, "/nested");
r.getObj = nestedObj !== null && typeof nestedObj === "object" && nestedObj.a.b.c === "deep";

// ---- extract：批量（一次 FFI 多路取值）----
r.extract =
  JSON.stringify(extract(doc, ["/messages/0/content", "/ok", "/neg"])) === '["hi",true,-42]';

// ---- materialize：全量物化（与 JSON.parse 规范化等值 + 类型）----
const m = materialize(doc);
r.roundtrip = JSON.stringify(m) === JSON.stringify(JSON.parse(SRC));
r.roundtripTypes =
  typeof m.pi === "number" && m.pi === 3.25 &&
  Array.isArray(m.messages) && m.messages.length === 1 &&
  m.ok === true && m.count === 123456789012345 &&
  m.messages[0].meta === null && typeof m.nested === "object";

// ---- RFC 6901 转义（~1 → /，~0 → ~）----
const doc2 = parse('{"a/b":"slash","m~n":"tilde"}');
r.escape = get(doc2, "/a~1b") === "slash" && get(doc2, "/m~0n") === "tilde";

// ---- 错误面：可捕获 ----
r.parseErr = throws(() => parse("{nope"));
r.getErrMissing = throws(() => get(doc, "/nope"));
r.getErrRange = throws(() => get(doc, "/messages/0/scores/9"));
r.getErrType = throws(() => get(doc, "/count/xyz"));  // 标量下再走指针
r.handleErr = throws(() => get({}, "/x"));
r.pointerErr = throws(() => get(doc, "no-slash"));
r.extractErr = throws(() => extract(doc, ["/ok", "/nope"]));

const ok =
  r.getStr && r.getNested && r.getInt && r.getNeg && r.getDouble && r.getBool &&
  r.getNull && r.getArr && r.getObj && r.extract && r.roundtrip &&
  r.roundtripTypes && r.escape && r.parseErr && r.getErrMissing && r.getErrRange &&
  r.getErrType && r.handleErr && r.pointerErr && r.extractErr;
print(JSON.stringify({ ...r, ok }));
