// engine:crypto 能力（M5-a）：机制原语——随机字节 / SHA-256 / HMAC。macOS CommonCrypto
// （libSystem 自带，无需额外链接）；Linux OpenSSL EVP（libcrypto 系统标配，CMake 按
// 平台链 OpenSSL::Crypto，见本目录 CMakeLists）。全部同步执行（CPU 级微秒操作，
// 无 I/O 等待，不值得异步桥接）。
//   randomBytes(n) → Uint8Array（系统 CSPRNG：CCRandomGenerateBytes / RAND_bytes）
//   sha256(data)   → 小写 hex（CC_SHA256 / EVP_Digest；data: string（UTF-8 字节）| TypedArray | ArrayBuffer）
//   hmac(key, data, alg?) → 小写 hex（CCHmac / EVP_MAC；alg 缺省 sha256）
// JS buffer 读取：借用指针在本次调用内即刻消费（中途无 JS 执行），TypedArray 视图
// （subarray）经 GetTypedArrayBuffer 的 byte_offset/byte_length 正确切片。
// 两后端的 JS 可见契约逐字段一致（算法五档、小写 hex、Uint8Array 拷贝语义）。
#include "harness/boundary/ffi.h"
#include "harness/harness.h"

#if defined(__APPLE__)
#include <CommonCrypto/CommonCrypto.h>
#include <CommonCrypto/CommonRandom.h>
#define THINKING_CRYPTO_COMMONCRYPTO 1
#elif defined(__linux__)
#include <openssl/core_names.h>
#include <openssl/evp.h>
#include <openssl/params.h>
#include <openssl/rand.h>
#define THINKING_CRYPTO_OPENSSL 1
#else
#error "engine:crypto: no backend for this platform (Darwin=CommonCrypto, Linux=OpenSSL EVP)"
#endif

#include <cstdint>
#include <cstring>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace harness {

namespace {

constexpr size_t kMaxRandomBytes = 16 << 20;  // 单次随机字节上限（防手误刷爆内存）

// 借用式字节读取：string → UTF-8 字节；ArrayBuffer / TypedArray 视图 → 底层切片。
// 指针仅在本次 C 调用内有效（无 JS 重入）；string 路径的 JS_ToCString 返回值由析构
// 统一释放（RAII，杜绝早退路径泄漏）。
class BytesOf {
public:
    explicit BytesOf(JSContext *ctx) : ctx_(ctx) {}
    ~BytesOf() {
        if (cstr_) JS_FreeCString(ctx_, cstr_);
    }
    BytesOf(const BytesOf &) = delete;
    BytesOf &operator=(const BytesOf &) = delete;

