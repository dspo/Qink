// codemode 沙箱执行器核心实现（M4-a 沙箱 + M4-b 工具桥接）。接口契约见 codemode.h；
// 设计移植自自有仓库  -tools-pipe 的 bridge.rs + sandbox.rs + prelude.js +
// source.rs + types.rs + store.rs + lib.rs。
//
// 线程模型（与 llm/process 模块的「后台线程 + post 回 loop」同族，但更封闭）：
// VM 整个生命周期独占沙箱线程 —— 一次执行 = 一个全新 JSRuntime + JSContext，在专用
// 后台线程上跑完（纯计算脚本绝不能占用宿主事件循环线程）。宿主原生函数
// （hostCall/hostOutput/hostDone）与驱动循环同线程直连；跨线程状态只有两处，全部
// 锁保护：abort 原子标志（宿主取消面）与 ToolBridge 双队列（M4-b：沙箱 → 主循环的
// CallQueue 由 on_call_enqueued 注入的 Worker::post 唤醒；主循环 → 沙箱的 ResultQueue
// 由 cv 唤醒泵循环）。驱动循环排空微任务 job 队列、投递已到达的工具结果、在 job 间
// 检查中断；队列空且脚本未落定且无在途工具调用 → Hang（此 VM 无 timers/IO，不可能
// 再有唤醒源）。
//
// 中断策略（JS_ThrowInterrupted 在 quickjs-ng v0.18 为 uncatchable InternalError，
// 一次中断即整体展开，脚本无法捕获续跑）：
// - abort 原子标志        → Aborted
// - @options deadline     → Timeout（显式预算即契约，熔断只看它；等待工具结果期间
//   以 25ms 步进轮询，deadline/abort 照常触发）
// - burst SLA（无显式 deadline——timeout_explicit=false 时的兜底）：单个 drain 相位连续 VM 活动超过
//   kInterruptSlaMs → Sandbox（while(true){} 与 while(true) await null 都必须死；
//   阻塞等待工具结果不计入 burst）
#include "harness/codemode/codemode.h"

#include <algorithm>
#include <chrono>
#include <cstring>
#include <format>
#include <string_view>
#include <thread>
#include <utility>

#include "harness/boundary/qjs.h"
#include "harness/harness.h"  // JsValue / Stringify / JsonStringify
#include "simdjson.h"

