#pragma once

#include <QObject>
#include <QString>
#include <QtQml/qqml.h>

// 会话页 → 外壳的通道（docs/pi-harness-decisions.md Q37）：一个 sheet 一座桥，
// 与 PiSessionBridge 并列注册进同一个 QWebChannel（对象名 shell）。
//
// 威胁模型：页面是受信的 qrc 应用，模型输出不能直接调桥——动作只来自显式
// UI 点击（工具卡的「打开文件」等）；桥不执行任何 shell 命令，只做三件白名单
// 内的外壳动作（外部链接、系统默认应用、新浏览器 sheet）。链接与文件路径来自
// 模型可控的工具参数，因此每个入口都校验 scheme / 解析结果，越界即拒绝并记日志。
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

    // 系统默认浏览器/邮件客户端打开链接：scheme 白名单 http/https/mailto，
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

signals:
    // 外壳侧监听（PiSessionSheet.qml）：新开浏览器 sheet。用信号而不是在
    // C++ 里反向取 QML 单例——桥不该知道画布
    void browserSheetRequested(const QString &url);
    void cwdChanged();

private:
    QString m_cwd;
};
