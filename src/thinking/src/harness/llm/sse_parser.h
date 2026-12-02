// 通用 SSE 帧解析器：增量、纯内存、抗半包/粘包（architecture.md §15.7 共享传输核）。
// 输入任意切片字节流，输出完整 SSE 帧（event + data）。无网络依赖，可用抓包做毫秒级单测。
#pragma once

#include <string>
#include <string_view>
#include <vector>

namespace harness::llm {

struct SseFrame {
    std::string event;  // event: 行（缺省 "message"）
    std::string data;   // data: 行（多行以 \n 拼接）
};

class SseParser {
public:
    // 喂入字节切片，把本次凑齐的完整帧追加到 out。
    void Feed(std::string_view chunk, std::vector<SseFrame>& out);
    // 流结束：冲刷残留（无尾随空行的最后一帧）。
    void Flush(std::vector<SseFrame>& out);

private:
    void Dispatch(std::vector<SseFrame>& out);
    std::string buf_;
    std::string cur_event_;
    std::string cur_data_;
    bool has_field_ = false;
};

}  // namespace harness::llm