namespace harness::codemode {

namespace {

using clock = std::chrono::steady_clock;

// ---- prelude：VM 内环境契约（本文件求值结果是一个工厂）----
// 移植自  prelude.js（M4-b 补齐 hostCall 桥接与 image）：无 toolsJson/storeJson
// 注入（工具声明面 = M4-c）；tools.<name> 经 hostCall 跨线程派发，未传 toolCallback
// 时保持 M4-a stub 语义（调用即 reject）。
constexpr const char *kPrelude = R"PRELUDEJS("use strict";
// codemode 沙箱环境契约 —— 移植自自有仓库  -tools-pipe prelude.js。
//
// 本文件在每次执行的全新 VM 内求值，求值结果是一个工厂：
//   (hostCall, hostOutput, hostDone) => ({ run, settle, pendingCount })
// 宿主只经由工厂参数进入 —— 原生函数从不是全局，脚本触不到。
//
// 脚本可见面（别无其他 —— 无 timers / fetch / fs / process / require / modules）：
// - tools.<name>(args)：唯一能离开 VM 的能力。桥接模式（hostCall 非空）下任意名字
//   皆可调：调用建 Promise、登记 pending、经 hostCall 把 {id, name, args} 交给宿主；
//   宿主结果经 settle(id, ok, payload) 按 id 配对回 resolver。未桥接（未传
//   toolCallback）时调用即 reject，pending 不登记（宿主据此判 hang）。
// - text(v) / console.log|info|warn|error|debug：追加文本输出项（console 项由宿主
//   渲染为 body 之后的 <console_output> 块）。
// - image(v)：追加 image 输出项（base64 data: URL / {image_url} / image 块）。
//   远程 http(s) URL 拒绝；PNG/JPEG/GIF/WebP 按签名探测。
// - return v / exit()：return 把 v 序列化为 JSON（宿主报告为 value）；exit()
//   以成功立即收尾（抛 EXIT 哨兵展开脚本；done 幂等使后续 rejection 无害）。
// - store(key, value) / load(key)：同步 JSON store；store(key, undefined) 删除；
//   超限抛 RangeError（VM 内可捕获）。
// - ALL_TOOLS / describeTool(name)：工具声明面（恒空 / 恒 undefined，声明 = M4-c）。
//
// 限制（违规 = 以脚本错误收尾）：
// - 输出：16 Mi 字符 / 100000 项（text()、image() 与 console 合计）
// - store：每值 256 Ki / 总量 1 Mi（按 JSON 文本字符计）
(function (hostCall, hostOutput, hostDone) {
  const stringify = JSON.stringify;
  const parse = JSON.parse;
  const pending = new Map();  // call_id → {resolve, reject}（宿主 settle 按 id 配对）
  let nextId = 1;
  let finished = false;
  const MAX_STORE_VALUE_CHARS = 262144;  // 256 Ki
  const MAX_STORE_TOTAL_CHARS = 1048576; // 1 Mi
  const MAX_OUTPUT_CHARS = 16777216;     // 16 Mi
  const MAX_OUTPUT_ITEMS = 100000;
  // exit() 在成功已上报后展开脚本用的哨兵。
  const EXIT = Object.freeze({});

  function done(ok, payload, writesJson) {
    if (finished) return;
    finished = true;
    hostDone(ok, payload === undefined ? null : payload, writesJson === undefined ? null : writesJson);
  }

  // QuickJS 栈只含帧；前缀 "Name: message" 使文本读起来像 Node 错误，
  // 并滤掉本 prelude 的帧。
  function errorText(error) {
    const head = error.message ? error.name + ": " + error.message : String(error.name);
    const frames =
      typeof error.stack === "string"
        ? error.stack
            .split("\n")
            .filter((line) => line.trim() && line.indexOf("codemode-prelude.js") === -1)
        : [];
    return [head].concat(frames).join("\n");
  }

  function format(value) {
    if (typeof value === "string") return value;
    if (value instanceof Error) return errorText(value);
    if (typeof value === "number") return String(value);
    if (value === undefined || value === null || typeof value === "boolean") return String(value);
    try {
      const json = stringify(value);
      return json === undefined ? String(value) : json;
    } catch (error) {
      return String(value);
    }
  }

  // 脚本可把错误的 name/message 设成任何值 → 两者都强转；强转抛出则占位。
  function describeError(error) {
    try {
      if (error instanceof Error) {
        return stringify({ name: String(error.name), message: String(error.message), stack: errorText(error) });
      }
      return stringify({ message: format(error) });
    } catch (error) {
      return stringify({ message: "The script threw a value that cannot be described" });
    }
  }

  // 无桥接（未传 toolCallback）：调用即 reject；pending 不登记，pendingCount 恒 0，
  // 宿主据此把「等待永不落定的 promise」判为 hang。
  function stub(name) {
    return function () {
      return Promise.reject(
        new Error(
          "tools." +
            name +
            " is not available: no toolCallback was passed to execute(), so nested tool calls are disabled",
        ),
      );
    };
  }

  // 桥接模式：调用建 Promise、登记 pending（先登记再交宿主，结果到达即能配对）、
  // 经 hostCall(id, name, argsJson) 交给宿主派发。args：零参为 null，单参原样，
  // 多参收成数组（port  prelude.js）。
  function caller(name) {
    return function () {
      const args = arguments;
      return new Promise(function (resolve, reject) {
        let json;
        try {
          json =
            args.length === 0
              ? "null"
              : stringify(args.length === 1 ? args[0] : Array.prototype.slice.call(args));
        } catch (error) {
          reject(error);
          return;
        }
        const id = nextId++;
        pending.set(id, { resolve: resolve, reject: reject });
        hostCall(id, name, json);
      });
    };
  }

  const tools = Object.create(null);
  const allTools = [];
  const described = new Map();
  Object.freeze(allTools);

  function describeTool(name) {
    const def = typeof name === "string" ? described.get(name) : undefined;
    return def === undefined ? undefined : def.description;
  }

  // 读未知成员返回一个 caller：桥接模式下任意名字皆可调（宿主派发面负责未知工具
  // 校验与错误收敛）；无桥接则调用即 reject。typo reject 的是 await 的 continuation，
  // 而不是在调用点同步抛出。
  const toolsProxy = new Proxy(tools, {
    get(object, property, receiver) {
      if (
        typeof property !== "string" ||
        property in object ||
        property in Object.prototype ||
        property === "then" ||
        property === "toJSON"
      ) {
        return Reflect.get(object, property, receiver);
      }
      return hostCall === null ? stub(property) : caller(property);
    },
  });

  // key → JSON 文本。尺寸按 key 与 JSON 文本字符计。
  const stored = new Map();
  const writes = new Map();
  let storedChars = 0;

  function store(key, value) {
    if (typeof key !== "string") throw new TypeError("store() key must be a string");
    const previous = stored.has(key) ? key.length + stored.get(key).length : 0;
    if (value === undefined) {
      stored.delete(key);
      storedChars -= previous;
      writes.set(key, undefined);
      return;
    }
    let json;
    try {
      json = stringify(value);
    } catch (error) {
      throw new TypeError("store(" + stringify(key) + ") value is not JSON-serializable: " + format(error));
    }
    if (json === undefined) {
      throw new TypeError("store(" + stringify(key) + ") value is not JSON-serializable");
    }
    if (json.length > MAX_STORE_VALUE_CHARS) {
      throw new RangeError(
        "store(" +
          stringify(key) +
          ") value is " +
          json.length +
          " characters of JSON, over the limit of " +
          MAX_STORE_VALUE_CHARS +
          ". store() is for small state such as IDs or summaries.",
      );
    }
    const next = storedChars - previous + key.length + json.length;
    if (next > MAX_STORE_TOTAL_CHARS) {
      throw new RangeError(
        "store is full: stored values would exceed " +
          MAX_STORE_TOTAL_CHARS +
          " characters of JSON. Delete keys with store(key, undefined).",
      );
    }
    stored.set(key, json);
    storedChars = next;
    writes.set(key, json);
  }

  function load(key) {
    if (typeof key !== "string") throw new TypeError("load() key must be a string");
    const json = stored.get(key);
    return json === undefined ? undefined : parse(json);
  }

  function serializeWrites() {
    const entries = [];
    for (const [key, json] of writes) entries.push(json === undefined ? [key] : [key, json]);
    return stringify(entries);
  }

  let outputChars = 0;
  let outputItems = 0;

  // 超输出上限脚本即失败：done() 已上报错误，捕获也无法恢复输出。
  function output(kind, data, mimeType) {
    if (finished) return;
    outputChars += data.length;
    outputItems++;
    if (outputChars > MAX_OUTPUT_CHARS || outputItems > MAX_OUTPUT_ITEMS) {
      const error = new RangeError(
        "script output exceeded the limit of " +
          MAX_OUTPUT_CHARS +
          " characters or " +
          MAX_OUTPUT_ITEMS +
          " text(), image(), and console calls. Print a summary instead.",
      );
      done(false, describeError(error), undefined);
      throw error;
    }
    hostOutput(kind, data, mimeType === undefined ? null : mimeType);
  }

  // 原始值取其字符串形，其余 JSON。
  function outputText(value) {
    if (value === undefined || value === null || (typeof value !== "object" && typeof value !== "function")) {
      return String(value);
    }
    const json = stringify(value);
    return json === undefined ? String(value) : json;
  }

  function text(value) {
    let rendered;
    try {
      rendered = outputText(value);
    } catch (error) {
      throw new TypeError(error instanceof Error ? error.message : String(error));
    }
    output("text", rendered);
  }

  // Providers 内联接受的图像格式的 base64 签名（PNG / 除 JPEG-LS 外的 JPEG / GIF /
  // "RIFF....WEBP"）。签名都在 0 字节起，其 base64 编码即数据前缀。
  const IMAGE_SIGNATURES = [
    ["image/png", /^iVBORw0KGg/],
    ["image/jpeg", /^\/9j\/(?!9)/],
    ["image/gif", /^R0lGOD[dl]h/],
    ["image/webp", /^UklG.{8}RUJQ/],
  ];
  const IMAGE_EXPECTS =
    'image expects a base64 data: URL string, an object with image_url, or an image block { type: "image", data, mimeType }';

  function imageDataUrl(value) {
    if (typeof value === "string") return value;
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new TypeError(IMAGE_EXPECTS);
    }
    if (value.image_url !== undefined) {
      if (typeof value.image_url !== "string") throw new TypeError(IMAGE_EXPECTS);
      return value.image_url;
    }
    if (typeof value.type !== "string") throw new TypeError(IMAGE_EXPECTS);
    if (value.type !== "image") {
      throw new TypeError('image only accepts image blocks, got "' + value.type + '"');
    }
    if (typeof value.data !== "string" || value.data === "") {
      throw new TypeError("image expected image block data");
    }
    if (value.data.toLowerCase().startsWith("data:")) return value.data;
    return "data:;base64," + value.data;
  }

  function image(value) {
    const url = imageDataUrl(value);
    if (url === "") throw new TypeError(IMAGE_EXPECTS);
    const colon = url.indexOf(":");
    const scheme = colon === -1 ? "" : url.slice(0, colon).toLowerCase();
    if (scheme === "http" || scheme === "https") {
      throw new TypeError("remote image URLs are not supported in tool outputs. Pass a base64 data URI instead");
    }
    const comma = url.indexOf(",");
    const header = comma === -1 ? [] : url.slice(colon + 1, comma).split(";");
    if (scheme !== "data" || comma === -1 || !header.slice(1).some((part) => part.toLowerCase() === "base64")) {
      throw new TypeError("invalid image output. Pass a base64 data URI instead");
    }
    // Providers 在图像损坏时拒绝整个请求，因此校验：剥掉换行的 wrapped base64，
    // 再验形状与签名。声明类型被忽略，以探测到的为准。
    const data = url.slice(comma + 1).replace(/\s+/g, "");
    if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
      throw new TypeError("invalid image output. The image data is not valid base64 (truncated or corrupted?)");
    }
    const signature = IMAGE_SIGNATURES.find(([, pattern]) => pattern.test(data.slice(0, 16)));
    if (!signature) {
      throw new TypeError("invalid image output. The image data is not a PNG, JPEG, GIF, or WebP image");
    }
    output("image", data, signature[0]);
  }

