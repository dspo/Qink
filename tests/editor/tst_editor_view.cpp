// quickmirror_editor_test —— QuickMirror EditorView 的 QML/编辑族契约 headless 回归。
// 纯 QGuiApplication + offscreen（不再需要 QApplication/QtWidgets）：覆盖
// text/cursorPosition、insertAt/clear/undo/redo、copy/cut/paste/selectAll、
// IME preedit/composing、QML keyHandler、autoClose/syntaxHighlighting 开关、
// applyThemeColors 与 lineHeightPx。
#include <quickmirror/view/editor_view.h>

#include <QClipboard>
#include <QCoreApplication>
#include <QGuiApplication>
#include <QKeyEvent>
#include <QQmlComponent>
#include <QQmlEngine>
#include <QString>
#include <print>

// Qt 静态库里的 QML 模块注册函数（生成代码）；显式引用以拉入注册对象。
extern void qml_register_types_QuickMirror_Editor();

namespace {

int failures = 0;

void check(bool ok, const char *name) {
    std::print("{} {}\n", ok ? "PASS" : "FAIL", name);
    if (!ok) {
        ++failures;
    }
}

void sendKey(quickmirror::view::EditorView &view, int key, Qt::KeyboardModifiers mods,
             const QString &text) {
    QKeyEvent press(QEvent::KeyPress, key, mods, text);
    QCoreApplication::sendEvent(&view, &press);
    QKeyEvent release(QEvent::KeyRelease, key, mods, text);
    QCoreApplication::sendEvent(&view, &release);
}

}  // namespace

