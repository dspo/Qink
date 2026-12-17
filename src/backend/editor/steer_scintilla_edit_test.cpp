// steer_scintilla_edit_test —— Composer 输入区 Scintilla 包装 headless 回归。
// QApplication + offscreen（绝不弹窗；QWidget 构造硬依赖 QApplication）。
// 覆盖：text/cursorPosition UTF-16 口径、insertAt、undo/redo、clear 可撤销
//（评审三轮：整文档目标替换入撤销栈）、IME 双守卫之引擎半边
//（composePreedit/commitPreedit → composing 翻转）、补全锚定 helper
//（pointFromPosition 单调性与坐标系）、readOnly、lineCount、
// displayLineCount（软换行视觉行数 O(1) 口径 + 2000 行规模）、标准编辑族
//（copy/cut/paste/selectAll 剪贴板真值 + 平台快捷键道 + matchesStandardKey
// QML 键道判位面）、主题重发不炸、读屏文本接口（QAccessibleTextInterface/
// EditableTextInterface 工厂命中 + text/selection/cursor 真值 + insert/
// replace/delete 映射 SCI）。验证：ctest -R scintilla_edit
#include <QtGui/QAccessible>
#include <QtGui/QAccessibleEditableTextInterface>
#include <QtGui/QAccessibleTextInterface>
#include <QtGui/QClipboard>
#include <QtGui/QColor>
#include <QtGui/QFontInfo>
#include <QtGui/QKeySequence>
#include <QtGui/QMouseEvent>
#include <QtGui/QWheelEvent>
#include <QtQuick/QQuickWindow>
#include <QtWidgets/QApplication>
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

// 鼠标事件测试探针：暴露 protected 鼠标处理器。QQuickItem::event() 不把合成
// QMouseEvent 分发到 mousePress/Move/Release（鼠标投递归 delivery agent，键事件
// 才走 event()），故直调处理器——仍经 forwardEvent 真转发道进引擎。无 Q_OBJECT
// → metaObject 沿用基类，className 仍 "SteerScintillaEdit"，读屏工厂照样命中
//（选区真值经 QAccessibleTextInterface 读）。mouseUngrabEvent 是 QML 失抓虚钩子。
struct MouseProbe : SteerScintillaEdit {
    using SteerScintillaEdit::mouseMoveEvent;
    using SteerScintillaEdit::mousePressEvent;
    using SteerScintillaEdit::mouseReleaseEvent;
    using SteerScintillaEdit::mouseUngrabEvent;
};

}  // namespace

