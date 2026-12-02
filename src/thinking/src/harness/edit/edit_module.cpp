// engine:edit 能力：hashline Edit 机制（M2-b）的 JS 绑定面。核心 C++ 实现在
// edit/hashline.h/.cpp（std::expected），此层只做 JS 值转换：
// 失败 → 可捕获的 PlainError（而非 InternalError——quickjs-ng v0.18 将其标记为
// uncatchable，保留给 OOM/中断等引擎致命错误）。
// 导出：hash(content)（内容指纹 tag；Read 侧铸造）与 edit(path, patch)
// （hashline 编辑：验 tag → 应用 → 原子写 → {tag, diff, warnings}）。
#include "harness/harness.h"
#include "harness/edit/hashline.h"

#include <string>
#include <vector>

namespace harness {

namespace {

// hash(content) → 6 位大写 hex tag。每个铸造的 tag 都登记在册，
// EditFile 的 stale 文案据此区分「漂移」与「本会话从未铸造」。
JSValue EditHash(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "hash(content) required");
    size_t len = 0;
    const char* content = JS_ToCStringLen(ctx, &len, argv[0]);
    if (!content) return JS_EXCEPTION;
    const std::string tag = edit::Tag(std::string_view(content, len));
    JS_FreeCString(ctx, content);
    edit::RecordMintedTag(tag);
    return JS_NewStringLen(ctx, tag.data(), tag.size());
}

// edit(path, patch) → {tag, diff, warnings}；stale / 解析 / IO 错误一律可捕获。
JSValue EditApply(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
    if (argc < 2) return JS_ThrowTypeError(ctx, "edit(path, patch) required");
    const char* path = JS_ToCString(ctx, argv[0]);
    if (!path) return JS_EXCEPTION;
    size_t patch_len = 0;
    const char* patch = JS_ToCStringLen(ctx, &patch_len, argv[1]);
    if (!patch) {
        JS_FreeCString(ctx, path);
        return JS_EXCEPTION;
    }
    auto r = edit::EditFile(path, std::string_view(patch, patch_len));
    JS_FreeCString(ctx, path);
    JS_FreeCString(ctx, patch);
    if (!r) return JS_ThrowPlainError(ctx, "edit.edit: %s", r.error().c_str());

    JSValue obj = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, obj, "tag", JS_NewStringLen(ctx, r->new_tag.data(), r->new_tag.size()));
    JS_SetPropertyStr(ctx, obj, "diff", JS_NewStringLen(ctx, r->diff.data(), r->diff.size()));
    JSValue warnings = JS_NewArray(ctx);
    uint32_t i = 0;
    for (const std::string& w : r->warnings)
        JS_SetPropertyUint32(ctx, warnings, i++, JS_NewStringLen(ctx, w.data(), w.size()));
    JS_SetPropertyStr(ctx, obj, "warnings", warnings);
    return obj;
}

int EditInit(JSContext* ctx, JSModuleDef* m) {
    JS_SetModuleExport(ctx, m, "hash", JS_NewCFunction(ctx, EditHash, "hash", 1));
    JS_SetModuleExport(ctx, m, "edit", JS_NewCFunction(ctx, EditApply, "edit", 2));
    return 0;
}

}  // namespace

JSModuleDef* LoadEditModule(JSContext* ctx, const char* name) {
    JSModuleDef* m = JS_NewCModule(ctx, name, EditInit);
    if (!m) return nullptr;
    JS_AddModuleExport(ctx, m, "hash");
    JS_AddModuleExport(ctx, m, "edit");
    return m;
}

}  // namespace harness
