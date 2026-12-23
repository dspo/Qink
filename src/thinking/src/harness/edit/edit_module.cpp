// engine:edit 能力：hashline Edit 机制（对齐 oh-my-pi hashline）的 JS 绑定面。核心 C++ 实现在
// edit/hashline*.cpp / snapshot_store.cpp / edit_patch.cpp（std::expected），此层只做 JS 值转换：
// 失败 → 可捕获的 PlainError（而非 InternalError——quickjs-ng v0.18 将其标记为
// uncatchable，保留给 OOM/中断等引擎致命错误）。
// 导出：
//   hash(content)                       → 6 位大写 hex tag（纯指纹，不登记出处）
//   record(path, seenLines|null, content?) → tag|null；Read/Grep 传展示过的行号数组（引擎自己读盘），
//                                        Write 传 null + 完整 content
//   edit(input, { writableRoots? })     → { text, files: [{path, tag, text, changed}] }
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "harness/edit/hashline.h"
#include "harness/harness.h"

namespace harness {

namespace {

// 构造并抛出可捕获的 PlainError（无 256 字节截断）。JS_ThrowPlainError / JS_NewPlainError 内部
// 都是 256 字节的 vsnprintf 栈缓冲，会把面向模型的长拒绝文案截断（旧实现里 stale 文案就
// 被截成 "the current fil"）：先用空文案铸出正确类别的错误对象，再整串覆写 message。
JSValue ThrowPlainErrorLong(JSContext *ctx, const std::string &message) {
    JSValue obj = JS_NewPlainError(ctx, "%s", "");
    if (JS_IsException(obj)) return JS_EXCEPTION;
    JS_SetPropertyStr(ctx, obj, "message", JS_NewStringLen(ctx, message.data(), message.size()));
    return JS_Throw(ctx, obj);
}

// JS 字符串参数 → std::string（异常安全：转换失败返回 nullopt 并置 JS 异常）。
struct JsStr {
    JSContext *ctx;
    const char *ptr = nullptr;
    size_t len = 0;
    explicit JsStr(JSContext *c) : ctx(c) {}
    ~JsStr() {
        if (ptr) JS_FreeCString(ctx, ptr);
    }
    JsStr(const JsStr &) = delete;
    JsStr &operator=(const JsStr &) = delete;
    bool Load(JSValueConst v) {
        ptr = JS_ToCStringLen(ctx, &len, v);
        return ptr != nullptr;
    }
    [[nodiscard]] std::string_view View() const { return {ptr, len}; }
};

// JS 数组（数字）→ vector<size_t>；非数组 → nullopt（调用方决定语义）。
[[nodiscard]] bool IsArray(JSValueConst v) { return JS_IsArray(v) != 0; }

// JS 数字数组 → vector<size_t>（非数字项按 0，调用方视为无效行号）。
[[nodiscard]] std::vector<std::size_t> JsSizeArray(JSContext *ctx, JSValueConst v) {
    std::vector<std::size_t> out;
    JSValue lenv = JS_GetPropertyStr(ctx, v, "length");
    uint32_t n = 0;
    if (JS_ToUint32(ctx, &n, lenv) < 0) n = 0;
    JS_FreeValue(ctx, lenv);
    out.reserve(n);
    for (uint32_t i = 0; i < n; ++i) {
        JSValue item = JS_GetPropertyUint32(ctx, v, i);
        int64_t num = 0;
        if (JS_ToInt64(ctx, &num, item) < 0) num = 0;
        JS_FreeValue(ctx, item);
        out.push_back(static_cast<std::size_t>(num));
    }
    return out;
}

JSValue EditHash(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "hash(content) required");
    JsStr content(ctx);
    if (!content.Load(argv[0])) return JS_EXCEPTION;
    const std::string tag = edit::Tag(content.View());
    return JS_NewStringLen(ctx, tag.data(), tag.size());
}

// record(path, seenLines|null, content?)：seenLines 为数组 → 引擎读盘登记（Read/Grep）；
// 否则 content（string）为写入的完整内容（Write）。读盘失败 → null。
JSValue EditRecord(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 2) return JS_ThrowTypeError(ctx, "record(path, seenLines|null, content?) required");
    JsStr path(ctx);
    if (!path.Load(argv[0])) return JS_EXCEPTION;
    const std::string p(path.View());
    if (IsArray(argv[1])) {
        const auto tag = edit::SnapshotStore::Instance().Record(p, JsSizeArray(ctx, argv[1]));
        if (!tag) return JS_NULL;
        return JS_NewStringLen(ctx, tag->data(), tag->size());
    }
    if (argc < 3) return JS_ThrowTypeError(ctx, "record(path, null, content): content required");
    JsStr content(ctx);
    if (!content.Load(argv[2])) return JS_EXCEPTION;
    const std::string tag = edit::SnapshotStore::Instance().RecordWritten(p, content.View());
    return JS_NewStringLen(ctx, tag.data(), tag.size());
}

