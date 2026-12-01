pragma Singleton
pragma ComponentBehavior: Bound
import QtQuick

// OpenIDEA 窗口工厂：label → 窗口 的铸造与登记。
// 「在 OpenIDEA 中打开」的入口都走这里：openProject（目录）/ openFile（单文件，
// 上游 LightEdit 模式）。启动载荷存 OpenIdeaLink，页面 shim 的 window_take_launch
// 取走——上游前端领取 Launch 的流程原样保留（src/features/app/windows.ts）。
// 窗口是顶层 root（createObject(null)），不 parent 到单例；表里只持引用，
// 窗口销毁时经 forget 摘除。
QtObject {
    id: root

    // 前端产物是否已打进 qrc（未 fetch/构建时入口隐藏）
    readonly property bool available: OpenIdeaLink.pageAvailable && OpenIdeaLink.serverAvailable

    property int counter: 0
    property var windows: ({})

    function openProject(path: string): void {
        root.open(path, [])
    }

    function openFile(path: string): void {
        // 服务端缺口：light_edit_open 未注册（P0 覆盖 diff）。兜底：以父目录
        // 为项目打开，文件在项目内编辑。上游补齐后改回 LightEdit（{project:"", files:[path]}）
        const slash = path.lastIndexOf("/")
        const parent = slash > 0 ? path.substring(0, slash) : ""
        root.open(parent, [path])
    }

    function open(project: string, files: var): void {
        if (!root.available) {
            console.warn("OpenIdeaWindows: 前端产物未构建（script/fetch-openidea.sh + make openidea-build）")
            return
        }
        // 同一目录已开着：聚焦既有窗口，不重复开（IntelliJ 同款行为，也避免
        // 两个 Host 窗口写同一份索引）
        for (const label in root.windows) {
            const win = root.windows[label]
            if (win && win.projectPath === project && project !== "") {
                win.requestActivate()
                return
            }
        }
        root.counter++
        const label = "project-" + root.counter
        OpenIdeaLink.setLaunch(label, { project: project, files: files })
        const win = windowComponent.createObject(null, { label: label, projectPath: project })
        if (!win) {
            console.warn("OpenIdeaWindows: 窗口创建失败")
            OpenIdeaLink.takeLaunch(label)   // 载荷不留残
            return
        }
        root.windows[label] = win
        OpenIdeaLink.openWindowCount = Object.keys(root.windows).length
        // show/activate 由窗口自身 Component.onCompleted 做（root 有类型；
        // createObject 返回 QObject，工厂侧碰 Window 成员会报 missing-property）
    }

    // 退出收尾单点：落盘 → 关 IDE 窗 → quit（Main 的 quitConfirmed 分支同源调用）
    function finishQuit(): void {
        ShellStore.flushPersist()
        root.forceCloseAll()
        Qt.quit()
    }

    // app_quit / 关主窗同源优雅退出：prepareQuit（在跑时询问）→ finishQuit
    function quitApp(): void {
        OpenIdeaLink.quitting = true
        ShellStore.prepareQuit(function() { root.finishQuit() })
    }

    // 项目移除：项目级资源随项目一起回收——关掉该项目已开的窗口。项目已被
    // 用户确认移除，跳过页面未保存守卫（与退出同款强制关窗），不留下指向已删
    // 项目的窗口
    function closeProject(projectPath: string): void {
        if (projectPath === "")
            return
        for (const label in root.windows) {
            const win = root.windows[label]
            if (win && win.projectPath === projectPath) {
                // 评审必修2：close() 只隐藏不销毁（同 onDestroyRequested 的坑）：
                // 僵尸条目会让移除项目后重开同目录被去重命中隐藏窗
                win.forceClose = true
                win.destroy()
            }
        }
    }

    function forget(label: string): void {
        delete root.windows[label]
        OpenIdeaLink.openWindowCount = Object.keys(root.windows).length
    }

    // 应用退出：强制关所有 OpenIDEA 窗口（跳过页面守卫，后端由
    // OpenIdeaLink.aboutToQuit 优雅结束）
    function forceCloseAll(): void {
        for (const label in root.windows) {
            const win = root.windows[label]
            if (win) {
                win.forceClose = true
                win.destroy()
            }
        }
    }

    property Component windowComponent: Component {
        OpenIdeaWindow {}
    }

    // QtObject 无默认属性：Connections 挂命名属性
    property Connections quitHook: Connections {
        target: Qt.application
        function onAboutToQuit() { root.forceCloseAll() }
    }
}