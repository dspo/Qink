#include "NativeFolderPicker.h"
#include "boundary/ffi.h"
#include "boundary/qt_ownership.h"

#include <QFileInfo>
#include <QPointer>
#include <QRandomGenerator>
#include <QThread>
#include <QUrl>
#include <QVariantMap>

#if defined(Q_OS_MACOS)
// 本文件在 APPLE 下以 Obj-C++ 编译（CMake 段置 -x objective-c++）。
#import <AppKit/AppKit.h>
#endif

#if defined(Q_OS_WINDOWS)
#include <windows.h>
#include <shobjidl.h>
#include <memory>
#endif

#if defined(Q_OS_LINUX)
#include <dlfcn.h>
#if defined(STEER_HAVE_DBUS)
#include <QDBusConnection>
#include <QDBusInterface>
#include <QDBusObjectPath>
#include <QDBusReply>
#endif
#endif

QObject *NativeFolderPicker::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine)
{
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<NativeFolderPicker>();
}

NativeFolderPicker::NativeFolderPicker(QObject *parent)
    : QObject(parent)
{
}

#if defined(Q_OS_LINUX)
namespace {

// GTK3 以 dlopen 接入（不硬链接：装了纯 Qt 环境的发行版照样跑，走 portal /
// FolderDialog 降级）。函数指针签名照 glib/GTK3 ABI 写死：gchar/gint/gboolean
// 是 C 基本类型，GSList 是两字段链表（ABI 恒稳），对话框/窗口指针对 ABI 而
// 言都是同一指针。response id：GTK_RESPONSE_ACCEPT=-3、GTK_RESPONSE_CANCEL=-6；
// GTK_FILE_CHOOSER_ACTION_SELECT_FOLDER=0
using gchar = char;
using gint = int;
using gboolean = int;
struct GSList
{
    void *data;
    GSList *next;
};
using GtkWindow = void;
using GtkWidget = void;

using gtk_init_check_t = gboolean (*)(int *argc, char ***argv);
using gtk_file_chooser_dialog_new_t = GtkWidget *(*)(const gchar *title, GtkWindow *parent,
                                                     gint action,
                                                     const gchar *first_button_text, ...);
using gtk_file_chooser_set_select_multiple_t = void (*)(GtkWidget *chooser, gboolean multiple);
using gtk_dialog_run_t = gint (*)(GtkWidget *dialog);
using gtk_file_chooser_get_uris_t = GSList *(*)(GtkWidget *chooser);
using gtk_widget_destroy_t = void (*)(GtkWidget *widget);
using g_free_t = void (*)(void *mem);   // gpointer 即 void*（ABI 签名照 glib 写死）
using g_slist_free_t = void (*)(GSList *list);

// GTK3 面板：同步嵌套 gtk_dialog_run（GTK 应用的原生习惯——嵌的是 GTK 自己的
// glib 循环，与 Qt 的 glib 分发器共享主上下文；这与 macOS「不许再嵌模态循环」
// 是两套平台约定，见类注释）。可用性不足（无 GTK 库 / 无符号 / 无显示环境 /
// 对话框建不出来）返回 false 交 portal 接力。TU 本地自由函数（匿名命名空间），
// 不入类接口——头文件里没有它的成员声明。
bool gtkPickFolders(const QString &title, QStringList *paths)
{
    void *gtk = dlopen("libgtk-3.so.0", RTLD_LAZY | RTLD_LOCAL);
    if (!gtk)
        return false;
    auto dlsymOr = [gtk](const char *name) { return dlsym(gtk, name); };
    auto *initCheck = steer::boundary::ffi::symbolAs<gtk_init_check_t>(dlsymOr("gtk_init_check"));
    auto *newDialog = steer::boundary::ffi::symbolAs<gtk_file_chooser_dialog_new_t>(
        dlsymOr("gtk_file_chooser_dialog_new"));
    auto *setMultiple = steer::boundary::ffi::symbolAs<gtk_file_chooser_set_select_multiple_t>(
        dlsymOr("gtk_file_chooser_set_select_multiple"));
    auto *run = steer::boundary::ffi::symbolAs<gtk_dialog_run_t>(dlsymOr("gtk_dialog_run"));
    auto *getUris = steer::boundary::ffi::symbolAs<gtk_file_chooser_get_uris_t>(
        dlsymOr("gtk_file_chooser_get_uris"));
    auto *destroy =
        steer::boundary::ffi::symbolAs<gtk_widget_destroy_t>(dlsymOr("gtk_widget_destroy"));
    auto *memFree = steer::boundary::ffi::symbolAs<g_free_t>(dlsymOr("g_free"));
    auto *listFree = steer::boundary::ffi::symbolAs<g_slist_free_t>(dlsymOr("g_slist_free"));
    if (!initCheck || !newDialog || !setMultiple || !run || !getUris || !destroy || !memFree
        || !listFree)
        return false;
    if (!initCheck(nullptr, nullptr))
        return false;   // 无显示环境（headless/CI）：portal / FolderDialog 接力

    const QByteArray titleUtf8 = title.toUtf8();
    GtkWidget *dialog = newDialog(titleUtf8.isEmpty() ? "选择文件夹" : titleUtf8.constData(),
                                  static_cast<GtkWindow *>(nullptr),
                                  0,   // GTK_FILE_CHOOSER_ACTION_SELECT_FOLDER
                                  "_Cancel", -6, "_Open", -3,
                                  static_cast<const gchar *>(nullptr));
    if (!dialog)
        return false;
    setMultiple(dialog, 1);
    const gint response = run(dialog);
    if (response == -3) {   // GTK_RESPONSE_ACCEPT
        GSList *uris = getUris(dialog);
        for (GSList *it = uris; it; it = it->next) {
            // file:// URI 全 ASCII 且经百分号编码，QUrl 解码出本地路径无编码歧义
            const QUrl uri = QUrl::fromEncoded(QByteArray(static_cast<const char *>(it->data)),
                                               QUrl::StrictMode);
            const QString local = uri.toLocalFile();
            if (!local.isEmpty())
                paths->append(local);
            memFree(it->data);
        }
        listFree(uris);
    }
    destroy(dialog);
    return true;
}

} // namespace
#endif   // Q_OS_LINUX

