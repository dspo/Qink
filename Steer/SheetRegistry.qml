pragma Singleton
pragma ComponentBehavior: Bound
import QtQuick

// sheet 内容物注册表：kind → body 承载方式与恢复策略。
// 四类承载：
//  - "qml"    ：纯 QML/Qt Quick 原生实现（默认）
//  - "web"    ：Qt WebEngine 承载的 web 前端页（浏览器）
//  - "wasm"   ：WebEngine 承载的 wasm 宿主页（与 web 同通道，url 指向 wasm loader）
//  - "web-app"：WebEngine 承载的应用页（独立 profile + 桥），如「对话」session
// restore：跨启动恢复策略（docs/canvas-persistence.md），是 kind 的注册元数据，
// 描述符里的实例字段初值取自这里：
//  - "auto"  ：容器装载即后台重建 body（session——会话 id 是持久身份）
//  - "manual"：恢复为占位（RestoreGateSheet），用户手动重新打开或关闭（web）
//  - "never" ：保存投影时滤除，不恢复（集成终端——PTY 进程状态不可序列化）
// 未登记 kind 的兜底是 qml + manual：不认识的内容物不做 auto 决定。
// termination：终止契约（docs/sheet-termination-protocol.md）的 kind 注册元数据：
//  - "immediate"：无运行时资源，可不实现终止处理器，宿主按 ready 立即拆除
//  - "graceful" ：持有运行时资源，必须实现终止处理器并登记 forceHook（自检断言）
// graceMs：graceful kind 的默认宽限预算（drain 按 reason 可覆盖，如 quit 更短）。
// 后续接入真实面板时，只需在 spec 里登记对应 kind 的承载方式与入口。
QtObject {
    function spec(kind) {
        switch (kind) {
        case "web":
        case "wasm":
            return { kind: kind, hosting: "web", restore: "manual", termination: "immediate", graceMs: 0 }
        case "session":
            return { kind: kind, hosting: "web-app", restore: "auto", termination: "graceful", graceMs: 10000 }
        case "codespace":
            // 代码空间：web-app 承载（codespace-app 页面 + 进程内桥），无子进程
            // 故终止 immediate；跨启动恢复 auto（root 在描述符 params）
            return { kind: kind, hosting: "web-app", restore: "auto", termination: "immediate", graceMs: 0 }
        case "terminal":
            // 集成终端：qml 承载（TerminalSheet body），PTY 进程状态不可序列化
            // 故 restore never；持有在跑子进程故 graceful（docs/terminal-architecture.md §7）
            return { kind: kind, hosting: "qml", restore: "never", termination: "graceful", graceMs: 5000 }
        case "subsession":
            // 子代理只读页签：同 web-app 承载（PiSessionSheet body + 桥），地址是
            // 只读镜像 `subsession:<captainId>/<runId>`（docs/pi-harness-decisions.md Q46）。
            // restore never 是 User 拍板「参考 ：subagent tabs 只存 renderer 内存，
            // 不跨刷新恢复」——镜像地址本身随时可以从名册重算，落盘没有意义。
            // graceful 是因为镜像在后端占一条表项和一个事件订阅：不摘就挂到进程退出。
            // 但**释放镜像表项绝不等于 drain captain**——close 只摘查看器自己的订阅，
            // 主会话与那条 run 一概不动（Q46 的「不牵连」「不级联」）。
            return { kind: kind, hosting: "web-app", restore: "never", termination: "graceful", graceMs: 2000 }
        case "thinking":
            // thinking 会话（接线篇 §5）：qml 承载（ThinkingSheet body，进程内
            // harness 会话）；restore auto——JSONL v3 是持久身份（描述符 params.
            // sessionId），容器装载即重 open 走快照续跑；graceful + 8s 宽限——
            // 进程内引擎会话持有 worker 线程与在跑 turn，close 先 abort（sheet_close）
            // 再等 agent_end 落定，forceHook 统一 kill Spawn 台账进程组。
            return { kind: kind, hosting: "qml", restore: "auto", termination: "graceful", graceMs: 8000 }
        default:
            return { kind: kind, hosting: "qml", restore: "manual", termination: "immediate", graceMs: 0 }
        }
    }
}