int main(int argc, char **argv) {
    qputenv("QT_QPA_PLATFORM", "offscreen");
    QApplication app(argc, argv);

    SteerScintillaEdit editor;

    // ---- 基础契约：text / clear / UTF-16 口径 ----
    editor.setText("a汉b");
    check(editor.text() == QStringLiteral("a汉b"), "setText/text 往返（UTF-8 内码）");
    check(editor.cursorPosition() == 0, "setText 后光标归零");
    editor.setCursorPosition(2);  // UTF-16 索引：a(0) 汉(1) b(2)
    check(editor.cursorPosition() == 2, "cursorPosition UTF-16 索引往返");
    editor.insertAt(2, QStringLiteral("X"));
    check(editor.text() == QStringLiteral("a汉Xb"), "insertAt 落在 UTF-16 位");
    check(editor.cursorPosition() == 3, "insertAt 后光标随文本前移");
    editor.clear();
    check(editor.text().isEmpty(), "clear 清空");
    check(editor.lineCount() == 1, "空文本单行");

    // ---- undo / redo（Scintilla 撤销栈）----
    editor.insertAt(0, QStringLiteral("one "));
    editor.insertAt(4, QStringLiteral("two"));
    check(editor.text() == QStringLiteral("one two"), "连插两段");
    editor.undo();
    check(editor.text() == QStringLiteral("one "), "undo 回退末次插入");
    editor.redo();
    check(editor.text() == QStringLiteral("one two"), "redo 复现");

    // ---- clear 可撤销（评审三轮：SCI_CLEARALL 清撤销栈 → 目标替换口径）----
    editor.setText(QStringLiteral("draft to restore"));
    editor.clear();
    check(editor.text().isEmpty(), "clear 清空（整文档目标替换路径）");
    editor.undo();
    check(editor.text() == QStringLiteral("draft to restore"),
          "clear 入撤销栈：undo 拿回草稿（fire 后 Cmd+Z 可恢复）");
    editor.redo();
    check(editor.text().isEmpty(), "redo 复现清空");

    // ---- IME 双守卫之引擎半边：composing 翻转 ----
    check(!editor.composing(), "缺省非组合态");
    editor.composePreedit(QStringLiteral("你好"));
    check(editor.composing(), "preedit 置位 composing");
    editor.commitPreedit(QStringLiteral("你好"));
    check(!editor.composing(), "提交复位 composing");
    check(editor.text().contains(QStringLiteral("你好")), "提交文本落 text");
    editor.composePreedit(QStringLiteral("中"));
    editor.commitPreedit(QStringLiteral(""));  // 取消组合
    check(!editor.composing(), "取消复位 composing");
    check(!editor.text().contains(QStringLiteral("中")), "取消组合不落 text");

    // ---- 补全锚定 helper：pointFromPosition / cursorRectangle ----
    editor.setSize(QSizeF(320, 96));  // 真实布局尺寸（0×0 时 Scintilla 视口无位）
    editor.setText("abcdefg");
    editor.setCursorPosition(3);
    const QPointF p0 = editor.pointFromPosition(0);
    const QPointF p3 = editor.pointFromPosition(3);
    const QPointF p7 = editor.pointFromPosition(7);
    check(p0.y() >= 0.0 && p3.y() >= 0.0 && p7.y() >= 0.0, "锚定坐标非负（行内同基线）");
    std::printf("DBG lineHeightPx=%d firstVisible=%d p0y=%g\n", editor.lineHeightPx(),
                editor.firstVisibleLine(), p0.y());
    check(p3.x() > p0.x(), "锚定 x 随列单调（SCI_POINTXFROMPOSITION）");
    check(p7.x() >= p3.x(), "行尾锚定不回退");
    const QRectF caretRect = editor.cursorRectangle();
    check(caretRect.isValid() && caretRect.x() >= 0.0 && caretRect.y() >= 0.0,
          "cursorRectangle 有效（ImCursorRectangle 转发）");

    // ---- readOnly / 主题重发冒烟 ----
    editor.setReadOnly(true);
    check(editor.readOnly(), "readOnly 置位");
    editor.setReadOnly(false);
    check(!editor.readOnly(), "readOnly 复位");
    // 评审 A1/B3：通道差显著取色 + SCI 读回真值断言——近灰值（R/B 差 4）会掩盖
    // 字节序互换；选区/光标与字底共用同一打包 lambda，读回字底即门槛全覆盖
    const QColor fg(10, 200, 30), bg(200, 10, 30);
    editor.applyTheme(fg, bg, QColor(30, 10, 200), QColor(42, 35, 64));
    // 五轮评审 nit6/nit7：insertAt 光标对齐 QQuickTextEdit.insert（不动/仅
    // 插入点后平移）；setText 同值与 undo 无变化不发改信号
    editor.setText("abcdef");
    editor.setCursorPosition(2);
    editor.insertAt(4, "XY");
    check(editor.cursorPosition() == 2, "insertAt 光标在插入点前不动");
    check(editor.text() == "abcdXYef", "insertAt 落字真值");
    editor.setCursorPosition(5);
    editor.insertAt(1, "Z");
    check(editor.cursorPosition() == 6, "insertAt 光标在插入点后随长度平移");
    int textSignals = 0;
    QObject::connect(&editor, &SteerScintillaEdit::textChanged,
                     [&textSignals]() { ++textSignals; });
    // 序注意：SCI_SETTEXT 同值亦清撤销栈——undo 断言须在同值 setText 之前
    editor.undo();  // 撤销栈顶为 insertAt(Z)
    check(textSignals >= 1, "undo 真变化发 textChanged");
    for (int i = 0; i < 12; ++i)  // 排空撤销栈（深度有界：本用例编辑数次）
        editor.undo();
    const int sigAtEmpty = textSignals;
    editor.undo();
    check(textSignals == sigAtEmpty, "undo 无变化不发 textChanged");
    editor.setText(editor.text());
    check(textSignals == sigAtEmpty, "setText 同值不发 textChanged");
    check(editor.themeForeground() == fg, "主题字色字节序真值（R 最低字节）");
    check(editor.themeBackground() == bg, "主题底色字节序真值（R 最低字节）");

    // ---- 标准编辑族：copy/cut/paste/selectAll（剪贴板真值）----
    editor.clear();
    editor.setText(QStringLiteral("copyme"));
    editor.selectAll();
    editor.copy();
    check(QApplication::clipboard()->text() == QStringLiteral("copyme"),
          "copy 后剪贴板文本等于选区（SCI_COPY 直连 QClipboard）");
    editor.cut();
    check(editor.text().isEmpty(), "cut 删除选区文本");
    check(QApplication::clipboard()->text() == QStringLiteral("copyme"), "cut 剪贴板持有被删文本");
    editor.paste();
    check(editor.text() == QStringLiteral("copyme"), "paste 插入剪贴板文本");
    editor.undo();
    check(editor.text().isEmpty(), "cut/paste 走撤销栈可回退");
    editor.redo();
    check(editor.text() == QStringLiteral("copyme"), "redo 复现粘贴");

    // ---- 平台快捷键道：QKeySequence 标准键 → SCI_*（Cmd+C 同链路）----
    {
        QQuickWindow host;  // 键道需 activeFocus：挂窗持焦（offscreen 不弹窗）
        editor.setSize(QSizeF(320, 96));
        editor.setParentItem(host.contentItem());
        host.show();
        editor.forceActiveFocus();
        check(editor.hasActiveFocus(), "挂窗持焦（键道前提）");
        editor.setText(QStringLiteral("keycopy"));
        editor.selectAll();
        const QKeySequence binding = QKeySequence::keyBindings(QKeySequence::Copy).value(0);
        check(!binding.isEmpty(), "平台存在 Copy 标准键绑定");
        if (!binding.isEmpty()) {
            const QKeyCombination combo = binding[0];
            QKeyEvent copyPress(QEvent::KeyPress, combo.key(), combo.keyboardModifiers());
            QCoreApplication::sendEvent(&editor, &copyPress);  // event()→keyPressEvent 原道
            check(QApplication::clipboard()->text() == QStringLiteral("keycopy"),
                  "平台 Copy 标准键经键道映射 SCI_COPY");
            check(editor.text() == QStringLiteral("keycopy"), "Copy 键不动文档");
        }
        // QML 键道标准键判位面（评审三轮：包装面 undo/redo 不再拼死修饰符）
        const QKeySequence undoBinding = QKeySequence::keyBindings(QKeySequence::Undo).value(0);
        check(!undoBinding.isEmpty(), "平台存在 Undo 标准键绑定");
        if (!undoBinding.isEmpty()) {
            const QKeyCombination combo = undoBinding[0];
            check(editor.matchesStandardKey(QStringLiteral("Undo"), combo.key(),
                                            static_cast<int>(combo.keyboardModifiers())),
                  "matchesStandardKey Undo 平台标准键命中（与 C++ 键道同口径）");
        }
        check(!editor.matchesStandardKey(QStringLiteral("Undo"), Qt::Key_Z, Qt::NoModifier),
              "裸 Z 不命中 Undo");
        check(!editor.matchesStandardKey(QStringLiteral("Bogus"), Qt::Key_Z, Qt::ControlModifier),
              "未知标准键名不命中");
        editor.setParentItem(nullptr);
    }
    editor.setText(QStringLiteral(""));

    // ---- 软换行视觉行数：displayLineCount（评审 B-3）----
    // 宽 200、14px、SC_WRAP_WORD、105 汉字单行：物理行数恒 1，折行后
    // ≥ 7 显示行。wrapWidth 在 WrapLines（paint/idle）刷新——headless 无
    // paint，跑 processEvents 放 idle timer 完成 WrapLines 再计数
    editor.setSize(QSizeF(200, 300));
    const QString longLine = QStringLiteral(
        "这是一段用于验证软换行增高的一百多个汉字长句输入框必须随折行逐行增高"
        "而不是只露一行用户粘贴长段中文提示词时后半段必须可见光标滚动与高度帽"
        "都需要在真实折行布局下验证通过长句继续延伸确保超过一百字宽帽二百八十"
        "像素行高二十一像素同时生效");
    check(longLine.size() >= 100, "种子文本 ≥ 100 汉字");
    editor.setText(longLine);
    check(editor.lineCount() == 1, "长句物理行数恒 1（软换行不计）");
    for (int i = 0; i < 8; ++i)
        QApplication::processEvents();  // idle wrap（QTimer 0ms）收口折行布局
    check(editor.displayLineCount() >= 7, "displayLineCount 按 SCI_WRAPCOUNT 折算（≥ 7 显示行）");

    // ---- displayLineCount O(1) 口径（评审三轮）----
    // 实现恒两条消息：SCI_VISIBLEFROMDOCLINE(末行)（ContractionState
    // Partitioning 前缀和，O(log 行数)、无 AutoSurface）+ SCI_WRAPCOUNT(末行)
    //（只布局末行一次）——替代旧逐行 WRAPCOUNT 累加（O(行数) 次消息 ×
    // AutoSurface 堆分配）。2000 行规模真值断言即口径证明：短行无折行时
    // 视觉行数 == 物理行数，与行数规模无关的常数消息数
    {
        QString many;
        for (int i = 0; i < 2000; ++i) many += QStringLiteral("line %1\n").arg(i);
        editor.setSize(QSizeF(320, 200));
        editor.setText(many);
        for (int i = 0; i < 8; ++i) QApplication::processEvents();
        check(editor.lineCount() == 2001, "2000 换行段物理行数 2001（含尾空行）");
        check(editor.displayLineCount() == 2001,
              "displayLineCount 2000 行短行无折行等于物理行数（O(1) 组合口径）");
        // 前缀行 + 末行折行的组合真值：VISIBLEFROMDOCLINE(1)=1（首行高 1）
        // + WRAPCOUNT(1)≥7 → ≥8（验证前缀和 + 末行折行的组合而非单行口径）
        editor.setSize(QSizeF(200, 300));
        editor.setText(QStringLiteral("short\n") + longLine);
        for (int i = 0; i < 8; ++i) QApplication::processEvents();
        check(editor.lineCount() == 2, "前缀行 + 长句物理行数 2");
        check(editor.displayLineCount() >= 8,
              "前缀行 + 末行折行组合口径（VISIBLEFROMDOCLINE + WRAPCOUNT）");
    }

    // ---- 读屏文本接口（评审三轮阻断 4）：工厂命中 + 文本/选区/光标真值 ----
    // 工厂注册先于 QApplication 守卫（惰性件接口仍可读，text 走 SCI 空转
    // 口径）；本进程有 QApplication，验真值面。queryAccessibleInterface
    // 无 isActive 门槛（offscreen 可测）
    {
        editor.setText(QStringLiteral("a汉b"));
        QAccessibleInterface *iface = QAccessible::queryAccessibleInterface(&editor);
        check(iface != nullptr, "accessible 工厂命中 SteerScintillaEdit（非空）");
        if (iface) {
            check(iface->role() == QAccessible::EditableText, "role EditableText");
            const QAccessible::State st = iface->state();
            check(st.focusable && st.editable && st.selectableText,
                  "state focusable/editable/selectableText");
            QAccessibleTextInterface *ti = iface->textInterface();
            check(ti != nullptr, "QAccessibleTextInterface 可用");
            if (ti) {
                check(ti->characterCount() == 3, "characterCount UTF-16 口径");
                check(ti->text(0, ti->characterCount()) == QStringLiteral("a汉b"),
                      "textInterface text 等于内容");
                check(ti->text(1, 2) == QStringLiteral("汉"), "text 区间切片（UTF-16）");
                editor.setCursorPosition(2);
                check(ti->cursorPosition() == 2, "cursorPosition 真值");
                ti->setCursorPosition(1);
                check(editor.cursorPosition() == 1, "setCursorPosition 映射引擎");
                editor.selectAll();
                check(ti->selectionCount() == 1, "selectAll 单选区");
                int s = -1;
                int e = -1;
                ti->selection(0, &s, &e);
                check(s == 0 && e == 3, "selection 区间真值（UTF-16）");
                ti->setSelection(0, 1, 2);
                ti->selection(0, &s, &e);
                check(s == 1 && e == 2, "setSelection 映射 SCI_SETSEL");
                ti->removeSelection(0);
                check(ti->selectionCount() == 0, "removeSelection 塌缩选区");
                int as = -1;
                int ae = -1;
                const QString attrs = ti->attributes(1, &as, &ae);
                check(attrs.isEmpty() && as == 0 && ae == 3,
                      "attributes 纯文本空属性全文档范围口径");
            }
            QAccessibleEditableTextInterface *eti = iface->editableTextInterface();
            check(eti != nullptr, "QAccessibleEditableTextInterface 可用");
            if (eti) {
                eti->insertText(3, QStringLiteral("X"));
                check(editor.text() == QStringLiteral("a汉bX"), "insertText 映射 SCI 后 text 变化");
                eti->replaceText(0, 1, QStringLiteral("Y"));
                check(editor.text() == QStringLiteral("Y汉bX"), "replaceText 区间替换");
                eti->deleteText(1, 2);
                check(editor.text() == QStringLiteral("YbX"), "deleteText 区间删除");
                editor.undo();
                check(editor.text() == QStringLiteral("Y汉bX"), "a11y 编辑走撤销栈");
            }
        }
    }

    // ---- 组合态下 Return 不动文本（发送守卫的引擎侧前提）----
    editor.setText("draft");
    editor.composePreedit(QStringLiteral("拼音"));
    editor.pressReturn();
    // 组合态 Return 被引擎半边守卫吞掉：无换行落入（preedit 以 tentative 文本
    // 在 doc，提交/取消由 TentativeUndo 收口，见 Scintilla inline IME 模型）
    check(!editor.text().contains(QLatin1Char('\n')), "组合态 Return 不插入换行");

    // ---- I-4 相等态（cursor == pos）：实证 Qt 6.12.1 QQuickTextEdit.insert 相等态
    // 光标随插入平移（probe：cursor=3 insert(3,"XY") → 5），故 >= 而非 > ----
    {
        editor.setText(QStringLiteral("abcdef"));
        editor.setCursorPosition(3);
        editor.insertAt(3, QStringLiteral("XY"));
        check(editor.text() == QStringLiteral("abcXYdef"), "insertAt 相等态落字真值");
        check(editor.cursorPosition() == 5,
              "insertAt 相等态光标随插入平移（对齐 QQuickTextEdit.insert，I-4 实证）");
    }

    // ---- M-3：Ctrl+滚轮不缩放（QML 合同面不承认运行期缩放，SCI_GETZOOM 恒 0）----
    {
        editor.setSize(QSizeF(320, 96));
        editor.setText(QStringLiteral("zoom guard"));
        const int fontBefore = editor.fontSize();
        const qreal lhBefore = editor.lineHeight();
        const int lhPxBefore = editor.lineHeightPx();
        int fontSignals = 0;
        int lhSignals = 0;
        QObject::connect(&editor, &SteerScintillaEdit::fontSizeChanged,
                         [&fontSignals]() { ++fontSignals; });
        QObject::connect(&editor, &SteerScintillaEdit::lineHeightChanged,
                         [&lhSignals]() { ++lhSignals; });
        check(editor.zoom() == 0, "M-3 初始 SCI_GETZOOM 恒 0");
        for (int i = 0; i < 3; ++i) {
            QWheelEvent up(QPointF(10, 10), QPointF(10, 10), QPoint(0, 120), QPoint(0, 120),
                           Qt::NoButton, Qt::ControlModifier, Qt::NoScrollPhase, false);
            QCoreApplication::sendEvent(&editor, &up);
            QWheelEvent down(QPointF(10, 10), QPointF(10, 10), QPoint(0, -120), QPoint(0, -120),
                             Qt::NoButton, Qt::ControlModifier, Qt::NoScrollPhase, false);
            QCoreApplication::sendEvent(&editor, &down);
        }
        check(editor.zoom() == 0, "M-3 Ctrl+wheel 后 SCI_GETZOOM 恒 0（不转发进引擎）");
        check(editor.fontSize() == fontBefore, "M-3 Ctrl+wheel 后 fontSize 契约不变");
        check(editor.lineHeight() == lhBefore, "M-3 Ctrl+wheel 后 lineHeight 契约不变");
        check(editor.lineHeightPx() == lhPxBefore, "M-3 Ctrl+wheel 后行框像素不变（无缩放）");
        check(fontSignals == 0 && lhSignals == 0, "M-3 Ctrl+wheel 不发 fontSize/lineHeight 信号");
        // 断块内连接（计数器块局部，防后续信号触悬垂引用）
        QObject::disconnect(&editor, &SteerScintillaEdit::fontSizeChanged, nullptr, nullptr);
        QObject::disconnect(&editor, &SteerScintillaEdit::lineHeightChanged, nullptr, nullptr);
    }

    // ---- 真引擎事件通路锚（测试缺口 2）：keyPress 字符上屏 / mousePress 光标落位 ----
    {
        QQuickWindow host;
        editor.setSize(QSizeF(320, 96));
        editor.setParentItem(host.contentItem());
        host.show();
        editor.forceActiveFocus();
        check(editor.hasActiveFocus(), "事件通路前提：挂窗持焦");
        // keyPress 'a' → 字符上屏（键事件走 event()→keyPressEvent→forwardEvent 原道）
        editor.setText(QStringLiteral(""));
        QKeyEvent aPress(QEvent::KeyPress, Qt::Key_A, Qt::NoModifier, QStringLiteral("a"));
        QCoreApplication::sendEvent(&editor, &aPress);
        check(editor.text() == QStringLiteral("a"), "真引擎 keyPress 字符上屏");
        check(editor.cursorPosition() == 1, "keyPress 后光标随字符前移");
        editor.setParentItem(nullptr);
    }
    {
        // mousePress 落位：鼠标事件直调处理器（event() 不分发合成鼠标事件），
        // 仍经 forwardEvent 真转发道。光标先在 5，点第 0 字符左缘 → 落 0
        MouseProbe probe;
        QQuickWindow host;
        probe.setSize(QSizeF(320, 96));
        probe.setParentItem(host.contentItem());
        host.show();
        probe.setText(QStringLiteral("abcdef"));
        probe.setCursorPosition(5);
        // 点线行垂直中点（y=0 在线顶边界外，SCI_POSITIONFROMPOINT 须点落行内）
        const qreal yMid = probe.lineHeightPx() / 2.0;
        const QPointF clickPos(probe.pointFromPosition(0).x(), yMid);
        QMouseEvent press(QEvent::MouseButtonPress, clickPos, clickPos, Qt::LeftButton,
                          Qt::LeftButton, Qt::NoModifier);
        probe.mousePressEvent(&press);
        check(probe.cursorPosition() == 0, "真引擎 mousePress 光标落位（从 5 移到点击处 0）");
        QMouseEvent release(QEvent::MouseButtonRelease, clickPos, clickPos, Qt::LeftButton,
                            Qt::NoButton, Qt::NoModifier);
        probe.mouseReleaseEvent(&release);
        probe.setParentItem(nullptr);
    }

    // ---- I-8：QML 抢夺失抓合成 release 清引擎选择拖拽态 ----
    {
        MouseProbe probe;
        QQuickWindow host;
        probe.setSize(QSizeF(320, 96));
        probe.setParentItem(host.contentItem());
        host.show();
        probe.setText(QStringLiteral("abcdefghij"));
        const qreal yMid = probe.lineHeightPx() / 2.0;
        const QPointF p2(probe.pointFromPosition(2).x(), yMid);
        const QPointF p6(probe.pointFromPosition(6).x(), yMid);
        const QPointF p8(probe.pointFromPosition(8).x(), yMid);
        // 左键按下@2 + 拖到@6 → 引擎捕获 + 选区 2..6（直调处理器走真转发道）
        QMouseEvent press(QEvent::MouseButtonPress, p2, p2, Qt::LeftButton, Qt::LeftButton,
                          Qt::NoModifier);
        probe.mousePressEvent(&press);
        QMouseEvent move(QEvent::MouseMove, p6, p6, Qt::NoButton, Qt::LeftButton, Qt::NoModifier);
        probe.mouseMoveEvent(&move);
        QAccessibleInterface *iface = QAccessible::queryAccessibleInterface(&probe);
        QAccessibleTextInterface *ti = iface ? iface->textInterface() : nullptr;
        int s = -1;
        int e = -1;
        if (ti) ti->selection(0, &s, &e);
        check(ti && s == 2 && e == 6, "I-8 拖拽建立选区 2..6（引擎捕获态）");
        // QML 抢夺失抓 → mouseUngrabEvent 合成左键 release 清捕获
        probe.mouseUngrabEvent();
        // 失抓后再 move@8：捕获已清，ButtonMove 不扩展选区（仍 2..6）
        QMouseEvent move2(QEvent::MouseMove, p8, p8, Qt::NoButton, Qt::NoButton, Qt::NoModifier);
        probe.mouseMoveEvent(&move2);
        if (ti) ti->selection(0, &s, &e);
        check(e == 6, "I-8 失抓合成 release 后选区不随 move 扩展（拖拽态已清）");
        probe.setParentItem(nullptr);
    }

    if (g_failures == 0) {
        std::printf("ALL PASS\n");
        return 0;
    }
    std::printf("%d FAILURES\n", g_failures);
    return 1;
}