  function exit() {
    let writesJson;
    try {
      writesJson = serializeWrites();
    } catch (error) {
      done(false, describeError(error), undefined);
      throw EXIT;
    }
    done(true, undefined, writesJson);
    throw EXIT;
  }

  const console = {};
  for (const level of ["log", "info", "warn", "error", "debug"]) {
    console[level] = function () {
      const parts = [];
      for (let i = 0; i < arguments.length; i++) parts.push(format(arguments[i]));
      output("console", parts.join(" "));
    };
  }
  Object.freeze(console);

  Object.defineProperty(globalThis, "tools", { value: toolsProxy, enumerable: true });
  Object.defineProperty(globalThis, "ALL_TOOLS", { value: allTools, enumerable: true });
  Object.defineProperty(globalThis, "console", { value: console, enumerable: true });
  Object.defineProperty(globalThis, "text", { value: text, enumerable: true });
  Object.defineProperty(globalThis, "image", { value: image, enumerable: true });
  Object.defineProperty(globalThis, "exit", { value: exit, enumerable: true });
  Object.defineProperty(globalThis, "store", { value: store, enumerable: true });
  Object.defineProperty(globalThis, "load", { value: load, enumerable: true });
  Object.defineProperty(globalThis, "describeTool", { value: describeTool, enumerable: true });

  function run(fn) {
    let promise;
    try {
      promise = fn(toolsProxy, console);
    } catch (error) {
      done(false, describeError(error), undefined);
      return;
    }
    Promise.prototype.then.call(
      promise,
      function (value) {
        let json;
        try {
          json = value === undefined ? undefined : stringify(value);
        } catch (error) {
          done(false, describeError(error), undefined);
          return;
        }
        let writesJson;
        try {
          writesJson = serializeWrites();
        } catch (error) {
          done(false, describeError(error), undefined);
          return;
        }
        done(true, json, writesJson);
      },
      function (error) {
        done(false, describeError(error), undefined);
      },
    );
  }

  // 结果乱序到达；call id 配对回 resolver（宿主投递接线点）。
  function settle(id, ok, payload) {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (!ok) {
      entry.reject(new Error(payload));
      return;
    }
    let value;
    try {
      value = parse(payload);
    } catch (error) {
      entry.reject(error);
      return;
    }
    entry.resolve(value);
  }

  // 宿主在 job 队列空、脚本未落定、无在途调用（已到达结果已投递）时判脚本 hang
  // 失败：此 VM 无 timers/IO，没有任何东西能再唤醒它。
  function pendingCount() {
    return pending.size;
  }

  return { run: run, settle: settle, pendingCount: pendingCount };
})
)PRELUDEJS";

// ---- 沙箱白名单 intrinsic（architecture.md §5.3 最小面）----
bool InstallSandboxIntrinsics(JSContext *ctx) {
    // 全新 runtime 且未装 module loader：import（含动态 import）恒失败 ——
    // engine:* 能力 / fetch / fs / process / timers / require 一概不存在。
    if (JS_AddIntrinsicBaseObjects(ctx) < 0) return false;  // 最先（安装全局 eval，稍后中和）
    if (JS_AddIntrinsicDate(ctx) < 0) return false;
    if (JS_AddIntrinsicRegExp(ctx) < 0) return false;
    if (JS_AddIntrinsicJSON(ctx) < 0) return false;
    if (JS_AddIntrinsicMapSet(ctx) < 0) return false;
    if (JS_AddIntrinsicTypedArrays(ctx) < 0) return false;
    if (JS_AddIntrinsicPromise(ctx) < 0) return false;  // async/await
    if (JS_AddIntrinsicProxy(ctx) < 0) return false;    // toolsProxy
    // 关键（v0.18 核对，同 worker.cpp）：JS_AddIntrinsicEval 设置 ctx->eval_internal，
    // 是 JS_Eval 自身的前提；全局 eval 另行中和。
    if (JS_AddIntrinsicEval(ctx) < 0) return false;
    JSValue global = JS_GetGlobalObject(ctx);
    JS_SetPropertyStr(ctx, global, "eval", JS_UNDEFINED);
    JS_FreeValue(ctx, global);
    return true;
}

