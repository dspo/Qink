#pragma once

#include <QObject>
#include <QStringList>
#include <QVariant>
#include <QtQml/qqml.h>
#include <QtQml/qqmlengine.h>

// 原生多选目录面板（进程内 API，无 sidecar、无 helper 进程、无 IPC）：
//   macOS   NSOpenPanel（Obj-C++，beginWithCompletionHandler 异步回调——
//           不用 runModal，原生面板自带模态循环，再嵌一层模态循环会打崩
//           事件分发）；
//   Windows COM IFileOpenDialog（FOS_PICKFOLDERS | FOS_ALLOWMULTISELECT，
//           GetResults 遍历 IShellItemArray 取 SIGDN_FILESYSPATH）；
//   Linux   GTK3 gtk_file_chooser（SELECT_FOLDER + select_multiple，dlopen
//           不硬链接）；不可用则 xdg-desktop-portal FileChooser.OpenFile
//           （directory=true, multiple=true，QtDBus）；两者皆缺发
//           nativeUnavailable()，由 QML 回退 FolderDialog 单选逐个添加
//           （能力降级而非报错）。
// QML 面只有 pickFolders(title) 一个入口：全程异步语义，结果经 foldersReady
// 回来（取消是空表），降级经 nativeUnavailable 回来。主线程调用。
class NativeFolderPicker : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);

    explicit NativeFolderPicker(QObject *parent = nullptr);

    // 弹原生多选目录面板。面板未关或降级对话框打开期间重复调用被忽略
    //（NSOpenPanel 是进程级共享单例，重复 begin 会异常）。
    Q_INVOKABLE void pickFolders(const QString &title = {});

signals:
    // 面板确认：选中的目录绝对路径（未选/取消为空表）
    void foldersReady(const QStringList &paths);
    // 本平台没有原生多选能力（Linux 无 GTK 也无 portal）：QML 回退
    // FolderDialog 单选逐个添加
    void nativeUnavailable();

private:
#if defined(Q_OS_LINUX)
    // GTK3 dlopen 面板：可用返回 true（paths 允许为空 = 取消），不可用返回
    // false 交 portal 接力
    bool gtkPickFolders(const QString &title, QStringList *paths);
    // portal 发起：回执异步走 portalResponse（Request 路径先建好连接再发起）
    bool portalPick(const QString &title);
    // portal Response 信号回执（先于 OpenFile 连接，避免句柄竞态）
    void portalResponse(uint code, const QVariantMap &results);
#endif

    bool m_picking = false;
    QString m_portalRequestPath;
};
