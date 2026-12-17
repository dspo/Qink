#include "harness/llm/sse_parser.h"

namespace harness::llm {

void SseParser::Dispatch(std::vector<SseFrame> *outPtr) {
    auto &out = *outPtr;
    if (has_field_) {
        out.push_back({cur_event_.empty() ? "message" : cur_event_, cur_data_});
    }
    cur_event_.clear();
    cur_data_.clear();
    has_field_ = false;
}

void SseParser::HandleLine(std::string_view line, std::vector<SseFrame> *outPtr) {
    auto &out = *outPtr;
    if (!line.empty() && line.back() == '\r') line.remove_suffix(1);
    if (line.empty()) {
        Dispatch(&out);  // 空行 = 帧边界
        return;
    }
    if (line[0] == ':') return;  // 注释行
    const size_t colon = line.find(':');
    const std::string_view field = line.substr(0, colon);
    std::string_view value =
        (colon == std::string_view::npos) ? std::string_view{} : line.substr(colon + 1);
    if (!value.empty() && value[0] == ' ') value.remove_prefix(1);
    if (field == "event") {
        cur_event_ = value;
        has_field_ = true;
    } else if (field == "data") {
        if (!cur_data_.empty()) cur_data_ += '\n';
        cur_data_ += value;
        has_field_ = true;
    }
    // 其余字段（id/retry）忽略：不计入 has_field_，避免尾行仅含 id 时 Flush 出空 data 帧
}

void SseParser::Feed(std::string_view chunk, std::vector<SseFrame> *out) {
    buf_.append(chunk);
    size_t pos = 0;
    while (true) {
        const size_t nl = buf_.find('\n', pos);
        if (nl == std::string::npos) break;  // 半包：残行留待下次
        // HandleLine 只读 buf_（写入 cur_* / out），view 在调用期间有效
        HandleLine(std::string_view(buf_).substr(pos, nl - pos), out);
        pos = nl + 1;
    }
    buf_.erase(0, pos);
}

void SseParser::Flush(std::vector<SseFrame> *out) {
    if (!buf_.empty()) {
        // 残留无换行尾行按一行处理（字段规则与 Feed 一致）
        HandleLine(buf_, out);
        buf_.clear();
    }
    Dispatch(out);
}

}  // namespace harness::llm
