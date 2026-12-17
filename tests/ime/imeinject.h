#pragma once

// ImeInject（P3 泳道 J，qmltest 注入面）：QInputMethodEvent 合成注入 helper。
// 纯 QML（qmltestrunner TestCase）没有 IME 事件构造 API（TextEdit 无
// inputMethodEvent 调用面、Qt.inputMethod 无 preedit 注入），故以 C++ 单例
// 注册进测试引擎（SteerIme 模块），QML 用例经它对任意编辑器 item 投递：
//   ImeInject.preedit(editor, "ni")   —— 组合态（preedit，带 underline 属性）
//   ImeInject.commit(editor, "你好")  —— 提交（commitString + 空 preedit）
// 与真机输入法的差异如实披露：合成事件走 Qt 事件管线直达 TextEdit 的
// inputMethodEvent 处理路径（inputMethodComposing/preedit 渲染/提交入文与真机
// 同路径），但不经平台 IME 会话（无候选窗、无提交键路由）——组合→提交语义级
// 证据，非真机输入法集成证据。
//
// Qt Quick Test runtime 只暴露给用例「QML 投递管线」级事件（mouse/key 同理），
// 本 helper 与之同口径：注入级、非 OS 级。

#include <QtGui/qevent.h>
#include <QtGui/qtextformat.h>

#include <QVariant>
#include <QVariantList>
#include <QtCore/QCoreApplication>
#include <QtCore/QObject>

class ImeInject : public QObject {
    Q_OBJECT

public:
    explicit ImeInject(QObject *parent = nullptr) : QObject(parent) {}

    // 组合态注入：向 item 投递 QInputMethodEvent(preedit, [underline])。
    // 返回事件是否被接收（目标不是编辑器 item 时 false）。
    Q_INVOKABLE bool preedit(QObject *item, const QString &preeditText) {
        if (item == nullptr) return false;
        QTextCharFormat fmt;
        fmt.setFontUnderline(true);
        QList<QInputMethodEvent::Attribute> attrs;
        attrs.append(QInputMethodEvent::Attribute(QInputMethodEvent::TextFormat, 0,
                                                  static_cast<int>(preeditText.length()),
                                                  QVariant(fmt)));
        QInputMethodEvent event(preeditText, attrs);
        QCoreApplication::sendEvent(item, &event);
        return event.isAccepted();
    }

    // 提交注入：向 item 投递 commitString 的 QInputMethodEvent（preedit 清空）。
    Q_INVOKABLE bool commit(QObject *item, const QString &commitText) {
        if (item == nullptr) return false;
        QInputMethodEvent event;
        event.setCommitString(commitText);
        QCoreApplication::sendEvent(item, &event);
        return event.isAccepted();
    }
};