int main(int argc, char **argv) {
    qputenv("QT_QPA_PLATFORM", "offscreen");
    QGuiApplication app(argc, argv);

    quickmirror::view::EditorView view;
    view.setSize(QSizeF(400, 200));
    view.setFontFamily(QStringLiteral("JetBrains Mono"));
    view.setFontSize(14);
    view.setLineHeight(1.5);
    view.setGutterVisible(false);
    view.setSyntaxHighlightingEnabled(false);
    view.setAutoCloseEnabled(false);
    view.setFocus(true);

    // ---- 基础文本与光标 ----
    view.setText(QStringLiteral("abc"));
    check(view.text() == QStringLiteral("abc"), "text/setText");
    check(view.cursorPosition() == 0, "setText 光标归零");

    view.insertAt(1, QStringLiteral("X"));
    check(view.text() == QStringLiteral("aXbc"), "insertAt 插入");
    check(view.cursorPosition() == 2, "insertAt 光标落插入尾");
    view.undo();
    check(view.text() == QStringLiteral("abc"), "undo 回退 insertAt（不并入键入分组）");
    view.redo();
    check(view.text() == QStringLiteral("aXbc"), "redo 重放 insertAt");

    view.clear();
    check(view.text().isEmpty() && view.cursorPosition() == 0, "clear 清空并复位光标");
    view.undo();
    check(view.text() == QStringLiteral("aXbc"), "clear 可撤销");

    // ---- 剪贴板编辑族 ----
    view.setText(QStringLiteral("hello"));
    view.selectAll();
    check(view.selectionStart() == 0 && view.selectionEnd() == 5, "selectAll 选区覆盖全篇");
    view.copy();
    check(QGuiApplication::clipboard()->text() == QStringLiteral("hello"), "copy 写入剪贴板");
    view.setCursorPosition(5);
    view.paste();
    check(view.text() == QStringLiteral("hellohello"), "paste 在光标处插入剪贴板文本");
    view.selectAll();
    view.cut();
    check(view.text().isEmpty(), "cut 删除选区");
    check(QGuiApplication::clipboard()->text() == QStringLiteral("hellohello"), "cut 写入剪贴板");
    view.paste();
    check(view.text() == QStringLiteral("hellohello"), "paste 落回");

    // ---- IME 组合态（preedit 暂态不入对外 text）----
    view.setText(QString());
    view.composePreedit(QStringLiteral("ni"));
    check(view.composing(), "composePreedit 置位 composing");
    check(view.property("inputMethodComposing").toBool(), "inputMethodComposing 同源别名");
    check(view.text().isEmpty(), "对外 text 剔除 preedit 暂态");
    sendKey(view, Qt::Key_Return, Qt::NoModifier, QStringLiteral("\r"));
    check(view.text().isEmpty() && view.composing(), "组合态 Return 不落文本");
    view.commitPreedit(QStringLiteral("你"));
    check(!view.composing() && view.text() == QStringLiteral("你"), "commitPreedit 提交落文");

    // ---- autoClose 开关 ----
    view.setText(QString());
    sendKey(view, Qt::Key_ParenLeft, Qt::NoModifier, QStringLiteral("("));
    check(view.text() == QStringLiteral("("), "autoCloseEnabled=false 不补对");
    view.setText(QString());
    view.setAutoCloseEnabled(true);
    sendKey(view, Qt::Key_ParenLeft, Qt::NoModifier, QStringLiteral("("));
    check(view.text() == QStringLiteral("()") && view.cursorPosition() == 1,
          "autoCloseEnabled=true 补对并居中光标");
    sendKey(view, Qt::Key_Backspace, Qt::NoModifier, QString());
    check(view.text().isEmpty(), "空配对一次退格删整对");

    // ---- QML keyHandler（JS function 注入，优先于内置键位）----
    qml_register_types_QuickMirror_Editor();
    QQmlEngine engine;
    QQmlComponent component(&engine);
    component.setData(R"QML(
import QtQuick
import QuickMirror.Editor
EditorView {
    width: 200
    height: 80
    keyHandler: (event) => event.key === Qt.Key_Return
}
)QML",
                      QUrl(QStringLiteral("qrc:/tst_editor_view.qml")));
    QObject *qmlObj = component.create();
    check(qmlObj != nullptr, "QQmlComponent 实例化 QuickMirror.Editor/EditorView");
    auto *qmlView = qobject_cast<quickmirror::view::EditorView *>(qmlObj);
    if (qmlView != nullptr) {
        sendKey(*qmlView, Qt::Key_Return, Qt::NoModifier, QStringLiteral("\r"));
        check(qmlView->text().isEmpty(), "QML keyHandler 返回 true 消费 Return（不插换行）");
        qmlView->setProperty("keyHandler", QVariant());
        sendKey(*qmlView, Qt::Key_Return, Qt::NoModifier, QStringLiteral("\r"));
        check(qmlView->text() == QStringLiteral("\n"), "无 keyHandler 时 Return 走内置换行");
    } else {
        check(false, "QML EditorView 类型转换");
    }
    delete qmlObj;

    // ---- 真实 EditorInput.qml × 真 EditorView（headless QQmlComponent）----
    {
        QQmlComponent inputComp(&engine);
        inputComp.setData(R"QML(
import QtQuick
import Steer
EditorInput {
    id: input
    width: 200
    property int sendCount: 0
    onSendRequested: sendCount++
}
)QML",
                          QUrl(QStringLiteral("qrc:/tst_editor_input.qml")));
        QObject *inputObj = inputComp.create();
        check(inputObj != nullptr, "QQmlComponent 实例化真实 EditorInput.qml");
        if (inputObj != nullptr) {
            auto *qmlEditor = qobject_cast<quickmirror::view::EditorView *>(
                inputObj->property("editor").value<QObject *>());
            check(qmlEditor != nullptr, "EditorInput.editor 指向真实 QuickMirror EditorView");
            if (qmlEditor != nullptr) {
                QCoreApplication::processEvents();
                qmlEditor->setText(QStringLiteral("hello"));
                QCoreApplication::processEvents();
                check(inputObj->property("text").toString() == QStringLiteral("hello"),
                      "EditorInput：ed.text -> root.text 同步");
                qmlEditor->setCursorPosition(2);
                QCoreApplication::processEvents();
                check(inputObj->property("cursorPosition").toInt() == 2,
                      "EditorInput：ed.cursorPosition -> root.cursorPosition 同步");
                inputObj->setProperty("text", QStringLiteral("abc"));
                QCoreApplication::processEvents();
                check(qmlEditor->text() == QStringLiteral("abc"),
                      "EditorInput：root.text -> ed.text 同步");
                inputObj->setProperty("cursorPosition", 1);
                QCoreApplication::processEvents();
                check(qmlEditor->cursorPosition() == 1,
                      "EditorInput：root.cursorPosition -> ed.cursorPosition 同步");
                QCoreApplication::processEvents();
                check(inputObj->property("text").toString() == QStringLiteral("abc") &&
                          qmlEditor->text() == QStringLiteral("abc"),
                      "EditorInput：双向同步稳定（无绑定环）");

                const qreal lh = qmlEditor->property("lineHeightPx").toReal();
                check(lh >= 20.5 && lh <= 21.5,
                      "EditorInput：syncLineHeight 使 lineHeightPx 属性落 21px");

                inputObj->setProperty("width", 200);
                QCoreApplication::processEvents();
                qmlEditor->setText(
                    QStringLiteral("这是一段用于验证真实 EditorInput 高度链与软换行的长句文本，") +
                    QStringLiteral("继续拼接更多汉字直到触发多行显示，并且始终不超过高度帽上限。"));
                QCoreApplication::processEvents();
                QCoreApplication::processEvents();
                const int h1 = inputObj->property("implicitHeight").toInt();
                check(qmlEditor->displayLineCount() >= 2 && h1 > 34 && h1 <= 280,
                      "EditorInput：软换行驱动 displayLineCount/implicitHeight 增长");

                QString huge;
                for (int i = 0; i < 80; ++i) {
                    huge += QStringLiteral("行") + QString::number(i) + QLatin1Char('\n');
                }
                qmlEditor->setText(huge);
                QCoreApplication::processEvents();
                QCoreApplication::processEvents();
                check(inputObj->property("implicitHeight").toInt() == 280,
                      "EditorInput：多行 implicitHeight 封顶 280");

                qmlEditor->setText(QString());
                inputObj->setProperty("sendCount", 0);
                QCoreApplication::processEvents();
                sendKey(*qmlEditor, Qt::Key_Return, Qt::NoModifier, QStringLiteral("\r"));
                QCoreApplication::processEvents();
                check(inputObj->property("sendCount").toInt() == 1 && qmlEditor->text().isEmpty(),
                      "EditorInput：无 Shift Enter 发 sendRequested 且不换行");

                qmlEditor->composePreedit(QStringLiteral("ni"));
                check(qmlEditor->composing(), "EditorInput：IME 组合态就位");
                inputObj->setProperty("sendCount", 0);
                sendKey(*qmlEditor, Qt::Key_Return, Qt::NoModifier, QStringLiteral("\r"));
                QCoreApplication::processEvents();
                check(inputObj->property("sendCount").toInt() == 0 && qmlEditor->composing(),
                      "EditorInput：组合态 Enter 被守卫（不发送、不换行）");
                qmlEditor->commitPreedit(QStringLiteral("你"));
                QCoreApplication::processEvents();
                check(qmlEditor->text() == QStringLiteral("你") &&
                          inputObj->property("text").toString() == QStringLiteral("你"),
                      "EditorInput：commit 后双向文本同步");
            }
            delete inputObj;
        }
    }

    // ---- 主题色与开关属性 ----
    const QColor bg(200, 10, 30);
    const QColor fg(10, 200, 30);
    view.applyThemeColors(bg, fg, QColor(30, 10, 200), fg);
    check(view.backgroundColor() == bg, "applyThemeColors 更新 backgroundColor");
    check(view.foregroundColor() == fg, "applyThemeColors 更新 foregroundColor");
    view.setTheme(QStringLiteral("light"));
    check(view.backgroundColor() == QColor(0xff, 0xff, 0xff), "setTheme 恢复内置主题");
    check(!view.property("syntaxHighlightingEnabled").toBool(),
          "syntaxHighlightingEnabled Q_PROPERTY 可读");
    check(view.property("autoCloseEnabled").toBool(), "autoCloseEnabled Q_PROPERTY 可读");

    // ---- 行框实测 ----
    const qreal lh = view.lineHeightPx();
    check(lh > 0.0, "lineHeightPx 正值");
    view.setLineHeight(2.0);
    check(view.lineHeightPx() > lh, "lineHeight factor 影响 lineHeightPx");

    return failures == 0 ? 0 : 1;
}
