// 最小 JSON 模型实现（见 json_wire.h）。手写递归下降解析器：无第三方依赖，
// 核心与最小插件宿主都能只链 qjs 使用；解析上限保护不可信输入。
#include "harness/plugin/json_wire.h"

#include <cmath>
#include <cstdlib>
#include <format>
#include <string_view>

namespace harness::plugin {

namespace {

constexpr std::size_t kMaxDepth = 64;
constexpr std::size_t kMaxNumberChars = 512;

// UTF-8 编码（含 WTF-8 语义：孤立代理项按 3 字节写出，QuickJS 字符串可承载）。
void AppendUtf8(std::string *outPtr, std::uint32_t cp) {
    auto &out = *outPtr;
    if (cp <= 0x7F) {
        out.push_back(static_cast<char>(cp));
    } else if (cp <= 0x7FF) {
        out.push_back(static_cast<char>(0xC0 | (cp >> 6)));
        out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
    } else if (cp <= 0xFFFF) {
        out.push_back(static_cast<char>(0xE0 | (cp >> 12)));
        out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
        out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
    } else {
        out.push_back(static_cast<char>(0xF0 | (cp >> 18)));
        out.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
        out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
        out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
    }
}

int HexDigit(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

class Parser {
public:
    explicit Parser(std::string_view text) : text_(text) {}

    [[nodiscard]] std::expected<JsonValue, std::string> Parse() {
        SkipWs();
        auto value = ParseValue(0);
        if (!value) return value;
        SkipWs();
        if (pos_ != text_.size()) return std::unexpected(Error("trailing characters"));
        return value;
    }

private:
    [[nodiscard]] std::string Error(std::string_view message) const {
        return std::format("json: {} at offset {}", message, pos_);
    }

    [[nodiscard]] bool Eof() const { return pos_ >= text_.size(); }
    [[nodiscard]] char Peek() const { return Eof() ? '\0' : text_[pos_]; }

    void SkipWs() {
        while (!Eof()) {
            const char c = text_[pos_];
            if (c != ' ' && c != '\t' && c != '\n' && c != '\r') break;
            ++pos_;
        }
    }

    [[nodiscard]] std::expected<JsonValue, std::string> ParseValue(std::size_t depth) {
        if (depth > kMaxDepth) return std::unexpected(Error("nesting too deep"));
        if (Eof()) return std::unexpected(Error("unexpected end of input"));
        switch (Peek()) {
            case '{':
                return ParseObject(depth);
            case '[':
                return ParseArray(depth);
            case '"': {
                auto s = ParseString();
                if (!s) return std::unexpected(s.error());
                return JsonValue(std::move(*s));
            }
            case 't':
                if (text_.substr(pos_, 4) == "true") {
                    pos_ += 4;
                    return JsonValue(true);
                }
                break;
            case 'f':
                if (text_.substr(pos_, 5) == "false") {
                    pos_ += 5;
                    return JsonValue(false);
                }
                break;
            case 'n':
                if (text_.substr(pos_, 4) == "null") {
                    pos_ += 4;
                    return JsonValue(nullptr);
                }
                break;
            default:
                break;
        }
        if (Peek() == '-' || (Peek() >= '0' && Peek() <= '9')) return ParseNumber();
        return std::unexpected(Error("unexpected character"));
    }

    [[nodiscard]] std::expected<JsonValue, std::string> ParseObject(std::size_t depth) {
        ++pos_;  // '{'
        JsonValue::Object object;
        SkipWs();
        if (Peek() == '}') {
            ++pos_;
            return JsonValue(std::move(object));
        }
        for (;;) {
            SkipWs();
            if (Peek() != '"') return std::unexpected(Error("object key expected"));
            auto key = ParseString();
            if (!key) return std::unexpected(key.error());
            SkipWs();
            if (Peek() != ':') return std::unexpected(Error("':' expected"));
            ++pos_;
            SkipWs();
            auto value = ParseValue(depth + 1);
            if (!value) return value;
            object.insert_or_assign(std::move(*key), std::move(*value));
            SkipWs();
            if (Peek() == ',') {
                ++pos_;
                continue;
            }
            if (Peek() == '}') {
                ++pos_;
                return JsonValue(std::move(object));
            }
            return std::unexpected(Error("',' or '}' expected"));
        }
    }

    [[nodiscard]] std::expected<JsonValue, std::string> ParseArray(std::size_t depth) {
        ++pos_;  // '['
        JsonValue::Array array;
        SkipWs();
        if (Peek() == ']') {
            ++pos_;
            return JsonValue(std::move(array));
        }
        for (;;) {
            SkipWs();
            auto value = ParseValue(depth + 1);
            if (!value) return value;
            array.push_back(std::move(*value));
            SkipWs();
            if (Peek() == ',') {
                ++pos_;
                continue;
            }
            if (Peek() == ']') {
                ++pos_;
                return JsonValue(std::move(array));
            }
            return std::unexpected(Error("',' or ']' expected"));
        }
    }

    [[nodiscard]] std::expected<std::string, std::string> ParseString() {
        if (Peek() != '"') return std::unexpected(Error("string expected"));
        ++pos_;
        std::string out;
        while (!Eof()) {
            const char c = text_[pos_++];
            if (c == '"') return out;
            if (c == '\\') {
                if (Eof()) return std::unexpected(Error("unterminated escape"));
                const char esc = text_[pos_++];
                switch (esc) {
                    case '"':
                        out.push_back('"');
                        break;
                    case '\\':
                        out.push_back('\\');
                        break;
                    case '/':
                        out.push_back('/');
                        break;
                    case 'b':
                        out.push_back('\b');
                        break;
                    case 'f':
                        out.push_back('\f');
                        break;
                    case 'n':
                        out.push_back('\n');
                        break;
                    case 'r':
                        out.push_back('\r');
                        break;
                    case 't':
                        out.push_back('\t');
                        break;
                    case 'u': {
                        auto unit = ParseHex4();
                        if (!unit) return std::unexpected(unit.error());
                        std::uint32_t cp = *unit;
                        if (cp >= 0xD800 && cp <= 0xDBFF) {
                            // 代理对：高代理 + \u低代理 → 组合码点；孤立代理按 WTF-8 保留。
                            if (text_.substr(pos_, 2) == "\\u") {
                                const std::size_t saved = pos_;
                                pos_ += 2;
                                auto low = ParseHex4();
                                if (low && *low >= 0xDC00 && *low <= 0xDFFF) {
                                    cp = 0x10000 + ((cp - 0xD800) << 10) + (*low - 0xDC00);
                                } else {
                                    pos_ = saved;
                                }
                            }
                        }
                        AppendUtf8(&out, cp);
                        break;
                    }
                    default:
                        return std::unexpected(Error("bad escape"));
                }
                continue;
            }
            if (static_cast<unsigned char>(c) < 0x20)
                return std::unexpected(Error("control character in string"));
            out.push_back(c);
        }
        return std::unexpected(Error("unterminated string"));
    }

    [[nodiscard]] std::expected<std::uint32_t, std::string> ParseHex4() {
        if (pos_ + 4 > text_.size()) return std::unexpected(Error("short \\u escape"));
        std::uint32_t value = 0;
        for (int i = 0; i < 4; ++i) {
            const int digit = HexDigit(text_[pos_ + static_cast<std::size_t>(i)]);
            if (digit < 0) return std::unexpected(Error("bad \\u escape"));
            value = (value << 4) | static_cast<std::uint32_t>(digit);
        }
        pos_ += 4;
        return value;
    }

    [[nodiscard]] std::expected<JsonValue, std::string> ParseNumber() {
        const std::size_t start = pos_;
        if (Peek() == '-') ++pos_;
        if (Peek() == '0') {
            ++pos_;
        } else if (Peek() >= '1' && Peek() <= '9') {
            while (Peek() >= '0' && Peek() <= '9') ++pos_;
        } else {
            return std::unexpected(Error("bad number"));
        }
        if (Peek() == '.') {
            ++pos_;
            if (!(Peek() >= '0' && Peek() <= '9')) return std::unexpected(Error("bad number"));
            while (Peek() >= '0' && Peek() <= '9') ++pos_;
        }
        if (Peek() == 'e' || Peek() == 'E') {
            ++pos_;
            if (Peek() == '+' || Peek() == '-') ++pos_;
            if (!(Peek() >= '0' && Peek() <= '9')) return std::unexpected(Error("bad number"));
            while (Peek() >= '0' && Peek() <= '9') ++pos_;
        }
        const std::size_t len = pos_ - start;
        if (len > kMaxNumberChars) return std::unexpected(Error("number too long"));
        const std::string token(text_.substr(start, len));
        char *end = nullptr;
        const double value = std::strtod(token.c_str(), &end);
        if (end == nullptr || *end != '\0') return std::unexpected(Error("bad number"));
        return JsonValue(value);
    }

    std::string_view text_;
    std::size_t pos_ = 0;
};

void AppendEscaped(std::string *outPtr, std::string_view text) {
    auto &out = *outPtr;
    out.push_back('"');
    for (const char ch : text) {
        const auto c = static_cast<unsigned char>(ch);
        switch (c) {
            case '"':
                out.append("\\\"");
                break;
            case '\\':
                out.append("\\\\");
                break;
            case '\b':
                out.append("\\b");
                break;
            case '\f':
                out.append("\\f");
                break;
            case '\n':
                out.append("\\n");
                break;
            case '\r':
                out.append("\\r");
                break;
            case '\t':
                out.append("\\t");
                break;
            default:
                if (c < 0x20) {
                    out.append(std::format("\\u{:04x}", c));
                } else {
                    out.push_back(ch);
                }
        }
    }
    out.push_back('"');
}

void DumpTo(const JsonValue &value, std::string *outPtr, std::size_t depth) {
    auto &out = *outPtr;
    if (depth > kMaxDepth) {  // 防御：不允许把超深结构写爆栈
        out.append("null");
        return;
    }
    if (value.is_null()) {
        out.append("null");
    } else if (value.is_bool()) {
        out.append(value.as_bool() ? "true" : "false");
    } else if (value.is_number()) {
        const double number = value.as_number();
        if (!std::isfinite(number)) {
            out.append("null");
        } else if (number == std::floor(number) && std::abs(number) <= 1e15) {
            out.append(std::format("{}", static_cast<std::int64_t>(number)));
        } else {
            out.append(std::format("{:.17g}", number));
        }
    } else if (value.is_string()) {
        AppendEscaped(&out, *value.as_string());
    } else if (value.is_array()) {
        out.push_back('[');
        bool first = true;
        for (const auto &item : *value.as_array()) {
            if (!first) out.push_back(',');
            first = false;
            DumpTo(item, &out, depth + 1);
        }
        out.push_back(']');
    } else {
        out.push_back('{');
        bool first = true;
        for (const auto &[key, item] : *value.as_object()) {
            if (!first) out.push_back(',');
            first = false;
            AppendEscaped(&out, key);
            out.push_back(':');
            DumpTo(item, &out, depth + 1);
        }
        out.push_back('}');
    }
}

}  // namespace

bool JsonValue::as_bool(bool def) const {
    const auto *value = std::get_if<bool>(&value_);
    return value != nullptr ? *value : def;
}

double JsonValue::as_number(double def) const {
    const auto *value = std::get_if<double>(&value_);
    return value != nullptr ? *value : def;
}

std::int64_t JsonValue::as_int64(std::int64_t def) const {
    const auto *value = std::get_if<double>(&value_);
    if (value == nullptr || !std::isfinite(*value)) return def;
    if (*value < -9.0e18 || *value > 9.0e18) return def;
    return static_cast<std::int64_t>(*value);
}

const std::string *JsonValue::as_string() const { return std::get_if<std::string>(&value_); }

const JsonValue::Array *JsonValue::as_array() const { return std::get_if<Array>(&value_); }

const JsonValue::Object *JsonValue::as_object() const { return std::get_if<Object>(&value_); }

JsonValue::Array *JsonValue::as_array() { return std::get_if<Array>(&value_); }

JsonValue::Object *JsonValue::as_object() { return std::get_if<Object>(&value_); }

const JsonValue *JsonValue::Find(std::string_view key) const {
    const auto *object = as_object();
    if (object == nullptr) return nullptr;
    const auto it = object->find(key);
    return it == object->end() ? nullptr : &it->second;
}

const JsonValue &JsonValue::At(std::string_view key) const {
    static const JsonValue kNull;
    const JsonValue *value = Find(key);
    return value != nullptr ? *value : kNull;
}

std::string JsonValue::GetString(std::string_view key, std::string_view def) const {
    const JsonValue *value = Find(key);
    if (value == nullptr) return std::string(def);
    const std::string *text = value->as_string();
    return text != nullptr ? *text : std::string(def);
}

bool JsonValue::GetBool(std::string_view key, bool def) const {
    const JsonValue *value = Find(key);
    return value != nullptr ? value->as_bool(def) : def;
}

std::int64_t JsonValue::GetInt64(std::string_view key, std::int64_t def) const {
    const JsonValue *value = Find(key);
    return value != nullptr ? value->as_int64(def) : def;
}

JsonValue &JsonValue::Set(std::string key, JsonValue value) {
    if (!is_object()) value_ = Object{};
    std::get<Object>(value_).insert_or_assign(std::move(key), std::move(value));
    return *this;
}

std::string JsonValue::Dump() const {
    std::string out;
    DumpTo(*this, &out, 0);
    return out;
}

std::expected<JsonValue, std::string> JsonValue::Parse(std::string_view text) {
    return Parser(text).Parse();
}

}  // namespace harness::plugin
