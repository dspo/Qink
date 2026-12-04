#pragma once

#include <QObject>
#include <QString>
#include <QtQml/qqml.h>

// 会话页 → 外壳的通道（docs/pi-harness-decisions.md Q37）：一个 sheet 一座桥，
// 与 PiSessionBridge 并列注册进同一个 QWebChannel（对象名 shell）。
//
// 威胁模型：页面是受信的 qrc 应用，模型输出不能直接调桥——动作只来自显式
// UI 点击（工具卡的「打开文件」等）或用户亲手发出的命令（/quit）；桥不执行
// 任何 shell 命令，只做六件白名单内的外壳动作（外部链接、系统默认应用、新
// 浏览器 sheet、关本 sheet、开子代理只读页签、聚焦待答会话页签）。链接与文件路径来自模型可控的
// 工具参数，因此每个入口都校验 scheme / 解析结果，越界即拒绝并记日志。关 sheet
// 不带 id：桥是 per-sheet 的，外壳侧处理器闭包自己的 sheetId，页面说不出别的
// sheet。开子代理页签递的是两段 id（不是拼好的地址）：分隔符由宿主自己拼，
// 见 openSubagentSheet。
//
// 必须 QML 可创建（QML_ELEMENT，不是单例）：QWebChannel 只能注册带 WebChannel.id
// 附加属性的对象，与 PiSessionBridge 同因（docs/pi-harness-transport.md §3.3）。
class ShellBridge : public QObject {
    Q_OBJECT
    QML_ELEMENT

    // 会话工作目录：openFile 的相对路径按它解析（由 PiSessionSheet 注入，
    // ~ 已在容器取 cwd 时展开）
    Q_PROPERTY(QString cwd READ cwd WRITE setCwd NOTIFY cwdChanged)

public:
    explicit ShellBridge(QObject *parent = nullptr);

    QString cwd() const { return m_cwd; }
    void setCwd(const QString &cwd);

    // 系统默认浏览器/通信客户端打开链接：scheme 白名单 http/https/mailto/
    // tel/sms（tel/sms 系用户拍板扩入，2026-12-04），
    // 其余（javascript:/data:/file: 等）一律拒绝——页面受信，但链接可能来自
    // 模型输出，不能借桥打开任意 scheme。返回是否交给系统
    Q_INVOKABLE bool openExternal(const QString &url);

    // 系统默认应用打开文件：相对路径按会话 cwd 解析为绝对路径，经 file://
    // URL 交给 QDesktopServices。只做基本校验（非空、能解析为存在的路径），
    // 不做目录逃逸的沙箱——页面本身受信，桥只是用户点击的执行手
    Q_INVOKABLE bool openFile(const QString &path);

    // 请外壳新开浏览器 sheet 装载 url（http/https/file 允许）。sheet 的创建
    // 归 QML（ShellStore 现有的创建路径），桥只发 browserSheetRequested，
    // 不碰画布与持久化
    Q_INVOKABLE bool openBrowserSheet(const QString &url);

    // 请外壳关闭本桥所属的会话 sheet（composer 的 /quit）。不带 id——页面
    // 只能说「关我」；关闭与持久化归 ShellStore 现有路径（closeTab → 终止
    // drain），会话 runtime 由 drain 优雅释放（控制面 close，会话文件保留）。
    // 桥只发 closeSheetRequested（延迟一拍——关闭会销毁桥自己，见实现），
    // 不碰画布。返回请求是否发出
    Q_INVOKABLE bool closeSheet();
    // 应用内浏览器 sheet 打开工作区文件：路径解析同 openFile（相对路径按会话
    // cwd 拼绝对路径、须是存在的文件），再转成 file:// URL 复用 openBrowserSheet
    // 的白名单与信号（file 允许，校验一处收口）。visualize 卡的 web 可渲染
    // 交付物（html/图片/pdf）走这里
    Q_INVOKABLE bool openFileInBrowser(const QString &path);

    // 请外壳打开（或聚焦）一个子代理的只读页签（名册行的直达入口）：页面只递
    // captainId 与 runId 两段，宿主拼成镜像地址 `subsession:<captainId>/<runId>`
    // ——分隔符不让页面递进来（pi-harness/src/subagent-mirror.ts 的地址解析纪律，
    // 决策记录 Q46）。两段 id 非空且不含 ':' '/' 与空白，越界即拒并记日志；title
    // 不做语义校验（它是模型写的任务文本），只按 kMaxSubagentTitleChars 封顶截断
    // ——不是信任边界，但不能无界。页签的创建归 QML（ShellStore
    // .openSubsessionSheet），桥只发信号，不碰画布与持久化
    Q_INVOKABLE bool openSubagentSheet(const QString &captainId, const QString &runId,
                                       const QString &title);

    // 请外壳聚焦一个待答会话的页签（issue_14 跨 sheet 注意力 toast 的点击动作）：
    // 页面只递会话 uuid（不含 session: 前缀），宿主自己拼 sheetId 并开容器/活页签
    //（ShellStore.focusSessionSheet），随后请求跳到首张待答 ask 卡。id 纪律照
    // 镜像地址段：非空、不含 ':' '/' 与空白，越界即拒并记日志。桥只发信号，
    // 不碰画布与持久化
    Q_INVOKABLE bool focusSession(const QString &sessionId);

signals:
    // 外壳侧监听（PiSessionSheet.qml）：新开浏览器 sheet。用信号而不是在
    // C++ 里反向取 QML 单例——桥不该知道画布
    void browserSheetRequested(const QString &url);
    // 关闭本桥所属的 sheet（/quit）：处理器闭包自己的 sheetId，见上
    void closeSheetRequested();
    // 开（或聚焦）一个子代理只读页签：参数序与 ShellStore.openSubsessionSheet 一致
    void subagentSheetRequested(const QString &captainId, const QString &runId,
                                const QString &title);
    // 聚焦待答会话页签（issue_14）：参数是会话 uuid，外壳侧拼 sheetId
    void sessionFocusRequested(const QString &sessionId);
    void cwdChanged();

private:
    QString m_cwd;
};
