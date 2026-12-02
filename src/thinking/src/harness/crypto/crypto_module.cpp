// engine:crypto 能力（M5-a）：机制原语——随机字节 / SHA-256 / HMAC。macOS CommonCrypto
// （libSystem 自带，无需额外链接；非 Apple 平台显式报错）。全部同步执行（CPU 级微秒操作，
// 无 I/O 等待，不值得异步桥接）。
//   randomBytes(n) → Uint8Array（CCRandomGenerateBytes，系统 CSPRNG）
//   sha256(data)   → 小写 hex（CC_SHA256；data: string（UTF-8 字节）| TypedArray | ArrayBuffer）
//   hmac(key, data, alg?) → 小写 hex（CCHmac；alg 缺省 sha256）
// JS buffer 读取：借用指针在本次调用内即刻消费（中途无 JS 执行），TypedArray 视图
// （subarray）经 GetTypedArrayBuffer 的 byte_offset/byte_length 正确切片。
#include "harness/harness.h"

#if !defined(__APPLE__)
#error "engine:crypto requires Darwin (CommonCrypto)"
#endif

#include <CommonCrypto/CommonCrypto.h>
#include <CommonCrypto/CommonRandom.h>

#include <cstdint>
#include <cstring>
#include <span>
#include <string>
#include <vector>

namespace harness {

namespace {

constexpr size_t kMaxRandomBytes = 16 << 20;  // 单次随机字节上限（防手误刷爆内存）

// 借用式字节读取：string → UTF-8 字节；ArrayBuffer / TypedArray 视图 → 底层切片。
// 指针仅在本次 C 调用内有效（无 JS 重入）；string 路径的 JS_ToCString 返回值由析构
// 统一释放（RAII，杜绝早退路径泄漏）。
class BytesOf {
public:
    explicit BytesOf(JSContext* ctx) : ctx_(ctx) {}
    ~BytesOf() {
        if (cstr_) JS_FreeCString(ctx_, cstr_);
    }
    BytesOf(const BytesOf&) = delete;
    BytesOf& operator=(const BytesOf&) = delete;

    bool Init(JSValueConst v) {
        if (JS_IsString(v)) {
            size_t len = 0;
            const char* s = JS_ToCStringLen(ctx_, &len, v);
            if (!s) return false;  // 转换异常透传
            ptr_ = reinterpret_cast<const uint8_t*>(s);
            len_ = len;
            cstr_ = s;
            return true;
        }
        if (JS_IsArrayBuffer(v)) {
            ptr_ = JS_GetArrayBuffer(ctx_, &len_, v);
            return ptr_ != nullptr;  // detached → 抛异常
        }
        if (JS_GetTypedArrayType(v) >= 0) {  // 任意 TypedArray 视图
            size_t off = 0;
            JSValue buf = JS_GetTypedArrayBuffer(ctx_, v, &off, &len_, nullptr);
            if (JS_IsException(buf)) return false;
            ptr_ = JS_GetArrayBuffer(ctx_, &total_, buf);
            JS_FreeValue(ctx_, buf);
            if (!ptr_) return false;
            ptr_ += off;
            return true;
        }
        JS_ThrowTypeError(ctx_, "expected string, TypedArray or ArrayBuffer");
        return false;
    }

