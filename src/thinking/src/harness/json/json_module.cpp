// engine:json 能力（M5-a）：大 JSON 结构化抽取原语（simdjson DOM）。面向 agent 从
// LLM 响应 / wire 载荷按 JSONPointer 批量取值的场景：
//   parse(text) → 文档句柄（opaque JSClass，finalizer 释放 parser，杜绝泄漏）
//   get(handle, pointer) → 指针处 JS 值（RFC 6901，如 "/messages/0/content"）
//   extract(handle, pointers[]) → 值数组（一次句柄解析多路取值，摊薄 FFI/解析成本）
//   materialize(handle) → 全量 JS 值（element → JSValue 递归转换）
// 解析/指针错误全部可捕获（PlainError）；DOM element 指向 parser 内部缓冲，故句柄
// 同时持有两者（JsonDoc 一体两字段）。所有转换在 loop 线程同步完成（simdjson 微秒级）。
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>

#include "harness/boundary/qjs.h"
#include "harness/harness.h"
#include "simdjson.h"

namespace harness {

namespace {

// 句柄：parser 持有解析缓冲（含 SIMD 填充），root 指向其中——必须同生共死。
struct JsonDoc {
    simdjson::dom::parser parser;
    simdjson::dom::element root;
};

JsonDoc *DocOf(JSContext *ctx, JSValueConst v) {
    const JSClassID id = RuntimeClassId(JS_GetRuntime(ctx), HarnessClassSlot::JsonDoc);
    return boundary::quickjs::borrowOpaque<JsonDoc>(v, id);
}

JSValue PlainError(JSContext *ctx, const std::string &msg) {
    JSValue err = JS_NewError(ctx);  // PlainError（可捕获）
    JS_SetPropertyStr(ctx, err, "message", JS_NewString(ctx, msg.c_str()));
    return err;
}

JSValue SimdjsonError(JSContext *ctx, const std::string &what, simdjson::error_code err) {
    return PlainError(ctx, what + ": " + simdjson::error_message(err));
}

// ---- simdjson dom element → JSValue 递归转换 ----
// 类型已按 el.type() 分派，取值 .get() 在此不可失败（(void) 消费 nodiscard 返回）。
// 数字统一为 JS number：INT64 走 JS_NewInt64（<2^53 精确，与 JSON.parse 语义一致），
// UINT64 超 int64 范围时降级 Float64（精度换类型一致，big-int 语义留待业务层）。
JSValue ElToJS(JSContext *ctx, simdjson::dom::element el) {
    switch (el.type()) {
        case simdjson::dom::element_type::NULL_VALUE:
            return JS_NULL;
        case simdjson::dom::element_type::BOOL: {
            bool b = false;
            (void)el.get_bool().get(b);
            return JS_NewBool(ctx, b);
        }
        case simdjson::dom::element_type::INT64: {
            int64_t i = 0;
            (void)el.get_int64().get(i);
            return JS_NewInt64(ctx, i);
        }
        case simdjson::dom::element_type::UINT64: {
            uint64_t u = 0;
            (void)el.get_uint64().get(u);
            if (u <= static_cast<uint64_t>(INT64_MAX))
                return JS_NewInt64(ctx, static_cast<int64_t>(u));
            return JS_NewFloat64(ctx, static_cast<double>(u));
        }
        case simdjson::dom::element_type::DOUBLE: {
            double d = 0;
            (void)el.get_double().get(d);
            return JS_NewFloat64(ctx, d);
        }
        case simdjson::dom::element_type::STRING: {
            std::string_view s;
            (void)el.get_string().get(s);
            return JS_NewStringLen(ctx, s.data(), s.size());
        }
        case simdjson::dom::element_type::ARRAY: {
            simdjson::dom::array arr;
            (void)el.get_array().get(arr);
            JSValue out = JS_NewArray(ctx);
            uint32_t i = 0;
            for (simdjson::dom::element item : arr) {
                JS_SetPropertyUint32(ctx, out, i++, ElToJS(ctx, item));
            }
            return out;
        }
        case simdjson::dom::element_type::OBJECT: {
            simdjson::dom::object obj;
            (void)el.get_object().get(obj);
            JSValue out = JS_NewObject(ctx);
            for (simdjson::dom::key_value_pair kv : obj) {
                // key 经 atom 设置（JSON key 可含 \u0000 等 NUL 字节，不能走 NUL 结尾 API）
                JSValue k = JS_NewStringLen(ctx, kv.key.data(), kv.key.size());
                JSAtom atom = JS_ValueToAtom(ctx, k);
                JS_FreeValue(ctx, k);
                JS_SetProperty(ctx, out, atom, ElToJS(ctx, kv.value));
                JS_FreeAtom(ctx, atom);  // SetProperty 不消费 atom，须显式释放
            }
            return out;
        }
    }
    return JS_UNDEFINED;  // 不可达（element_type 全覆盖）
}

// at_pointer 取值并转 JS；失败（NO_SUCH_FIELD / 越界等）→ 抛错并返回 JS_EXCEPTION
JSValue GetAt(JSContext *ctx, JsonDoc *doc, std::string_view pointer) {
    simdjson::dom::element el;
    auto err = doc->root.at_pointer(pointer).get(el);
    if (err) {
        JS_Throw(ctx, SimdjsonError(ctx, "json: pointer " + std::string(pointer), err));
        return JS_EXCEPTION;
    }
    return ElToJS(ctx, el);
}

// ---- 导出 ----
JSValue JsonParse(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 1 || !JS_IsString(argv[0]))
        return JS_ThrowTypeError(ctx, "json.parse(text) requires a string");
    size_t len = 0;
    const char *s = JS_ToCStringLen(ctx, &len, argv[0]);
    if (!s) return JS_EXCEPTION;
    JSValue obj =
        JS_NewObjectClass(ctx, RuntimeClassId(JS_GetRuntime(ctx), HarnessClassSlot::JsonDoc));
    if (JS_IsException(obj)) {
        JS_FreeCString(ctx, s);
        return obj;
    }
    auto doc = std::make_unique<JsonDoc>();
    auto err = doc->parser.parse(s, len).get(doc->root);
    JS_FreeCString(ctx, s);
    if (err) {
        // parser 自有缓冲（realloc 拷贝），异常路径直接析构即净；句柄对象本身释放引用
        JS_Throw(ctx, SimdjsonError(ctx, "json.parse", err));
        JS_FreeValue(ctx, obj);
        return JS_EXCEPTION;
    }
    boundary::quickjs::attachOpaque(obj, std::move(doc));  // 所有权移交 JS 对象（finalizer 释放）
    return obj;
}

JSValue JsonGet(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 2) return JS_ThrowTypeError(ctx, "json.get(doc, pointer) requires doc and pointer");
    JsonDoc *doc = DocOf(ctx, argv[0]);
    if (!doc) return JS_ThrowTypeError(ctx, "json.get: not a json document handle");
    if (!JS_IsString(argv[1])) return JS_ThrowTypeError(ctx, "json.get: pointer must be a string");
    size_t len = 0;
    const char *s = JS_ToCStringLen(ctx, &len, argv[1]);
    if (!s) return JS_EXCEPTION;
    JSValue out = GetAt(ctx, doc, std::string_view(s, len));
    JS_FreeCString(ctx, s);
    return out;
}

