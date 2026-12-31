#pragma once

#include <QtQml/qqml.h>

#include "boundary/qt_ownership.h"
#include "piano/PianoAskController.h"
#include "piano/PianoAskResult.h"
#include "piano/PianoConversation.h"
#include "piano/PianoEntryModel.h"
#include "piano/PianoInboxModel.h"
#include "piano/PianoLink.h"
#include "piano/PianoReplay.h"
#include "piano/PianoToolCallModel.h"
#include "piano/PianoViewport.h"

// Piano qmltest 注册（独立于 steer_qml_runner_types.h： PianoLink 进程链依赖
// plugins/shell + SidecarRuntime 一整串源码，只为 qmltest 的 PianoSheet 用例
// 而链入——CLI 台架 runner（steer_qml_runner）不背这串依赖。注册与生产模块
// 同语义：PianoConversation 不可创建（实例只经 attach / load 取得）。
// 会话数据面（轻量：模型 + 控制器 + 回放装配口，无进程链）——CLI 台架 runner
//（IntegrateShots 的 Composer 需要一个回放会话）与 qmltest runner 都注册。
inline void registerPianoConversationQmlTypes() {
    qmlRegisterType<steer::piano::PianoViewport>("Steer", 1, 0, "PianoViewport");
    // PianoSheet 的数据面类型面；回放装配口 §12
    qmlRegisterUncreatableType<steer::piano::PianoConversation>(
        "Steer", 1, 0, "PianoConversation",
        "PianoConversation 只能经 PianoLink.attach / PianoReplay.load 获取");
    qmlRegisterUncreatableType<steer::piano::PianoAskController>(
        "Steer", 1, 0, "PianoAskController", "PianoAskController 由 PianoConversation 持有");
    qmlRegisterType<steer::piano::PianoAskResult>("Steer", 1, 0, "PianoAskResult");
    // 模型与引用类型：与生产模块同语义（模型不可创建，随控制器持有；引用可创建）
    qmlRegisterUncreatableType<steer::piano::PianoTimeline>(
        "Steer", 1, 0, "PianoTimeline", "PianoTimeline 由 PianoConversation 持有");
    qmlRegisterUncreatableType<steer::piano::PianoEntryModel>(
        "Steer", 1, 0, "PianoEntryModel", "PianoEntryModel 由 PianoConversation 持有");
    qmlRegisterUncreatableType<steer::piano::PianoToolCallModel>(
        "Steer", 1, 0, "PianoToolCallModel", "PianoToolCallModel 由 PianoConversation 持有");
    qmlRegisterUncreatableType<steer::piano::PianoInboxModel>(
        "Steer", 1, 0, "PianoInboxModel", "PianoInboxModel 由 PianoConversation 持有");
    qmlRegisterUncreatableType<steer::piano::PianoConversationListModel>(
        "Steer", 1, 0, "PianoConversationListModel",
        "PianoConversationListModel 由 PianoLink 持有");
    qmlRegisterUncreatableType<steer::piano::PianoModelModel>("Steer", 1, 0, "PianoModelModel",
                                                              "PianoModelModel 由 PianoLink 持有");
    qmlRegisterType<steer::piano::PianoToolCallRef>("Steer", 1, 0, "PianoToolCallRef");
    qmlRegisterSingletonType<steer::piano::PianoReplay>(
        "Steer", 1, 0, "PianoReplay", [](QQmlEngine *engine, QJSEngine *jsEngine) -> QObject * {
            Q_UNUSED(engine)
            Q_UNUSED(jsEngine)
            return steer::boundary::qt::createQt<steer::piano::PianoReplay>();
        });
}

// 进程装配层（重：PianoLink 的进程链依赖 plugins/shell + SidecarRuntime）——只有
// qmltest runner 链入；CLI 台架 runner 不背这串依赖。与生产 create() 同源，manifest
// 未注册时 PianoLink 仍创建（docs/piano-host.md §7）。
inline void registerPianoLinkQmlType() {
    qmlRegisterSingletonType<steer::piano::PianoLink>(
        "Steer", 1, 0, "PianoLink", [](QQmlEngine *engine, QJSEngine *jsEngine) -> QObject * {
            return steer::piano::PianoLink::create(engine, jsEngine);
        });
}

inline void registerPianoQmlTestTypes() {
    registerPianoConversationQmlTypes();
    registerPianoLinkQmlType();
}
