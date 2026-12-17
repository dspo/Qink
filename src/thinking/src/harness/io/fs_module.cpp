// engine:fs 能力：通用文件系统机制原语（ExecutionEnv 机制层），无业务语义。
// 核心 C++ 实现在 fs_ops.h/.cpp（std::expected），此层只做 JS 值转换：
// 失败 → 可捕获的 PlainError（而非 InternalError——quickjs-ng v0.18 将其标记为
// uncatchable，保留给 OOM/中断等引擎致命错误）。
// M17：本绑定是 ExecutionWorld seam 的 Consumer——每次调用解析 active provider 并委派；
// 默认 LocalExecutionWorld 直连 fs_ops，行为与之前逐位一致；宿主可替换 provider 把
// 整个文件系统面切到远端执行世界。
// 导出：read_file / readBytes / write_file / file_info / list_dir / create_dir / remove /
// absolute_path，及向后兼容别名 readdir / mkdir（session_cli.js、session.js 依赖）。
// readBytes 返回 Uint8Array（拷贝进 JS 堆；引擎缓冲随返回值析构，无跨调用悬挂指针）。
#include <cstdint>
#include <memory>
#include <string>
#include <vector>

#include "harness/exec_world.h"
#include "harness/harness.h"
#include "harness/io/fs_ops.h"

namespace harness {

namespace {

// Consumer 解析点：每次绑定调用取 active provider 快照（支持运行期热替换；
// boot 由 Engine / EnsureLocalExecutionWorld 保证默认 Local provider 已装配）。
[[nodiscard]] std::shared_ptr<ExecutionWorld> ActiveWorld() { return kExecutionWorld.Resolve(); }

// 元数据 → JS 对象 {size, mtimeMs, isDir, isFile}。
JSValue MakeInfoObj(JSContext *ctx, const fs::FileInfo &info) {
    JSValue obj = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, obj, "size", JS_NewInt64(ctx, static_cast<int64_t>(info.size)));
    JS_SetPropertyStr(ctx, obj, "mtimeMs", JS_NewInt64(ctx, info.mtime_ms));
    JS_SetPropertyStr(ctx, obj, "isDir", JS_NewBool(ctx, info.is_dir));
    JS_SetPropertyStr(ctx, obj, "isFile", JS_NewBool(ctx, info.is_file));
    return obj;
}

JSValue FsReadFile(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "read_file(path, offset?, limit?) required");
    const char *path = JS_ToCString(ctx, argv[0]);
    if (!path) return JS_EXCEPTION;
    int64_t offset = 0;
    int64_t limit = 0;
    // JS_ToInt64 按 ECMA ToNumber：非数值（NaN 等）→ 0；负值由核心按 0 / 全部处理。
    // 转换可能抛异常（对象 valueOf）——失败即透传，不留悬挂异常。
    if (argc > 1 && !JS_IsUndefined(argv[1]) && !JS_IsNull(argv[1])) {
        if (JS_ToInt64(ctx, &offset, argv[1]) < 0) {
            JS_FreeCString(ctx, path);
            return JS_EXCEPTION;
        }
    }
    if (argc > 2 && !JS_IsUndefined(argv[2]) && !JS_IsNull(argv[2])) {
        if (JS_ToInt64(ctx, &limit, argv[2]) < 0) {
            JS_FreeCString(ctx, path);
            return JS_EXCEPTION;
        }
    }
    auto world = ActiveWorld();
    if (!world) {
        JS_FreeCString(ctx, path);
        return JS_ThrowPlainError(ctx, "fs.read_file: no execution world provider");
    }
    auto r = world->ReadFile(path, offset, limit);
    JS_FreeCString(ctx, path);
    if (!r) return JS_ThrowPlainError(ctx, "fs.read_file: %s", r.error().c_str());
    return JS_NewStringLen(ctx, r->data(), r->size());
}