JSValue JsonExtract(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 2 || !JS_IsObject(argv[1]))
        return JS_ThrowTypeError(ctx, "json.extract(doc, pointers) requires doc and pointer array");
    JsonDoc *doc = DocOf(ctx, argv[0]);
    if (!doc) return JS_ThrowTypeError(ctx, "json.extract: not a json document handle");
    JSValue lenv = JS_GetPropertyStr(ctx, argv[1], "length");
    int len = 0;
    JS_ToInt32(ctx, &len, lenv);
    JS_FreeValue(ctx, lenv);
    JSValue out = JS_NewArray(ctx);
    for (int i = 0; i < len; i++) {
        // 错误路径统一释放 out（owned 引用），杜绝 gc_obj_list 残留
        JSValue pv = JS_GetPropertyUint32(ctx, argv[1], static_cast<uint32_t>(i));
        if (JS_IsException(pv)) {
            JS_FreeValue(ctx, out);
            return pv;
        }
        if (!JS_IsString(pv)) {
            JS_FreeValue(ctx, pv);
            JS_FreeValue(ctx, out);
            JS_ThrowTypeError(ctx, "json.extract: pointers must be strings");
            return JS_EXCEPTION;
        }
        size_t plen = 0;
        const char *p = JS_ToCStringLen(ctx, &plen, pv);
        JS_FreeValue(ctx, pv);
        if (!p) {
            JS_FreeValue(ctx, out);
            return JS_EXCEPTION;
        }
        JSValue v = GetAt(ctx, doc, std::string_view(p, plen));
        JS_FreeCString(ctx, p);
        if (JS_IsException(v)) {
            JS_FreeValue(ctx, out);
            return v;
        }
        JS_SetPropertyUint32(ctx, out, static_cast<uint32_t>(i), v);
    }
    return out;
}

JSValue JsonMaterialize(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "json.materialize(doc) requires doc");
    JsonDoc *doc = DocOf(ctx, argv[0]);
    if (!doc) return JS_ThrowTypeError(ctx, "json.materialize: not a json document handle");
    return ElToJS(ctx, doc->root);
}

void DocFinalizer(JSRuntime *rt, JSValueConst val) {
    const JSClassID id = RuntimeClassId(rt, HarnessClassSlot::JsonDoc);
    // parser + element 一体释放
    static_cast<void>(boundary::quickjs::takeOpaque<JsonDoc>(val, id));
}

int JsonInit(JSContext *ctx, JSModuleDef *m) {
    JS_SetModuleExport(ctx, m, "parse", JS_NewCFunction(ctx, JsonParse, "parse", 1));
    JS_SetModuleExport(ctx, m, "get", JS_NewCFunction(ctx, JsonGet, "get", 2));
    JS_SetModuleExport(ctx, m, "extract", JS_NewCFunction(ctx, JsonExtract, "extract", 2));
    JS_SetModuleExport(ctx, m, "materialize",
                       JS_NewCFunction(ctx, JsonMaterialize, "materialize", 1));
    return 0;
}

}  // namespace

void RegisterJsonClass(JSRuntime *rt) {
    JSClassDef def{};
    def.class_name = "JsonDoc";
    def.finalizer = DocFinalizer;
    (void)RegisterRuntimeClass(rt, HarnessClassSlot::JsonDoc, &def);
}

JSModuleDef *LoadJsonModule(JSContext *ctx, const char *name) {
    JSModuleDef *m = JS_NewCModule(ctx, name, JsonInit);
    if (!m) return nullptr;
    JS_AddModuleExport(ctx, m, "parse");
    JS_AddModuleExport(ctx, m, "get");
    JS_AddModuleExport(ctx, m, "extract");
    JS_AddModuleExport(ctx, m, "materialize");
    return m;
}

}  // namespace harness