// 读字符串属性（undefined → 空串表示「无」）。
std::string PropStr(JSContext *ctx, JSValueConst v, const char *key) {
    JsValue p(ctx, JS_GetPropertyStr(ctx, v, key));
    return JS_IsUndefined(p.get()) ? std::string() : Stringify(ctx, p.get());
}

// Stringify 可能因不可序列化值抛异常（JSON.stringify throw）——吞掉并清栈，
// 保持 ctx 干净（JsonStringify 自身不清理）。
std::string SafeStringify(JSContext *ctx, JSValueConst v) {
    std::string s = Stringify(ctx, v);
    if (JS_HasException(ctx)) {
        JsValue dropped(ctx, JS_GetException(ctx));
    }
    return s;
}

// 被抛值 → prelude 错误 JSON 形状（{"name","message","stack"} 或 {"message"}）。
// 脚本可把 name/message 设成任何值 → 全部强转；强转抛出则占位。
std::string DescribeErrorValue(JSContext *ctx, JSValueConst e) {
    JSValue obj = JS_NewObject(ctx);
    if (JS_IsError(e)) {
        const std::string name = PropStr(ctx, e, "name");
        const std::string message = PropStr(ctx, e, "message");
        const std::string stack = PropStr(ctx, e, "stack");
        JS_SetPropertyStr(ctx, obj, "name",
                          JS_NewStringLen(ctx, (name.empty() ? "Error" : name).c_str(),
                                          (name.empty() ? 5 : name.size())));
        JS_SetPropertyStr(ctx, obj, "message",
                          JS_NewStringLen(ctx, message.data(), message.size()));
        if (!stack.empty())
            JS_SetPropertyStr(ctx, obj, "stack", JS_NewStringLen(ctx, stack.data(), stack.size()));
    } else {
        const std::string message = SafeStringify(ctx, e);
        JS_SetPropertyStr(ctx, obj, "message",
                          JS_NewStringLen(ctx, message.data(), message.size()));
    }
    std::string json = JsonStringify(ctx, obj);
    JS_FreeValue(ctx, obj);
    if (json.empty() || json == "null")
        json = "{\"message\":\"The script threw a value that cannot be described\"}";
    return json;
}

// 取走并描述 ctx 上的异常（清栈）。uncatchable 的 interrupted
// （JS_ThrowInterrupted，v0.18 InternalError 恒 uncatchable）→ *interrupt = true。
std::string TakeException(JSContext *ctx, bool *interrupt = nullptr) {
    JsValue e(ctx, JS_GetException(ctx));
    if (interrupt) *interrupt = false;
    if (JS_IsUndefined(e.get())) return "{\"message\":\"an unknown error occurred\"}";
    if (interrupt && JS_IsError(e.get())) {
        JsValue msg(ctx, JS_GetPropertyStr(ctx, e.get(), "message"));
        if (JS_IsString(msg.get())) {
            size_t len = 0;
            const char *s = JS_ToCStringLen(ctx, &len, msg.get());
            const bool is = s != nullptr && std::string_view(s, len) == "interrupted";
            JS_FreeCString(ctx, s);
            if (is) {
                *interrupt = true;
                return {};
            }
        }
    }
    return DescribeErrorValue(ctx, e.get());
}

// prelude 错误 JSON → Script 错误（name 折进 message，四向分类不变；port lib.rs）。
ExecError ScriptErrorFromJson(JSContext *ctx, const std::string &json) {
    JsValue v(ctx, JS_ParseJSON(ctx, json.c_str(), static_cast<size_t>(json.size()), "<error>"));
    if (JS_IsException(v.get())) {
        JsValue dropped(ctx, JS_GetException(ctx));
        return {ErrorKind::Sandbox, "the sandbox bridge reported a malformed script error", {}};
    }
    std::string name = PropStr(ctx, v.get(), "name");
    std::string message = PropStr(ctx, v.get(), "message");
    std::string stack = PropStr(ctx, v.get(), "stack");
    if (message.empty()) message = "the script failed";
    if (!name.empty() && name != "Error") message = name + ": " + message;
    return {ErrorKind::Script, std::move(message), std::move(stack)};
}

// ---- 进程级执行槽（port lib.rs execution_slots）----
// 一次执行占一个全新 VM 的 256 MiB 内存预算；槽位上限约束预算堆叠，到达序排队。
// 排队等槽的取消唤醒步长：AbortState 置位不通知本槽位的 cv，排队 waiter 以此步长
// 分段 wait_for 重查 abort（与工具结果等待的 25ms 步进同 posture），取消延迟 ≤ 一步。
constexpr auto kSlotAbortPollMs = std::chrono::milliseconds{25};

class ExecutionSlots {
public:
    enum class AcquireResult { kAcquired, kTimedOut, kAborted };

    // 排队等槽（最长 kExecutionQueueTimeout）；abort 非空时以 kSlotAbortPollMs 步进
    // 分段等待，排队期间取消在一个步长内返回 kAborted（AbortState 置位不通知 cv，
    // 单次 wait_for 的谓词只会在 Release / 超时时重查——那会白等到槽位授予或 60s）。
    AcquireResult Acquire(const std::atomic<bool> *abort) {
        std::unique_lock<std::mutex> lk(mu_);
        const auto deadline = std::chrono::steady_clock::now() + kExecutionQueueTimeout;
        for (;;) {
            if (abort && abort->load(std::memory_order_relaxed)) return AcquireResult::kAborted;
            if (active_ < kMaxConcurrentExecutions) break;
            const auto now = std::chrono::steady_clock::now();
            if (now >= deadline) return AcquireResult::kTimedOut;
            auto step = std::chrono::duration_cast<std::chrono::milliseconds>(
                abort != nullptr ? kSlotAbortPollMs : kExecutionQueueTimeout);
            const auto remain =
                std::chrono::duration_cast<std::chrono::milliseconds>(deadline - now);
            cv_.wait_for(lk, std::min(step, remain));
        }
        ++active_;
        return AcquireResult::kAcquired;
    }
    // notify_all：被唤醒的 waiter 里若有已取消的（它不占槽直接退出），notify_one 的
    // 唯一一次唤醒会被它消耗，正常 waiter 得继续睡到下次 Release / 超时。
    void Release() {
        {
            std::scoped_lock lk(mu_);
            --active_;
        }
        cv_.notify_all();
    }

private:
    std::mutex mu_;
    std::condition_variable cv_;
    std::size_t active_ = 0;
};

