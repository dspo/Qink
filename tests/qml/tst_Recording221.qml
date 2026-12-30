import QtQuick
import QtTest
import Steer

// 会话 221 的生产 wire 录制（仅测试使用）：验证
// 「剧本模拟生产数据」——PianoConversation 直接消费录制帧，不报错、条目/工具
// 调用齐全、流式面落定后收口。
TestCase {
    name: "Recording221"

    function test_recording_loads_and_replays() {
        const conv = PianoReplay.load(Qt.resolvedUrl("fixtures/recording221.json"), this)
        verify(conv !== null, "recording 装载成功")

        // 流式过程中：有过 streaming（录制里 generation 存在时）
        conv.replayAll()
        compare(conv.lastError, "", "所有 view ops 应用成功，无 lastError")
        compare(conv.entries.count, 45, "条目总数：3 user + 11 assistant + 31 tool-result")
        compare(conv.busy, false, "replayAll 后不 busy")
        compare(conv.streaming, false, "replayAll 后不 streaming")

        // 工具调用：30 个脚本工具 + 1 个合成的 ask_user_question
        verify(conv.toolCalls.count >= 31, "工具调用行数：" + conv.toolCalls.count)

        compare(conv.timeline.navigation.length, 3)
        verify(conv.timeline.navigation[0].userText.length > 0)
    }
}
