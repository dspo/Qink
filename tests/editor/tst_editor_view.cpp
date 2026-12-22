// quickmirror_editor_test —— QuickMirror EditorView 的 QML/编辑族契约 headless 回归。
// 纯 QGuiApplication + offscreen（不再需要 QApplication/QtWidgets）：覆盖
// text/cursorPosition、insertAt/clear/undo/redo、copy/cut/paste/selectAll、
// IME preedit/composing、QML keyHandler、autoClose/syntaxHighlighting 开关、
// applyThemeColors 与 lineHeightPx。
#include <quickmirror/core/changeset.h>
#include <quickmirror/core/selection.h>
#include <quickmirror/core/text.h>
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

struct SignalCounts {
    int text = 0;
    int cursor = 0;
    int selection = 0;
    int rect = 0;
    int contentY = 0;

    void attach(quickmirror::view::EditorView &view) {
        QObject::connect(&view, &quickmirror::view::EditorView::textChanged, &view,
                         [this]() { ++text; });
        QObject::connect(&view, &quickmirror::view::EditorView::cursorPositionChanged, &view,
                         [this]() { ++cursor; });
        QObject::connect(&view, &quickmirror::view::EditorView::selectionChanged, &view,
                         [this]() { ++selection; });
        QObject::connect(&view, &quickmirror::view::EditorView::cursorRectangleChanged, &view,
                         [this]() { ++rect; });
        QObject::connect(&view, &quickmirror::view::EditorView::contentYChanged, &view,
                         [this]() { ++contentY; });
    }

    void reset() { text = cursor = selection = rect = contentY = 0; }
};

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

    // ---- 轻量定位查询（不物化整篇文本）----
    {
        const QString queryText = QStringLiteral("alpha beta\n  gamma_1 $x\n\tlast");
        view.setText(queryText);
        check(view.documentLength() == static_cast<int>(queryText.size()),
              "documentLength 与文本长度一致");
        check(view.lineColAt(0) == QPair<int, int>(0, 0), "lineColAt 文档起点");
        check(view.lineColAt(6) == QPair<int, int>(0, 6), "lineColAt 首行中段");
        check(view.lineColAt(10) == QPair<int, int>(0, 10), "lineColAt 换行符归前一行行尾");
        check(view.lineColAt(11) == QPair<int, int>(1, 0), "lineColAt 次行起点");
        check(view.lineColAt(11 + 7) == QPair<int, int>(1, 7), "lineColAt 次行标识符内");
        check(view.lineColAt(23) == QPair<int, int>(1, 12), "lineColAt 次行行尾");
        check(view.lineColAt(24) == QPair<int, int>(2, 0), "lineColAt 末行起点");
        check(view.lineColAt(29) == QPair<int, int>(2, 5), "lineColAt 文档终点");
        check(view.lineColAt(-3) == QPair<int, int>(0, 0) &&
                  view.lineColAt(999) == QPair<int, int>(2, 5),
              "lineColAt 越界夹取");
        check(view.lineTextAt(0) == QStringLiteral("alpha beta") &&
                  view.lineTextAt(10) == QStringLiteral("alpha beta"),
              "lineTextAt 首行（含换行符位置）");
        check(view.lineTextAt(11) == QStringLiteral("  gamma_1 $x") &&
                  view.lineTextAt(23) == QStringLiteral("  gamma_1 $x"),
              "lineTextAt 次行");
        check(view.lineTextAt(24) == QStringLiteral("\tlast") &&
                  view.lineTextAt(29) == QStringLiteral("\tlast"),
              "lineTextAt 末行");
        check(view.wordPrefixAt(5) == QStringLiteral("alpha") &&
                  view.wordPrefixAt(8) == QStringLiteral("be") &&
                  view.wordPrefixAt(10) == QStringLiteral("beta"),
              "wordPrefixAt 首行词前缀");
        check(view.wordPrefixAt(11).isEmpty() &&
                  view.wordPrefixAt(11 + 9) == QStringLiteral("gamma_1") &&
                  view.wordPrefixAt(22) == QStringLiteral("$") &&
                  view.wordPrefixAt(23) == QStringLiteral("$x"),
              "wordPrefixAt 次行词前缀（_ / $ / 数字）");
        check(view.wordPrefixAt(24).isEmpty(), "wordPrefixAt 行首无前缀");
        check(view.offsetForPosition(0, 0) == 0 && view.offsetForPosition(0, 5) == 5 &&
                  view.offsetForPosition(0, 100) == 10,
              "offsetForPosition 首行与列夹取");
        check(view.offsetForPosition(1, 0) == 11 && view.offsetForPosition(1, 2) == 13 &&
                  view.offsetForPosition(1, 12) == 23,
              "offsetForPosition 次行");
        check(view.offsetForPosition(2, 1) == 25, "offsetForPosition 末行");
        check(view.offsetForPosition(3, 0) == static_cast<int>(queryText.size()) &&
                  view.offsetForPosition(99, 3) == static_cast<int>(queryText.size()),
              "offsetForPosition 越界行返回文档末尾");
    }

    // ---- 条件信号（真值门控）----
    {
        view.setReadOnly(false);
        view.setText(QStringLiteral("abc\ndef"));
        view.setCursorPosition(0);
        SignalCounts counts;
        counts.attach(view);

        counts.reset();
        view.insertAt(1, QStringLiteral("X"));
        check(counts.text == 1 && counts.cursor == 1 && counts.selection == 1 && counts.rect == 1,
              "insertAt：文档/光标/选区/矩形各发一次");

        counts.reset();
        view.setCursorPosition(2);
        check(counts.text == 0 && counts.cursor == 0 && counts.selection == 0 && counts.rect == 0,
              "setCursorPosition 同位置：不发任何信号");

        counts.reset();
        view.setCursorPosition(3);
        check(counts.text == 0 && counts.cursor == 1 && counts.selection == 1 && counts.rect == 1,
              "setCursorPosition 新位置：光标/选区/矩形真值门控");

        counts.reset();
        view.setReadOnly(true);
        check(counts.text == 0 && counts.cursor == 0 && counts.selection == 0 && counts.rect == 0 &&
                  counts.contentY == 0,
              "仅效果事务（setReadOnly）：不发文档/光标/选区/矩形信号");
        view.setReadOnly(false);

        view.setText(QStringLiteral("abc"));
        view.setCursorPosition(0);
        counts.reset();
        const quickmirror::ChangeSet changes = quickmirror::ChangeSet::of(
            quickmirror::ChangeSpec(quickmirror::SingleChangeSpec{
                2, 3, quickmirror::Text::fromString(QStringLiteral("C"))}),
            3);
        check(view.applyChanges(changes, quickmirror::EditorSelection::single(0), true, false),
              "applyChanges：文档替换可应用");
        check(counts.text == 1 && counts.cursor == 0 && counts.selection == 0 && counts.rect == 1,
              "applyChanges：光标/选区未变时只发文档与矩形信号");

        view.setText(QStringLiteral("abc\ndef"));
        view.setCursorPosition(0);
        counts.reset();
        view.selectAll();
        check(counts.text == 0 && counts.cursor == 1 && counts.selection == 1 && counts.rect == 1,
              "selectAll：只发光标/选区/矩形信号");

        counts.reset();
        view.setCursorPosition(7);
        check(counts.text == 0 && counts.cursor == 0 && counts.selection == 1 && counts.rect == 1,
              "折叠选区且光标不变：不发 cursorPositionChanged");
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