ExecutionSlots &Slots() {
    static ExecutionSlots slots;
    return slots;
}

// ---- 驱动状态：宿主原生函数与驱动循环共享（同一 VM 线程，无锁）----
struct Drive {
    ExecResult *res = nullptr;
    std::atomic<bool> *abort = nullptr;
    ToolBridge *bridge = nullptr;  // M4-b：非空 = 工具桥接模式
    const SourceOptions *options = nullptr;
    clock::time_point deadline;     // options->timeout_ms 时有效
    clock::time_point burst_start;  // SLA 基准（每个 drain 相位重置）
    bool done = false;              // prelude hostDone 已上报
    bool ok = false;
    std::string payload;        // ok: value 的 JSON 文本；!ok: error 的 JSON 文本
    std::string writes = "[]";  // ok: store 写入 JSON

    [[nodiscard]] bool Aborted() const { return abort && abort->load(std::memory_order_relaxed); }
    [[nodiscard]] bool DeadlineHit(const clock::time_point now) const {
        return options->timeout_ms.has_value() && now >= deadline;
    }
    // SLA 只在无显式 deadline 时兜底（显式预算即契约）；缺省截止（kDefaultTimeoutMs）
    // 不算显式，紧循环照常被熔断。
    [[nodiscard]] bool SlaHit(const clock::time_point now) const {
        return !options->timeout_explicit &&
               std::chrono::duration_cast<std::chrono::milliseconds>(now - burst_start).count() >
                   kInterruptSlaMs;
    }
    [[nodiscard]] bool Interrupted() const {
        const auto now = clock::now();
        return Aborted() || DeadlineHit(now) || SlaHit(now);
    }
};

// 中断发生时的分类（镜像中断处理器的优先级：abort → deadline → SLA）。
ExecError InterruptError(const Drive &d) {
    if (d.Aborted()) return {ErrorKind::Aborted, "Execution aborted", {}};
    if (d.DeadlineHit(clock::now()))
        return {ErrorKind::Timeout,
                std::format("Execution timed out after {} ms", d.options->timeout_ms.value_or(0)),
                {}};
    return {ErrorKind::Sandbox,
            std::format("the script was interrupted after over {} ms of continuous VM activity "
                        "without yielding (a tight loop? codemode scripts must await regularly)",
                        kInterruptSlaMs),
            {}};
}

// 中断处理器（quickjs 按 opcode 预算轮询）：uncatchable interrupted 异常熔断。
int OnInterrupt(JSContext *, void *opaque) {
    return static_cast<Drive *>(opaque)->Interrupted() ? 1 : 0;
}

// 读 C 字符串参数（JS string → std::string；非串/转换失败 → 空串）。
std::string ArgStr(JSContext *ctx, JSValueConst v) {
    if (!JS_IsString(v)) return {};
    size_t len = 0;
    if (const char *s = JS_ToCStringLen(ctx, &len, v)) {
        std::string out(s, len);
        JS_FreeCString(ctx, s);
        return out;
    }
    JS_GetException(ctx);  // 转换抛出（OOM 等）：清栈降级为空串
    return {};
}

// ---- 宿主原生函数（工厂参数进入 prelude，从不是全局）----
// 工具调用出口（仅桥接模式注入）：把 {id, name, argsJson} 推过桥（立即返回，Promise
// 并发不被阻塞——port bridge.rs「Call 消息按脚本序同步到达」语义）。
JSValue HostCall(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    auto *d = boundary::quickjs::contextOpaque<Drive>(ctx);
    if (!d->bridge || d->done) return JS_UNDEFINED;
    ToolCallItem call;
    int64_t id = 0;
    if (argc > 0) JS_ToInt64(ctx, &id, argv[0]);
    call.call_id = static_cast<uint64_t>(id);
    if (argc > 1) call.name = ArgStr(ctx, argv[1]);
    if (argc > 2) call.args_json = ArgStr(ctx, argv[2]);
    d->bridge->PushCall(std::move(call));  // 唤醒主循环排空（on_call_enqueued）
    return JS_UNDEFINED;
}

JSValue HostOutput(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    auto *d = boundary::quickjs::contextOpaque<Drive>(ctx);
    if (d->done) return JS_UNDEFINED;  // done 之后不再追加（prelude 已先挡）
    const std::string kind = argc > 0 ? ArgStr(ctx, argv[0]) : std::string();
    if (kind == "image") {
        ImageItem img;
        if (argc > 1) img.data = ArgStr(ctx, argv[1]);
        img.mime = argc > 2 ? ArgStr(ctx, argv[2]) : std::string();
        if (img.mime.empty()) img.mime = "application/octet-stream";
        d->res->output.push_back(OutputItem{std::move(img), false});
        return JS_UNDEFINED;
    }
    TextItem t;
    if (argc > 1) t.text = ArgStr(ctx, argv[1]);
    d->res->output.push_back(OutputItem{std::move(t), kind == "console"});
    return JS_UNDEFINED;
}

JSValue HostDone(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    auto *d = boundary::quickjs::contextOpaque<Drive>(ctx);
    if (d->done) return JS_UNDEFINED;  // 幂等（exit 的 EXIT rejection 二次到达无害）
    d->done = true;
    d->ok = argc > 0 && JS_ToBool(ctx, argv[0]) == 1;
    if (d->ok) {
        if (argc > 2 && JS_IsString(argv[2])) {
            d->writes = ArgStr(ctx, argv[2]);
        }
        if (argc > 1 && JS_IsString(argv[1])) {  // null = 无返回值
            d->payload = ArgStr(ctx, argv[1]);
        }
    } else if (argc > 1 && JS_IsString(argv[1])) {
        d->payload = ArgStr(ctx, argv[1]);
    }
    return JS_UNDEFINED;
}

// ---- UTF-8 辅助：软截断按 code point 计数/切割 ----
size_t Utf8Count(std::string_view s) {
    size_t n = 0;
    for (char c : s)
        if (static_cast<unsigned char>(c) < 0x80 || (static_cast<unsigned char>(c) & 0xC0) != 0x80)
            ++n;
    return n;
}

