#pragma once

#include <QtQml/qqml.h>

#include "CanvasGeometry.h"
#include "ContainerDrain.h"
#include "ForkGraphLayout.h"
#include "GlyphTable.h"
#include "Highlight.h"
#include "HostNotifier.h"
#include "ImageAttachment.h"
#include "ImageViewerState.h"
#include "LayoutLogic.h"
#include "MathDoc.h"
#include "MathMetrics.h"
#include "MathMl.h"
#include "MermaidLayout.h"
#include "MermaidParse.h"
#include "ModelPickerLogic.h"
#include "QueueReorderLogic.h"
#include "QuickTex.h"
#include "QuoteComposerLogic.h"
#include "SelectionController.h"
#include "SheetLifecycle.h"
#include "ShellDeriveLogic.h"
#include "SidebarLogic.h"
#include "SuggestSources.h"
#include "WorkspaceFileIndex.h"
#include "boundary/qt_ownership.h"
#include "streamdown/document.h"
#include "streamdown/renderer_singleton.h"

// qml CLI / qmltestrunner 无 C++ 类型注册入口：把迁入 C++ 的 QML 单例以 URI
// "Steer" 显式注册，和 build/bench、build/testmod 的 QML 模块副本并存。
// 后续 Phase 2 迁移的纯逻辑类型统一加在这里。
inline void registerSteerQmlRunnerTypes() {
    qmlRegisterType<ContainerDrain>("Steer", 1, 0, "ContainerDrain");
    qmlRegisterType<SheetLifecycle>("Steer", 1, 0, "SheetLifecycle");
    qmlRegisterType<SelectionController>("Steer", 1, 0, "SelectionController");
    qmlRegisterType<steer::piano::ImageAttachment>("Steer", 1, 0, "ImageAttachment");
    qmlRegisterType<steer::piano::WorkspaceFileIndex>("Steer", 1, 0, "WorkspaceFileIndex");
    qmlRegisterSingletonType<steer::piano::ImageViewerState>(
        "Steer", 1, 0, "ImageViewerState", [](QQmlEngine *e, QJSEngine *j) -> QObject * {
            return steer::piano::ImageViewerState::create(e, j);
        });
    qmlRegisterType<streamdown::StreamDocument>("StreamDown", 1, 0, "StreamDocument");
    qmlRegisterType<streamdown::StreamBlockWindow>("StreamDown", 1, 0, "StreamBlockWindow");
    qmlRegisterSingletonType<streamdown::StreamRenderer>(
        "StreamDown", 1, 0, "StreamRenderer",
        [](QQmlEngine *engine, QJSEngine *jsEngine) -> QObject * {
            return streamdown::StreamRenderer::create(engine, jsEngine);
        });
    qmlRegisterSingletonType<HostNotifier>(
        "Steer", 1, 0, "HostNotifier", [](QQmlEngine *engine, QJSEngine *jsEngine) -> QObject * {
            return HostNotifier::create(engine, jsEngine);
        });
    qmlRegisterSingletonType<GlyphTable>("Steer", 1, 0, "GlyphTable",
                                         [](QQmlEngine *engine, QJSEngine *jsEngine) -> QObject * {
                                             return GlyphTable::create(engine, jsEngine);
                                         });
    qmlRegisterSingletonType<MermaidLayout>(
        "Steer", 1, 0, "MermaidLayout", [](QQmlEngine *engine, QJSEngine *jsEngine) -> QObject * {
            return MermaidLayout::create(engine, jsEngine);
        });
    qmlRegisterSingletonType<MermaidParse>(
        "Steer", 1, 0, "MermaidParse", [](QQmlEngine *engine, QJSEngine *jsEngine) -> QObject * {
            return MermaidParse::create(engine, jsEngine);
        });
    qmlRegisterSingletonType<MathMl>("Steer", 1, 0, "MathMl",
                                     [](QQmlEngine *engine, QJSEngine *jsEngine) -> QObject * {
                                         return MathMl::create(engine, jsEngine);
                                     });
    qmlRegisterSingletonType<MathMetrics>("Steer", 1, 0, "MathMetrics",
                                          [](QQmlEngine *engine, QJSEngine *jsEngine) -> QObject * {
                                              return MathMetrics::create(engine, jsEngine);
                                          });
    qmlRegisterSingletonType<MathDoc>("Steer", 1, 0, "MathDoc",
                                      [](QQmlEngine *, QJSEngine *) -> QObject * {
                                          return steer::boundary::qt::createQt<MathDoc>();
                                      });
    qmlRegisterSingletonType<QuickTex>("Steer", 1, 0, "QuickTex",
                                       [](QQmlEngine *engine, QJSEngine *jsEngine) -> QObject * {
                                           return QuickTex::create(engine, jsEngine);
                                       });
    qmlRegisterSingletonType<ShellDeriveLogic>(
        "Steer", 1, 0, "ShellDeriveLogic",
        [](QQmlEngine *engine, QJSEngine *jsEngine) -> QObject * {
            return ShellDeriveLogic::create(engine, jsEngine);
        });
    qmlRegisterSingletonType<LayoutLogic>("Steer", 1, 0, "LayoutLogic",
                                          [](QQmlEngine *engine, QJSEngine *jsEngine) -> QObject * {
                                              return LayoutLogic::create(engine, jsEngine);
                                          });
    qmlRegisterSingletonType<CanvasGeometry>(
        "Steer", 1, 0, "CanvasGeometry", [](QQmlEngine *engine, QJSEngine *jsEngine) -> QObject * {
            return CanvasGeometry::create(engine, jsEngine);
        });
    qmlRegisterSingletonType<SidebarLogic>(
        "Steer", 1, 0, "SidebarLogic", [](QQmlEngine *engine, QJSEngine *jsEngine) -> QObject * {
            return SidebarLogic::create(engine, jsEngine);
        });
    qmlRegisterSingletonType<Highlight>("Steer", 1, 0, "Highlight",
                                        [](QQmlEngine *engine, QJSEngine *jsEngine) -> QObject * {
                                            return Highlight::create(engine, jsEngine);
                                        });
    qmlRegisterSingletonType<SuggestSources>(
        "Steer", 1, 0, "SuggestSources", [](QQmlEngine *engine, QJSEngine *jsEngine) -> QObject * {
            return SuggestSources::create(engine, jsEngine);
        });
    qmlRegisterSingletonType<ModelPickerLogic>(
        "Steer", 1, 0, "ModelPickerLogic",
        [](QQmlEngine *engine, QJSEngine *jsEngine) -> QObject * {
            return ModelPickerLogic::create(engine, jsEngine);
        });
    qmlRegisterSingletonType<QueueReorderLogic>(
        "Steer", 1, 0, "QueueReorderLogic",
        [](QQmlEngine *engine, QJSEngine *jsEngine) -> QObject * {
            return QueueReorderLogic::create(engine, jsEngine);
        });
    qmlRegisterSingletonType<ForkGraphLayout>(
        "Steer", 1, 0, "ForkGraphLayout", [](QQmlEngine *engine, QJSEngine *jsEngine) -> QObject * {
            return ForkGraphLayout::create(engine, jsEngine);
        });
    qmlRegisterSingletonType<QuoteComposerLogic>(
        "Steer", 1, 0, "QuoteComposerLogic",
        [](QQmlEngine *engine, QJSEngine *jsEngine) -> QObject * {
            return QuoteComposerLogic::create(engine, jsEngine);
        });
}
