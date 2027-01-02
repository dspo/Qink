// quickmirror_editor_test —— QuickMirror EditorView 的 QML/编辑族契约 headless 回归。
// 纯 QGuiApplication + offscreen（不再需要 QApplication/QtWidgets）：覆盖
// text/cursorPosition、insertAt/clear/undo/redo、copy/cut/paste/selectAll、
// IME preedit/composing、QML keyHandler、autoClose/syntaxHighlighting 开关、
// applyThemeColors 与 lineHeightPx。
#include <quickmirror/core/changeset.h>
#include <quickmirror/core/selection.h>
#include <quickmirror/core/text.h>
#include <quickmirror/view/decorations.h>
#include <quickmirror/view/display_map.h>
#include <quickmirror/view/editor_view.h>
#include <quickmirror/view/shared_editor_state.h>

#include <QClipboard>
#include <QColor>
#include <QCoreApplication>
#include <QFontDatabase>
#include <QGuiApplication>
#include <QKeyEvent>
#include <QMetaObject>
#include <QMouseEvent>
#include <QQmlComponent>
#include <QQmlEngine>
#include <QQuickWindow>
#include <QSizeF>
#include <QString>
#include <QStyleHints>
#include <QThread>
#include <QVariantList>
#include <QVariantMap>
#include <algorithm>
#include <cstdio>
#include <utility>
#include <vector>

using quickmirror::view::DisplayMap;
using quickmirror::view::EditorView;
using quickmirror::view::InlayDecoration;
using quickmirror::view::MarkDecoration;
using quickmirror::view::MarkStyle;
using quickmirror::view::SharedEditorState;
using quickmirror::view::WidgetDecoration;

// Qt 静态库里的 QML 模块注册函数（生成代码）；显式引用以拉入注册对象。
extern void qml_register_types_QuickMirror_Editor();