// edit(input, { writableRoots?: string[] }) → { text, files: [{path, tag, text, changed}] }
// writableRoots 非空即 Sandbox 写围栏：引擎按解析后的真实落盘目标（含按 tag 重绑定的源路径、MV
// 目标）判定，越界拒绝且不落盘。
JSValue EditApply(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "edit(input, opts?) required");
    JsStr input(ctx);
    if (!input.Load(argv[0])) return JS_EXCEPTION;
    std::vector<std::string> roots;
    if (argc >= 2 && JS_IsObject(argv[1])) {
        JSValue roots_v = JS_GetPropertyStr(ctx, argv[1], "writableRoots");
        if (JS_IsException(roots_v)) return JS_EXCEPTION;
        if (IsArray(roots_v)) {
            const uint32_t n = static_cast<uint32_t>(JsSizeArray(ctx, roots_v).size());
            for (uint32_t i = 0; i < n; ++i) {
                JSValue item = JS_GetPropertyUint32(ctx, roots_v, i);
                JsStr root(ctx);
                if (!root.Load(item)) {
                    JS_FreeValue(ctx, item);
                    JS_FreeValue(ctx, roots_v);
                    return JS_EXCEPTION;
                }
                roots.emplace_back(root.View());
                JS_FreeValue(ctx, item);
            }
        }
        JS_FreeValue(ctx, roots_v);
    }
    auto r = roots.empty() ? edit::EditPatch(input.View()) : edit::EditPatch(input.View(), &roots);
    if (!r) return ThrowPlainErrorLong(ctx, "edit.edit: " + r.error());

    JSValue obj = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, obj, "text", JS_NewStringLen(ctx, r->text.data(), r->text.size()));
    JSValue files = JS_NewArray(ctx);
    uint32_t i = 0;
    for (const edit::FileResult &f : r->files) {
        JSValue item = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, item, "path", JS_NewStringLen(ctx, f.path.data(), f.path.size()));
        JS_SetPropertyStr(ctx, item, "tag", JS_NewStringLen(ctx, f.tag.data(), f.tag.size()));
        JS_SetPropertyStr(ctx, item, "text", JS_NewStringLen(ctx, f.text.data(), f.text.size()));
        JS_SetPropertyStr(ctx, item, "changed", JS_NewBool(ctx, f.changed));
        JS_SetPropertyUint32(ctx, files, i++, item);
    }
    JS_SetPropertyStr(ctx, obj, "files", files);
    return obj;
}

int EditInit(JSContext *ctx, JSModuleDef *m) {
    JS_SetModuleExport(ctx, m, "hash", JS_NewCFunction(ctx, EditHash, "hash", 1));
    JS_SetModuleExport(ctx, m, "record", JS_NewCFunction(ctx, EditRecord, "record", 3));
    JS_SetModuleExport(ctx, m, "edit", JS_NewCFunction(ctx, EditApply, "edit", 2));
    return 0;
}

}  // namespace

JSModuleDef *LoadEditModule(JSContext *ctx, const char *name) {
    JSModuleDef *m = JS_NewCModule(ctx, name, EditInit);
    if (!m) return nullptr;
    JS_AddModuleExport(ctx, m, "hash");
    JS_AddModuleExport(ctx, m, "record");
    JS_AddModuleExport(ctx, m, "edit");
    return m;
}

}  // namespace harness