    std::span<const uint8_t> get() const { return {ptr_, len_}; }

private:
    JSContext* ctx_;
    const uint8_t* ptr_ = nullptr;
    size_t len_ = 0;
    size_t total_ = 0;
    const char* cstr_ = nullptr;
};

std::string ToHex(const uint8_t* md, size_t n) {
    static constexpr char kHex[] = "0123456789abcdef";
    std::string out(n * 2, '\0');
    for (size_t i = 0; i < n; i++) {
        out[i * 2] = kHex[md[i] >> 4];
        out[i * 2 + 1] = kHex[md[i] & 0x0f];
    }
    return out;
}

JSValue CryptoRandomBytes(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "randomBytes(n) requires n");
    double n = 0;
    if (JS_ToFloat64(ctx, &n, argv[0]) < 0) return JS_EXCEPTION;
    // 非负整数且不超上限（NaN/Infinity/负数/小数一律拒绝；上限先行短路，防越界转型）
    if (!(n >= 0) || n > static_cast<double>(kMaxRandomBytes) ||
        n != static_cast<double>(static_cast<uint64_t>(n))) {
        return JS_ThrowTypeError(ctx, "randomBytes: n must be an integer in [0, 16777216]");
    }
    size_t len = static_cast<size_t>(n);
    std::vector<uint8_t> buf(len);
    if (len > 0) {
        if (CCRandomGenerateBytes(buf.data(), len) != kCCSuccess) {
            JSValue err = JS_NewError(ctx);
            JS_SetPropertyStr(ctx, err, "message", JS_NewString(ctx, "randomBytes: entropy unavailable"));
            return JS_Throw(ctx, err);
        }
    }
    return JS_NewUint8ArrayCopy(ctx, buf.data(), len);
}

JSValue CryptoSha256(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "sha256(data) requires data");
    BytesOf b(ctx);
    if (!b.Init(argv[0])) return JS_EXCEPTION;
    std::span<const uint8_t> data = b.get();
    if (data.size() > 0xffffffffu) {  // CC_SHA256 长度为 CC_LONG(uint32)
        return JS_ThrowTypeError(ctx, "sha256: data too large");
    }
    uint8_t md[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(data.data(), static_cast<CC_LONG>(data.size()), md);
    return JS_NewString(ctx, ToHex(md, CC_SHA256_DIGEST_LENGTH).c_str());
}

bool AlgFromJS(JSContext* ctx, JSValueConst v, CCHmacAlgorithm* alg, size_t* md_len) {
    // 缺省 sha256；识别五档算法名
    if (JS_IsUndefined(v) || JS_IsNull(v)) {
        *alg = kCCHmacAlgSHA256;
        *md_len = CC_SHA256_DIGEST_LENGTH;
        return true;
    }
    size_t len = 0;
    const char* s = JS_ToCStringLen(ctx, &len, v);
    if (!s) return false;
    std::string_view name(s, len);
    bool ok = true;
    if (name == "sha1") {
        *alg = kCCHmacAlgSHA1;
        *md_len = CC_SHA1_DIGEST_LENGTH;
    } else if (name == "sha224") {
        *alg = kCCHmacAlgSHA224;
        *md_len = CC_SHA224_DIGEST_LENGTH;
    } else if (name == "sha256") {
        *alg = kCCHmacAlgSHA256;
        *md_len = CC_SHA256_DIGEST_LENGTH;
    } else if (name == "sha384") {
        *alg = kCCHmacAlgSHA384;
        *md_len = CC_SHA384_DIGEST_LENGTH;
    } else if (name == "sha512") {
        *alg = kCCHmacAlgSHA512;
        *md_len = CC_SHA512_DIGEST_LENGTH;
    } else {
        ok = false;
    }
    JS_FreeCString(ctx, s);
    if (!ok) JS_ThrowTypeError(ctx, "hmac: alg must be sha1|sha224|sha256|sha384|sha512");
    return ok;
}

JSValue CryptoHmac(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
    if (argc < 2) return JS_ThrowTypeError(ctx, "hmac(key, data, alg?) requires key and data");
    CCHmacAlgorithm alg = kCCHmacAlgSHA256;
    size_t md_len = 0;
    if (!AlgFromJS(ctx, argc > 2 ? argv[2] : JS_UNDEFINED, &alg, &md_len)) return JS_EXCEPTION;
    BytesOf key(ctx);
    if (!key.Init(argv[0])) return JS_EXCEPTION;
    BytesOf data(ctx);
    if (!data.Init(argv[1])) return JS_EXCEPTION;
    // 借用指针生命周期覆盖整个同步计算；析构统一释放 string 转换产物
    uint8_t md[CC_SHA512_DIGEST_LENGTH];  // 最长档缓冲
    CCHmac(alg, key.get().data(), key.get().size(), data.get().data(), data.get().size(), md);
    return JS_NewString(ctx, ToHex(md, md_len).c_str());
}

int CryptoInit(JSContext* ctx, JSModuleDef* m) {
    JS_SetModuleExport(ctx, m, "randomBytes", JS_NewCFunction(ctx, CryptoRandomBytes, "randomBytes", 1));
    JS_SetModuleExport(ctx, m, "sha256", JS_NewCFunction(ctx, CryptoSha256, "sha256", 1));
    JS_SetModuleExport(ctx, m, "hmac", JS_NewCFunction(ctx, CryptoHmac, "hmac", 3));
    return 0;
}

}  // namespace

JSModuleDef* LoadCryptoModule(JSContext* ctx, const char* name) {
    JSModuleDef* m = JS_NewCModule(ctx, name, CryptoInit);
    if (!m) return nullptr;
    JS_AddModuleExport(ctx, m, "randomBytes");
    JS_AddModuleExport(ctx, m, "sha256");
    JS_AddModuleExport(ctx, m, "hmac");
    return m;
}

}  // namespace harness