void NativeFolderPicker::pickFolders(const QString &title)
{
    // 原生面板必须在 GUI 线程起（QML 入口天然主线程；macOS NSOpenPanel 是硬要求）
    Q_ASSERT(QThread::currentThread() == thread());
    if (m_picking)
        return;   // 面板开着再点忽略（NSOpenPanel 是进程级共享单例，重复 begin 会异常）

#if defined(Q_OS_MACOS)
    m_picking = true;
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.canChooseDirectories = YES;
    panel.canChooseFiles = NO;
    panel.allowsMultipleSelection = YES;
    if (!title.isEmpty())
        panel.title = title.toNSString();
    // 异步回调（不 runModal——原生面板自带模态循环，再嵌一层会打崩事件分发，
    // 见 manox 工程教训）。QPointer 守卫：引擎若先于回调析构单例，不摸悬垂 this
    QPointer<NativeFolderPicker> guard(this);
    [panel beginWithCompletionHandler:^(NSInteger result) {
        QStringList picked;
        if (guard && result == NSModalResponseOK) {
            for (NSURL *url in panel.URLs) {
                NSString *path = url.path;
                if (path)
                    picked << QString::fromNSString(path);
            }
        }
        if (guard) {
            guard->m_picking = false;
            emit guard->foldersReady(picked);
        }
    }];
#elif defined(Q_OS_WINDOWS)
    m_picking = true;
    QStringList picked;
    // QApplication 已以 OLE 模式初始化 COM；S_FALSE（已初始化）同样要配对
    // CoUninitialize 平衡
    const bool comBalanced = SUCCEEDED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED));
    IFileOpenDialog *rawDialog = nullptr;
    const HRESULT created = CoCreateInstance(CLSID_FileOpenDialog, nullptr, CLSCTX_INPROC_SERVER,
                                             IID_PPV_ARGS(&rawDialog));
    if (SUCCEEDED(created) && rawDialog) {
        auto releaseDialog = [](IFileOpenDialog *d) { d->Release(); };
        std::unique_ptr<IFileOpenDialog, decltype(releaseDialog)> dialog(rawDialog, releaseDialog);
        DWORD options = 0;
        if (SUCCEEDED(dialog->GetOptions(&options)))
            dialog->SetOptions(options | FOS_PICKFOLDERS | FOS_ALLOWMULTISELECT);
        if (!title.isEmpty())
            dialog->SetTitle(steer::boundary::ffi::wideString(title.utf16()));
        // Show 自带模态循环：Windows 的原生约定就是主线程同步弹（同 QFileDialog）
        if (SUCCEEDED(dialog->Show(nullptr))) {
            IShellItemArray *rawItems = nullptr;
            if (SUCCEEDED(dialog->GetResults(&rawItems)) && rawItems) {
                auto releaseItems = [](IShellItemArray *a) { a->Release(); };
                std::unique_ptr<IShellItemArray, decltype(releaseItems)> items(rawItems,
                                                                               releaseItems);
                DWORD count = 0;
                if (SUCCEEDED(items->GetCount(&count))) {
                    for (DWORD i = 0; i < count; i++) {
                        IShellItem *rawItem = nullptr;
                        if (FAILED(items->GetItemAt(i, &rawItem)) || !rawItem)
                            continue;
                        auto releaseItem = [](IShellItem *s) { s->Release(); };
                        std::unique_ptr<IShellItem, decltype(releaseItem)> item(rawItem,
                                                                                releaseItem);
                        PWSTR path = nullptr;
                        if (SUCCEEDED(item->GetDisplayName(SIGDN_FILESYSPATH, &path)) && path) {
                            picked << QString::fromWCharArray(path);
                            CoTaskMemFree(path);
                        }
                    }
                }
            }
        }
        m_picking = false;
        emit foldersReady(picked);
    } else {
        m_picking = false;
        emit nativeUnavailable();
    }
    if (comBalanced)
        CoUninitialize();
