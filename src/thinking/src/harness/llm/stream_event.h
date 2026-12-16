// 统一流式事件模型（architecture.md §15.7）。与 pi AssistantMessageEvent 同构（附录 C）。
// MVP 仅 Anthropic Messages 适配器产出这些事件；C++ 解析，JS 消费。
#pragma once

#include <cstdint>
#include <string>

namespace harness::llm {

enum class StreamEventType {
    MessageStart,     // message_start（含输入 token）
    TextDelta,        // content_block_delta: text_delta
    ThinkingStart,    // content_block_start: thinking / redacted_thinking（contentIndex）
    ThinkingDelta,    // content_block_delta: thinking_delta
    ThinkingEnd,      // content_block_stop: thinking（signature）/ redacted_thinking（redactedData）
    ToolCallStart,    // content_block_start: tool_use（id/name）
    ToolCallDelta,    // content_block_delta: input_json_delta（arguments 碎片）
    ToolCallEnd,      // content_block_stop（tool_use 块结束）
    Usage,            // message_delta（输出 token / stop_reason）
    ProviderState,    // 协议级回放状态（OpenAI Responses：response.output items 数组 JSON）
    Done,             // message_stop
    Error,            // error 事件 / 传输失败
};

struct StreamEvent {
    StreamEventType type = StreamEventType::Done;
    int contentIndex = -1;       // content block 索引
    std::string text;            // delta 文本 / thinking / tool arguments 碎片
    std::string toolCallId;      // ToolCallStart
    std::string toolName;        // ToolCallStart
    std::string stopReason;      // Usage / Done
    std::string error;           // Error
    // 结构化错误面（Error 事件）：JS 韧性层据此分类/退避，无需正则反解文案。
    // errorType：http | network | stream | protocol | provider；httpStatus：HTTP 状态码（0=无）；
    // retryAfterMs：服务端 Retry-After（秒或 HTTP-date 换算，0=无）；requestId：服务端请求 id（无=""）。
    std::string errorType;
    int httpStatus = 0;
    int64_t retryAfterMs = 0;
    std::string requestId;
    // 错误响应体（仅 Error 事件）：传输级 http 错误 = 响应体前 2048 字节；provider SSE error 帧 =
    // 该帧 data 原文（JSON）。不受 includeRaw 门控（错误帧小而稀少，韧性层据此解析业务码）。
    std::string errorBody;
    std::string raw;             // 原始帧 JSON 透传（仅 includeRaw/debug 逃生舱，§15.7）
    int64_t inputTokens = 0;     // MessageStart
    int64_t outputTokens = 0;    // Usage
    int64_t reasoningTokens = 0;     // 推理 token（Usage 携带；outputTokens 的子集，OpenAI wire 携带）
    int64_t cacheReadTokens = 0;     // prompt cache 命中（read）tokens
    int64_t cacheWriteTokens = 0;    // 写入 prompt cache（creation）的 tokens
    int64_t cacheWrite1hTokens = 0;  // cache creation 中 1h TTL 桶（Anthropic 扩展保留）
    // 推理块回放面（Anthropic extended thinking）：
    // ThinkingEnd 携带 signature（thinking 块必须原样回传的签名）或 redactedData
    // （redacted_thinking 块的 opaque data；与 signature 互斥）。
    std::string signature;
    std::string redactedData;
    // ProviderState 事件面（OpenAI Responses）：provider = "openai-responses"；
    // providerData = response.completed.response.output 的原始 items JSON 数组（含 reasoning/
    // encrypted_content、function_call id、message phase），下一轮请求整体原样重放。
    std::string provider;
    std::string providerData;
};

const char* StreamEventTypeName(StreamEventType t);

}  // namespace harness::llm