// readBytes(path)：原始字节（整文件，缺省上限 16MiB）；返回 Uint8Array 拷贝。
JSValue FsReadBytes(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "readBytes(path) required");
    const char *path = JS_ToCString(ctx, argv[0]);
    if (!path) return JS_EXCEPTION;
    auto world = ActiveWorld();
    if (!world) {
        JS_FreeCString(ctx, path);
        return JS_ThrowPlainError(ctx, "fs.readBytes: no execution world provider");
    }
    auto r = world->ReadBytes(path);
    JS_FreeCString(ctx, path);
    if (!r) return JS_ThrowPlainError(ctx, "fs.readBytes: %s", r.error().c_str());
    return JS_NewUint8ArrayCopy(ctx, r->data(), r->size());
}

JSValue FsWriteFile(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 2) return JS_ThrowTypeError(ctx, "write_file(path, content) required");
    const char *path = JS_ToCString(ctx, argv[0]);
    if (!path) return JS_EXCEPTION;
    size_t len = 0;
    const char *content = JS_ToCStringLen(ctx, &len, argv[1]);
    if (!content) {
        JS_FreeCString(ctx, path);
        return JS_EXCEPTION;
    }
    auto world = ActiveWorld();
    if (!world) {
        JS_FreeCString(ctx, path);
        JS_FreeCString(ctx, content);
        return JS_ThrowPlainError(ctx, "fs.write_file: no execution world provider");
    }
    auto r = world->WriteFile(path, std::string_view(content, len));
    JS_FreeCString(ctx, path);
    JS_FreeCString(ctx, content);
    if (!r) return JS_ThrowPlainError(ctx, "fs.write_file: %s", r.error().c_str());
    return JS_UNDEFINED;
}

JSValue FsFileInfo(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "file_info(path) required");
    const char *path = JS_ToCString(ctx, argv[0]);
    if (!path) return JS_EXCEPTION;
    auto world = ActiveWorld();
    if (!world) {
        JS_FreeCString(ctx, path);
        return JS_ThrowPlainError(ctx, "fs.file_info: no execution world provider");
    }
    auto r = world->FileInfoOf(path);
    JS_FreeCString(ctx, path);
    if (!r) return JS_ThrowPlainError(ctx, "fs.file_info: %s", r.error().c_str());
    return MakeInfoObj(ctx, *r);
}

JSValue FsListDir(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "list_dir(path) required");
    const char *path = JS_ToCString(ctx, argv[0]);
    if (!path) return JS_EXCEPTION;
    auto world = ActiveWorld();
    if (!world) {
        JS_FreeCString(ctx, path);
        return JS_ThrowPlainError(ctx, "fs.list_dir: no execution world provider");
    }
    auto r = world->ListDir(path);
    JS_FreeCString(ctx, path);
    if (!r) return JS_ThrowPlainError(ctx, "fs.list_dir: %s", r.error().c_str());
    JSValue array = JS_NewArray(ctx);
    uint32_t i = 0;
    for (const auto &e : *r) {
        JSValue entry = MakeInfoObj(ctx, e.info);
        JS_SetPropertyStr(ctx, entry, "name", JS_NewStringLen(ctx, e.name.data(), e.name.size()));
        JS_SetPropertyUint32(ctx, array, i, entry);
        ++i;
    }
    return array;
}

// create_dir(path)：逐级创建；返回是否新建（已存在目录 → false = 成功）。
JSValue FsCreateDir(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "create_dir(path) required");
    const char *path = JS_ToCString(ctx, argv[0]);
    if (!path) return JS_EXCEPTION;
    auto world = ActiveWorld();
    if (!world) {
        JS_FreeCString(ctx, path);
        return JS_ThrowPlainError(ctx, "fs.create_dir: no execution world provider");
    }
    auto r = world->CreateDir(path);
    JS_FreeCString(ctx, path);
    if (!r) return JS_ThrowPlainError(ctx, "fs.create_dir: %s", r.error().c_str());
    return JS_NewBool(ctx, *r);
}

// remove(path)：目录递归删除；缺路径 no-op 成功（约定，见 fs_ops.h）。
JSValue FsRemove(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "remove(path) required");
    const char *path = JS_ToCString(ctx, argv[0]);
    if (!path) return JS_EXCEPTION;
    auto world = ActiveWorld();
    if (!world) {
        JS_FreeCString(ctx, path);
        return JS_ThrowPlainError(ctx, "fs.remove: no execution world provider");
    }
    auto r = world->Remove(path);
    JS_FreeCString(ctx, path);
    if (!r) return JS_ThrowPlainError(ctx, "fs.remove: %s", r.error().c_str());
    return JS_UNDEFINED;
}