#elif defined(Q_OS_LINUX)
    m_picking = true;
    QStringList picked;
    if (gtkPickFolders(title, &picked)) {
        m_picking = false;
        emit foldersReady(picked);
        return;
    }
#ifdef STEER_HAVE_DBUS
    if (portalPick(title))
        return;   // 异步：m_picking 保持到 Response 回执（portalResponse 收尾）
#endif
    m_picking = false;
    emit nativeUnavailable();   // QML 回退 FolderDialog 单选逐个添加（能力降级）
#else
    emit nativeUnavailable();
#endif
}

#if defined(Q_OS_LINUX)
#ifdef STEER_HAVE_DBUS
// xdg-desktop-portal FileChooser：OpenFile(parent_window, title, options) →
// Request 句柄；回执在 Request 对象的 Response 信号（code 0 = 选定，1 = 取消）。
// handle_token 先于 OpenFile 决定 Request 路径、先接信号再发起调用，避免竞态。
bool NativeFolderPicker::portalPick(const QString &title)
{
    QDBusConnection bus = QDBusConnection::sessionBus();
    QDBusInterface portal(QStringLiteral("org.freedesktop.portal.Desktop"),
                          QStringLiteral("/org/freedesktop/portal/desktop"),
                          QStringLiteral("org.freedesktop.portal.FileChooser"), bus);
    if (!portal.isValid())
        return false;
    const QString token = QStringLiteral("steer_%1").arg(
        QString::number(QRandomGenerator::global()->generate64(), 16));
    m_portalRequestPath = QStringLiteral("/org/freedesktop/portal/desktop/request/%1/%2")
                              .arg(bus.baseService().mid(1), token);
    const bool connected = bus.connect(QString(), m_portalRequestPath,
                                       QStringLiteral("org.freedesktop.portal.Request"),
                                       QStringLiteral("Response"), this,
                                       SLOT(portalResponse(uint, QVariantMap)));
    if (!connected)
        return false;
    QVariantMap options;
    options.insert(QStringLiteral("handle_token"), token);
    options.insert(QStringLiteral("multiple"), true);
    options.insert(QStringLiteral("directory"), true);
    const QDBusReply<QDBusObjectPath> reply = portal.call(QStringLiteral("OpenFile"),
                                                          QString(), title, options);
    if (!reply.isValid()) {
        bus.disconnect(QString(), m_portalRequestPath,
                       QStringLiteral("org.freedesktop.portal.Request"),
                       QStringLiteral("Response"), this,
                       SLOT(portalResponse(uint, QVariantMap)));
        return false;
    }
    return true;
}

void NativeFolderPicker::portalResponse(uint code, const QVariantMap &results)
{
    QDBusConnection::sessionBus().disconnect(QString(), m_portalRequestPath,
                                             QStringLiteral("org.freedesktop.portal.Request"),
                                             QStringLiteral("Response"), this,
                                             SLOT(portalResponse(uint, QVariantMap)));
    m_portalRequestPath.clear();
    m_picking = false;
    QStringList picked;
    if (code == 0) {
        const QStringList uris = results.value(QStringLiteral("uris")).toStringList();
        for (const QString &uri : uris) {
            const QString local = QUrl(uri).toLocalFile();
            if (!local.isEmpty())
                picked << local;
        }
    }
    emit foldersReady(picked);   // 取消（code 1）回空表，与原生面板一致
}
#endif
#endif   // Q_OS_LINUX
