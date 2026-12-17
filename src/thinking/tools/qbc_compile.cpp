// harness-qbc：构建期把业务 ESM 源码编译为交付态 .qbc（harness 容器 + QuickJS 字节码）。
// architecture.md §7.3 / §8.2。
//
// 为什么不用 qjsc -b：qjsc 的 loader 会为每个依赖模块也输出一段字节码到**同一输出文件**
// （依赖在前、入口在后，纯拼接且无偏移表），无法按模块产出可独立加载的 .qbc；且其
// Normalize 为 NULL，相对导入按进程 cwd 解析。本工具用同一 QuickJS API 自建 loader：
//   - 相对/绝对说明符按“导入方模块目录”词法归一（与引擎 NormalizeModulePath 共用实现）；
//   - `engine:*` 等外部说明符以 dummy C 模块占位（compile-only 不链接，永不调用 init）；
//   - 入口/依赖均以**运行期模块名**（如 business/agent.js）编译，使字节码内嵌 module_name
//     与引擎 loader 的归一结果一致（QuickJS 模块缓存按 module_name 去重）。
// 输出 = QBC1 容器头 + JS_WriteObject(JS_WRITE_OBJ_BYTECODE) 原始字节码，引擎 JS_ReadObject
// 直接消费。版本/完整性由容器头 + JS_ReadObject 自身 BC_VERSION 双重校验。
//
// 仅可信第一方：JS_ReadObject 不校验恶意字节码（见 quickjs.h 警告）。
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <iterator>
#include <span>
#include <string>
#include <string_view>
#include <vector>

#include "harness/boundary/ffi.h"
#include "harness/bytecode.h"
#include "harness/module_path.h"
#include "quickjs.h"

namespace {

// QuickJS JS_Eval 要求 input 以 '\0' 结尾（quickjs.h 契约）；用 std::string 承载。
bool ReadAll(const std::string &path, std::string *out) {
    std::ifstream f(path, std::ios::binary);
    if (!f) return false;
    out->assign(std::istreambuf_iterator<char>(f), std::istreambuf_iterator<char>());
    return true;
}

bool WriteAll(const std::string &path, std::span<const std::uint8_t> data) {
    std::ofstream f(path, std::ios::binary | std::ios::trunc);
    if (!f) return false;
    f.write(harness::boundary::ffi::charsOf(data.data()),
            static_cast<std::streamsize>(data.size()));
    return static_cast<bool>(f);
}

void PrintException(JSContext *ctx) {
    JSValue exc = JS_GetException(ctx);
    const char *msg = JS_ToCString(ctx, exc);
    std::fprintf(stderr, "harness-qbc: %s\n", msg ? msg : "compile error");
    JS_FreeCString(ctx, msg);
    JSValue stack = JS_GetPropertyStr(ctx, exc, "stack");
    if (!JS_IsUndefined(stack)) {
        const char *s = JS_ToCString(ctx, stack);
        if (s) std::fprintf(stderr, "%s\n", s);
        JS_FreeCString(ctx, s);
    }
    JS_FreeValue(ctx, stack);
    JS_FreeValue(ctx, exc);
}

// compile-only 的占位 C 模块：仅满足 import 解析，永不链接/执行。
int DummyModuleInit(JSContext *, JSModuleDef *) { return -1; }

char *NormalizeCb(JSContext *ctx, const char *base, const char *name, void *) {
    if (std::strncmp(name, "engine:", 7) == 0) return js_strdup(ctx, name);
    return js_strdup(ctx, harness::NormalizeModulePath(base ? base : "", name).c_str());
}

JSModuleDef *LoaderCb(JSContext *ctx, const char *name, void *) {
    if (std::strncmp(name, "engine:", 7) == 0) return JS_NewCModule(ctx, name, DummyModuleInit);
    std::string src;
    if (!ReadAll(name, &src)) {
        JS_ThrowReferenceError(ctx, "could not load module filename '%s'", name);
        return nullptr;
    }
    JSValue func = JS_Eval(ctx, src.c_str(), src.size(), name,
                           JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY);
    if (JS_IsException(func)) return nullptr;
    JSModuleDef *m = static_cast<JSModuleDef *>(JS_VALUE_GET_PTR(func));
    JS_FreeValue(ctx, func);
    return m;
}

// 编译模式：业务一律 ESM；脚本模式留给自测/非模块入口。
enum class ModuleMode { kAuto, kScript, kModule };

struct Options {
    std::string input;
    std::string output;
    std::string module_name;  // 内嵌 module_name；缺省用 input 原样
    ModuleMode mode = ModuleMode::kAuto;
};

void Usage() {
    std::fprintf(stderr,
                 "usage: harness-qbc -o <out.qbc> [-n <module_name>] [-m|-C] <input.js>\n"
                 "  -n  bytecode 内嵌模块名（默认 input 原样；须与运行期归一后的路径一致）\n"
                 "  -m  强制按 ES module 编译\n"
                 "  -C  强制按 global script 编译（默认按 .mjs / JS_DetectModule 探测）\n");
}

bool ParseArgs(int argc, char **argv, Options *opt) {
    for (int i = 1; i < argc; i++) {
        std::string_view a = argv[i];
        auto need_value = [&](std::string *dst) {
            if (i + 1 >= argc) return false;
            *dst = argv[++i];
            return true;
        };
        if (a == "-o") {
            if (!need_value(&opt->output)) return false;
        } else if (a == "-n") {
            if (!need_value(&opt->module_name)) return false;
        } else if (a == "-m") {
            opt->mode = ModuleMode::kModule;
        } else if (a == "-C") {
            opt->mode = ModuleMode::kScript;
        } else if (a == "-h" || a == "--help") {
            return false;
        } else if (!a.empty() && a.front() == '-') {
            return false;
        } else if (opt->input.empty()) {
            opt->input = a;
        } else {
            return false;
        }
    }
    return !opt->input.empty() && !opt->output.empty();
}

}  // namespace