// 前 cp_count 个 code point 的字节边界（不劈开 UTF-8 序列）。
size_t Utf8Boundary(std::string_view s, size_t cp_count) {
    size_t i = 0;
    while (i < s.size() && cp_count > 0) {
        ++i;
        if ((static_cast<unsigned char>(s[i - 1]) & 0xC0) != 0x80) --cp_count;
    }
    while (i < s.size() && (static_cast<unsigned char>(s[i]) & 0xC0) == 0x80) ++i;
    return i;
}

}  // namespace

// ---- 源指令（port source.rs）----
std::expected<ParsedSource, std::string> ParseSource(std::string_view input) {
    constexpr std::string_view kPrefix = "// @options:";
    constexpr std::string_view kSupported = "`max_output_tokens` and `timeout_ms`";
    const auto trim_view = [](std::string_view s) {
        const auto b = s.find_first_not_of(" \t\r\n");
        if (b == std::string_view::npos) return std::string_view{};
        const auto e = s.find_last_not_of(" \t\r\n");
        return s.substr(b, e - b + 1);
    };
    if (trim_view(input).empty()) {
        return std::unexpected(
            "Expected JavaScript source text (non-empty). Provide JS only, optionally with a "
            "first line `// @options: {\"max_output_tokens\": 1000}`.");
    }
    const size_t newline = input.find('\n');
    if (newline == std::string_view::npos) {
        // 单行：要么普通代码，要么无 body 的 options 行。
        if (trim_view(input).starts_with(kPrefix)) {
            return std::unexpected(
                "The @options line must be followed by JavaScript source on subsequent lines");
        }
        return ParsedSource{std::string(input), {}};
    }
    const std::string_view first_line = trim_view(input.substr(0, newline));
    if (!first_line.starts_with(kPrefix)) {
        return ParsedSource{std::string(input), {}};
    }
    // 首个换行之后的全部内容；前导 \n 保持 options 行为空行 → 脚本行号不变。
    const std::string_view rest = input.substr(newline);
    if (trim_view(rest).empty()) {
        return std::unexpected(
            "The @options line must be followed by JavaScript source on subsequent lines");
    }
    const std::string_view directive = trim_view(first_line.substr(kPrefix.size()));
    if (directive.empty()) {
        return std::unexpected(
            std::format("@options must be a JSON object with supported fields {}", kSupported));
    }
    simdjson::dom::parser parser;
    simdjson::dom::element doc;
    if (parser.parse(std::string(directive)).get(doc) != simdjson::SUCCESS) {
        return std::unexpected(std::format(
            "@options must be valid JSON with supported fields {}: parse error", kSupported));
    }
    if (!doc.is_object()) {
        return std::unexpected(
            std::format("@options must be a JSON object with supported fields {}", kSupported));
    }
    SourceOptions options;
    for (auto field : simdjson::dom::object(doc)) {
        const std::string_view key = field.key;
        if (key == "max_output_tokens") {
            uint64_t v = 0;
            if (field.value.get(v) != simdjson::SUCCESS) {
                return std::unexpected(
                    "@options field `max_output_tokens` must be a non-negative integer");
            }
            options.max_output_tokens = static_cast<std::size_t>(v);
        } else if (key == "timeout_ms") {
            uint64_t v = 0;
            if (field.value.get(v) != simdjson::SUCCESS || v == 0) {
                return std::unexpected("@options field `timeout_ms` must be a positive integer");
            }
            options.timeout_ms = v;
            options.timeout_explicit = true;
        } else {
            return std::unexpected(
                std::format("@options only supports {}; got `{}`", kSupported, key));
        }
    }
    return ParsedSource{std::string(rest), options};
}

// ---- 渲染与软截断（port types.rs render_output）----
std::string RenderOutput(std::span<const OutputItem> items, std::size_t max_output_tokens,
                         bool *truncated, std::string *full_output) {
    std::string body;
    std::string console;
    for (const auto &item : items) {
        // image 项不贡献文本（独立作为 image 输出携带；port types.rs）。
        const auto *t = std::get_if<TextItem>(&item.body);
        if (!t) continue;
        std::string &sink = item.console ? console : body;
        if (!sink.empty()) sink.push_back('\n');
        sink += t->text;
    }
    std::string full = std::move(body);
    if (!console.empty()) {
        const std::string block = std::format("<console_output>\n{}\n</console_output>", console);
        if (!full.empty()) full.push_back('\n');
        full += block;
    }

    const std::size_t budget = max_output_tokens > (SIZE_MAX / kCharsPerToken)
                                   ? SIZE_MAX
                                   : max_output_tokens * kCharsPerToken;
    const std::size_t total = Utf8Count(full);
    if (total <= budget) {
        if (truncated) *truncated = false;
        return full;
    }
    const std::size_t half = budget / 2;
    const std::size_t omitted = total - 2 * half;
    const std::size_t head_end = Utf8Boundary(full, half);
    const std::size_t tail_start = Utf8Boundary(full, total - half);
    std::string out;
    out.reserve((head_end + 64) + (full.size() - tail_start));
    out.append(full, 0, head_end);
    std::format_to(std::back_inserter(out), "\n[... {} characters omitted ...]\n", omitted);
    out.append(full, tail_start, full.size() - tail_start);
    if (truncated) *truncated = true;
    if (full_output) *full_output = std::move(full);
    return out;
}

// ---- store 写入解码（port store.rs parse_writes）----
std::expected<StoreWrites, std::string> ParseWrites(std::string_view payload) {
    simdjson::dom::parser parser;
    simdjson::dom::element doc;
    {
        auto err = parser.parse(std::string(payload)).get(doc);
        if (err != simdjson::SUCCESS) {
            return std::unexpected(
                std::format("store writes are not valid JSON: {}", simdjson::error_message(err)));
        }
    }
    simdjson::dom::array entries;
    if (doc.get(entries) != simdjson::SUCCESS)
        return std::unexpected("store writes are not an array");
    StoreWrites writes;
    for (auto entry : entries) {
        simdjson::dom::array parts;
        if (entry.get(parts) != simdjson::SUCCESS) {
            return std::unexpected("store writes contain a malformed entry");
        }
        size_t i = 0;
        std::string_view key;
        for (auto part : parts) {
            std::string_view s;
            if (part.get(s) != simdjson::SUCCESS) {
                return std::unexpected("store writes contain a malformed entry");
            }
            if (i == 0) {
                key = s;
            } else if (i == 1) {
                // 第二个元素是值的 JSON 文本（非 JSON 值）：端到端保持序列化文本。
                writes.set.emplace_back(key, s);
            } else {
                return std::unexpected("store writes contain a malformed entry");
            }
            ++i;
        }
        if (i == 1) {
            writes.del.emplace_back(key);
        } else if (i == 0 || i > 2) {
            return std::unexpected("store writes contain a malformed entry");
        }
    }
    return writes;
}

