// engine:crypto focused 自测（M5-a）：sha256 黄金向量（string / Uint8Array / 视图切片 /
// 空串）、RFC 4231 HMAC 向量（sha1/sha256/sha512 + 字节入参）、randomBytes 长度/类型/
// 参数校验/非确定性、错误面（类型错误 / 越界 / 未知算法可捕获）。经
// `harness run tests/crypto_selftest.js` 执行（e2e_test.py 断言）；结果以
// {"kind":"cryptoselftest",...} raw JSON 写 stdout（print）。
import { print } from "engine:runtime";
import { hmac, randomBytes, sha256 } from "engine:crypto";

function bytesOf(s) {
  const a = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i);
  return a;
}

function throws(fn) {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}

const r = { kind: "cryptoselftest" };

// ---- sha256 黄金向量（FIPS 180 已知值）----
r.sha256Abc =
  sha256("abc") === "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
r.sha256Empty =
  sha256("") === "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
r.sha256Bytes = sha256(bytesOf("abc")) === sha256("abc");
// TypedArray 视图切片（subarray 的 byte_offset/byte_length 必须正确参与）
const padded = new Uint8Array(5);
padded.set(bytesOf("abc"), 1);
r.sha256View = sha256(padded.subarray(1, 4)) === sha256("abc");

// ---- RFC 4231 test case 2（key "Jefe" / data "what do ya want for nothing?"）----
const JEFE_KEY = "Jefe";
const JEFE_DATA = "what do ya want for nothing?";
r.hmac256 =
  hmac(JEFE_KEY, JEFE_DATA) ===
  "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843";
r.hmac256Explicit =
  hmac(JEFE_KEY, JEFE_DATA, "sha256") === hmac(JEFE_KEY, JEFE_DATA);
r.hmac512 =
  hmac(JEFE_KEY, JEFE_DATA, "sha512") ===
  "164b7a7bfcf819e2e395fbe73b56e0a387bd64222e831fd610270cd7ea2505549758bf75c05a994a6d034f65f8f0e6fdcaeab1a34d4a6b4b636e070a38bce737";
r.hmac1 =
  hmac(JEFE_KEY, JEFE_DATA, "sha1") === "effcdf6ae5eb2fa2d27416d5f184df9c259a7c79";
// 字节入参（教科书向量：key="key" / data="The quick brown fox..."）
r.hmacBytes =
  hmac(bytesOf("key"), bytesOf("The quick brown fox jumps over the lazy dog")) ===
  "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8";

// ---- randomBytes：长度 / 类型 / 非确定性 / 参数校验 ----
const a1 = randomBytes(32);
const a2 = randomBytes(32);
r.rbLen = a1 instanceof Uint8Array && a1.length === 32;
r.rbDiff = a1.join(",") !== a2.join(",");  // 32 字节碰撞概率可忽略
r.rbZero = randomBytes(0).length === 0;
r.rbErrNegative = throws(() => randomBytes(-1));
r.rbErrFraction = throws(() => randomBytes(1.5));
r.rbErrHuge = throws(() => randomBytes((1 << 24) + 1));  // 上限 16MiB

// ---- 错误面：可捕获 ----
r.shaErrType = throws(() => sha256(42));
r.hmacErrAlg = throws(() => hmac("k", "d", "md5"));
r.hmacErrArgs = throws(() => hmac("only-key"));

const ok =
  r.sha256Abc && r.sha256Empty && r.sha256Bytes && r.sha256View &&
  r.hmac256 && r.hmac256Explicit && r.hmac512 && r.hmac1 && r.hmacBytes &&
  r.rbLen && r.rbDiff && r.rbZero && r.rbErrNegative && r.rbErrFraction &&
  r.rbErrHuge && r.shaErrType && r.hmacErrAlg && r.hmacErrArgs;
print(JSON.stringify({ ...r, ok }));
