#include "harness/llm/sse_parser.h"

namespace harness::llm {

void SseParser::Dispatch(std::vector<SseFrame>& out) {
    if (has_field_) {
        out.push_back({cur_event_.empty() ? "message" : cur_event_, cur_data_});
    }
    cur_event_.clear();
    cur_data_.clear();
    has_field_ = false;
}

void SseParser::Feed(std::string_view chunk, std::vector<SseFrame>& out) {
    buf_.append(chunk);
    size_t pos = 0;
    while (true) {
        size_t nl = buf_.find('\n', pos);
        if (nl == std::string::npos) break;  // 半包：残行留待下次
        std::string line = buf_.substr(pos, nl - pos);
        if (!line.empty() && line.back() == '\r') line.pop_back();
        pos = nl + 1;

        if (line.empty()) {
            Dispatch(out);  // 空行 = 帧边界
            continue;
        }
        if (line[0] == ':') continue;  // 注释行
        auto colon = line.find(':');
        std::string field = line.substr(0, colon);
        std::string value = (colon == std::string::npos) ? "" : line.substr(colon + 1);
        if (!value.empty() && value[0] == ' ') value.erase(0, 1);
        if (field == "event") {
            cur_event_ = value;
            has_field_ = true;
        } else if (field == "data") {
            if (!cur_data_.empty()) cur_data_ += "\n";
            cur_data_ += value;
            has_field_ = true;
        }
        // 其余字段（id/retry）MVP 忽略
    }
    buf_.erase(0, pos);
}

void SseParser::Flush(std::vector<SseFrame>& out) {
    if (!buf_.empty()) {
        // 残留无换行尾行按一行处理
        std::string line = buf_;
        if (!line.empty() && line.back() == '\r') line.pop_back();
        if (!line.empty() && line[0] != ':') {
            auto colon = line.find(':');
            std::string field = line.substr(0, colon);
            std::string value = (colon == std::string::npos) ? "" : line.substr(colon + 1);
            if (!value.empty() && value[0] == ' ') value.erase(0, 1);
            if (field == "event") cur_event_ = value;
            else if (field == "data") {
                if (!cur_data_.empty()) cur_data_ += "\n";
                cur_data_ += value;
            }
            has_field_ = true;
        }
        buf_.clear();
    }
    Dispatch(out);
}

}  // namespace harness::llm