JSValue FsAbsolutePath(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "absolute_path(path) required");
    const char *path = JS_ToCString(ctx, argv[0]);
    if (!path) return JS_EXCEPTION;
    auto world = ActiveWorld();
    if (!world) {
        JS_FreeCString(ctx, path);
        return JS_ThrowPlainError(ctx, "fs.absolute_path: no execution world provider");
    }
    auto r = world->AbsolutePath(path);
    JS_FreeCString(ctx, path);
    if (!r) return JS_ThrowPlainError(ctx, "fs.absolute_path: %s", r.error().c_str());
    return JS_NewStringLen(ctx, r->data(), r->size());
}

// ---- 向后兼容别名（readdir = names-only 枚举；mkdir = create_dir）----

JSValue FsReaddir(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "readdir(path) required");
    const char *path = JS_ToCString(ctx, argv[0]);
    if (!path) return JS_EXCEPTION;
    auto world = ActiveWorld();
    if (!world) {
        JS_FreeCString(ctx, path);
        return JS_ThrowPlainError(ctx, "fs.readdir: no execution world provider");
    }
    auto r = world->ListDir(path);
    JS_FreeCString(ctx, path);
    if (!r) return JS_ThrowPlainError(ctx, "fs.readdir: %s", r.error().c_str());
    JSValue arr = JS_NewArray(ctx);
    uint32_t i = 0;
    for (const auto &e : *r)
        JS_SetPropertyUint32(ctx, arr, i++, JS_NewStringLen(ctx, e.name.data(), e.name.size()));
    return arr;
}

JSValue FsMkdir(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    return FsCreateDir(ctx, JS_UNDEFINED, argc, argv);
}

int FsInit(JSContext *ctx, JSModuleDef *m) {
    JS_SetModuleExport(ctx, m, "read_file", JS_NewCFunction(ctx, FsReadFile, "read_file", 1));
    JS_SetModuleExport(ctx, m, "readBytes", JS_NewCFunction(ctx, FsReadBytes, "readBytes", 1));
    JS_SetModuleExport(ctx, m, "write_file", JS_NewCFunction(ctx, FsWriteFile, "write_file", 2));
    JS_SetModuleExport(ctx, m, "file_info", JS_NewCFunction(ctx, FsFileInfo, "file_info", 1));
    JS_SetModuleExport(ctx, m, "list_dir", JS_NewCFunction(ctx, FsListDir, "list_dir", 1));
    JS_SetModuleExport(ctx, m, "create_dir", JS_NewCFunction(ctx, FsCreateDir, "create_dir", 1));
    JS_SetModuleExport(ctx, m, "remove", JS_NewCFunction(ctx, FsRemove, "remove", 1));
    JS_SetModuleExport(ctx, m, "absolute_path",
                       JS_NewCFunction(ctx, FsAbsolutePath, "absolute_path", 1));
    JS_SetModuleExport(ctx, m, "readdir", JS_NewCFunction(ctx, FsReaddir, "readdir", 1));
    JS_SetModuleExport(ctx, m, "mkdir", JS_NewCFunction(ctx, FsMkdir, "mkdir", 1));
    return 0;
}

}  // namespace

JSModuleDef *LoadFsModule(JSContext *ctx, const char *name) {
    JSModuleDef *m = JS_NewCModule(ctx, name, FsInit);
    if (!m) return nullptr;
    JS_AddModuleExport(ctx, m, "read_file");
    JS_AddModuleExport(ctx, m, "readBytes");
    JS_AddModuleExport(ctx, m, "write_file");
    JS_AddModuleExport(ctx, m, "file_info");
    JS_AddModuleExport(ctx, m, "list_dir");
    JS_AddModuleExport(ctx, m, "create_dir");
    JS_AddModuleExport(ctx, m, "remove");
    JS_AddModuleExport(ctx, m, "absolute_path");
    JS_AddModuleExport(ctx, m, "readdir");
    JS_AddModuleExport(ctx, m, "mkdir");
    return m;
}

}  // namespace harness
