#include "host/SystemNotifier.h"
#include "boundary/qt_ownership.h"

#include <QDebug>
#include <QMetaObject>
#include <QPointer>
#include <QVector>

#if defined(Q_OS_MACOS)
// 本文件在 APPLE 下以 Obj-C++ 编译（CMake 段置 -x objective-c++，照
// NativeFolderPicker.cpp 先例）
#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>

// 进程级单例状态：UNUserNotificationCenter.delegate 是 weak 引用，delegate
// 必须强持有（进程生命周期，不释放）；owner 用 QPointer 守卫引擎销毁次序。
static QPointer<steer::host::SystemNotifier> gSteerNotifierOwner;
static id gSteerNotificationDelegate = nil;

// 通知中心代理（事件回调回 C++ 侧：走 simulateActivate / simulateReply 同一条
// activated / replied 信号路径——探针与真机共用同一条路径）
@interface SteerNotificationDelegate : NSObject <UNUserNotificationCenterDelegate>
@end

@implementation SteerNotificationDelegate

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions))completionHandler
{
    // 前台也显示横幅：终端 OSC 是显式通知语义（总是发，含前台）；事件通知只
    // 在应用后台发（前台走 host toast），走不到这里。
    completionHandler(UNNotificationPresentationOptionBanner
                      | UNNotificationPresentationOptionList
                      | UNNotificationPresentationOptionSound);
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
didReceiveNotificationResponse:(UNNotificationResponse *)response
         withCompletionHandler:(void (^)(void))completionHandler
{
    if (gSteerNotifierOwner) {
        NSString *identifier = response.notification.request.identifier;
        const QString qid = QString::fromNSString(identifier ? identifier : @"");
        if ([response.actionIdentifier isEqualToString:@"steer.reply"]
                && [response isKindOfClass:[UNTextInputNotificationResponse class]]) {
            UNTextInputNotificationResponse *inputResponse =
                static_cast<UNTextInputNotificationResponse *>(response);
            NSString *text = inputResponse.userText;
            QMetaObject::invokeMethod(gSteerNotifierOwner.data(), "simulateReply",
                                      Q_ARG(QString, qid),
                                      Q_ARG(QString, QString::fromNSString(text ? text : @"")));
        } else if ([response.actionIdentifier isEqualToString:UNNotificationDefaultActionIdentifier]) {
            QMetaObject::invokeMethod(gSteerNotifierOwner.data(), "simulateActivate",
                                      Q_ARG(QString, qid));
        }
    }
    completionHandler();
}

@end
#endif

namespace steer::host {

struct SystemNotifier::Impl {
#if defined(Q_OS_MACOS)
    enum class Auth
    {
        Unknown,
        Requesting,
        Granted,
        Denied,
    };
    Auth auth = Auth::Unknown;
    // 「权限被拒」告警只打一次（后续丢弃静默；头文件契约「告警一次」）
    bool warnedDenied = false;
    // 授权未决期间的通知队列（同 id 替换；授权后按序投递）
    struct Pending
    {
        QString identifier;
        QString title;
        QString body;
        bool withReply = false;
    };
    QVector<Pending> pending;
#endif
};

namespace {

#if defined(Q_OS_MACOS)
// 已授权时真正投递一条通知（同 identifier 替换已投递/待投递的）
void postNotification(const QString &identifier, const QString &title, const QString &body,
                      bool withReply)
{
    @autoreleasepool {
        UNMutableNotificationContent *content = [[UNMutableNotificationContent alloc] init];
        content.title = title.toNSString();
        content.body = body.toNSString();
        // 授权选项里请求了 Sound：内容同样挂默认提示音（不挂则静音）
        content.sound = [UNNotificationSound defaultSound];
        if (withReply)
            content.categoryIdentifier = @"steer.reply";
        // trigger = nil：立即投递
        UNNotificationRequest *request =
            [UNNotificationRequest requestWithIdentifier:identifier.toNSString()
                                                 content:content
                                                 trigger:nil];
        [[UNUserNotificationCenter currentNotificationCenter]
            addNotificationRequest:request
                 withCompletionHandler:^(NSError *error) {
                     if (error) {
                         qWarning().noquote()
                             << "SystemNotifier: 投递失败 identifier =" << identifier
                             << "error =" << error.localizedDescription;
                     }
                 }];
        [content release];
    }
}
#endif

} // namespace

QObject *SystemNotifier::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine)
{
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<SystemNotifier>();
}

SystemNotifier::SystemNotifier(QObject *parent)
    : QObject(parent)
    , m_impl(std::make_unique<Impl>())
    , m_probe(qEnvironmentVariableIsSet("STEER_SELFTEST"))
{
#if defined(Q_OS_MACOS)
    if (!m_probe) {
        @autoreleasepool {
            UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
            if (!gSteerNotificationDelegate) {
                // delegate 为 weak 引用：强持有的这份永不释放（进程生命周期）
                gSteerNotificationDelegate = [[SteerNotificationDelegate alloc] init];
            }
            center.delegate = static_cast<SteerNotificationDelegate *>(gSteerNotificationDelegate);
            // 「回复」文本输入动作（内联回复）：category 标识固定，通知按需引用
            UNTextInputNotificationAction *replyAction =
                [UNTextInputNotificationAction actionWithIdentifier:@"steer.reply"
                                                               title:@"回复"
                                                             options:UNNotificationActionOptionNone
                                                textInputButtonTitle:@"发送"
                                                textInputPlaceholder:@"输入回复…"];
            UNNotificationCategory *category =
                [UNNotificationCategory categoryWithIdentifier:@"steer.reply"
                                                       actions:@[ replyAction ]
                                             intentIdentifiers:@[]
                                                       options:UNNotificationCategoryOptionNone];
            [center setNotificationCategories:[NSSet setWithObject:category]];
            gSteerNotifierOwner = this;
        }
    }
#endif
}

SystemNotifier::~SystemNotifier()
{
#if defined(Q_OS_MACOS)
    if (gSteerNotifierOwner == this)
        gSteerNotifierOwner = nullptr;
#endif
}

bool SystemNotifier::supported() const
{
#if defined(Q_OS_MACOS)
    return true;
#else
    return false;
#endif
}

void SystemNotifier::notify(const QString &identifier, const QString &title, const QString &body,
                            bool withReply)
{
    if (identifier.isEmpty()) {
        qWarning().noquote() << "SystemNotifier: 丢弃通知：identifier 为空";
        return;
    }
    if (m_probe) {
        QVariantMap record;
        record.insert(QStringLiteral("action"), QStringLiteral("notify"));
        record.insert(QStringLiteral("identifier"), identifier);
        record.insert(QStringLiteral("title"), title);
        record.insert(QStringLiteral("body"), body);
        record.insert(QStringLiteral("withReply"), withReply);
        appendRecord(record);
        return;
    }
#if defined(Q_OS_MACOS)
    if (m_impl->auth == Impl::Auth::Denied) {
        if (!m_impl->warnedDenied) {
            m_impl->warnedDenied = true;
            qWarning().noquote() << "SystemNotifier: 通知权限被拒绝，丢弃（后续静默丢弃），identifier ="
                                 << identifier;
        }
        return;
    }
    if (m_impl->auth == Impl::Auth::Granted) {
        postNotification(identifier, title, body, withReply);
        return;
    }
    // 未授权：入队（同 id 替换）；仅在未知态时懒请求一次授权
    for (int i = 0; i < m_impl->pending.size(); ++i) {
        if (m_impl->pending.at(i).identifier == identifier) {
            m_impl->pending.removeAt(i);
            break;
        }
    }
    m_impl->pending.append({identifier, title, body, withReply});
    if (m_impl->auth != Impl::Auth::Unknown)
        return; // 已在请求中：等回调
    m_impl->auth = Impl::Auth::Requesting;
    QPointer<SystemNotifier> guard(this);
    @autoreleasepool {
        [[UNUserNotificationCenter currentNotificationCenter]
            requestAuthorizationWithOptions:(UNAuthorizationOptionAlert | UNAuthorizationOptionSound)
                          completionHandler:^(BOOL granted, NSError *error) {
                              if (error) {
                                  qWarning().noquote()
                                      << "SystemNotifier: 授权请求失败 error ="
                                      << error.localizedDescription;
                              }
                              // 授权回调在后台队列：回主线程处理待投队列
                              QMetaObject::invokeMethod(
                                  guard.data(),
                                  [guard, granted]() {
                                      if (!guard)
                                          return;
                                      guard->m_impl->auth =
                                          granted ? Impl::Auth::Granted : Impl::Auth::Denied;
                                      const auto pending = guard->m_impl->pending;
                                      guard->m_impl->pending.clear();
                                      if (!granted) {
                                          guard->m_impl->warnedDenied = true;
                                          qWarning().noquote()
                                              << "SystemNotifier: 通知权限被拒绝（系统设置 › 通知里可开启），丢弃待投"
                                              << pending.size() << "条";
                                          return;
                                      }
                                      for (const auto &p : pending)
                                          guard->notify(p.identifier, p.title, p.body, p.withReply);
                                  },
                                  Qt::QueuedConnection);
                          }];
    }
#else
    Q_UNUSED(title)
    Q_UNUSED(body)
    Q_UNUSED(withReply)
#endif
}

void SystemNotifier::cancel(const QString &identifier)
{
    if (identifier.isEmpty())
        return;
    if (m_probe) {
        QVariantMap record;
        record.insert(QStringLiteral("action"), QStringLiteral("cancel"));
        record.insert(QStringLiteral("identifier"), identifier);
        appendRecord(record);
        return;
    }
#if defined(Q_OS_MACOS)
    @autoreleasepool {
        for (qsizetype i = m_impl->pending.size() - 1; i >= 0; --i) {
            if (m_impl->pending.at(i).identifier == identifier)
                m_impl->pending.removeAt(i);
        }
        NSArray<NSString *> *ids = @[ identifier.toNSString() ];
        UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
        [center removePendingNotificationRequestsWithIdentifiers:ids];
        [center removeDeliveredNotificationsWithIdentifiers:ids];
    }
#else
    Q_UNUSED(identifier)
#endif
}

QVariantList SystemNotifier::records() const
{
    return m_records;
}

void SystemNotifier::clearRecords()
{
    if (m_records.isEmpty())
        return;
    m_records.clear();
    emit recordsChanged();
}

void SystemNotifier::simulateActivate(const QString &identifier)
{
    emit activated(identifier);
}

void SystemNotifier::simulateReply(const QString &identifier, const QString &text)
{
    emit replied(identifier, text);
}

void SystemNotifier::appendRecord(const QVariantMap &record)
{
    m_records.append(record);
    emit recordsChanged();
}

} // namespace steer::host