int main(int argc, char **argv) {
    Options opt;
    if (!ParseArgs(argc, argv, &opt)) {
        Usage();
        return 2;
    }
    if (opt.module_name.empty()) opt.module_name = opt.input;

    std::string src;
    if (!ReadAll(opt.input, &src)) {
        std::fprintf(stderr, "harness-qbc: cannot read %s\n", opt.input.c_str());
        return 1;
    }

    JSRuntime *rt = JS_NewRuntime();
    if (!rt) {
        std::fprintf(stderr, "harness-qbc: cannot create QuickJS runtime\n");
        return 1;
    }
    JSContext *ctx = JS_NewContext(rt);
    if (!ctx) {
        std::fprintf(stderr, "harness-qbc: cannot create QuickJS context\n");
        JS_FreeRuntime(rt);
        return 1;
    }
    JS_SetModuleLoaderFunc(rt, NormalizeCb, LoaderCb, nullptr);

    ModuleMode mode = opt.mode;
    if (mode == ModuleMode::kAuto) {
        mode = (std::string_view(opt.input).ends_with(".mjs") ||
                JS_DetectModule(src.c_str(), src.size()))
                   ? ModuleMode::kModule
                   : ModuleMode::kScript;
    }
    int flags = JS_EVAL_FLAG_COMPILE_ONLY |
                (mode == ModuleMode::kModule ? JS_EVAL_TYPE_MODULE : JS_EVAL_TYPE_GLOBAL);
    JSValue obj = JS_Eval(ctx, src.c_str(), src.size(), opt.module_name.c_str(), flags);
    if (JS_IsException(obj)) {
        PrintException(ctx);
        JS_FreeContext(ctx);
        JS_FreeRuntime(rt);
        return 1;
    }

    int rc = 0;
    size_t bc_len = 0;
    // STRIP_SOURCE：交付物不带源码文本（体积/信息面），保留行号等 debug 信息。
    uint8_t *bc =
        JS_WriteObject(ctx, &bc_len, obj, JS_WRITE_OBJ_BYTECODE | JS_WRITE_OBJ_STRIP_SOURCE);
    if (!bc) {
        PrintException(ctx);
        rc = 1;
    } else {
        std::vector<std::uint8_t> file =
            harness::qbc::Wrap(std::span<const std::uint8_t>(bc, bc_len));
        if (!WriteAll(opt.output, file)) {
            std::fprintf(stderr, "harness-qbc: cannot write %s\n", opt.output.c_str());
            rc = 1;
        }
        js_free(ctx, bc);
    }
    JS_FreeValue(ctx, obj);
    JS_FreeContext(ctx);
    JS_FreeRuntime(rt);
    return rc;
}
