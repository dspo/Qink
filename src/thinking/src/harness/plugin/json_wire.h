// 插件子系统 IPC 的最小 JSON 模型（M7-a）：核心与插件宿主两侧共用。
// architecture.md §15.5：RPC 帧 {id, method, params} / {id, result} | {id, error}。
// 只覆盖 RPC 需要的 JSON 子集（object/array/string/number/bool/null），解析设深度与
// 尺寸上限——输入来自不可信插件进程，任何字节都可能到达。数字统一以 double 承载
// （RPC 参数只有 id/offset/limit/配额等小整数，文件内容一律走 string）。
#pragma once

#include <cstdint>
#include <expected>
#include <map>
#include <string>
#include <string_view>
#include <variant>
#include <vector>

namespace harness::plugin {

class JsonValue {
public:
    using Array = std::vector<JsonValue>;
    using Object = std::map<std::string, JsonValue, std::less<>>;

    JsonValue() : value_(nullptr) {}
    explicit JsonValue(std::nullptr_t) : value_(nullptr) {}
    explicit JsonValue(bool value) : value_(value) {}
    explicit JsonValue(double value) : value_(value) {}
    explicit JsonValue(std::string value) : value_(std::move(value)) {}
    explicit JsonValue(const char *value) : value_(std::string(value)) {}
    explicit JsonValue(Array value) : value_(std::move(value)) {}
    explicit JsonValue(Object value) : value_(std::move(value)) {}

    [[nodiscard]] bool is_null() const { return std::holds_alternative<std::nullptr_t>(value_); }
    [[nodiscard]] bool is_bool() const { return std::holds_alternative<bool>(value_); }
    [[nodiscard]] bool is_number() const { return std::holds_alternative<double>(value_); }
    [[nodiscard]] bool is_string() const { return std::holds_alternative<std::string>(value_); }
    [[nodiscard]] bool is_array() const { return std::holds_alternative<Array>(value_); }
    [[nodiscard]] bool is_object() const { return std::holds_alternative<Object>(value_); }

    [[nodiscard]] bool as_bool(bool def = false) const;
    [[nodiscard]] double as_number(double def = 0.0) const;
    [[nodiscard]] std::int64_t as_int64(std::int64_t def = 0) const;
    [[nodiscard]] const std::string *as_string() const;
    [[nodiscard]] const Array *as_array() const;
    [[nodiscard]] const Object *as_object() const;
    [[nodiscard]] Array *as_array();
    [[nodiscard]] Object *as_object();

    // 对象成员读取；缺失或类型不符时返回默认值（RPC 层自行决定是否严格）。
    [[nodiscard]] const JsonValue *Find(std::string_view key) const;
    [[nodiscard]] const JsonValue &At(std::string_view key) const;  // 缺失 → null 引用
    [[nodiscard]] std::string GetString(std::string_view key, std::string_view def = {}) const;
    [[nodiscard]] bool GetBool(std::string_view key, bool def = false) const;
    [[nodiscard]] std::int64_t GetInt64(std::string_view key, std::int64_t def = 0) const;

    // 对象写入（非 object 时先重置为 object）。
    JsonValue &Set(std::string key, JsonValue value);

    [[nodiscard]] std::string Dump() const;

    // 严格 JSON 解析：尾随垃圾、控制字符、超深嵌套、超长数字都视为错误。
    [[nodiscard]] static std::expected<JsonValue, std::string> Parse(std::string_view text);

    bool operator==(const JsonValue &) const = default;

private:
    std::variant<std::nullptr_t, bool, double, std::string, Array, Object> value_;
};

}  // namespace harness::plugin
