#include "harness/llm/stream_event.h"

namespace harness::llm {

const char *StreamEventTypeName(StreamEventType t) {
    switch (t) {
        case StreamEventType::MessageStart:
            return "message_start";
        case StreamEventType::TextDelta:
            return "text_delta";
        case StreamEventType::ThinkingStart:
            return "thinking_start";
        case StreamEventType::ThinkingDelta:
            return "thinking_delta";
        case StreamEventType::ThinkingEnd:
            return "thinking_end";
        case StreamEventType::ToolCallStart:
            return "toolcall_start";
        case StreamEventType::ToolCallDelta:
            return "toolcall_delta";
        case StreamEventType::ToolCallEnd:
            return "toolcall_end";
        case StreamEventType::Usage:
            return "usage";
        case StreamEventType::ProviderState:
            return "provider_state";
        case StreamEventType::Done:
            return "done";
        case StreamEventType::Error:
            return "error";
    }
    return "unknown";
}

}  // namespace harness::llm
