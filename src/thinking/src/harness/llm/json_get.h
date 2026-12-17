// simdjson DOM 安全取值 helper（engine:llm 各 wire 适配器共用）。
// simdjson_result 的链式隐式转换在键缺失 / 类型不符时会走 error 路径（debug 版断言/异常）；
// 这里统一显式 get()：缺失 / 类型不符时返回空值或 false，调用方无需 try/catch。
// 约束：不可把默认构造（空 tape）的 element 传进来——simdjson debug 版对空 tape 的访问会断言；
// 二级 / 三级取值请逐层 GetChild，中间层缺失时 GetChild 不改动 out。
#pragma once

#include <cstdint>
#include <string>
#include <string_view>

#include "simdjson.h"

namespace harness::llm {

// 子对象取值：成功时写入 out 并返回 true；缺失 / 类型不符返回 false（out 未改动）。
[[nodiscard]] inline bool GetChild(simdjson::dom::element el, const char *key,
                                   simdjson::dom::element &out) {
    return el[key].get(out) == simdjson::SUCCESS;
}

// 字符串字段：缺失 / 类型不符 → 空串。
[[nodiscard]] inline std::string GetStr(simdjson::dom::element el, const char *key) {
    std::string_view v;
    if (el[key].get(v) == simdjson::SUCCESS) return std::string(v);
    return {};
}

// 整数字段：缺失 / 类型不符 → 0。
[[nodiscard]] inline int64_t GetInt(simdjson::dom::element el, const char *key) {
    int64_t v = 0;
    if (el[key].get(v) == simdjson::SUCCESS) return v;
    return 0;
}

// 二级取值（el[obj_key][key]），中间层缺失时安全返回空值。
[[nodiscard]] inline std::string GetStrAt(simdjson::dom::element el, const char *obj_key,
                                          const char *key) {
    simdjson::dom::element inner;
    if (!GetChild(el, obj_key, inner)) return {};
    return GetStr(inner, key);
}

[[nodiscard]] inline int64_t GetIntAt(simdjson::dom::element el, const char *obj_key,
                                      const char *key) {
    simdjson::dom::element inner;
    if (!GetChild(el, obj_key, inner)) return 0;
    return GetInt(inner, key);
}

}  // namespace harness::llm