namespace {

int failures = 0;

void check(bool ok, const char *name) {
    // std::printf 而非 std::print：<print> 要 libstdc++ 14+（gcc 14）/ libc++ 18+
    // 的 C++23 库支持，CI 的 ubuntu-24.04 gcc 13 与 Apple Clang 都没有
    std::printf("%s %s\n", ok ? "PASS" : "FAIL", name);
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

// 平台原生导航组合的 Qt 修饰位（issues-1222 #2 §3.5）。macOS 对换事实
// （src/backend/terminal/input_test.cpp qtPhysicalCtrl 同源）：物理 ⌘ 报
// ControlModifier、物理 ⌃ 报 MetaModifier、⌥ 报 AltModifier；其余平台 Ctrl 即
// ControlModifier。词跳：mac ⌥←/→、其他平台 Ctrl+←/→。
#if defined(Q_OS_MACOS)
constexpr Qt::KeyboardModifiers kWordJumpMod = Qt::AltModifier;
constexpr Qt::KeyboardModifiers kPhysicalCmdMod = Qt::ControlModifier;
constexpr Qt::KeyboardModifiers kPhysicalCtrlMod = Qt::MetaModifier;
#else
constexpr Qt::KeyboardModifiers kWordJumpMod = Qt::ControlModifier;
#endif

struct SignalCounts {
    int text = 0;
    int cursor = 0;
    int selection = 0;
    int rect = 0;
    int contentY = 0;

    // 信号连接：lambda 捕获 this，必须与本对象同寿。连接的接收者上下文是 view（非
    // QObject 的本对象无法充当 context），故显式保存连接并在析构时断开——否则本对象先于
    // view 析构后，view 析构途中再发信号会对已销毁的栈内存自增（栈破坏，表现为间歇性
    // 崩溃）。
    std::vector<QMetaObject::Connection> m_connections;

    ~SignalCounts() {
        for (const QMetaObject::Connection &connection : m_connections) {
            QObject::disconnect(connection);
        }
    }

    SignalCounts() = default;
    SignalCounts(const SignalCounts &) = delete;
    SignalCounts &operator=(const SignalCounts &) = delete;

    void attach(quickmirror::view::EditorView &view) {
        m_connections.push_back(QObject::connect(&view, &quickmirror::view::EditorView::textChanged,
                                                 &view, [this]() { ++text; }));
        m_connections.push_back(
            QObject::connect(&view, &quickmirror::view::EditorView::cursorPositionChanged, &view,
                             [this]() { ++cursor; }));
        m_connections.push_back(QObject::connect(&view,
                                                 &quickmirror::view::EditorView::selectionChanged,
                                                 &view, [this]() { ++selection; }));
        m_connections.push_back(
            QObject::connect(&view, &quickmirror::view::EditorView::cursorRectangleChanged, &view,
                             [this]() { ++rect; }));
        m_connections.push_back(QObject::connect(&view,
                                                 &quickmirror::view::EditorView::contentYChanged,
                                                 &view, [this]() { ++contentY; }));
    }

    void reset() { text = cursor = selection = rect = contentY = 0; }
};

void configurePlainView(quickmirror::view::EditorView &view, qreal width = 400.0,
                        qreal height = 200.0) {
    view.setSize(QSizeF(width, height));
    view.setFontFamily(QStringLiteral("JetBrains Mono"));
    view.setFontSize(14);
    view.setLineHeight(1.5);
    view.setGutterVisible(false);
    view.setSyntaxHighlightingEnabled(false);
    view.setAutoCloseEnabled(false);
}

quickmirror::view::MarkDecoration makeMark(int from, int to, const QColor &color,
                                           quickmirror::view::MarkStyle style) {
    quickmirror::view::MarkDecoration mark;
    mark.from = from;
    mark.to = to;
    mark.color = color;
    mark.style = style;
    return mark;
}

quint64 cacheStat(const quickmirror::view::EditorView &view, const char *key) {
    return view.debugCacheStats().value(QString::fromLatin1(key)).toULongLong();
}

int findFormatRange(const QVariantList &formats, int docLine, int start, int length,
                    const char *key, const QVariant &expected) {
    int index = 0;
    for (const QVariant &value : formats) {
        const QVariantMap map = value.toMap();
        if (map.value(QStringLiteral("docLine")).toInt() == docLine &&
            map.value(QStringLiteral("start")).toInt() == start &&
            map.value(QStringLiteral("length")).toInt() == length &&
            map.value(QString::fromLatin1(key)) == expected) {
            return index;
        }
        ++index;
    }
    return -1;
}

int countFormatKind(const QVariantList &formats, const char *kind) {
    int count = 0;
    const QString expected = QString::fromLatin1(kind);
    for (const QVariant &value : formats) {
        if (value.toMap().value(QStringLiteral("kind")).toString() == expected) {
            ++count;
        }
    }
    return count;
}

int countDecorationKind(const quickmirror::view::EditorView &view, const char *kind) {
    int count = 0;
    const QString expected = QString::fromLatin1(kind);
    const QVariantList rects = view.debugDecorationRects();
    for (const QVariant &value : rects) {
        if (value.toMap().value(QStringLiteral("kind")).toString() == expected) {
            ++count;
        }
    }
    return count;
}

bool hasDecorationKindColor(const quickmirror::view::EditorView &view, const char *kind,
                            const QColor &color) {
    const QString expected = QString::fromLatin1(kind);
    const QVariantList rects = view.debugDecorationRects();
    return std::any_of(rects.cbegin(), rects.cend(), [&](const QVariant &value) {
        const QVariantMap map = value.toMap();
        return map.value(QStringLiteral("kind")).toString() == expected &&
               map.value(QStringLiteral("color")).value<QColor>() == color;
    });
}

}  // namespace

int main(int argc, char **argv) {
    qputenv("QT_QPA_PLATFORM", "offscreen");
    QGuiApplication app(argc, argv);

    // 注册内嵌的 JetBrains Mono（Steer 同款 qrc）：下面的视觉行断言依赖它的精确
    // 字宽，不能依赖机器上装没装。四个字面都注册，Qt 按需匹配粗体/斜体。
    for (const char *file : {"JetBrainsMono-Regular.ttf", "JetBrainsMono-Bold.ttf",
                             "JetBrainsMono-Italic.ttf", "JetBrainsMono-BoldItalic.ttf"}) {
        const QString path = QStringLiteral(":/steer/fonts/jetbrains-mono/") + QLatin1String(file);
        if (QFontDatabase::addApplicationFont(path) < 0)
            qWarning("tst_editor_view: 内嵌字体注册失败 %s", qPrintable(path));
    }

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

    // ---- liveText：含 preedit 的宿主即时文本面（text 保留剔 preedit 的兼容口径）----
    {
        view.setText(QString());
        int liveSignals = 0;
        const QMetaObject::Connection liveConn = QObject::connect(
            &view, &EditorView::liveTextChanged, &view, [&liveSignals]() { ++liveSignals; });
        view.composePreedit(QStringLiteral("hello"));
        check(
            view.liveText() == QStringLiteral("hello") && view.text().isEmpty() && liveSignals == 1,
            "liveText：preedit 即时可见且发 liveTextChanged，text 仍剔 preedit");
        view.composePreedit(QStringLiteral("hell"));
        check(view.liveText() == QStringLiteral("hell") && liveSignals == 2,
              "liveText：preedit 连续更新每次发信号");
        view.commitPreedit(QStringLiteral("hello"));
        check(view.liveText() == QStringLiteral("hello") &&
                  view.text() == QStringLiteral("hello") && liveSignals >= 3,
              "liveText：提交后 live/text 同值");
        QObject::disconnect(liveConn);
    }

    // ---- replaceRange：事务级区间替换（补全/选区编辑；单步 undo）----
    view.setText(QStringLiteral("abcdef"));
    view.replaceRange(1, 4, QStringLiteral("XY"));
    check(view.text() == QStringLiteral("aXYef") && view.cursorPosition() == 3,
          "replaceRange 替换区间且光标落替换尾");
    view.undo();
    check(view.text() == QStringLiteral("abcdef"), "replaceRange 单步 undo 回退");

    // ---- 滚动取整与缩高保光标 ----
    {
        view.setSize(QSizeF(200.0, 60.0));
        QString manyLines;
        for (int i = 0; i < 40; ++i) {
            manyLines += QStringLiteral("line ") + QString::number(i) + QLatin1Char('\n');
        }
        view.setText(manyLines);
        view.setContentY(10.4);
        check(std::abs(view.contentY() - 10.0) < 0.01, "setContentY 量化到整数逻辑像素");
        view.setCursorPosition(view.documentLength());
        check(view.cursorRectangle().bottom() <= view.height() + 0.5, "长文本末尾光标滚动到视口内");
        view.setSize(QSizeF(200.0, 32.0));
        QCoreApplication::processEvents();
        check(view.cursorRectangle().top() >= 0.0 &&
                  view.cursorRectangle().bottom() <= view.height() + 0.5,
              "视口缩高后光标仍在视口内");
    }

    // ---- 鼠标双击选词 / 三击选行 ----
    {
        view.setSize(QSizeF(300.0, 100.0));
        view.setText(QStringLiteral("hello world"));
        const QPointF p = view.pointFromPosition(1) + QPointF(0.5, 2.0);
        QMouseEvent press(QEvent::MouseButtonPress, p, p, Qt::LeftButton, Qt::LeftButton,
                          Qt::NoModifier);
        QCoreApplication::sendEvent(&view, &press);
        QMouseEvent release(QEvent::MouseButtonRelease, p, p, Qt::LeftButton, Qt::NoButton,
                            Qt::NoModifier);
        QCoreApplication::sendEvent(&view, &release);
        QMouseEvent dbl(QEvent::MouseButtonDblClick, p, p, Qt::LeftButton, Qt::LeftButton,
                        Qt::NoModifier);
        QCoreApplication::sendEvent(&view, &dbl);
        check(view.selectionStart() == 0 && view.selectionEnd() == 5, "双击选词（hello）");
        QCoreApplication::sendEvent(&view, &dbl);
        check(view.selectionStart() == 0 && view.selectionEnd() == 11, "三击选整行（hello world）");
    }

    // ---- 选区底纹几何（折行续行）：Qt QSGTextNode 在 lineStart>0 上不画选区，
    // 底纹由 decoration 节点绘制，须按视觉行裁剪并落在对应视觉行 ----
    {
        view.setSize(QSizeF(200.0, 160.0));
        QString longLine;
        for (int i = 0; i < 120; ++i) longLine += QLatin1Char('a');
        view.setText(longLine);
        check(view.lineCount() == 1 && view.displayLineCount() >= 2,
              "选区几何：单逻辑行折成多视觉行");
        const int secondRowStart = view.positionFromPoint(QPointF(8.0, view.lineHeightPx() * 1.5));
        check(secondRowStart > 0, "选区几何：第 2 视觉行起点可定位");
        view.setCursorPosition(secondRowStart);
        for (int i = 0; i < 9; ++i) sendKey(view, Qt::Key_Right, Qt::ShiftModifier, QString());
        bool hasSelectionOnSecondRow = false;
        for (const QVariant &value : view.debugDecorationRects()) {
            const QVariantMap rect = value.toMap();
            if (rect.value(QStringLiteral("kind")).toString() != QLatin1String("selection"))
                continue;
            if (std::abs(rect.value(QStringLiteral("y")).toDouble() - view.lineHeightPx()) < 0.5 &&
                rect.value(QStringLiteral("width")).toDouble() > 1.0) {
                hasSelectionOnSecondRow = true;
            }
        }
        check(hasSelectionOnSecondRow, "选区几何：续行选区底纹落在第 2 视觉行");
        // 跨视觉行：两段矩形分别落在两行
        view.setCursorPosition(secondRowStart - 3);
        for (int i = 0; i < 6; ++i) sendKey(view, Qt::Key_Right, Qt::ShiftModifier, QString());
        int selectionRects = 0;
        for (const QVariant &value : view.debugDecorationRects()) {
            if (value.toMap().value(QStringLiteral("kind")).toString() ==
                QLatin1String("selection"))
                ++selectionRects;
        }
        check(selectionRects >= 2, "选区几何：跨视觉行选区拆成两段矩形");
        view.setText(QString());
        view.setSize(QSizeF(400.0, 200.0));
    }

    // ---- 光标闪烁：有焦点按 cursorFlashTime/2 翻相；失焦/关闭恒亮 ----
    {
        // 闪烁依赖 activeFocus（真实窗口的焦点链）；offscreen 窗口承载
        QQuickWindow blinkWindow;
        blinkWindow.setFlags(Qt::Window | Qt::FramelessWindowHint);
        EditorView blinkView(blinkWindow.contentItem());
        configurePlainView(blinkView);
        blinkView.setText(QStringLiteral("abc"));
        blinkWindow.show();
        blinkView.forceActiveFocus();
        QCoreApplication::processEvents();
        check(blinkView.hasActiveFocus(), "闪烁：offscreen 窗口内取得 activeFocus");
        check(blinkView.cursorVisible(), "闪烁：初始相位亮");
        const int flashTime = QGuiApplication::styleHints()->cursorFlashTime();
        check(flashTime > 0, "闪烁：系统 cursorFlashTime 可用");
        // 等待超过一个半周期：相位应翻到灭（真实定时器路径）
        const int half = std::max(1, flashTime / 2);
        bool sawOff = false;
        for (int waited = 0; waited < half * 2 + 400 && !sawOff; waited += 20) {
            QCoreApplication::processEvents();
            QThread::msleep(20);
            sawOff = !blinkView.cursorVisible();
        }
        check(sawOff, "闪烁：有焦点经半周期后翻相为灭");
        bool sawOnAgain = false;
        for (int waited = 0; waited < half * 2 + 400 && !sawOnAgain; waited += 20) {
            QCoreApplication::processEvents();
            QThread::msleep(20);
            sawOnAgain = blinkView.cursorVisible();
        }
        check(sawOnAgain, "闪烁：再经半周期翻回亮");
        // 键入重置相位为亮
        blinkView.setCursorBlinkEnabled(false);
        check(blinkView.cursorVisible(), "闪烁：关闭闪烁时光标立即恒亮");
        blinkView.setCursorBlinkEnabled(true);
        QFocusEvent focusOut(QEvent::FocusOut, Qt::TabFocusReason);
        QCoreApplication::sendEvent(&blinkView, &focusOut);
        check(blinkView.cursorVisible(), "闪烁：失焦时恒亮（不进入闪烁）");
        blinkWindow.hide();
    }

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
                check(lh >= 23.5 && lh <= 24.5,
                      "EditorInput：syncLineHeight 使 lineHeightPx 属性落 24px（原型行高）");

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

    // ==================== MR2: marks 行索引 / 格式缓存 / 增量布局 ====================
    {
        EditorView mv;
        configurePlainView(mv);
        const QString doc =
            QStringLiteral("0123456789\nabcdefghij\nABCDEFGHIJ\nklmnopqrst\nuvwxyzABCD");
        mv.setText(doc);
        const auto pos = [&mv](int line, int col) { return mv.offsetForPosition(line, col); };
        const QColor red(200, 30, 30);
        const QColor blue(0, 60, 200);
        const QColor green(30, 150, 40);
        const QColor purple(120, 40, 180);
        const QColor lowColor(10, 120, 220);
        const QColor highColor(220, 80, 10);

        mv.setMarkDecorations(QStringLiteral("bg"),
                              {makeMark(pos(0, 2), pos(2, 3), red, MarkStyle::Background)});
        check(countDecorationKind(mv, "mark-background") == 3,
              "marks: 跨行 Background 每行一个矩形");
        check(hasDecorationKindColor(mv, "mark-background", red), "marks: Background 颜色正确");
        mv.setMarkDecorations(QStringLiteral("under"),
                              {makeMark(pos(0, 4), pos(0, 8), blue, MarkStyle::Underline)});
        mv.setMarkDecorations(QStringLiteral("wavy"),
                              {makeMark(pos(0, 5), pos(0, 9), green, MarkStyle::WavyUnderline)});
        check(countDecorationKind(mv, "mark-underline") >= 2 &&
                  hasDecorationKindColor(mv, "mark-underline", blue) &&
                  hasDecorationKindColor(mv, "mark-underline", green),
              "marks: Underline/WavyUnderline 几何与颜色");

        mv.setMarkDecorations(QStringLiteral("fgA"),
                              {makeMark(pos(1, 0), pos(1, 4), red, MarkStyle::Foreground)});
        mv.setMarkDecorations(QStringLiteral("fgB"),
                              {makeMark(pos(1, 2), pos(1, 6), blue, MarkStyle::Foreground)});
        mv.setMarkDecorations(QStringLiteral("fgMulti"),
                              {makeMark(pos(1, 8), pos(3, 2), purple, MarkStyle::Foreground)});
        mv.setDecorationPriority(QStringLiteral("pLow"), 0);
        mv.setMarkDecorations(QStringLiteral("pLow"),
                              {makeMark(pos(4, 0), pos(4, 4), lowColor, MarkStyle::Foreground)});
        mv.setDecorationPriority(QStringLiteral("pHigh"), 5);
        mv.setMarkDecorations(QStringLiteral("pHigh"),
                              {makeMark(pos(4, 0), pos(4, 4), highColor, MarkStyle::Foreground)});

        QVariantList formats = mv.debugVisibleFormats();
        check(findFormatRange(formats, 1, 0, 4, "foreground", red) >= 0 &&
                  findFormatRange(formats, 1, 2, 4, "foreground", blue) >= 0,
              "marks: 单行重叠 Foreground 均进入格式");
        check(findFormatRange(formats, 1, 8, 2, "foreground", purple) >= 0 &&
                  findFormatRange(formats, 2, 0, 10, "foreground", purple) >= 0 &&
                  findFormatRange(formats, 3, 0, 2, "foreground", purple) >= 0,
              "marks: 跨行 Foreground 每行按区间裁剪");
        const int lowIndex = findFormatRange(formats, 4, 0, 4, "foreground", lowColor);
        const int highIndex = findFormatRange(formats, 4, 0, 4, "foreground", highColor);
        check(lowIndex >= 0 && highIndex > lowIndex, "marks: 多 source 优先级稳定排序");

        mv.clearDecorations(QStringLiteral("bg"));
        check(countDecorationKind(mv, "mark-background") == 0 &&
                  countDecorationKind(mv, "mark-underline") >= 2,
              "marks: 清除单 source 不影响其他 source");
        mv.clearDecorations(QStringLiteral("under"));
        mv.clearDecorations(QStringLiteral("wavy"));
        mv.clearDecorations(QStringLiteral("fgA"));
        mv.clearDecorations(QStringLiteral("fgB"));
        mv.clearDecorations(QStringLiteral("fgMulti"));
        mv.clearDecorations(QStringLiteral("pLow"));
        mv.clearDecorations(QStringLiteral("pHigh"));
        check(mv.debugDecorationRects().isEmpty() && mv.debugVisibleFormats().isEmpty(),
              "marks: 全部清除后无残留格式/几何");

        mv.setMarkDecorations(QStringLiteral("upd"),
                              {makeMark(pos(0, 0), pos(0, 3), red, MarkStyle::Foreground)});
        check(findFormatRange(mv.debugVisibleFormats(), 0, 0, 3, "foreground", red) >= 0,
              "marks: 同 source 首次更新进入格式");
        mv.setMarkDecorations(QStringLiteral("upd"),
                              {makeMark(pos(0, 0), pos(0, 3), blue, MarkStyle::Foreground)});
        formats = mv.debugVisibleFormats();
        check(findFormatRange(formats, 0, 0, 3, "foreground", blue) >= 0 &&
                  findFormatRange(formats, 0, 0, 3, "foreground", red) < 0,
              "marks: 同 source 更新后格式缓存失效重算");

        EditorView huge;
        configurePlainView(huge);
        QString bigDoc;
        for (int i = 0; i < 300; ++i) {
            bigDoc += QStringLiteral("line") + QString::number(i) + QLatin1Char('\n');
        }
        huge.setText(bigDoc);
        huge.setMarkDecorations(
            QStringLiteral("bg"),
            {makeMark(0, static_cast<int>(bigDoc.size()) - 1, red, MarkStyle::Background)});
        const int hugeRects = static_cast<int>(huge.debugDecorationRects().size());
        check(hugeRects > 0 && hugeRects <= 20, "marks: 超大跨行 Background 仅生成可见行几何");
        huge.clearDecorations(QStringLiteral("bg"));
        huge.setMarkDecorations(
            QStringLiteral("fg"),
            {makeMark(0, static_cast<int>(bigDoc.size()) - 1, blue, MarkStyle::Foreground)});
        const int hugeFormats = static_cast<int>(huge.debugVisibleFormats().size());
        check(hugeFormats > 0 && hugeFormats <= 20, "marks: 超大跨行 Foreground 仅生成可见行格式");
    }

    // ---- 每行格式缓存：稳定复用与定向失效 ----
    {
        EditorView cv;
        configurePlainView(cv);
        cv.setText(QStringLiteral("alpha beta\ngamma delta\n(one)\nend"));
        cv.setCursorPosition(0);
        (void)cv.debugVisibleFormats();
        check(cacheStat(cv, "layout_creations") > 0 && cacheStat(cv, "format_computations") > 0,
              "format cache: 首次可见行建立布局/格式缓存");
        const quint64 layoutBase = cacheStat(cv, "layout_creations");
        const quint64 formatBase = cacheStat(cv, "format_computations");
        const quint64 setBase = cacheStat(cv, "format_set_calls");
        (void)cv.debugVisibleFormats();
        check(cacheStat(cv, "layout_creations") == layoutBase &&
                  cacheStat(cv, "format_computations") == formatBase &&
                  cacheStat(cv, "format_set_calls") == setBase,
              "format cache: 无依赖变化不重算不 setFormats");

        const QColor red(200, 0, 0);
        const QColor blue(0, 0, 200);
        cv.setMarkDecorations(QStringLiteral("m"), {makeMark(0, 3, red, MarkStyle::Foreground)});
        QVariantList formats = cv.debugVisibleFormats();
        check(findFormatRange(formats, 0, 0, 3, "foreground", red) >= 0,
              "format cache: mark 更新进入格式");
        const quint64 markFormatBase = cacheStat(cv, "format_computations");
        (void)cv.debugVisibleFormats();
        check(cacheStat(cv, "format_computations") == markFormatBase,
              "format cache: mark 更新后稳定复用");
        cv.setMarkDecorations(QStringLiteral("m"), {makeMark(0, 3, blue, MarkStyle::Foreground)});
        formats = cv.debugVisibleFormats();
        check(findFormatRange(formats, 0, 0, 3, "foreground", blue) >= 0 &&
                  findFormatRange(formats, 0, 0, 3, "foreground", red) < 0,
              "format cache: mark 颜色更新重算");
        cv.clearDecorations(QStringLiteral("m"));

        cv.find(QStringLiteral("beta"), false, false, 0, true, false);
        formats = cv.debugVisibleFormats();
        check(findFormatRange(formats, 0, 6, 4, "kind", QStringLiteral("search")) >= 0 &&
                  findFormatRange(formats, 0, 6, 4, "background", cv.searchHighlightColor()) >= 0,
              "format cache: 搜索匹配写入背景格式");
        const QColor newSearchColor(1, 2, 3);
        cv.setSearchHighlightColor(newSearchColor);
        formats = cv.debugVisibleFormats();
        check(findFormatRange(formats, 0, 6, 4, "background", newSearchColor) >= 0,
              "format cache: 搜索高亮色更新重算");
        cv.clearSearch();
        check(countFormatKind(cv.debugVisibleFormats(), "search") == 0,
              "format cache: 清除搜索后无搜索格式残留");

        cv.setText(QStringLiteral("(x) y"));
        cv.setCursorPosition(0);
        formats = cv.debugVisibleFormats();
        check(countFormatKind(formats, "bracket") == 2 &&
                  findFormatRange(formats, 0, 0, 1, "kind", QStringLiteral("bracket")) >= 0 &&
                  findFormatRange(formats, 0, 2, 1, "kind", QStringLiteral("bracket")) >= 0,
              "format cache: 括号配对写入格式");
        cv.setCursorPosition(4);
        check(countFormatKind(cv.debugVisibleFormats(), "bracket") == 0,
              "format cache: 光标离开括号后配对格式清除");
        cv.setCursorPosition(0);
        formats = cv.debugVisibleFormats();
        QColor lightBracket;
        for (const QVariant &value : formats) {
            const QVariantMap map = value.toMap();
            if (map.value(QStringLiteral("kind")).toString() == QStringLiteral("bracket")) {
                lightBracket = map.value(QStringLiteral("background")).value<QColor>();
                break;
            }
        }
        cv.setTheme(QStringLiteral("dark"));
        formats = cv.debugVisibleFormats();
        QColor darkBracket;
        for (const QVariant &value : formats) {
            const QVariantMap map = value.toMap();
            if (map.value(QStringLiteral("kind")).toString() == QStringLiteral("bracket")) {
                darkBracket = map.value(QStringLiteral("background")).value<QColor>();
                break;
            }
        }
        check(lightBracket.isValid() && darkBracket.isValid() && lightBracket != darkBracket,
              "format cache: 主题切换重算括号格式颜色");

        EditorView sv;
        configurePlainView(sv);
        sv.setSyntaxHighlightingEnabled(true);
        sv.setText(QStringLiteral("int x = 1;\nint y = 2;"));
        check(!sv.debugVisibleFormats().isEmpty(), "format cache: 语法高亮生成格式");
        const quint64 syntaxBase = cacheStat(sv, "format_computations");
        (void)sv.debugVisibleFormats();
        check(cacheStat(sv, "format_computations") == syntaxBase, "format cache: 语法格式稳定复用");
        sv.insertAt(0, QStringLiteral(" "));
        check(sv.debugVisibleFormats().isEmpty(), "format cache: 语法落后暂停语法格式");
        sv.flushSyntax();
        check(!sv.debugVisibleFormats().isEmpty(), "format cache: flushSyntax 恢复语法格式");
        sv.setSyntaxHighlightingEnabled(false);
        check(sv.debugVisibleFormats().isEmpty(), "format cache: 关闭语法清空格式");
        sv.setSyntaxHighlightingEnabled(true);
        check(!sv.debugVisibleFormats().isEmpty(), "format cache: 重开语法恢复格式");
    }

    // ---- inlay / widget 定向失效与折行测量 ----
    {
        EditorView iv;
        configurePlainView(iv);
        iv.setText(QStringLiteral("aaaa\nbbbb\ncccc\ndddd"));
        (void)iv.debugVisibleFormats();
        const quint64 layoutBase = cacheStat(iv, "layout_creations");
        const quint64 formatBase = cacheStat(iv, "format_computations");
        InlayDecoration inlay;
        inlay.pos = iv.offsetForPosition(1, 2);
        inlay.text = QStringLiteral("XY");
        inlay.color = QColor(10, 20, 30);
        iv.setInlayDecorations(QStringLiteral("i"), {inlay});
        QVariantList formats = iv.debugVisibleFormats();
        check(cacheStat(iv, "layout_creations") - layoutBase == 1, "inlay: 只失效受影响行布局缓存");
        check(cacheStat(iv, "format_computations") - formatBase == 1,
              "inlay: 只重算受影响行格式缓存");
        check(findFormatRange(formats, 1, 2, 2, "foreground", inlay.color) >= 0,
              "inlay: 注入文本格式落在受影响行布局列");
        const quint64 clearLayoutBase = cacheStat(iv, "layout_creations");
        const quint64 clearFormatBase = cacheStat(iv, "format_computations");
        iv.clearDecorations(QStringLiteral("i"));
        formats = iv.debugVisibleFormats();
        check(cacheStat(iv, "layout_creations") - clearLayoutBase == 1 &&
                  cacheStat(iv, "format_computations") - clearFormatBase == 1,
              "inlay: 清除只失效受影响行");
        check(findFormatRange(formats, 1, 2, 2, "foreground", inlay.color) < 0,
              "inlay: 清除后格式移除");

        WidgetDecoration widget;
        widget.pos = iv.offsetForPosition(2, 0);
        widget.text = QStringLiteral("W");
        widget.block = true;
        iv.setWidgetDecorations(QStringLiteral("w"), {widget});
        check(countDecorationKind(iv, "widget-block") >= 1, "widget: block widget 进入装饰几何");
        iv.clearDecorations(QStringLiteral("w"));
        check(countDecorationKind(iv, "widget-block") == 0, "widget: 清除后装饰几何移除");

        EditorView narrow;
        configurePlainView(narrow, 120.0, 200.0);
        narrow.setText(QStringLiteral("aa\nbb\ncc"));
        const int displayBefore = narrow.displayLineCount();
        InlayDecoration longInlay;
        longInlay.pos = narrow.offsetForPosition(1, 0);
        longInlay.text = QString(80, QLatin1Char('x'));
        narrow.setInlayDecorations(QStringLiteral("i"), {longInlay});
        check(narrow.displayLineCount() > displayBefore, "inlay: 长注入文本参与折行测量");
        narrow.clearDecorations(QStringLiteral("i"));
        check(narrow.displayLineCount() == displayBefore, "inlay: 清除后局部重测恢复折行数");
    }

    // ---- 增量布局失效：单行/换行/删行/多段/undo-redo/mark 正确性 ----
    {
        EditorView lv;
        configurePlainView(lv, 800.0, 400.0);
        lv.setText(
            QStringLiteral("line0\nline1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9"));
        (void)lv.debugVisibleFormats();
        quint64 layoutBase = cacheStat(lv, "layout_creations");
        quint64 formatBase = cacheStat(lv, "format_computations");
        const int editPos = lv.offsetForPosition(2, 2);
        lv.insertAt(editPos, QStringLiteral("X"));
        check(lv.lineTextAt(lv.offsetForPosition(2, 0)) == QStringLiteral("liXne2"),
              "incremental: 单行插入文本正确");
        (void)lv.debugVisibleFormats();
        check(cacheStat(lv, "layout_creations") - layoutBase == 1,
              "incremental: 单行插入只重建受影响行布局");
        check(cacheStat(lv, "format_computations") - formatBase == 1,
              "incremental: 单行插入只重算受影响行格式");

        layoutBase = cacheStat(lv, "layout_creations");
        formatBase = cacheStat(lv, "format_computations");
        const int splitPos = lv.offsetForPosition(2, 2);
        lv.insertAt(splitPos, QStringLiteral("\n"));
        check(lv.lineCount() == 11 &&
                  lv.lineTextAt(lv.offsetForPosition(2, 0)) == QStringLiteral("li") &&
                  lv.lineTextAt(lv.offsetForPosition(3, 0)) == QStringLiteral("Xne2"),
              "incremental: 换行拆分行文本正确");
        (void)lv.debugVisibleFormats();
        check(cacheStat(lv, "layout_creations") - layoutBase == 2,
              "incremental: 换行只重建拆分出的两行布局");
        check(cacheStat(lv, "format_computations") - formatBase == 2,
              "incremental: 换行只重算拆分出的两行格式");

        lv.undo();
        check(lv.lineCount() == 10 &&
                  lv.lineTextAt(lv.offsetForPosition(2, 0)) == QStringLiteral("liXne2"),
              "incremental: undo 恢复拆分前文本");
        (void)lv.debugVisibleFormats();
        lv.redo();
        check(lv.lineCount() == 11 &&
                  lv.lineTextAt(lv.offsetForPosition(3, 0)) == QStringLiteral("Xne2"),
              "incremental: redo 重放拆分");
        (void)lv.debugVisibleFormats();

        layoutBase = cacheStat(lv, "layout_creations");
        formatBase = cacheStat(lv, "format_computations");
        const int joinFrom = lv.offsetForPosition(3, 0) - 1;
        const quickmirror::ChangeSet deleteNewline = quickmirror::ChangeSet::of(
            quickmirror::ChangeSpec(quickmirror::SingleChangeSpec{
                joinFrom, joinFrom + 1, quickmirror::Text::fromString(QString())}),
            lv.documentLength());
        check(lv.applyChanges(deleteNewline, quickmirror::EditorSelection::single(joinFrom), true,
                              false),
              "incremental: 删除换行事务可应用");
        check(lv.lineCount() == 10 &&
                  lv.lineTextAt(lv.offsetForPosition(2, 0)) == QStringLiteral("liXne2"),
              "incremental: 删除换行合并行文本正确");
        (void)lv.debugVisibleFormats();
        check(cacheStat(lv, "layout_creations") - layoutBase == 1,
              "incremental: 删除换行只重建合并行布局");
        check(cacheStat(lv, "format_computations") - formatBase == 1,
              "incremental: 删除换行只重算合并行格式");

        layoutBase = cacheStat(lv, "layout_creations");
        formatBase = cacheStat(lv, "format_computations");
        const int len = lv.documentLength();
        const int p1 = lv.offsetForPosition(1, 0);
        const int p2 = lv.offsetForPosition(7, 0);
        std::vector<quickmirror::ChangeSpec> specs;
        specs.emplace_back(quickmirror::SingleChangeSpec{
            p1, p1, quickmirror::Text::fromString(QStringLiteral("A"))});
        specs.emplace_back(quickmirror::SingleChangeSpec{
            p2, p2, quickmirror::Text::fromString(QStringLiteral("B"))});
        const quickmirror::ChangeSet multiChanges =
            quickmirror::ChangeSet::of(quickmirror::ChangeSpec(std::move(specs)), len);
        check(lv.applyChanges(multiChanges, quickmirror::EditorSelection::single(0), true, false),
              "incremental: 多段事务可应用");
        check(lv.lineTextAt(lv.offsetForPosition(1, 0)) == QStringLiteral("Aline1") &&
                  lv.lineTextAt(lv.offsetForPosition(7, 0)) == QStringLiteral("Bline7"),
              "incremental: 多段事务行文本正确");
        (void)lv.debugVisibleFormats();
        check(cacheStat(lv, "layout_creations") - layoutBase == 2,
              "incremental: 多段事务只重建两处受影响行布局");
        check(cacheStat(lv, "format_computations") - formatBase == 2,
              "incremental: 多段事务只重算两处受影响行格式");

        const QColor red(200, 0, 0);
        const int markLine = 5;
        lv.setMarkDecorations(
            QStringLiteral("m"),
            {makeMark(lv.offsetForPosition(markLine, 0), lv.offsetForPosition(markLine, 2), red,
                      quickmirror::view::MarkStyle::Foreground)});
        QVariantList markFormats = lv.debugVisibleFormats();
        check(findFormatRange(markFormats, markLine, 0, 2, "foreground", red) >= 0,
              "incremental: 编辑后 mark 格式进入缓存");
        const int markEditPos = lv.offsetForPosition(markLine, 1);
        lv.insertAt(markEditPos, QStringLiteral("Z"));
        check(lv.lineTextAt(lv.offsetForPosition(markLine, 0)) == QStringLiteral("lZine5"),
              "incremental: mark 行编辑文本正确");
        markFormats = lv.debugVisibleFormats();
        check(findFormatRange(markFormats, markLine, 0, 2, "foreground", red) >= 0,
              "incremental: 文档编辑后 mark 格式缓存刷新");
        lv.undo();
        check(lv.lineTextAt(lv.offsetForPosition(markLine, 0)) == QStringLiteral("line5"),
              "incremental: undo 恢复 mark 行文本");
        markFormats = lv.debugVisibleFormats();
        check(findFormatRange(markFormats, markLine, 0, 2, "foreground", red) >= 0,
              "incremental: undo 后 mark 格式正确");
    }

    // ---- 折叠：不失效行缓存且可见行正确收敛 ----
    {
        EditorView fv;
        configurePlainView(fv, 400.0, 200.0);
        fv.setGutterVisible(true);
        fv.setSyntaxHighlightingEnabled(true);
        fv.setText(QStringLiteral("void f() {\n    int a = 1;\n    int b = 2;\n}\nint z = 3;\n"));
        fv.flushSyntax();
        check(fv.isFoldable(0), "fold: 语法可折叠锚点");
        const int docLineCount = fv.lineCount();
        const int fullDisplay = fv.displayLineCount();
        fv.foldAll();
        const int folded = fv.displayLineCount();
        check(folded < fullDisplay && folded >= 1, "fold: foldAll 收起可见行");
        check(!fv.debugVisibleFormats().isEmpty(), "fold: 折叠后可见行格式可读");
        fv.unfoldAll();
        check(fv.displayLineCount() == fullDisplay, "fold: unfoldAll 恢复可见行");
        fv.foldAll();
        const int foldedAgain = fv.displayLineCount();
        fv.goToLine(2);
        check(fv.displayLineCount() > foldedAgain, "fold: goToLine 自动展开包含行");
        check(fv.lineCount() == docLineCount, "fold: 折叠不改变文档行数");
        fv.foldAll();
        const int foldedBeforeEdit = fv.displayLineCount();
        fv.insertAt(fv.offsetForPosition(2, 4), QStringLiteral("Z"));
        check(fv.displayLineCount() > foldedBeforeEdit && !fv.isFolded(0),
              "fold: 编辑隐藏行自动展开包含折叠");
        fv.flushSyntax();
        check(!fv.debugVisibleFormats().isEmpty(), "fold: 自动展开后格式仍可读");
    }

    // ---- 多光标：编辑/装饰几何/undo 正确 ----
    {
        EditorView mc;
        configurePlainView(mc);
        mc.setText(QStringLiteral("aaa\nbbb\nccc\nddd"));
        mc.addCursorAt(mc.offsetForPosition(1, 0));
        mc.addCursorAt(mc.offsetForPosition(3, 0));
        check(mc.cursorCount() == 3, "multi-cursor: 添加额外光标");
        check(countDecorationKind(mc, "cursor") == 2, "multi-cursor: 额外光标进入装饰几何");
        sendKey(mc, Qt::Key_X, Qt::NoModifier, QStringLiteral("x"));
        check(mc.text() == QStringLiteral("xaaa\nxbbb\nccc\nxddd"), "multi-cursor: 多处同时插入");
        mc.undo();
        check(mc.text() == QStringLiteral("aaa\nbbb\nccc\nddd"), "multi-cursor: undo 撤销全部插入");
        check(countDecorationKind(mc, "cursor") == 2, "multi-cursor: undo 后额外光标仍存在");
    }

    // ==================== 编辑键道：词跳/行首尾/文档首尾（⇧ 扩选）+ macOS emacs ⌃A/⌃E ====================
    // issues-1222 #2 §3.5。合成按键按 Qt 实际报告的修饰位构造（见 kWordJumpMod 注）。
    {
        EditorView kv;
        configurePlainView(kv);
        kv.setFocus(true);
        const auto cursorIs = [&kv](int pos) { return kv.cursorPosition() == pos; };
        const auto selectionIs = [&kv](int from, int to) {
            return kv.selectionStart() == from && kv.selectionEnd() == to;
        };
        const QString wordDoc = QStringLiteral("foo bar  baz\n qux");
        const int wordDocEnd = static_cast<int>(wordDoc.size());
        kv.setText(wordDoc);

        // (1) 词跳（CM6 moveByGroup/byGroup 口径）：三分类——空白（含换行）/ 词（isWordChar：
        // 字母/数字/_/$）/ 其他；至少移一个字素簇，类别变即停；越过前导空白后改采下一类别。
        // ←：从文档末落前一词起始；行首再 ← 越过换行与前导空白后改采 baz 词组一并越过
        //（换行属 Space，无「停上一行行尾」停点）；文档首夹取。
        kv.setCursorPosition(wordDocEnd);
        sendKey(kv, Qt::Key_Left, kWordJumpMod, QString());
        check(cursorIs(14), "group-left: 落到前一词起始（qux）");
        sendKey(kv, Qt::Key_Left, kWordJumpMod, QString());
        check(cursorIs(9), "group-left: 行首越过换行与前导空白后改采 baz 词组一并越过");
        sendKey(kv, Qt::Key_Left, kWordJumpMod, QString());
        check(cursorIs(4), "group-left: 越过空白落 bar 词首");
        sendKey(kv, Qt::Key_Left, kWordJumpMod, QString());
        check(cursorIs(0), "group-left: 落 foo 词首（文档首）");
        sendKey(kv, Qt::Key_Left, kWordJumpMod, QString());
        check(cursorIs(0), "group-left: 文档首夹取");

        // →：落当前词尾；词中 → 停在行尾（换行是 Space，与词不同组）；行尾再 → 越过
        // 换行与前导空白、改采 qux 词组落文档末；文档末夹取。
        kv.setCursorPosition(0);
        sendKey(kv, Qt::Key_Right, kWordJumpMod, QString());
        check(cursorIs(3), "group-right: 落到当前词尾（foo）");
        sendKey(kv, Qt::Key_Right, kWordJumpMod, QString());
        check(cursorIs(7), "group-right: 越过空白落下一词尾（bar）");
        sendKey(kv, Qt::Key_Right, kWordJumpMod, QString());
        check(cursorIs(12), "group-right: 词中停在行尾（换行属 Space 组）");
        sendKey(kv, Qt::Key_Right, kWordJumpMod, QString());
        check(cursorIs(wordDocEnd), "group-right: 行尾再 → 越过换行与前导空白落文档末");
        sendKey(kv, Qt::Key_Right, kWordJumpMod, QString());
        check(cursorIs(wordDocEnd), "group-right: 文档末夹取");
        check(kv.text() == wordDoc, "word-jump: 导航不改文本");

        // 标点独立成组（Other）：词与紧邻标点不同组，各自成停点；连续标点作一组。
        kv.setText(QStringLiteral("foo.bar"));
        kv.setCursorPosition(7);
        sendKey(kv, Qt::Key_Left, kWordJumpMod, QString());
        check(cursorIs(4), "group-left: 标点前词首（bar）");
        sendKey(kv, Qt::Key_Left, kWordJumpMod, QString());
        check(cursorIs(3), "group-left: 标点独立成组（. 自成 Other 组）");
        sendKey(kv, Qt::Key_Left, kWordJumpMod, QString());
        check(cursorIs(0), "group-left: 标点后落 foo 词首");
        kv.setCursorPosition(0);
        sendKey(kv, Qt::Key_Right, kWordJumpMod, QString());
        sendKey(kv, Qt::Key_Right, kWordJumpMod, QString());
        check(cursorIs(4), "group-right: 词尾 → 越过标点组停其后");
        sendKey(kv, Qt::Key_Right, kWordJumpMod, QString());
        check(cursorIs(7), "group-right: 再越过 bar 落词尾");
        kv.setText(QStringLiteral("a==b"));
        kv.setCursorPosition(3);
        sendKey(kv, Qt::Key_Left, kWordJumpMod, QString());
        check(cursorIs(1), "group-left: 连续标点作一个 Other 组");
        sendKey(kv, Qt::Key_Left, kWordJumpMod, QString());
        check(cursorIs(0), "group-left: 越过 a 落文档首");

        // 越过前导空白后改采下一类别：空白与其后的词/标点一并越过。
        kv.setText(QStringLiteral("foo bar"));
        kv.setCursorPosition(4);
        sendKey(kv, Qt::Key_Left, kWordJumpMod, QString());
        check(cursorIs(0), "group-left: 越空白后改采 Word 组 foo 一并越过");
        kv.setCursorPosition(3);
        sendKey(kv, Qt::Key_Right, kWordJumpMod, QString());
        check(cursorIs(7), "group-right: 越空白后改采 Word 组 bar 一并越过");
        // foo == bar：f0 o1 o2 ' '3 = 4 = 5 ' '6 b7 a8 r9（长 10）
        kv.setText(QStringLiteral("foo == bar"));
        kv.setCursorPosition(10);
        sendKey(kv, Qt::Key_Left, kWordJumpMod, QString());
        check(cursorIs(7), "group-left: 混合：落 bar 词首");
        sendKey(kv, Qt::Key_Left, kWordJumpMod, QString());
        check(cursorIs(4), "group-left: 混合：越空白后改采 == 标点组一并越过");
        sendKey(kv, Qt::Key_Left, kWordJumpMod, QString());
        check(cursorIs(0), "group-left: 混合：越空白落 foo 词首");
        kv.setCursorPosition(0);
        sendKey(kv, Qt::Key_Right, kWordJumpMod, QString());
        sendKey(kv, Qt::Key_Right, kWordJumpMod, QString());
        check(cursorIs(6), "group-right: 混合：越空白与 == 标点组停其后");
        sendKey(kv, Qt::Key_Right, kWordJumpMod, QString());
        check(cursorIs(10), "group-right: 混合：越空白落 bar 词尾");

        // 跨行：换行归 Space。行首 ← 越过换行与上一行词组落其起始；行尾 → 越过换行与
        // 下一行前导空白、再越过首组落其末尾；空行/文档末尾换行同样当作 Space 越过。
        const QString twoLines = QStringLiteral("foo bar\n  baz");  // 行 1 = 0..7，\n 在 7
        kv.setText(twoLines);
        kv.setCursorPosition(8);
        sendKey(kv, Qt::Key_Left, kWordJumpMod, QString());
        check(cursorIs(4), "group-left: 行首越过换行与 rab 落 bar 起始");
        kv.setCursorPosition(10);
        sendKey(kv, Qt::Key_Left, kWordJumpMod, QString());
        check(cursorIs(4), "group-left: 行首前导空白与换行同属 Space 一并越过");
        kv.setCursorPosition(5);
        sendKey(kv, Qt::Key_Right, kWordJumpMod, QString());
        check(cursorIs(7), "group-right: 词中停在行尾");
        kv.setCursorPosition(7);
        sendKey(kv, Qt::Key_Right, kWordJumpMod, QString());
        check(cursorIs(13), "group-right: 行尾越过换行与两格空白、越过 baz 落文档末");
        kv.setText(QStringLiteral("ab\n"));
        kv.setCursorPosition(2);
        sendKey(kv, Qt::Key_Right, kWordJumpMod, QString());
        check(cursorIs(3), "group-right: 文档末尾换行可越过落末尾空行");
        sendKey(kv, Qt::Key_Right, kWordJumpMod, QString());
        check(cursorIs(3), "group-right: 末尾空行再 → 夹取");
        sendKey(kv, Qt::Key_Left, kWordJumpMod, QString());
        check(cursorIs(0), "group-left: 末尾空行 ← 越过换行与 ab 落文档首");
        kv.setText(QStringLiteral("a\n\nb"));
        kv.setCursorPosition(1);
        sendKey(kv, Qt::Key_Right, kWordJumpMod, QString());
        check(cursorIs(4), "group-right: 连续两个换行（含空行）一并越过落文档末");
        kv.setCursorPosition(3);
        sendKey(kv, Qt::Key_Left, kWordJumpMod, QString());
        check(cursorIs(0), "group-left: 空行后 ← 越过两个换行与 a 落文档首");

        // 字素安全：组合附标 / 代理对不拆开（按簇判类）；CJK 表意文字连续作一词。
        // a + U+0301, b, c, ' ', x
        const QString decomposed = QString::fromUtf8(
            "a\xCC\x81"
            "bc x");
        kv.setText(decomposed);
        kv.setCursorPosition(0);
        sendKey(kv, Qt::Key_Right, kWordJumpMod, QString());
        check(cursorIs(4), "group-right: 组合附标字素簇不拆开（a+U+0301 与词整体越过）");
        // x, ' ', U+20000（表意文字，UTF-16 代理对）
        const QString astral = QString::fromUtf8("x \xF0\xA0\x80\x80");
        kv.setText(astral);
        kv.setCursorPosition(static_cast<int>(astral.size()));
        sendKey(kv, Qt::Key_Left, kWordJumpMod, QString());
        check(cursorIs(2), "group-left: 代理对字素按码点判类（U+20000 整体作一词，落其词首）");
        const QString cjk = QStringLiteral("这是一段 文本");
        kv.setText(cjk);
        kv.setCursorPosition(static_cast<int>(cjk.size()));
        sendKey(kv, Qt::Key_Left, kWordJumpMod, QString());
        check(cursorIs(5), "group-left: CJK 连续表意文字作一词");

        // (2) ⇧ + 词跳扩选（anchor 不动，head 落词界）；有选区时无 ⇧ 词跳从 head
        // 起算并丢弃 anchor（同 Left/Right 口径）。
        kv.setText(wordDoc);
        kv.setCursorPosition(0);
        sendKey(kv, Qt::Key_Right, kWordJumpMod | Qt::ShiftModifier, QString());
        check(selectionIs(0, 3) && cursorIs(3), "shift+word-right: 扩选到词尾");
        kv.setCursorPosition(4);
        sendKey(kv, Qt::Key_Left, kWordJumpMod | Qt::ShiftModifier, QString());
        check(selectionIs(0, 4) && cursorIs(0), "shift+word-left: 反向扩选到词首");
        sendKey(kv, Qt::Key_Right, kWordJumpMod, QString());
        check(selectionIs(3, 3) && cursorIs(3), "word-right（有选区）: 从 head 起算并丢弃 anchor");

        // 文档首尾（Ctrl+Home/End：mac 上即 ⌘↖/⌘↘，走 StandardKey）与 ⇧ 扩选。
        const QString lineDoc = QStringLiteral("foo bar\nbaz");
        const int lineDocEnd = static_cast<int>(lineDoc.size());
        kv.setText(lineDoc);
        kv.setCursorPosition(9);
        sendKey(kv, Qt::Key_Home, Qt::ControlModifier, QString());
        check(cursorIs(0), "ctrl-home: 文档首");
        sendKey(kv, Qt::Key_End, Qt::ControlModifier | Qt::ShiftModifier, QString());
        check(selectionIs(0, lineDocEnd) && cursorIs(lineDocEnd), "shift+ctrl-end: 扩选到文档末");
        kv.setCursorPosition(5);
        sendKey(kv, Qt::Key_End, Qt::NoModifier, QString());
        check(cursorIs(7), "end: 行尾");
        sendKey(kv, Qt::Key_Home, Qt::ShiftModifier, QString());
        check(selectionIs(0, 7) && cursorIs(0), "shift+home: 扩选到行首");

        // 多光标：无 ⇧ 时逐光标收拢（丢弃各 range 的 anchor）并各自跳词；⇧ 扩选逐 range
        // 保留各自 anchor（见下）。
        kv.setText(QStringLiteral("aaa bbb\nccc ddd"));
        kv.setCursorPosition(7);
        kv.addCursorAt(15);
        check(kv.cursorCount() == 2, "multi-cursor: 两光标就位（⇧ 词跳前置）");
        // 无 ⇧ 时各光标以 head 起算并丢弃 anchor（同 Left/Right 口径）；⇧ 扩选 CM6 extendSel
        // 逐 range：各 range 保留各自 anchor、head 落词界（issues-1223 #3）。
        kv.setText(QStringLiteral("aaa bbb\nccc ddd"));
        kv.setCursorPosition(7);
        kv.addCursorAt(15);
        check(kv.cursorCount() == 2, "multi-cursor: 两光标就位");
        sendKey(kv, Qt::Key_Left, kWordJumpMod, QString());
        const QVariantList movedCursors = kv.cursorPositions();
        check(kv.cursorCount() == 2 && movedCursors.size() == 2 &&
                  movedCursors.at(0).toInt() == 4 && movedCursors.at(1).toInt() == 12,
              "multi-cursor: 词跳逐光标移动");
        // ⇧ 词跳逐 range 扩选（extendSel）：各 range 以词跳后的 head 为 anchor、反向再跳一词
        // （已在词首，越过空白与前一词）：4→0、12→8，得 [0,4) 与 [8,12)，两个 range 不重叠均保留。
        sendKey(kv, Qt::Key_Left, kWordJumpMod | Qt::ShiftModifier, QString());
        const QVariantList extendedCursors = kv.cursorPositions();
        check(kv.cursorCount() == 2 && extendedCursors.size() == 2 &&
                  extendedCursors.at(0).toInt() == 0 && extendedCursors.at(1).toInt() == 8 &&
                  selectionIs(0, 4) && cursorIs(0),
              "multi-cursor: ⇧ 词跳逐 range 扩选（各 range 保留 anchor）");
        // 以输入验证各 range 的 anchor：多光标插入替换各自 range（[0,4) 与 [8,12)）。
        sendKey(kv, Qt::Key_X, Qt::NoModifier, QStringLiteral("x"));
        check(kv.text() == QStringLiteral("xbbb\nxddd"),
              "multi-cursor: ⇧ 词跳扩选后各 range 的 anchor 正确（替换验证）");
        kv.undo();
        check(kv.text() == QStringLiteral("aaa bbb\nccc ddd"), "multi-cursor: undo 恢复");
        // 文档首尾（CM6 cursorDocStart/End：setSel 单 range）：多光标无 ⇧ 收成单光标；
        // ⇧ 变体（selectDocStart/End：{anchor: main.anchor, head}）以主光标 anchor 单 range
        // 扩选并收拢其余。
        kv.setText(lineDoc);
        kv.setCursorPosition(9);
        kv.addCursorAt(4);
        sendKey(kv, Qt::Key_Home, Qt::ControlModifier, QString());
        check(kv.cursorCount() == 1 && cursorIs(0), "multi-cursor: 文档首收成单 range");
        kv.setCursorPosition(3);
        kv.addCursorAt(9);
        sendKey(kv, Qt::Key_End, Qt::ControlModifier, QString());
        check(kv.cursorCount() == 1 && cursorIs(lineDocEnd), "multi-cursor: 文档末收成单 range");
        kv.setCursorPosition(3);
        kv.addCursorAt(9);
        sendKey(kv, Qt::Key_Home, Qt::ControlModifier | Qt::ShiftModifier, QString());
        check(kv.cursorCount() == 1 && selectionIs(0, 3) && cursorIs(0),
              "multi-cursor: ⇧ 文档首以 main.anchor 单 range 扩选");
        kv.setCursorPosition(3);
        kv.addCursorAt(9);
        sendKey(kv, Qt::Key_End, Qt::ControlModifier | Qt::ShiftModifier, QString());
        check(kv.cursorCount() == 1 && selectionIs(3, lineDocEnd) && cursorIs(lineDocEnd),
              "multi-cursor: ⇧ 文档末以 main.anchor 单 range 扩选");

        // (6) 既有 ⇧→ 字素扩选（回归锁）
        kv.setText(QStringLiteral("abc"));
        kv.setCursorPosition(0);
        sendKey(kv, Qt::Key_Right, Qt::ShiftModifier, QString());
        check(selectionIs(0, 1) && cursorIs(1), "shift-right: 单字素扩选（回归锁）");
        // (7) Ctrl+A 仍全选（mac 上即物理 ⌘A，证明 ⌃A 未抢走全选）
        sendKey(kv, Qt::Key_A, Qt::ControlModifier, QString());
        check(selectionIs(0, 3), "ctrl-a: 仍全选（回归锁）");

        // readOnly 下导航仍允许（同 Home/End 既有口径）
        kv.setReadOnly(true);
        kv.setText(QStringLiteral("aaa bbb\nccc ddd"));
        kv.setCursorPosition(15);
        sendKey(kv, Qt::Key_Left, kWordJumpMod, QString());
        check(cursorIs(12), "readOnly: 词跳仍可用");
        sendKey(kv, Qt::Key_Home, Qt::ControlModifier, QString());
        check(cursorIs(0), "readOnly: 文档首仍可用");
        kv.setReadOnly(false);

#if defined(Q_OS_MACOS)
        // (3) ⌘←/→ 行首尾 + ⇧ 扩选（macOS 惯例；Qt 把 MoveToPreviousWord 绑到
        // ⌘←，须由显式分支抢先）。
        kv.setText(lineDoc);
        kv.setCursorPosition(5);
        sendKey(kv, Qt::Key_Left, kPhysicalCmdMod, QString());
        check(cursorIs(0), "cmd-left: 行首");
        sendKey(kv, Qt::Key_Right, kPhysicalCmdMod | Qt::ShiftModifier, QString());
        check(selectionIs(0, 7) && cursorIs(7), "shift+cmd-right: 扩选到行尾");
        kv.setCursorPosition(9);
        sendKey(kv, Qt::Key_Right, kPhysicalCmdMod, QString());
        check(cursorIs(lineDocEnd), "cmd-right: 末行行尾");
        // (4) ⌘↑/↓ 文档首尾 + ⇧ 扩选
        kv.setCursorPosition(9);
        sendKey(kv, Qt::Key_Up, kPhysicalCmdMod, QString());
        check(cursorIs(0), "cmd-up: 文档首");
        sendKey(kv, Qt::Key_Down, kPhysicalCmdMod | Qt::ShiftModifier, QString());
        check(selectionIs(0, lineDocEnd) && cursorIs(lineDocEnd), "shift+cmd-down: 扩选到文档末");
        // 多光标：⌘↑/⌘↓ 无 ⇧ 收成单 range（cursorDocStart/End）；⇧ 以 main.anchor 扩选。
        kv.setCursorPosition(3);
        kv.addCursorAt(9);
        sendKey(kv, Qt::Key_Up, kPhysicalCmdMod, QString());
        check(kv.cursorCount() == 1 && cursorIs(0), "multi-cursor: cmd-up 文档首收成单 range");
        kv.setCursorPosition(3);
        kv.addCursorAt(9);
        sendKey(kv, Qt::Key_Down, kPhysicalCmdMod | Qt::ShiftModifier, QString());
        check(kv.cursorCount() == 1 && selectionIs(3, lineDocEnd) && cursorIs(lineDocEnd),
              "multi-cursor: ⇧ cmd-down 以 main.anchor 单 range 扩选");
        // (5) ⌃A/⌃E emacs 行首尾 + ⇧ 扩选（物理 ⌃ 报 MetaModifier）
        kv.setCursorPosition(9);
        sendKey(kv, Qt::Key_A, kPhysicalCtrlMod, QString());
        check(cursorIs(8), "ctrl-a(mac): 行首");
        sendKey(kv, Qt::Key_E, kPhysicalCtrlMod | Qt::ShiftModifier, QString());
        check(selectionIs(8, lineDocEnd) && cursorIs(lineDocEnd), "shift+ctrl-e(mac): 扩选到行尾");
        kv.setCursorPosition(5);
        sendKey(kv, Qt::Key_E, kPhysicalCtrlMod, QString());
        check(cursorIs(7), "ctrl-e(mac): 行尾");
        sendKey(kv, Qt::Key_A, kPhysicalCtrlMod, QString());
        check(cursorIs(0), "ctrl-a(mac): 首行行首");
        check(kv.text() == lineDoc, "mac 键道: 导航不改文本");
#endif
    }

    // ==================== 行首尾：CM6 moveByLineBoundary 完整语义 + 多光标 ⇧ 逐 range 扩选 ====================
    // issues-1223 #3。Home/End（mac 另有 ⌘←/→）的行为出处 cursorLineBoundaryBackward/Forward →
    // moveByLineBoundary：软折行先停视觉行边界，再落逻辑行首/尾；backward 带 smart-home。
    // ⌃A/⌃E（mac）出处 cursorLineStart/End（includeWrap=false）：逻辑行首尾，无视觉行停点、无
    // smart-home。⇧ 扩选出处 extendSel：每个 range 保留 anchor、各自移动 head。
    // 视觉行断言不硬编码折行列（与字体度量无关）：期望的视觉行起点由同源布局经公开的
    // positionFromPoint / lineRect 读出。
    {
        EditorView wv;
        configurePlainView(wv, 160.0, 200.0);
        wv.setFocus(true);
        const auto cursorIs = [&wv](int pos) { return wv.cursorPosition() == pos; };
        const auto selectionIsWv = [&wv](int from, int to) {
            return wv.selectionStart() == from && wv.selectionEnd() == to;
        };
        // 第 visualRow 行的起点：行矩形内该行 y 中心、x 取内容最左。
        const auto visualLineStart = [&wv](int visualRow) {
            const QRectF rect = wv.lineRect(0);
            return wv.positionFromPoint(
                QPointF(rect.left() + 0.5, rect.top() + wv.lineHeightPx() * (visualRow + 0.5)));
        };
        const QString wrapped = QStringLiteral(
            "alpha beta gamma delta epsilon zeta eta theta ion kappa lambda mu nu "
            "xi omicron pi");
        const int wrappedEnd = static_cast<int>(wrapped.size());
        wv.setText(wrapped);
        const int visualRows = wv.displayLineCount();
        check(visualRows >= 4 && wv.lineCount() == 1,
              "line-boundary: 单逻辑行软折成 >= 4 视觉行（前置）");
        const int v1Start = visualLineStart(1);
        const int v2Start = visualLineStart(2);
        check(v1Start > 0 && v2Start > v1Start && v2Start < wrappedEnd,
              "line-boundary: 视觉行起点严格递增且在行内（前置）");

        // (1) 视觉行停点：中部视觉行（v1）内按 Home 先停 v1 行首；再 Home 落逻辑行首。
        wv.setCursorPosition(v1Start + 1);
        sendKey(wv, Qt::Key_Home, Qt::NoModifier, QString());
        check(cursorIs(v1Start), "home: 软折行先停当前视觉行首");
        sendKey(wv, Qt::Key_Home, Qt::NoModifier, QString());
        check(cursorIs(0), "home: 视觉行首（交界）再按落前一视觉行首（此处即逻辑行首）");
        // End 对称：v1 内按 End 停 v1 行尾（= v2 行首，光标画在 v2 行首）；再 End 落 v2 行尾
        //（= v3 行首）；末视觉行起点再 End 落逻辑行尾。
        const int v3Start = visualLineStart(3);
        wv.setCursorPosition(v1Start + 1);
        sendKey(wv, Qt::Key_End, Qt::NoModifier, QString());
        check(cursorIs(v2Start), "end: 软折行先停当前视觉行尾");
        sendKey(wv, Qt::Key_End, Qt::NoModifier, QString());
        check(cursorIs(v3Start), "end: 再按落下一视觉行尾");
        wv.setCursorPosition(visualLineStart(visualRows - 1));
        sendKey(wv, Qt::Key_End, Qt::NoModifier, QString());
        check(cursorIs(wrappedEnd), "end: 末视觉行内按 End 落逻辑行尾");
        sendKey(wv, Qt::Key_End, Qt::NoModifier, QString());
        check(cursorIs(wrappedEnd), "end: 逻辑行尾再按停留");

        // (2) 对称推进（视觉行交界按移动方向归属）：End 从逻辑行首逐视觉行推进到行尾，
        // Home 从逻辑行尾沿同一停点序列镜像退回——各需「视觉行数」次，且 Home 的停点序列
        // （含起点）恰为 End 停点序列（含起点）的逆序。
        std::vector<int> endStops;
        wv.setCursorPosition(0);
        endStops.push_back(0);
        bool endWalkOk = true;
        for (int k = 1; k < visualRows; ++k) {
            sendKey(wv, Qt::Key_End, Qt::NoModifier, QString());
            endWalkOk = endWalkOk && cursorIs(visualLineStart(k));
            endStops.push_back(wv.cursorPosition());
        }
        check(endWalkOk, "end: 从行首逐视觉行推进（每次落下一视觉行首）");
        sendKey(wv, Qt::Key_End, Qt::NoModifier, QString());
        endStops.push_back(wv.cursorPosition());
        check(cursorIs(wrappedEnd), "end: 末视觉行再按落逻辑行尾");
        sendKey(wv, Qt::Key_End, Qt::NoModifier, QString());
        check(cursorIs(wrappedEnd), "end: 逻辑行尾再按停留");
        std::vector<int> homeStops;
        wv.setCursorPosition(wrappedEnd);
        homeStops.push_back(wrappedEnd);
        // 从行尾按满「视觉行数」次：每次落前一视觉行首，最后一次落逻辑行首。
        for (int k = 1; k <= visualRows; ++k) {
            sendKey(wv, Qt::Key_Home, Qt::NoModifier, QString());
            homeStops.push_back(wv.cursorPosition());
        }
        std::vector<int> mirrored = endStops;
        std::reverse(mirrored.begin(), mirrored.end());
        // 两条序列均含起点：End 为「起点 0 + visualRows 次按键」，Home 为其镜像。
        check(homeStops.size() == mirrored.size() && homeStops == mirrored &&
                  static_cast<int>(homeStops.size()) == visualRows + 1 && cursorIs(0),
              "home: 从行尾恰按视觉行数次到列 0，停点序列与 End 镜像");
        sendKey(wv, Qt::Key_Home, Qt::NoModifier, QString());
        check(cursorIs(0), "home: 逻辑行首再按停留");

        // (3) smart-home（moveByLineBoundary backward 第三步）：行首有前导空白时先停首个非空白
        // 字符前，再按到列 0；列 0 再按回首个非空白字符（CM6 同款往返）。
        wv.setText(QStringLiteral("    foo bar"));
        wv.setCursorPosition(12);
        sendKey(wv, Qt::Key_Home, Qt::NoModifier, QString());
        check(cursorIs(4), "smart-home: 先停首个非空白字符前");
        sendKey(wv, Qt::Key_Home, Qt::NoModifier, QString());
        check(cursorIs(0), "smart-home: 再按到列 0");
        sendKey(wv, Qt::Key_Home, Qt::NoModifier, QString());
        check(cursorIs(4), "smart-home: 列 0 再按回首个非空白字符");
        wv.setText(QStringLiteral("foo"));
        wv.setCursorPosition(3);
        sendKey(wv, Qt::Key_Home, Qt::NoModifier, QString());
        check(cursorIs(0), "smart-home: 无前导空白直接到列 0");
        wv.setText(QStringLiteral("  foo  "));
        wv.setCursorPosition(2);
        sendKey(wv, Qt::Key_Home, Qt::NoModifier, QString());
        check(cursorIs(0), "smart-home: 已在首个非空白字符前直接到列 0");
        wv.setText(QStringLiteral("\tfoo"));
        wv.setCursorPosition(4);
        sendKey(wv, Qt::Key_Home, Qt::NoModifier, QString());
        check(cursorIs(1), "smart-home: Tab 缩进先停 Tab 后");
        sendKey(wv, Qt::Key_Home, Qt::NoModifier, QString());
        check(cursorIs(0), "smart-home: Tab 缩进再按到列 0");
        // 全空白行：首个非空白字符不存在，smart-home 位即行尾（moveByLineBoundary 的
        // line.from + 前导空白数；列 0 与行尾之间往返）。空行无停点。
        wv.setText(QStringLiteral("    "));
        wv.setCursorPosition(2);
        sendKey(wv, Qt::Key_Home, Qt::NoModifier, QString());
        check(cursorIs(4), "smart-home: 全空白行中部按 Home 落行尾");
        sendKey(wv, Qt::Key_Home, Qt::NoModifier, QString());
        check(cursorIs(0), "smart-home: 全空白行行尾再按落列 0");
        wv.setText(QStringLiteral("a\n\nb"));
        wv.setCursorPosition(2);
        sendKey(wv, Qt::Key_Home, Qt::NoModifier, QString());
        check(cursorIs(2), "smart-home: 空行按 Home 停留");
        wv.setCursorPosition(2);
        sendKey(wv, Qt::Key_End, Qt::NoModifier, QString());
        check(cursorIs(2), "line-boundary: 空行按 End 停留");
        // 软折行 + 前导空白：视觉行停点先于 smart-home；落逻辑行首后才触发 smart-home。
        wv.setText(QStringLiteral("    alpha beta gamma delta epsilon zeta eta theta"));
        const int indentedRows = wv.displayLineCount();
        check(indentedRows >= 3, "smart-home: 缩进长行软折成 >= 3 视觉行（前置）");
        const int indentedV1 = visualLineStart(1);
        wv.setCursorPosition(indentedV1 + 1);
        sendKey(wv, Qt::Key_Home, Qt::NoModifier, QString());
        check(cursorIs(indentedV1), "smart-home: 折行行先停视觉行首");
        sendKey(wv, Qt::Key_Home, Qt::NoModifier, QString());
        check(cursorIs(4), "smart-home: 视觉行首再按先落首个非空白字符（4）");
        sendKey(wv, Qt::Key_Home, Qt::NoModifier, QString());
        check(cursorIs(0), "smart-home: 最后落列 0");

#if defined(Q_OS_MACOS)
        // (4) ⌘←/→ 与 Home/End 同语义（cursorLineBoundaryLeft/Right → moveByLineBoundary）。
        wv.setText(wrapped);
        wv.setCursorPosition(v1Start + 1);
        sendKey(wv, Qt::Key_Left, kPhysicalCmdMod, QString());
        check(cursorIs(v1Start), "cmd-left: 软折行先停当前视觉行首");
        sendKey(wv, Qt::Key_Left, kPhysicalCmdMod, QString());
        check(cursorIs(0), "cmd-left: 视觉行首（交界）再按落前一视觉行首（此处即逻辑行首）");
        wv.setCursorPosition(v1Start + 1);
        sendKey(wv, Qt::Key_Right, kPhysicalCmdMod, QString());
        check(cursorIs(v2Start), "cmd-right: 软折行先停当前视觉行尾");
        sendKey(wv, Qt::Key_Right, kPhysicalCmdMod, QString());
        check(cursorIs(v3Start), "cmd-right: 再按落下一视觉行尾");
        wv.setCursorPosition(visualLineStart(visualRows - 1));
        sendKey(wv, Qt::Key_Right, kPhysicalCmdMod, QString());
        check(cursorIs(wrappedEnd), "cmd-right: 末视觉行内按落逻辑行尾");
        wv.setText(QStringLiteral("    foo bar"));
        wv.setCursorPosition(12);
        sendKey(wv, Qt::Key_Left, kPhysicalCmdMod, QString());
        check(cursorIs(4), "cmd-left: smart-home 先停首个非空白字符前");
        sendKey(wv, Qt::Key_Left, kPhysicalCmdMod, QString());
        check(cursorIs(0), "cmd-left: 再按到列 0");

        // (5) ⌃A/⌃E（cursorLineStart/End，includeWrap=false）：逻辑行首尾，无 smart-home、
        // 无视觉行停点；⇧ 变体同样直接到逻辑边界。
        wv.setText(QStringLiteral("    foo"));
        wv.setCursorPosition(7);
        sendKey(wv, Qt::Key_A, kPhysicalCtrlMod, QString());
        check(cursorIs(0), "ctrl-a(mac): 逻辑行首，不停首个非空白字符");
        wv.setCursorPosition(1);
        sendKey(wv, Qt::Key_E, kPhysicalCtrlMod, QString());
        check(cursorIs(7), "ctrl-e(mac): 逻辑行尾");
        wv.setText(QStringLiteral("    foo bar"));
        wv.setCursorPosition(11);
        sendKey(wv, Qt::Key_A, kPhysicalCtrlMod | Qt::ShiftModifier, QString());
        check(selectionIsWv(0, 11) && cursorIs(0), "shift+ctrl-a(mac): 扩选到逻辑行首");
        // head 回到 anchor 位置时选区收空（extendSel：anchor 不动、head 落目标）。
        sendKey(wv, Qt::Key_E, kPhysicalCtrlMod | Qt::ShiftModifier, QString());
        check(selectionIsWv(11, 11) && cursorIs(11),
              "shift+ctrl-e(mac): head 回到 anchor 选区收空");
        wv.setCursorPosition(1);
        sendKey(wv, Qt::Key_E, kPhysicalCtrlMod | Qt::ShiftModifier, QString());
        check(selectionIsWv(1, 11) && cursorIs(11), "shift+ctrl-e(mac): 扩选到逻辑行尾");
        wv.setText(wrapped);
        wv.setCursorPosition(v1Start + 1);
        sendKey(wv, Qt::Key_A, kPhysicalCtrlMod, QString());
        check(cursorIs(0), "ctrl-a(mac): 折行行直接到逻辑行首（无视觉行停点）");
        wv.setCursorPosition(v1Start + 1);
        sendKey(wv, Qt::Key_E, kPhysicalCtrlMod, QString());
        check(cursorIs(wrappedEnd), "ctrl-e(mac): 折行行直接到逻辑行尾（无视觉行停点）");
#endif

        // (6) ⇧ + Home/End 扩选（extendSel）：anchor 不动，head 落视觉行边界 / 逻辑边界。
        wv.setText(wrapped);
        wv.setCursorPosition(v1Start + 1);
        sendKey(wv, Qt::Key_Home, Qt::ShiftModifier, QString());
        check(selectionIsWv(v1Start, v1Start + 1) && cursorIs(v1Start),
              "shift+home: 扩选到视觉行首");
        sendKey(wv, Qt::Key_Home, Qt::ShiftModifier, QString());
        check(selectionIsWv(0, v1Start + 1) && cursorIs(0), "shift+home: 再按扩选到逻辑行首");
        // anchor 始终是首次 ⇧ 时的光标位 v1Start+1（extendSel 保留 anchor）；反向 ⇧End 从逻辑行首
        // 出发同样带视觉行停点：head 先到首个视觉行尾（= v1 起点），再到下一视觉行尾。
        sendKey(wv, Qt::Key_End, Qt::ShiftModifier, QString());
        check(selectionIsWv(v1Start, v1Start + 1) && cursorIs(v1Start),
              "shift+end: 反向扩选先停首个视觉行尾（anchor 保留）");
        sendKey(wv, Qt::Key_End, Qt::ShiftModifier, QString());
        check(selectionIsWv(v1Start + 1, v2Start) && cursorIs(v2Start),
              "shift+end: 再按扩到下一视觉行尾（anchor 保留）");

        // (7) 多光标 ⇧ 逐 range 扩选（extendSel）：各 range 保留 anchor、各自移动 head；
        // 用多光标插入替换各 range 以验证 anchor 位置。
        wv.setText(QStringLiteral("aaa bbb ccc"));
        wv.setCursorPosition(1);
        wv.addCursorAt(5);
        wv.addCursorAt(9);
        check(wv.cursorCount() == 3, "multi-cursor: 三光标就位");
        sendKey(wv, Qt::Key_Right, Qt::ShiftModifier, QString());
        QVariantList heads = wv.cursorPositions();
        check(wv.cursorCount() == 3 && heads.size() == 3 && heads.at(0).toInt() == 2 &&
                  heads.at(1).toInt() == 6 && heads.at(2).toInt() == 10 && selectionIsWv(1, 2),
              "multi-cursor: ⇧→ 逐 range 扩选");
        sendKey(wv, Qt::Key_X, Qt::NoModifier, QStringLiteral("x"));
        check(wv.text() == QStringLiteral("axa bxb cxc"),
              "multi-cursor: ⇧→ 后各 range 为 [1,2) [5,6) [9,10)（替换验证）");
        wv.undo();
        check(wv.text() == QStringLiteral("aaa bbb ccc"), "multi-cursor: undo 恢复");
        // ⇧← 对称。
        wv.setCursorPosition(2);
        wv.addCursorAt(6);
        wv.addCursorAt(10);
        sendKey(wv, Qt::Key_Left, Qt::ShiftModifier, QString());
        heads = wv.cursorPositions();
        check(wv.cursorCount() == 3 && heads.size() == 3 && heads.at(0).toInt() == 1 &&
                  heads.at(1).toInt() == 5 && heads.at(2).toInt() == 9 && selectionIsWv(1, 2),
              "multi-cursor: ⇧← 逐 range 扩选");
        sendKey(wv, Qt::Key_X, Qt::NoModifier, QStringLiteral("x"));
        check(wv.text() == QStringLiteral("axa bxb cxc"),
              "multi-cursor: ⇧← 后各 range 为 [1,2) [5,6) [9,10)（替换验证）");
        wv.undo();
        // ⇧↓/⇧↑：各 range 的 head 落各自相邻视觉行、anchor 不变。
        wv.setText(QStringLiteral("aaa\nbbb\nccc"));
        wv.setCursorPosition(1);
        wv.addCursorAt(5);
        sendKey(wv, Qt::Key_Down, Qt::ShiftModifier, QString());
        heads = wv.cursorPositions();
        check(wv.cursorCount() == 2 && heads.size() == 2 && heads.at(0).toInt() == 5 &&
                  heads.at(1).toInt() == 9 && selectionIsWv(1, 5),
              "multi-cursor: ⇧↓ 各 range head 落下一视觉行、anchor 不变");
        sendKey(wv, Qt::Key_X, Qt::NoModifier, QStringLiteral("x"));
        check(wv.text() == QStringLiteral("axxcc"),
              "multi-cursor: ⇧↓ 后各 range 为 [1,5) [5,9)（替换验证）");
        wv.undo();
        check(wv.text() == QStringLiteral("aaa\nbbb\nccc"), "multi-cursor: undo 恢复（⇧↓）");
        wv.setCursorPosition(5);
        wv.addCursorAt(9);
        sendKey(wv, Qt::Key_Up, Qt::ShiftModifier, QString());
        heads = wv.cursorPositions();
        check(wv.cursorCount() == 2 && heads.size() == 2 && heads.at(0).toInt() == 1 &&
                  heads.at(1).toInt() == 5 && selectionIsWv(1, 5),
              "multi-cursor: ⇧↑ 各 range head 落上一视觉行、anchor 不变");
        sendKey(wv, Qt::Key_X, Qt::NoModifier, QStringLiteral("x"));
        check(wv.text() == QStringLiteral("axxcc"),
              "multi-cursor: ⇧↑ 后各 range 为 [1,5) [5,9)（替换验证）");
        wv.undo();
        // 重叠 range 经 EditorSelection::create 规范化合并（既有口径）：同一行两光标同时 ⇧↓
        // 得到的 range 重叠，收成一个。
        wv.setText(QStringLiteral("aaa\nbbb"));
        wv.setCursorPosition(0);
        wv.addCursorAt(2);
        sendKey(wv, Qt::Key_Down, Qt::ShiftModifier, QString());
        check(wv.cursorCount() == 1 && selectionIsWv(0, 6) && cursorIs(6),
              "multi-cursor: ⇧ 扩选后重叠 range 按 create 规范化合并");
        // (8) 多光标 Home/End 逐 range（moveSel）：各光标落各自视觉行首/尾，再按逐视觉行
        // 推进；同位光标经 EditorSelection::create 归一为单光标。⇧ 变体各 range 保留 anchor
        //（extendSel），以多光标插入替换各 range 验证。
        const auto headsAre = [&wv](const std::vector<int> &expected) {
            const QVariantList actual = wv.cursorPositions();
            if (std::cmp_not_equal(actual.size(), expected.size())) {
                return false;
            }
            for (std::size_t i = 0; i < expected.size(); ++i) {
                if (actual.at(static_cast<qsizetype>(i)).toInt() != expected[i]) {
                    return false;
                }
            }
            return true;
        };
        wv.setText(wrapped);
        wv.setCursorPosition(v1Start + 1);
        wv.addCursorAt(v2Start + 1);
        sendKey(wv, Qt::Key_Home, Qt::NoModifier, QString());
        check(wv.cursorCount() == 2 && headsAre({v1Start, v2Start}),
              "multi-cursor: Home 各光标落各自视觉行首");
        sendKey(wv, Qt::Key_Home, Qt::NoModifier, QString());
        check(wv.cursorCount() == 2 && headsAre({0, v1Start}),
              "multi-cursor: 再按 Home 各落前一视觉行首");
        sendKey(wv, Qt::Key_Home, Qt::NoModifier, QString());
        check(wv.cursorCount() == 1 && cursorIs(0), "multi-cursor: 同位光标归一为单光标");
        wv.setCursorPosition(v1Start + 1);
        wv.addCursorAt(v2Start + 1);
        sendKey(wv, Qt::Key_End, Qt::NoModifier, QString());
        check(wv.cursorCount() == 2 && headsAre({v2Start, v3Start}),
              "multi-cursor: End 各光标落各自视觉行尾");
        wv.setCursorPosition(v1Start + 1);
        wv.addCursorAt(v2Start + 1);
        sendKey(wv, Qt::Key_Home, Qt::ShiftModifier, QString());
        check(wv.cursorCount() == 2 && headsAre({v1Start, v2Start}) &&
                  selectionIsWv(v1Start, v1Start + 1),
              "multi-cursor: ⇧Home 各 range head 落各自视觉行首");
        QString expectedHome = wrapped;
        expectedHome.replace(v1Start, 1, QLatin1Char('x'));
        expectedHome.replace(v2Start, 1, QLatin1Char('x'));
        sendKey(wv, Qt::Key_X, Qt::NoModifier, QStringLiteral("x"));
        check(wv.text() == expectedHome,
              "multi-cursor: ⇧Home 后各 range 为各自视觉行首一个字符（替换验证）");
        wv.undo();
        check(wv.text() == wrapped, "multi-cursor: undo 恢复（⇧Home）");
        wv.setCursorPosition(v1Start + 1);
        wv.addCursorAt(v2Start + 1);
        sendKey(wv, Qt::Key_End, Qt::ShiftModifier, QString());
        check(wv.cursorCount() == 2 && headsAre({v2Start, v3Start}) &&
                  selectionIsWv(v1Start + 1, v2Start),
              "multi-cursor: ⇧End 各 range head 落各自视觉行尾");
        QString expectedEnd = wrapped;
        expectedEnd.replace(v2Start + 1, v3Start - v2Start - 1, QLatin1Char('x'));
        expectedEnd.replace(v1Start + 1, v2Start - v1Start - 1, QLatin1Char('x'));
        sendKey(wv, Qt::Key_X, Qt::NoModifier, QStringLiteral("x"));
        check(wv.text() == expectedEnd,
              "multi-cursor: ⇧End 后各 range 为到各自视觉行尾（替换验证）");
        wv.undo();
        check(wv.text() == wrapped, "multi-cursor: undo 恢复（⇧End）");

        // (9) inlay 占满视觉行（行中 inlay）：inlay 注入文本占布局列但不占文档坐标，纯 inlay
        // 视觉行的首尾经 logicalColumnFor 折回后为同一文档位。该行尾没有独立的文档位置可停留，
        // 不作独立停点：End 越过它取下一视觉行行尾（visualLineEndTarget）；此前把「落点与光标
        // 同文档位」当作「已到边」，行内按 End 会直落逻辑行尾、跳过后续停点。期望值仍由同源
        // 布局经公开 positionFromPoint 读出。
        EditorView il;
        configurePlainView(il, 120.0, 200.0);
        il.setFocus(true);
        const QString inlayDoc = QStringLiteral("aaaaaaaaaa bbbbbbbbbb cccccccccc");
        const int inlayDocEnd = static_cast<int>(inlayDoc.size());
        il.setText(inlayDoc);
        InlayDecoration longInlay;
        longInlay.pos = 10;
        longInlay.text = QString(30, QLatin1Char('i'));
        il.setInlayDecorations(QStringLiteral("i"), {longInlay});
        const QRectF inlayRect = il.lineRect(0);
        // 视觉行起点取内容最左；右端点取下一视觉行起点（positionFromPoint 在行右端按字符
        // 中点取整会比真实边界少 1，左端则与 End/Home 落点一致），末视觉行右端即逻辑行尾。
        const auto inlayRowStart = [&il, &inlayRect](int visualRow) {
            const qreal y = inlayRect.top() + il.lineHeightPx() * (visualRow + 0.5);
            return il.positionFromPoint(QPointF(inlayRect.left() + 0.5, y));
        };
        const int inlayRows = il.displayLineCount();
        check(inlayRows >= 4 && il.lineCount() == 1,
              "inlay-boundary: inlay 撑出一整视觉行，共 >= 4 视觉行（前置）");
        // 纯 inlay 视觉行（纯布局事实，不借被测行为）：某非首非末视觉行从 inlay 所在文档位置
        // 开始，而下一视觉行从 inlay 之后那个字符开始——该行内只有注入文本，无文档字符。
        int pureInlayRow = -1;
        for (int k = 1; k + 1 < inlayRows && pureInlayRow < 0; ++k) {
            if (inlayRowStart(k) == longInlay.pos && inlayRowStart(k + 1) == longInlay.pos + 1) {
                pureInlayRow = k;
            }
        }
        check(pureInlayRow >= 0, "inlay-boundary: 存在纯 inlay 视觉行（前置）");
        const int inlayPos = pureInlayRow >= 0 ? longInlay.pos : -1;
        check(inlayPos > 0 && inlayPos < inlayDocEnd,
              "inlay-boundary: inlay 位于逻辑行内部（前置）");
        // 缺陷回归锁：光标在纯 inlay 视觉行内按 End 不得直落逻辑行尾（此前误判已到边），
        // 而是停在该视觉行末；Home 方向落前一视觉行首。
        il.setCursorPosition(inlayPos);
        sendKey(il, Qt::Key_End, Qt::NoModifier, QString());
        check(il.cursorPosition() != inlayDocEnd,
              "inlay-boundary: 纯 inlay 行内 End 不直落逻辑行尾");
        il.setCursorPosition(inlayPos);
        sendKey(il, Qt::Key_Home, Qt::NoModifier, QString());
        check(il.cursorPosition() < inlayPos, "inlay-boundary: 纯 inlay 行内 Home 落前一视觉行首");
        // Home 序列：每个停点严格递减，到列 0 即止。纯 inlay 视觉行共享同一文档位，
        // 不构成独立停点（editor_view.cpp visualLineEndTarget；下方行尾 inlay 同理），
        // 所以停点数 ≤ 视觉行数而非恒等——字形度量随平台文本引擎（CoreText /
        // FreeType）的像素舍入变化，纯 inlay 能撑出的视觉行数不是固定值。
        std::vector<int> inlayHomeStops;
        il.setCursorPosition(inlayDocEnd);
        for (int k = 0; k < inlayRows; ++k) {
            sendKey(il, Qt::Key_Home, Qt::NoModifier, QString());
            inlayHomeStops.push_back(il.cursorPosition());
            if (il.cursorPosition() == 0) break;
        }
        bool homeStopsOk = std::cmp_less_equal(inlayHomeStops.size(), inlayRows);
        int previous = inlayDocEnd;
        for (const int stop : inlayHomeStops) {
            homeStopsOk = homeStopsOk && stop < previous;
            previous = stop;
        }
        check(homeStopsOk && il.cursorPosition() == 0,
              "inlay-boundary: Home 停点严格递减，不超视觉行数次到列 0");
        // End 序列：到逻辑行尾即止；每次停点都是某个视觉行的右端点（不跳行）。
        std::vector<int> inlayEndStops;
        il.setCursorPosition(0);
        for (int k = 0; k < inlayRows; ++k) {
            sendKey(il, Qt::Key_End, Qt::NoModifier, QString());
            inlayEndStops.push_back(il.cursorPosition());
            if (il.cursorPosition() == inlayDocEnd) break;
        }
        bool endStopsOk = std::cmp_less_equal(inlayEndStops.size(), inlayRows) &&
                          inlayEndStops.back() == inlayDocEnd;
        for (const int stop : inlayEndStops) {
            bool isRowEnd = stop == inlayDocEnd;  // 末视觉行右端 = 逻辑行尾
            for (int k = 1; k < inlayRows && !isRowEnd; ++k) {
                isRowEnd = stop == inlayRowStart(k);
            }
            endStopsOk = endStopsOk && isRowEnd;
        }
        check(endStopsOk, "inlay-boundary: End 每次都停在某个视觉行右端点，不跳行");
        // End 序列严格递增；含起点的 End 序列与 Home 序列互为逆序
        //（纯 inlay 行的行尾与光标同文档位、不作独立停点，见 editor_view.cpp
        // visualLineEndTarget）。
        bool endStopsIncreasing = !inlayEndStops.empty();
        previous = -1;
        for (const int stop : inlayEndStops) {
            endStopsIncreasing = endStopsIncreasing && stop > previous;
            previous = stop;
        }
        std::vector<int> inlayEndPath{0};
        inlayEndPath.insert(inlayEndPath.end(), inlayEndStops.begin(), inlayEndStops.end());
        std::vector<int> inlayHomePath{inlayDocEnd};
        inlayHomePath.insert(inlayHomePath.end(), inlayHomeStops.begin(), inlayHomeStops.end());
        std::reverse(inlayHomePath.begin(), inlayHomePath.end());
        check(endStopsIncreasing && inlayEndPath == inlayHomePath,
              "inlay-boundary: End 与 Home 停点序列（含起点）互为逆序，均不跳行、不卡死");

        // (10) inlay 落在逻辑行尾：layoutColumnFor 的 trailing 规则把 line.to 映射到 inlay 之后，
        // 光标落在末尾的纯 inlay 视觉行内，其行首折回即 line.to——与光标同文档位。Home 对同位
        // 行首逐视觉行回退（visualLineBoundary），退无可退落 line.from 交 smart-home；不回退则
        // Home 停在原地（不动点）。行尾 inlay 的行首没有独立文档位，不作为独立停点，这是与
        // 行中 inlay（End 越过纯 inlay 行尾）对称的固有差异。
        {
            const QString tailDoc = QStringLiteral("aaaaaaaaaa bbbbbbbbbb");
            const int tailEnd = static_cast<int>(tailDoc.size());
            EditorView tl;
            configurePlainView(tl, 120.0, 200.0);
            tl.setFocus(true);
            tl.setText(tailDoc);
            InlayDecoration tailInlay;
            tailInlay.pos = tailEnd;
            tailInlay.text = QString(40, QLatin1Char('i'));
            tl.setInlayDecorations(QStringLiteral("t"), {tailInlay});
            check(tl.displayLineCount() >= 2 && tl.lineCount() == 1,
                  "inlay-tail: 行尾 inlay 撑出额外视觉行（前置）");
            // 连按到位置不再变化（上限兜底防死循环）：返回含起点的停点序列。
            const auto walkUntilStable = [](EditorView &target, int key, int from) {
                std::vector<int> path{from};
                target.setCursorPosition(from);
                for (int presses = 0; presses < 16; ++presses) {
                    sendKey(target, key, Qt::NoModifier, QString());
                    if (path.back() == target.cursorPosition()) {
                        break;
                    }
                    path.push_back(target.cursorPosition());
                }
                return path;
            };
            // Home 从逻辑行尾连按：每次位置严格减小（不停在原地），终点为列 0；End 从列 0
            // 连按回逻辑行尾；两者含起点的停点序列互逆。纯 inlay 视觉行不提供独立停点，故
            // 按键次数少于视觉行数，不断言次数。
            const std::vector<int> tailHome = walkUntilStable(tl, Qt::Key_Home, tailEnd);
            bool tailHomeOk = tl.cursorPosition() == 0 && tailHome.size() >= 2;
            for (std::size_t i = 1; i < tailHome.size(); ++i) {
                tailHomeOk = tailHomeOk && tailHome[i] < tailHome[i - 1];
            }
            check(tailHomeOk, "inlay-tail: 行尾 inlay 后 Home 逐次回退到列 0（不停在原地）");
            sendKey(tl, Qt::Key_Home, Qt::NoModifier, QString());
            check(tl.cursorPosition() == 0, "inlay-tail: 列 0 再按 Home 停留");
            const std::vector<int> tailEndWalk = walkUntilStable(tl, Qt::Key_End, 0);
            std::vector<int> tailMirrored = tailEndWalk;
            std::reverse(tailMirrored.begin(), tailMirrored.end());
            check(tl.cursorPosition() == tailEnd && tailHome == tailMirrored,
                  "inlay-tail: Home 与 End 停点序列（含起点）互逆");
        }
        {
            // 缩进 + 行尾 inlay：回退到 line.from 后 smart-home 生效，列 0 与首个非空白字符（4）
            // 之间往返。
            const QString indentedTailDoc = QStringLiteral("    alpha beta gamma delta");
            const int indentedTailEnd = static_cast<int>(indentedTailDoc.size());
            EditorView it;
            configurePlainView(it, 120.0, 200.0);
            it.setFocus(true);
            it.setText(indentedTailDoc);
            InlayDecoration inlayAtEnd;
            inlayAtEnd.pos = indentedTailEnd;
            inlayAtEnd.text = QString(40, QLatin1Char('i'));
            it.setInlayDecorations(QStringLiteral("t"), {inlayAtEnd});
            check(it.displayLineCount() >= 3 && it.lineCount() == 1,
                  "inlay-tail: 缩进行尾 inlay 撑出多个视觉行（前置）");
            // Home 连按：逐视觉行回退，退到 line.from 后 smart-home 落首个非空白字符（4 个前导
            // 空格，文档内容事实，不依赖字体度量）。到达后继续按在 4 与 0 之间往返，故以
            // 「首次到达」为准而非固定次数。
            constexpr int kFirstNonBlank = 4;
            it.setCursorPosition(indentedTailEnd);
            bool reachedSmartHome = false;
            int previousPos = indentedTailEnd;
            bool strictlyDecreasing = true;
            for (int presses = 0; presses < 16 && !reachedSmartHome; ++presses) {
                sendKey(it, Qt::Key_Home, Qt::NoModifier, QString());
                reachedSmartHome = it.cursorPosition() == kFirstNonBlank;
                strictlyDecreasing = strictlyDecreasing && it.cursorPosition() < previousPos;
                previousPos = it.cursorPosition();
            }
            check(reachedSmartHome && strictlyDecreasing,
                  "inlay-tail: 缩进行 Home 逐视觉行回退后 smart-home 落首个非空白字符");
            sendKey(it, Qt::Key_Home, Qt::NoModifier, QString());
            check(it.cursorPosition() == 0, "inlay-tail: 再按 Home 落列 0");
            sendKey(it, Qt::Key_Home, Qt::NoModifier, QString());
            check(it.cursorPosition() == kFirstNonBlank,
                  "inlay-tail: 列 0 再按 Home 回首个非空白字符（smart-home 往返）");
        }
        {
            // 多光标：一个落在行尾 inlay 之后（逻辑行尾），一个在行中；Home 各 range 逐视觉行回退。
            const QString multiTailDoc = QStringLiteral("aaaaaaaaaa bbbbbbbbbb");
            const int multiTailEnd = static_cast<int>(multiTailDoc.size());
            EditorView mt;
            configurePlainView(mt, 120.0, 200.0);
            mt.setFocus(true);
            mt.setText(multiTailDoc);
            InlayDecoration multiTailInlay;
            multiTailInlay.pos = multiTailEnd;
            multiTailInlay.text = QString(40, QLatin1Char('i'));
            mt.setInlayDecorations(QStringLiteral("t"), {multiTailInlay});
            // 主光标在首视觉行内，副光标在行尾 inlay 之后（逻辑行尾）：两者回退后的首个停点
            // 不同，得以分别验证。副光标按 Home 退过纯 inlay 行落到首个有文档字符的视觉行之
            // 后一行首（第二视觉行起点），不停在原地。
            constexpr int kMainCursor = 5;
            mt.setCursorPosition(kMainCursor);
            mt.addCursorAt(multiTailEnd);
            check(mt.cursorCount() == 2, "inlay-tail: 多光标就位（含行尾 inlay 后）");
            const QRectF multiRect = mt.lineRect(0);
            const int secondRowStart = mt.positionFromPoint(
                QPointF(multiRect.left() + 0.5, multiRect.top() + mt.lineHeightPx() * 1.5));
            sendKey(mt, Qt::Key_Home, Qt::NoModifier, QString());
            const QVariantList tailHeads = mt.cursorPositions();
            check(mt.cursorCount() == 2 && tailHeads.size() == 2 && tailHeads.at(0).toInt() == 0 &&
                      tailHeads.at(1).toInt() == secondRowStart,
                  "inlay-tail: 多光标 Home 各 range 落各自视觉行首（行尾 inlay 后的光标也回退）");
            // 继续连按：各 range 各自回退，同位后经 create 归一为单光标于列 0。
            bool mergedAtZero = false;
            for (int presses = 0; presses < 16 && !mergedAtZero; ++presses) {
                sendKey(mt, Qt::Key_Home, Qt::NoModifier, QString());
                mergedAtZero = mt.cursorCount() == 1 && mt.cursorPosition() == 0;
            }
            check(mergedAtZero, "inlay-tail: 多光标 Home 连按归一到列 0");
        }

        // ⇧ 扩选目标与 head 同位（无变化）时不产生额外信号。
        wv.setText(QStringLiteral("abc"));
        wv.setCursorPosition(0);
        SignalCounts counts;
        counts.attach(wv);
        counts.reset();
        sendKey(wv, Qt::Key_Home, Qt::ShiftModifier, QString());
        sendKey(wv, Qt::Key_Home, Qt::ShiftModifier, QString());
        check(counts.selection == 0 && counts.cursor == 0 && selectionIsWv(0, 0),
              "shift+home: 已在行首无变化不发信号");
        check(wv.text() == QStringLiteral("abc"), "line-boundary: 导航不改文本");
    }

    // ---- DisplayMap 局部测量失效 ----
    {
        const quickmirror::Text mapText =
            quickmirror::Text::fromString(QStringLiteral("a\nb\nc\nd"));
        DisplayMap map(mapText, [](const QString &) { return 2; });
        map.setWidth(100.0);
        map.measureRange(0, 3);
        check(map.isStable() && map.displayLineCount() == 8,
              "DisplayMap: 全量测量稳定且视觉行数正确");
        map.invalidateLineRange(1, 2);
        check(!map.isStable(), "DisplayMap: 局部失效后不再稳定");
        check(map.displayLineCount() == 6, "DisplayMap: 局部未测行按 1 估计");
        map.measureRange(1, 2);
        check(map.isStable() && map.displayLineCount() == 8,
              "DisplayMap: 局部重测恢复稳定与视觉行数");
    }

    // ---- 共享 EditorView：同步后增量失效正确 ----
    {
        SharedEditorState shared;
        EditorView sharedA;
        configurePlainView(sharedA);
        shared.attach(&sharedA);
        sharedA.setText(QStringLiteral("one\ntwo\nthree\nfour\nfive"));
        EditorView sharedB;
        configurePlainView(sharedB);
        shared.attach(&sharedB);
        check(sharedB.text() == sharedA.text(), "shared: attach 同步文本");
        (void)sharedB.debugVisibleFormats();
        const quint64 sharedLayoutBase = cacheStat(sharedB, "layout_creations");
        sharedA.insertAt(sharedA.offsetForPosition(1, 2), QStringLiteral("Z"));
        check(sharedB.text() == sharedA.text() &&
                  sharedB.lineTextAt(sharedB.offsetForPosition(1, 0)) == QStringLiteral("twZo"),
              "shared: 编辑同步到共享视图");
        (void)sharedB.debugVisibleFormats();
        check(cacheStat(sharedB, "layout_creations") - sharedLayoutBase == 1,
              "shared: 共享视图只重建受影响行布局");
    }

    return failures == 0 ? 0 : 1;
}