    bool Init(JSValueConst v) {
        if (JS_IsString(v)) {
            size_t len = 0;
            const char *s = JS_ToCStringLen(ctx_, &len, v);
            if (!s) return false;  // 转换异常透传
            ptr_ = boundary::ffi::bytesOf(s);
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
    JSContext *ctx_;
    const uint8_t *ptr_ = nullptr;
    size_t len_ = 0;
    size_t total_ = 0;
    const char *cstr_ = nullptr;
};

std::string ToHex(const uint8_t *md, size_t n) {
    static constexpr char kHex[] = "0123456789abcdef";
    std::string out(n * 2, '\0');
    for (size_t i = 0; i < n; i++) {
        out[i * 2] = kHex[md[i] >> 4];
        out[i * 2 + 1] = kHex[md[i] & 0x0f];
    }
    return out;
}

// ---- hmac 档位归一：五档算法名 + 摘要长度（两后端共用；后端自行映射各自 API）----
struct HmacAlgSpec {
    const char *name;
    size_t md_len;
#if THINKING_CRYPTO_COMMONCRYPTO
    CCHmacAlgorithm cc_alg;
#endif
};

constexpr HmacAlgSpec kHmacAlgs[] = {
#if THINKING_CRYPTO_COMMONCRYPTO
    {"sha1", 20, kCCHmacAlgSHA1},     {"sha224", 28, kCCHmacAlgSHA224},
    {"sha256", 32, kCCHmacAlgSHA256}, {"sha384", 48, kCCHmacAlgSHA384},
    {"sha512", 64, kCCHmacAlgSHA512},
#elif THINKING_CRYPTO_OPENSSL
    {"sha1", 20}, {"sha224", 28}, {"sha256", 32}, {"sha384", 48}, {"sha512", 64},
#endif
};

// ---- 平台后端：返回 false = 实现/熵不可用（调用方转 JS Error）----
#if THINKING_CRYPTO_COMMONCRYPTO

bool BackendRandomBytes(uint8_t *out, size_t n) {
    return n == 0 || CCRandomGenerateBytes(out, n) == kCCSuccess;
}

bool BackendSha256(const uint8_t *data, size_t n, uint8_t md[32]) {
    CC_SHA256(data, static_cast<CC_LONG>(n), md);
    return true;
}

bool BackendHmac(const HmacAlgSpec &spec, const uint8_t *key, size_t key_len, const uint8_t *data,
                 size_t data_len, uint8_t *md) {
    CCHmac(spec.cc_alg, key, key_len, data, data_len, md);
    return true;
}

#elif THINKING_CRYPTO_OPENSSL

bool BackendRandomBytes(uint8_t *out, size_t n) {
    // 上限 16MB 已在入口校验，int 转型无越界
    return n == 0 || RAND_bytes(out, static_cast<int>(n)) == 1;
}

bool BackendSha256(const uint8_t *data, size_t n, uint8_t md[32]) {
    unsigned int mdlen = 0;
    // EVP_Digest 一次性接口（3.x/4.x 稳定面）；EVP_sha256() 按名取方法对象
    return EVP_Digest(data, n, md, &mdlen, EVP_sha256(), nullptr) == 1 && mdlen == 32;
}

bool BackendHmac(const HmacAlgSpec &spec, const uint8_t *key, size_t key_len, const uint8_t *data,
                 size_t data_len, uint8_t *md, size_t md_len) {
    bool ok = false;
    // EVP_MAC fetch API（3.x 引入的稳定面；4.x 移除了旧 HMAC() 一步式接口）
    EVP_MAC *mac = EVP_MAC_fetch(nullptr, "HMAC", nullptr);
    EVP_MAC_CTX *ctx = mac != nullptr ? EVP_MAC_CTX_new(mac) : nullptr;
    if (ctx != nullptr) {
        OSSL_PARAM params[2];
        params[0] = OSSL_PARAM_construct_utf8_string(OSSL_MAC_PARAM_DIGEST,
                                                     const_cast<char *>(spec.name), 0);
        params[1] = OSSL_PARAM_construct_end();
        size_t out_len = md_len;
        if (EVP_MAC_init(ctx, key_len > 0 ? key : nullptr, key_len, params) == 1 &&
            (data_len == 0 || EVP_MAC_update(ctx, data, data_len) == 1) &&
            EVP_MAC_final(ctx, md, &out_len, md_len) == 1 && out_len == md_len) {
            ok = true;
        }
    }
    EVP_MAC_CTX_free(ctx);
    EVP_MAC_free(mac);
    return ok;
}

#endif

bool AlgFromJS(JSContext *ctx, JSValueConst v, const HmacAlgSpec **spec) {
    // 缺省 sha256；识别五档算法名
    if (JS_IsUndefined(v) || JS_IsNull(v)) {
        *spec = &kHmacAlgs[2];
        return true;
    }
    size_t len = 0;
    const char *s = JS_ToCStringLen(ctx, &len, v);
    if (!s) return false;
    std::string_view name(s, len);
    bool ok = false;
    for (const auto &alg : kHmacAlgs) {
        if (name == alg.name) {
            *spec = &alg;
            ok = true;
            break;
        }
    }
    JS_FreeCString(ctx, s);
    if (!ok) JS_ThrowTypeError(ctx, "hmac: alg must be sha1|sha224|sha256|sha384|sha512");
    return ok;
}

JSValue CryptoRandomBytes(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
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
    if (!BackendRandomBytes(buf.data(), len)) {
        JSValue err = JS_NewError(ctx);
        JS_SetPropertyStr(ctx, err, "message",
                          JS_NewString(ctx, "randomBytes: entropy unavailable"));
        return JS_Throw(ctx, err);
    }
    return JS_NewUint8ArrayCopy(ctx, buf.data(), len);
}

JSValue CryptoSha256(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "sha256(data) requires data");
    BytesOf b(ctx);
    if (!b.Init(argv[0])) return JS_EXCEPTION;
    std::span<const uint8_t> data = b.get();
    if (data.size() >
        0xffffffffu) {  // CommonCrypto 摘要入参为 CC_LONG(uint32)；OpenSSL 同上限保守共用
        return JS_ThrowTypeError(ctx, "sha256: data too large");
    }
    uint8_t md[32];
    if (!BackendSha256(data.data(), data.size(), md)) {
        JSValue err = JS_NewError(ctx);
        JS_SetPropertyStr(ctx, err, "message", JS_NewString(ctx, "sha256: backend failure"));
        return JS_Throw(ctx, err);
    }
    return JS_NewString(ctx, ToHex(md, 32).c_str());
}

JSValue CryptoHmac(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 2) return JS_ThrowTypeError(ctx, "hmac(key, data, alg?) requires key and data");
    const HmacAlgSpec *spec = nullptr;
    if (!AlgFromJS(ctx, argc > 2 ? argv[2] : JS_UNDEFINED, &spec)) return JS_EXCEPTION;
    BytesOf key(ctx);
    if (!key.Init(argv[0])) return JS_EXCEPTION;
    BytesOf data(ctx);
    if (!data.Init(argv[1])) return JS_EXCEPTION;
    // 借用指针生命周期覆盖整个同步计算；析构统一释放 string 转换产物
    uint8_t md[64];  // 最长档缓冲（sha512）
#if THINKING_CRYPTO_COMMONCRYPTO
    if (!BackendHmac(*spec, key.get().data(), key.get().size(), data.get().data(),
                     data.get().size(), md)) {
        return JS_EXCEPTION;
    }
#elif THINKING_CRYPTO_OPENSSL
    if (!BackendHmac(*spec, key.get().data(), key.get().size(), data.get().data(),
                     data.get().size(), md, spec->md_len)) {
        JSValue err = JS_NewError(ctx);
        JS_SetPropertyStr(ctx, err, "message", JS_NewString(ctx, "hmac: backend failure"));
        return JS_Throw(ctx, err);
    }
#endif
    return JS_NewString(ctx, ToHex(md, spec->md_len).c_str());
}

int CryptoInit(JSContext *ctx, JSModuleDef *m) {
    JS_SetModuleExport(ctx, m, "randomBytes",
                       JS_NewCFunction(ctx, CryptoRandomBytes, "randomBytes", 1));
    JS_SetModuleExport(ctx, m, "sha256", JS_NewCFunction(ctx, CryptoSha256, "sha256", 1));
    JS_SetModuleExport(ctx, m, "hmac", JS_NewCFunction(ctx, CryptoHmac, "hmac", 3));
    return 0;
}

}  // namespace

JSModuleDef *LoadCryptoModule(JSContext *ctx, const char *name) {
    JSModuleDef *m = JS_NewCModule(ctx, name, CryptoInit);
    if (!m) return nullptr;
    JS_AddModuleExport(ctx, m, "randomBytes");
    JS_AddModuleExport(ctx, m, "sha256");
    JS_AddModuleExport(ctx, m, "hmac");
    return m;
}

}  // namespace harness
