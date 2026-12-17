// steer_scintilla_guiapp_test —— 纯 QGuiApplication 进程的降级守卫回归
// （评审 M-2）。QApplication::instance() 只是 qApp 的窄化 cast 不做类型校验：
// 纯 QGuiApplication 里它仍返回非空，旧守卫 `instance() == nullptr` 判不住，
// 随后 new QWidget 直接 "Cannot create a QWidget without QApplication" →
// SIGABRT。修复后的 qobject_cast<QApplication*> 判空守卫须真降级：构造不崩、
// 引擎面全空、编辑操作全空转。验证：ctest -R scintilla_edit_guiapp
#include <QtGui/QColor>
#include <QtGui/QGuiApplication>
#include <cstdio>

#include "SteerScintillaEdit.h"

namespace {

int g_failures = 0;

void check(bool ok, const char *what) {
    if (ok) {
        std::printf("PASS: %s\n", what);
    } else {
        std::printf("FAIL: %s\n", what);
        ++g_failures;
    }
}

}  // namespace

int main(int argc, char **argv) {
    qputenv("QT_QPA_PLATFORM", "offscreen");
    QGuiApplication app(argc, argv);

    // 守卫生效：构造即返回，不创建任何 QWidget（旧守卫在此 abort）
    SteerScintillaEdit editor;
    check(editor.text().isEmpty(), "QGuiApplication 下构造不崩且 text() 空");
    check(editor.cursorPosition() == 0, "cursorPosition 恒 0");
    check(editor.lineCount() == 0, "lineCount 空转（send 恒返 0）");
    check(editor.displayLineCount() == 0, "displayLineCount 空转");

    // 编辑操作全空转不崩（引擎面全空，全部走 send() 的 nullptr 短路）
    editor.clear();
    editor.insertAt(0, QStringLiteral("x"));
    editor.undo();
    editor.redo();
    editor.selectAll();
    editor.copy();
    editor.cut();
    editor.paste();
    editor.setText(QStringLiteral("y"));
    editor.setCursorPosition(1);
    check(editor.text().isEmpty(), "编辑族空转后 text() 仍空");
    check(!editor.composing(), "composing 恒否");

    // 降级面补口（测试缺口 4）：IME 合成 / Return 合成空转不崩——无引擎时
    // inputMethodEvent 首行 nullptr 早退（composing 不置位），keyPressEvent
    // 无焦点走基类空转，全不触 QWidget
    editor.composePreedit(QStringLiteral("拼音"));
    check(!editor.composing(), "降级 composePreedit 不置 composing（无引擎空转）");
    editor.commitPreedit(QStringLiteral("拼音"));
    editor.commitPreedit(QStringLiteral(""));  // 取消组合
    editor.pressReturn();
    check(editor.text().isEmpty(), "降级 IME/Return 合成空转后 text() 仍空");
    check(!editor.composing(), "降级合成全程 composing 恒否");

    // 诊断/锚定/主题冒烟：点值零向量、主题重发不崩
    const QPointF p = editor.pointFromPosition(0);
    check(p.x() == 0.0 && p.y() == 0.0, "pointFromPosition 零向量");
    editor.applyTheme(QColor(10, 200, 30), QColor(200, 10, 30), QColor(30, 10, 200),
                      QColor(42, 35, 64));
    editor.setSize(QSizeF(200, 96));

    if (g_failures == 0) {
        std::printf("ALL PASS\n");
        return 0;
    }
    std::printf("%d FAILURES\n", g_failures);
    return 1;
}