const char *CallStatusName(CallStatus status) {
    switch (status) {
        case CallStatus::Ok:
            return "ok";
        case CallStatus::Error:
            return "error";
        case CallStatus::Cancelled:
            return "cancelled";
    }
    return "cancelled";
}

// ---- VM 执行（port sandbox.rs / lib.rs execute）----
ExecResult RunVm(const VmParams &params, std::atomic<bool> *abort, ToolBridge *bridge) {
    // 到达即计时（槽位排队超时的墙钟 = 排队等待本身，port lib.rs pre-slot 语义）。
    const auto entered = clock::now();
    const auto entered_ms = [&] {
        return std::chrono::duration_cast<std::chrono::duration<double, std::milli>>(clock::now() -
                                                                                     entered)
            .count();
    };
    ExecResult res;
    const auto sandbox_fail = [&](std::string message) {
        res.error = ExecError{ErrorKind::Sandbox, std::move(message), {}};
        res.wall_time_ms = entered_ms();
        return res;
    };

    Drive d;
    d.res = &res;
    d.abort = abort;
    d.bridge = bridge;
    d.options = &params.options;
    auto started = clock::now();
    const auto wall_ms = [&] {
        return std::chrono::duration_cast<std::chrono::duration<double, std::milli>>(clock::now() -
                                                                                     started)
            .count();
    };
    const auto interrupt_finish = [&] {
        res.error = InterruptError(d);
        res.wall_time_ms = wall_ms();
        return res;
    };

    // ---- 启动前已取消 → Aborted（不起 VM，与契约分类一致）----
    if (d.Aborted()) return interrupt_finish();

    // ---- 进程级执行槽：到达序排队，超时以 Sandbox 收尾（宿主资源失败非脚本错误）；
    // 排队期间取消 → Acquire 感知后 Aborted；授予后才开表——排队不计入 run 墙钟与
    // @options deadline（port lib.rs）----
    const auto acquired = Slots().Acquire(abort);
    if (acquired == ExecutionSlots::AcquireResult::kAborted) return interrupt_finish();
    if (acquired == ExecutionSlots::AcquireResult::kTimedOut) {
        return sandbox_fail(
            std::format("another codemode execution holds the process-wide slot; "
                        "waited {}s",
                        kExecutionQueueTimeout.count()));
    }
    struct SlotGuard {
        ~SlotGuard() { Slots().Release(); }
    } slot_guard;
    started = clock::now();  // 授予后才起表
    if (params.options.timeout_ms) {
        d.deadline = started + std::chrono::milliseconds(*params.options.timeout_ms);
    }

    JSRuntime *rt = JS_NewRuntime();
    if (!rt) return sandbox_fail("the QuickJS runtime could not be created");
    // RAII：ctx 先释 → GC → runtime 释（JS_FreeRuntime 的 gc_obj_list 断言为硬验收）。
    struct VmGuard {
        JSRuntime *rt;
        JSContext *ctx;
        ~VmGuard() {
            if (ctx) JS_FreeContext(ctx);
            if (rt) {
                JS_RunGC(rt);
                JS_FreeRuntime(rt);
            }
        }
    } guard{rt, nullptr};

    // ---- 护栏（port sandbox.rs / Worker 同 posture）----
    JS_SetMemoryLimit(rt, kMemoryLimitBytes);
    JS_SetMaxStackSize(rt, kStackLimitBytes);
    JS_SetInterruptHandler(rt, OnInterrupt, &d);

    guard.ctx = JS_NewContextRaw(rt);
    JSContext *ctx = guard.ctx;
    if (!ctx) return sandbox_fail("the QuickJS context could not be created");
    boundary::quickjs::attachContextOpaque(ctx, &d);
    if (!InstallSandboxIntrinsics(ctx))
        return sandbox_fail("the sandbox intrinsics could not be installed");

    // ---- prelude：求值 → 工厂 → api { run, settle, pendingCount } ----
    d.burst_start = clock::now();
    JsValue factory(ctx, JS_Eval(ctx, kPrelude, std::strlen(kPrelude), "codemode-prelude.js",
                                 JS_EVAL_TYPE_GLOBAL));
    if (JS_IsException(factory.get())) {
        bool was_interrupt = false;
        const std::string desc = TakeException(ctx, &was_interrupt);
        if (!was_interrupt && !d.Interrupted()) {
            return sandbox_fail("the sandbox prelude failed to evaluate: " + desc);
        }
        return interrupt_finish();
    }
    JsValue api(ctx, [&] {
        JSValue args[3] = {bridge ? JS_NewCFunction(ctx, HostCall, "hostCall", 3) : JS_NULL,
                           JS_NewCFunction(ctx, HostOutput, "hostOutput", 3),
                           JS_NewCFunction(ctx, HostDone, "hostDone", 3)};
        JSValue a = JS_Call(ctx, factory.get(), JS_UNDEFINED, 3, args);
        JS_FreeValue(ctx, args[0]);
        JS_FreeValue(ctx, args[1]);
        JS_FreeValue(ctx, args[2]);
        return a;
    }());
    if (JS_IsException(api.get())) {
        bool was_interrupt = false;
        const std::string desc = TakeException(ctx, &was_interrupt);
        if (!was_interrupt && !d.Interrupted()) {
            return sandbox_fail("the sandbox prelude failed to initialize: " + desc);
        }
        return interrupt_finish();
    }

    // ---- 脚本：async function body 包装（：前缀保持单行 → 栈行号 = 源码行号）----
    std::string wrapper = "(async (tools, console) => {" + params.code + "\n})";
    JsValue script_fn(
        ctx, JS_Eval(ctx, wrapper.c_str(), wrapper.size(), "codemode.js", JS_EVAL_TYPE_GLOBAL));
    if (JS_IsException(script_fn.get())) {
        bool was_interrupt = false;
        const std::string desc = TakeException(ctx, &was_interrupt);
        if (was_interrupt || d.Interrupted()) return interrupt_finish();
        res.error = ScriptErrorFromJson(ctx, desc);
        res.wall_time_ms = wall_ms();
        return res;
    }

    // ---- run：启动脚本；脚本级异常在 prelude 内捕获、经 done 报告 ----
    d.burst_start = clock::now();
    JsValue run_fn(ctx, JS_GetPropertyStr(ctx, api.get(), "run"));
    JSValue script_arg = script_fn.get();  // borrowed（所有权仍在 script_fn）
    JsValue started_promise(ctx, JS_Call(ctx, run_fn.get(), api.get(), 1, &script_arg));
    if (JS_IsException(started_promise.get())) {
        bool was_interrupt = false;
        const std::string desc = TakeException(ctx, &was_interrupt);
        if (!was_interrupt && !d.Interrupted()) {
            return sandbox_fail("the script could not be started: " + desc);
        }
        return interrupt_finish();
    }

    // ---- 驱动循环：排空 job 队列（job 间查中断）→ 投递工具结果 → done/hang 判定 ----
    for (;;) {
        d.burst_start = clock::now();  // SLA 基准：每个 drain 相位重置
        JSContext *job_ctx = nullptr;
        int n = 0;
        while ((n = JS_ExecutePendingJob(rt, &job_ctx)) > 0) {
            if (d.Interrupted()) return interrupt_finish();
        }
        if (n < 0) {
            bool was_interrupt = false;
            const std::string desc = TakeException(job_ctx, &was_interrupt);
            if (was_interrupt || d.Interrupted()) return interrupt_finish();
            return sandbox_fail("a promise job failed: " + desc);
        }
        if (d.done) break;
        if (d.Interrupted()) return interrupt_finish();

        // ---- M4-b：先投递已到达的工具结果（settle 排微任务，回到 job 排空）----
        if (d.bridge) {
            std::vector<ToolResultItem> results = d.bridge->DrainResults();
            if (!results.empty()) {
                JsValue settle_fn(ctx, JS_GetPropertyStr(ctx, api.get(), "settle"));
                if (!JS_IsFunction(ctx, settle_fn.get())) {
                    return sandbox_fail("the sandbox prelude is missing its settle hook");
                }
                for (const ToolResultItem &r : results) {
                    if (d.Interrupted()) return interrupt_finish();
                    JSValue sargs[3] = {JS_NewInt64(ctx, static_cast<int64_t>(r.call_id)),
                                        JS_NewBool(ctx, r.ok),
                                        JS_NewStringLen(ctx, r.payload.data(), r.payload.size())};
                    JsValue settled(ctx, JS_Call(ctx, settle_fn.get(), api.get(), 3, sargs));
                    JS_FreeValue(ctx, sargs[0]);
                    JS_FreeValue(ctx, sargs[1]);
                    JS_FreeValue(ctx, sargs[2]);
                    if (JS_IsException(settled.get())) {
                        bool was_interrupt = false;
                        const std::string desc = TakeException(ctx, &was_interrupt);
                        if (was_interrupt || d.Interrupted()) return interrupt_finish();
                        return sandbox_fail("a tool result could not be delivered: " + desc);
                    }
                }
                continue;
            }
        }

        // ---- hang 检测：队列空 + 未落定 + 无在途工具调用（已到达结果已在上一步投递）
        // → 无 timers/IO 的 VM 里没有任何东西能再唤醒它（port sandbox.rs）----
        JsValue pc(ctx, JS_GetPropertyStr(ctx, api.get(), "pendingCount"));
        JsValue cnt(ctx, JS_Call(ctx, pc.get(), api.get(), 0, nullptr));
        if (JS_IsException(cnt.get())) {
            bool was_interrupt = false;
            const std::string desc = TakeException(ctx, &was_interrupt);
            if (was_interrupt || d.Interrupted()) return interrupt_finish();
            return sandbox_fail("the sandbox prelude is missing its pending-count hook: " + desc);
        }
        int pending = 0;
        JS_ToInt32(ctx, &pending, cnt.get());
        if (pending == 0) {
            res.error = ExecError{ErrorKind::Sandbox,
                                  "the script is waiting on a promise that can never settle: "
                                  "no tool call is pending, and timers do not exist here",
                                  {}};
            res.wall_time_ms = wall_ms();
            return res;
        }
        // 桥接模式：阻塞等宿主投递工具结果（cv 25ms 步进查中断/abort/deadline，非
        // busy-spin；PushResult 唤醒）。
        if (d.bridge) {
            d.bridge->WaitResult(std::chrono::milliseconds(25));
            continue;
        }
        // 无桥接（M4-a stub）：pending 恒 0，本分支不可达；保守让出 CPU，中断在下一
        // 次 JS 交互时依旧熔断。
        std::this_thread::sleep_for(std::chrono::milliseconds(25));
    }

    // ---- 落定：折叠 done 消息（port lib.rs assemble）----
    if (d.ok) {
        if (!d.payload.empty()) res.value = std::move(d.payload);
        auto writes = ParseWrites(d.writes);
        if (!writes) {
            return sandbox_fail("the sandbox bridge reported malformed store writes: " +
                                writes.error());
        }
        res.store_writes = std::move(*writes);
    } else {
        res.error = ScriptErrorFromJson(ctx, d.payload);
    }
    bool truncated = false;
    res.text =
        RenderOutput(res.output, params.options.max_output_tokens, &truncated, &res.full_output);
    res.truncated = truncated;
    res.wall_time_ms = wall_ms();
    return res;
}

const char *ErrorKindName(ErrorKind kind) {
    switch (kind) {
        case ErrorKind::Script:
            return "Script";
        case ErrorKind::Timeout:
            return "Timeout";
        case ErrorKind::Aborted:
            return "Aborted";
        case ErrorKind::Sandbox:
            return "Sandbox";
    }
    return "Script";
}

}  // namespace harness::codemode
