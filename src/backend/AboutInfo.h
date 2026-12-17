#pragma once

// AboutInfo（About 窗口的版本事实源）：编译期事实由根 CMakeLists 的注入段经
// compile definition 传入（STEER_APP_VERSION / STEER_GIT_COMMIT[_FULL] /
// STEER_PI_SDK_VERSION，出处纪律见该段注释），运行期事实在 getter 原地取
//（qVersion / qWebEngineVersion / qWebEngineChromiumVersion / QSysInfo）。
// 全部只读 CONSTANT——进程生命周期内事实集合不变，绑定无重算成本。
// 剪贴板写入也收口在此（About 窗口「复制」按钮的唯一 C++ 出口），
// QML 侧不另设桥。
//
// qWebEngineVersion / qWebEngineChromiumVersion 是纯常量函数（头文件标注
// noexcept + Q_DECL_CONST_FUNCTION），不触发 Chromium 引导——WebEngine 懒
// 初始化语义不变（见 WebEngineInit.h），About 对话框随手打开也不付引导成本。

#include <QtQml/qqml.h>
#include <QtQmlIntegration/qqmlintegration.h>

#include <QObject>
#include <QString>

class AboutInfo : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

    // ---- 编译期事实（CMake 注入） ----
    // 应用版本 = 根 project() 的 VERSION（单一出处）
    Q_PROPERTY(QString appVersion READ appVersion CONSTANT)
    // git short commit（配置期取；无 git 元数据的构建为空串，标题行退到裸版本）
    Q_PROPERTY(QString gitCommit READ gitCommit CONSTANT)
    // 完整 commit（只进剪贴块，标题行只露 short）
    Q_PROPERTY(QString gitCommitFull READ gitCommitFull CONSTANT)
    // Pi SDK = pi-harness/package.json 的 @earendil-works/pi-coding-agent pin
    Q_PROPERTY(QString piSdkVersion READ piSdkVersion CONSTANT)

    // ---- 运行期事实 ----
    Q_PROPERTY(QString qtVersion READ qtVersion CONSTANT)
    // Qt WebEngine 与其 Chromium 内核版本
    Q_PROPERTY(QString webEngineVersion READ webEngineVersion CONSTANT)
    Q_PROPERTY(QString chromiumVersion READ chromiumVersion CONSTANT)
    // OS 营销名 + 版本（QSysInfo::prettyProductName）与 CPU 架构
    Q_PROPERTY(QString osName READ osName CONSTANT)
    Q_PROPERTY(QString cpuArchitecture READ cpuArchitecture CONSTANT)

public:
    explicit AboutInfo(QObject *parent = nullptr);
    ~AboutInfo() override = default;

    AboutInfo(const AboutInfo &) = delete;
    AboutInfo &operator=(const AboutInfo &) = delete;

    QString appVersion() const;
    QString gitCommit() const;
    QString gitCommitFull() const;
    QString piSdkVersion() const;
    QString qtVersion() const;
    QString webEngineVersion() const;
    QString chromiumVersion() const;
    QString osName() const;
    QString cpuArchitecture() const;

    // 结构化信息块写剪贴板（About 窗口「复制」）
    Q_INVOKABLE void copyToClipboard(const QString &text);
};
