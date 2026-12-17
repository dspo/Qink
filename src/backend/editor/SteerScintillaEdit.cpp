#include "SteerScintillaEdit.h"
#include "../boundary/ffi.h"
#include "../boundary/qt_ownership.h"

#include <QAccessible>
#include <QAccessibleEditableTextInterface>
#include <QAccessibleObject>
#include <QAccessibleTextInterface>
#include <QApplication>
#include <QColor>
#include <QCoreApplication>
#include <QFont>
#include <QFontMetrics>
#include <QFocusEvent>
#include <QHoverEvent>
#include <QInputMethodEvent>
#include <QInputMethodQueryEvent>
#include <QKeyEvent>
#include <QKeySequence>
#include <QMouseEvent>
#include <QMutexLocker>
#include <QPainter>
#include <QQuickWindow>
#include <QScreen>
#include <QWindow>
#include <QWheelEvent>

#include "Scintilla.h"
#include "ScintillaEditBase.h"

namespace {

QByteArray utf8Of(const QString &s) { return s.toUtf8(); }

} // namespace

// 读屏文本桥（评审三轮阻断 4）：QQuickPaintedItem 的 QML Accessible 附着面
// 只有 role/name/editable，无 QAccessibleTextInterface——VoiceOver 读不到
// 内容/光标/选区。本类实现文本面 + 可编辑文本面（最小完整面），全部映射
// SCI（UTF-16 语义同 text 契约）；friend 直用 send()/索引换算，不扩公有面。
// 惰性件（无 QApplication、m_editor 空）send() 恒 0、text() 空串——与既有
// 降级同口径，接口仍可读不 crash。textBefore/At/AfterOffset 用基类缺省
// 实现（小型文本编辑口径，逐字符/词边界由 text() 面推导）。
class SteerScintillaEditAccessible : public QAccessibleObject,
                                     public QAccessibleTextInterface,
                                     public QAccessibleEditableTextInterface {
public:
    explicit SteerScintillaEditAccessible(SteerScintillaEdit *edit)
        : QAccessibleObject(edit) {}

    // ---- QAccessibleInterface 基面 ----
    bool isValid() const override { return edit() != nullptr; }
    QAccessible::Role role() const override { return QAccessible::EditableText; }

    QAccessible::State state() const override
    {
        QAccessible::State st{};
        SteerScintillaEdit *e = edit();
        if (!e)
            return st;
        st.focusable = true;
        st.focused = e->hasActiveFocus();
        st.editable = !e->readOnly();
        st.selectableText = true;
        st.multiLine = true;
        st.invisible = !e->isVisible();
        st.selected = e->send(SCI_GETSELECTIONSTART) != e->send(SCI_GETSELECTIONEND);
        return st;
    }

    QString text(QAccessible::Text t) const override
    {
        SteerScintillaEdit *e = edit();
        if (!e)
            return QString();
        if (t == QAccessible::Value)
            return e->text();
        // Name/Description 取 QML Accessible 附着值：附着对象是 item 的
        // QObject 子件（QQuickAccessibleAttached），公有面经 metaobject
        // className + 动态属性可达（不引 QtQuick private 头）
        const QObjectList children = e->children();
        for (QObject *child : children) {
            if (QLatin1String(child->metaObject()->className())
                    != QLatin1String("QQuickAccessibleAttached"))
                continue;
            if (t == QAccessible::Name)
                return child->property("name").toString();
            if (t == QAccessible::Description)
                return child->property("description").toString();
        }
        return QString();
    }

    QRect rect() const override
    {
        SteerScintillaEdit *e = edit();
        if (!e || !e->window())
            return QRect();
        const QRectF scene = e->mapRectToScene(QRectF(0, 0, e->width(), e->height()));
        return QRect(e->window()->mapToGlobal(scene.topLeft().toPoint()),
            scene.size().toSize());
    }

    QAccessibleInterface *parent() const override
    {
        SteerScintillaEdit *e = edit();
        QQuickItem *p = e ? e->parentItem() : nullptr;
        return p ? QAccessible::queryAccessibleInterface(p) : nullptr;
    }
    int childCount() const override { return 0; }
    QAccessibleInterface *child(int) const override { return nullptr; }
    int indexOfChild(const QAccessibleInterface *) const override { return -1; }

    void *interface_cast(QAccessible::InterfaceType t) override
    {
        if (t == QAccessible::TextInterface)
            return static_cast<QAccessibleTextInterface *>(this);
        if (t == QAccessible::EditableTextInterface)
            return static_cast<QAccessibleEditableTextInterface *>(this);
        return QAccessibleObject::interface_cast(t);
    }

    // ---- QAccessibleTextInterface（UTF-16 偏移，同 text 契约）----
    QString text(int startOffset, int endOffset) const override
    {
        const QString t = fullText();
        const int s = qBound(0, startOffset, static_cast<int>(t.size()));
        const int end = qBound(s, endOffset, static_cast<int>(t.size()));
        return t.mid(s, end - s);
    }
    int characterCount() const override { return static_cast<int>(fullText().size()); }
    int cursorPosition() const override
    {
        SteerScintillaEdit *e = edit();
        return e ? e->cursorPosition() : 0;
    }
    void setCursorPosition(int position) override
    {
        if (SteerScintillaEdit *e = edit())
            e->setCursorPosition(position);
    }
    int selectionCount() const override
    {
        SteerScintillaEdit *e = edit();
        return e && e->send(SCI_GETSELECTIONSTART) != e->send(SCI_GETSELECTIONEND) ? 1 : 0;
    }
    void selection(int selectionIndex, int *startOffset, int *endOffset) const override
    {
        if (startOffset)
            *startOffset = 0;
        if (endOffset)
            *endOffset = 0;
        SteerScintillaEdit *e = edit();
        if (selectionIndex != 0 || !e)
            return;
        if (startOffset)
            *startOffset = e->docPositionToUtf16Length(static_cast<int>(e->send(SCI_GETSELECTIONSTART)));
        if (endOffset)
            *endOffset = e->docPositionToUtf16Length(static_cast<int>(e->send(SCI_GETSELECTIONEND)));
    }
    void addSelection(int startOffset, int endOffset) override
    {
        setSelection(0, startOffset, endOffset); // 单选区引擎：add 即 replace
    }
    void removeSelection(int selectionIndex) override
    {
        SteerScintillaEdit *e = edit();
        if (selectionIndex != 0 || !e)
            return;
        const auto caret = e->send(SCI_GETCURRENTPOS);
        e->send(SCI_SETSEL, static_cast<quintptr>(caret), caret); // 塌缩到光标 = 清选区
        e->refreshTransient();
    }
    void setSelection(int selectionIndex, int startOffset, int endOffset) override
    {
        SteerScintillaEdit *e = edit();
        if (selectionIndex != 0 || !e)
            return;
        e->send(SCI_SETSEL, static_cast<quintptr>(e->utf16LengthToDocPosition(startOffset)),
            e->utf16LengthToDocPosition(endOffset));
        e->refreshTransient();
    }
    QString attributes(int offset, int *startOffset, int *endOffset) const override
    {
        // 纯文本输入面：无富文本属性，空属性串 + 全文档范围（IA2 口径）
        Q_UNUSED(offset);
        if (startOffset)
            *startOffset = 0;
        if (endOffset)
            *endOffset = characterCount();
        return QString();
    }
    QRect characterRect(int offset) const override
    {
        SteerScintillaEdit *e = edit();
        if (!e || !e->window() || offset < 0 || offset >= characterCount())
            return QRect();
        const QPointF p = e->pointFromPosition(offset);
        const QPointF pNext = e->pointFromPosition(offset + 1);
        const QRectF local(p.x(), p.y(), qMax<qreal>(1.0, pNext.x() - p.x()),
            e->lineHeightPx());
        const QRectF scene = e->mapRectToScene(local);
        return QRect(e->window()->mapToGlobal(scene.topLeft().toPoint()),
            scene.size().toSize());
    }
    int offsetAtPoint(const QPoint &point) const override
    {
        SteerScintillaEdit *e = edit();
        if (!e || !e->window())
            return -1;
        const QPointF local = e->mapFromScene(e->window()->mapFromGlobal(point));
        // SCI_POSITIONFROMPOINT：引擎命中测试取最近文档位（不逐字符扫描）
        const auto doc = e->send(SCI_POSITIONFROMPOINT,
            static_cast<quintptr>(qRound(local.x())), static_cast<qintptr>(qRound(local.y())));
        return e->docPositionToUtf16Length(static_cast<int>(doc));
    }
    void scrollToSubstring(int startIndex, int endIndex) override
    {
        SteerScintillaEdit *e = edit();
        if (!e)
            return;
        e->send(SCI_SCROLLRANGE, static_cast<quintptr>(e->utf16LengthToDocPosition(startIndex)),
            e->utf16LengthToDocPosition(endIndex));
        e->requestRepaint();
    }

    // ---- QAccessibleEditableTextInterface（映射 SCI，走引擎撤销栈）----
    void insertText(int offset, const QString &text) override
    {
        if (SteerScintillaEdit *e = edit())
            e->insertAt(offset, text);
    }
    void deleteText(int startOffset, int endOffset) override
    {
        replaceText(startOffset, endOffset, QString());
    }
    void replaceText(int startOffset, int endOffset, const QString &text) override
    {
        SteerScintillaEdit *e = edit();
        if (!e)
            return;
        // 选区替换单 SCI 动作入撤销栈（空文本 = 删除）；modified 信号回灌
        // textChanged/refreshTransient，包装层不另发
        e->send(SCI_SETSEL, static_cast<quintptr>(e->utf16LengthToDocPosition(startOffset)),
            e->utf16LengthToDocPosition(endOffset));
        const QByteArray utf8 = utf8Of(text);
        e->send(SCI_REPLACESEL, 0, steer::boundary::ffi::intPtrValue(utf8.constData()));
    }

private:
    SteerScintillaEdit *edit() const { return qobject_cast<SteerScintillaEdit *>(object()); }
    QString fullText() const
    {
        SteerScintillaEdit *e = edit();
        return e ? e->text() : QString();
    }
};

// 工厂按 QObject 类型判别（className 预筛 + qobject_cast 验型）；
// Qt 只承诺「后装先查」，installFactory 不去重——靠构造期注册保证排在
// QtQuick 附着面工厂（库加载期注册）之后，SteerScintillaEdit 命中本桥而非
// 裸附着面；去重由构造侧的一次性哨兵承担（评审修复：原注释误称内部去重，
// 逐构造注册会让进程级工厂表随 sheet 开关无界缓增）
static QAccessibleInterface *steerScintillaEditAccessibleFactory(const QString &classname,
    QObject *object)
{
    if (classname != QLatin1String("SteerScintillaEdit"))
        return nullptr;
    auto *edit = qobject_cast<SteerScintillaEdit *>(object);
    if (!edit)
        return nullptr;
    return steer::boundary::qt::createQt<SteerScintillaEditAccessible>(edit);
}

SteerScintillaEdit::SteerScintillaEdit(QQuickItem *parent)
    : QQuickPaintedItem(parent)
{
    // 读屏工厂先于 QApplication 守卫注册：惰性件（无 widget）也须有可读
    // 接口（text 走 SCI 空转口径）。installFactory 不去重，一次性哨兵挡住
    // 逐构造重复注册（见工厂上方注）
    static bool accessibleFactoryInstalled = false;
    if (!accessibleFactoryInstalled) {
        QAccessible::installFactory(&steerScintillaEditAccessibleFactory);
        accessibleFactoryInstalled = true;
    }
    // QApplication 必须先于 widget 构造（Steer 主程即 QApplication 起步）。
    // 无 QApplication 的环境（qml 工具直跑台架 / qmltestrunner 的
    // QGuiApplication）优雅降级为惰性件：引擎面全空，send() 恒返 0，
    // 视觉由 QML 包装面（placeholder 等）兜底——不 crash 不告警。
    // 类型校验必须 qobject_cast（评审 M-2）：QApplication::instance() 只是
    // qApp 的窄化 cast 不验型，纯 QGuiApplication 进程里它仍非空，旧判空
    // 守卫穿帮后 new QWidget 直接 abort；qobject_cast 判空才真降级
    if (qobject_cast<QApplication *>(QCoreApplication::instance()) == nullptr)
        return;

    setRenderTarget(QQuickPaintedItem::Image); // 光栅画布，跨 RHI/software 后备一致

    // 永不显示的宿主：只承担 widget 树的收养与 RAII（render 不需要 show）
    m_host = std::make_unique<QWidget>();
    m_host->setAttribute(Qt::WA_DontShowOnScreen, true);
    m_editor = steer::boundary::qt::createQt<ScintillaEditBase>(m_host.get());

    // 行号/符号 margin 全关（Composer 纯输入面）
    for (int margin = 0; margin < 3; ++margin) {
        send(SCI_SETMARGINTYPEN, static_cast<quintptr>(margin), 0);
        send(SCI_SETMARGINWIDTHN, static_cast<quintptr>(margin), 0);
    }
    // Composer 无滚动条：内建 scrollbar 子件会进 render 裁剪面，整组关掉
    send(SCI_SETHSCROLLBAR, 0, 0);
    send(SCI_SETVSCROLLBAR, 0, 0);
    // 折行（原型 textarea wrap）
    send(SCI_SETWRAPMODE, static_cast<quintptr>(SC_WRAP_WORD), 0);
    send(SCI_SETWRAPVISUALFLAGS, static_cast<quintptr>(SC_WRAPVISUALFLAG_NONE), 0);
    // 撤销栈常开（Scintilla 默认开，显式声明契约）
    send(SCI_SETUNDOCOLLECTION, 1, 0);
    // tab 宽度收窄（等宽输入面惯例）
    send(SCI_SETTABWIDTH, 4, 0);

    // 排版基线：字号 14 + 行高 1.5（SCI_STYLESETSIZE 是磅值；SIZEFRACTIONAL
    // 以百分点计——SC_FONT_SIZE_MULTIPLIER=100，即 1/100 磅，14px = 14 * 75 百分点）
    applyTypographicDefaults();

    // 重绘信号面：文档变更 / 界面更新（caret、选区、滚动）都安排光栅再生
    connect(m_editor, &ScintillaEditBase::modified, this, [this](Scintilla::ModificationFlags,
        Scintilla::Position, Scintilla::Position, Scintilla::Position, const QByteArray &,
        Scintilla::Position, Scintilla::FoldLevel, Scintilla::FoldLevel) {
        // 批编辑操作面（setText/undo/redo/clear/insertAt）自发值门控信号，
        // modified 回声在此期间屏蔽防双发（五轮评审 nit7）
        if (!m_batchEdit)
            emit textChanged();
        m_wrapDirtyText = true; // 文本变更改折行布局：refreshTransient 即刻重算
        refreshTransient();
    });
    connect(m_editor, &ScintillaEditBase::updateUi, this, [this](Scintilla::Update) {
        refreshTransient();
    });
    // caret 闪烁：Scintilla 内建 caret timer 只会刷新隐藏 widget（update 落空），
    // 代理层自持节拍器按同一周期请求光栅再生（仅聚焦且无选区时有意义）。
    // 构造期不 start：节拍器只在「可见且聚焦」时跑（updateBlinkTimer，
    // itemChange 驱动）——评审修复：原恒跑在窗口关闭/失焦后仍每周期醒一次。
    // painted() 回声连接已退役（四轮评审：painted 只在 render 内发、m_painting
    // 恒 true，!m_painting 分支不可达——死代码）
    const int caretPeriod = static_cast<int>(send(SCI_GETCARETPERIOD));
    m_blinkTimer.setInterval(caretPeriod > 0 ? caretPeriod : 500);
    connect(&m_blinkTimer, &QTimer::timeout, this, [this]() {
        if (hasActiveFocus() && !m_composing)
            requestRepaint();
    });

    setAcceptedMouseButtons(Qt::LeftButton | Qt::RightButton);
    setAcceptHoverEvents(true);
    setFlag(ItemAcceptsInputMethod, true);
}

SteerScintillaEdit::~SteerScintillaEdit() = default;
// m_host 是 unique_ptr：ScintillaEditBase 是宿主子件，随宿主一并析构。

qintptr SteerScintillaEdit::send(unsigned int message, quintptr wParam, qintptr lParam) const
{
    return m_editor ? m_editor->send(message, wParam, lParam) : 0;
}

qreal SteerScintillaEdit::windowDpr() const
{
    return window() ? window()->effectiveDevicePixelRatio() : 1.0;
}

void SteerScintillaEdit::syncCanvasDensity()
{
    const qreal dpr = windowDpr();
    const QSize logical{qRound(width()), qRound(height())};
    if (logical.isEmpty() || dpr <= 0)
        return;
    // 画布物理密度显式钉死：纹理 = 逻辑 × contentsScale × dpr（不依赖 Qt
    // 缺省口径）；dpr 变化（挂窗/跨屏拖动）经同一入口收敛。密度变化请求
    // 成对 polish（重产光栅）+ 贴图帧——幂等，收敛后零成本
    const QSize physical{qRound(logical.width() * contentsScale() * dpr),
                         qRound(logical.height() * contentsScale() * dpr)};
    if (textureSize() != physical) {
        setTextureSize(physical);
        requestRepaint();
    }
}

int SteerScintillaEdit::utf16LengthToDocPosition(int utf16Index) const
{
    if (utf16Index <= 0)
        return 0;
    return static_cast<int>(send(SCI_POSITIONRELATIVECODEUNITS, 0,
        static_cast<qintptr>(utf16Index)));
}

int SteerScintillaEdit::docPositionToUtf16Length(int docPosition) const
{
    if (docPosition <= 0)
        return 0;
    return static_cast<int>(send(SCI_COUNTCODEUNITS, 0, static_cast<qintptr>(docPosition)));
}

void SteerScintillaEdit::applyTypographicDefaults()
{
    const QByteArray family = utf8Of(m_fontFamily);
    send(SCI_STYLESETFONT, static_cast<quintptr>(STYLE_DEFAULT),
        steer::boundary::ffi::intPtrValue(family.constData()));
    // 14px → 1050 百分点（SIZEFRACTIONAL 以百分点计，SC_FONT_SIZE_MULTIPLIER=100
    // 即 1/100 磅；px×75 = px×100×3/4，96dpi 下 14px = 10.5pt = 1050 百分点）
    send(SCI_STYLESETSIZEFRACTIONAL, static_cast<quintptr>(STYLE_DEFAULT),
        static_cast<qintptr>(m_fontSize * SC_FONT_SIZE_MULTIPLIER * 3 / 4));

    // 行高 1.5：基线行框取 QFontMetrics（ascent+descent，与 PlatQt 绘制同源），
    // 差值平分上下。SCI_SETEXTRAASCENT/DESCENT 是全局像素值（wParam=pixels，
    // 非 per-style——Scintilla.iface 2525/2527），勿再按 style 传参
    // 度量字体与 Scintilla 同口径（pixelSize：QFont(family, n) 是磅值，macOS
    // 72dpi 口径外不对称——PlatQt 侧 SCI_STYLESETSIZEFRACTIONAL 走 px×75 换算）
    QFont measureFont(m_fontFamily);
    measureFont.setPixelSize(m_fontSize);
    const QFontMetrics metrics(measureFont);
    const int baseHeight = metrics.ascent() + metrics.descent();
    const int targetHeight = qRound(m_fontSize * m_lineHeight);
    const int delta = targetHeight - baseHeight;
    const int extraAscent = delta > 0 ? delta / 2 : 0;
    const int extraDescent = delta > 0 ? delta - delta / 2 : 0;
    send(SCI_SETEXTRAASCENT, static_cast<quintptr>(extraAscent), 0);
    send(SCI_SETEXTRADESCENT, static_cast<quintptr>(extraDescent), 0);
    send(SCI_STYLECLEARALL, 0, 0); // default 样式广播到全部样式
}

void SteerScintillaEdit::setFontFamily(const QString &family)
{
    if (m_fontFamily == family)
        return;
    m_fontFamily = family;
    applyTypographicDefaults();
    requestRepaint();
    emit fontFamilyChanged();
}

void SteerScintillaEdit::setFontSize(int size)
{
    if (m_fontSize == size)
        return;
    m_fontSize = size;
    applyTypographicDefaults();
    requestRepaint();
    emit fontSizeChanged();
}

void SteerScintillaEdit::setLineHeight(qreal factor)
{
    if (m_lineHeight == factor)
        return;
    m_lineHeight = factor;
    applyTypographicDefaults();
    requestRepaint();
    emit lineHeightChanged();
}

QString SteerScintillaEdit::text() const
{
    // 降级模式（无 QApplication/widget）send 恒 0：未初始化缓冲读垃圾字节
    //（五轮评审必修 1；guiapp 测试 isEmpty 断言此前靠 allocator 运气）
    if (!m_editor)
        return {};
    const qintptr length = send(SCI_GETTEXTLENGTH);
    QByteArray buffer(static_cast<qsizetype>(length) + 1, Qt::Uninitialized);
    send(SCI_GETTEXT, static_cast<quintptr>(length) + 1,
        steer::boundary::ffi::intPtrValue(buffer.data()));
    return QString::fromUtf8(buffer.constData());
}

void SteerScintillaEdit::setText(const QString &text)
{
    const QString prev = this->text(); // 值门控（nit7：同值/无变化不双发信号）
    const QByteArray utf8 = utf8Of(text);
    m_batchEdit = true;
    send(SCI_BEGINUNDOACTION, 0, 0);
    send(SCI_SETTEXT, 0, steer::boundary::ffi::intPtrValue(utf8.constData()));
    send(SCI_ENDUNDOACTION, 0, 0);
    send(SCI_GOTOPOS, 0, 0);
    m_batchEdit = false;
    if (this->text() != prev) // 参数 text 阴影成员函数，须显式 this->
        emit textChanged();
    refreshTransient();
}

int SteerScintillaEdit::cursorPosition() const
{
    return docPositionToUtf16Length(static_cast<int>(send(SCI_GETCURRENTPOS)));
}

void SteerScintillaEdit::setCursorPosition(int position)
{
    const int docPos = utf16LengthToDocPosition(position);
    send(SCI_GOTOPOS, static_cast<quintptr>(docPos), 0);
    refreshTransient();
}

bool SteerScintillaEdit::readOnly() const
{
    return send(SCI_GETREADONLY) != 0;
}

void SteerScintillaEdit::setReadOnly(bool readOnly)
{
    if (this->readOnly() == readOnly)
        return;
    send(SCI_SETREADONLY, readOnly ? 1 : 0, 0);
    emit readOnlyChanged();
}

int SteerScintillaEdit::lineCount() const
{
    return static_cast<int>(send(SCI_GETLINECOUNT));
}

int SteerScintillaEdit::displayLineCount() const
{
    // 软换行视觉行数 O(1) 口径（评审三轮）：SCI_VISIBLEFROMDOCLINE(末行)
    // 返回末 doc line 首个显示行的序号（vendored ContractionState::
    // DisplayFromDoc → Partitioning 前缀和，O(log 行数)、无 AutoSurface），
    // 加 SCI_WRAPCOUNT(末行)（末行折行占的显示行数，只布局末行一次）即
    // 总视觉行数。替代旧逐 doc line 累加 WRAPCOUNT——O(行数) 次消息且
    // 每次 WrapCount 建 AutoSurface 堆分配（2000 行文档每帧 polish 重算
    // 即 2000 次 surface）。折行布局新鲜度口径不变（见头注）
    const int lastLine = qMax(0, static_cast<int>(send(SCI_GETLINECOUNT)) - 1);
    const int displayStart = static_cast<int>(
        send(SCI_VISIBLEFROMDOCLINE, static_cast<quintptr>(lastLine)));
    const int lastWrap = static_cast<int>(send(SCI_WRAPCOUNT, static_cast<quintptr>(lastLine)));
    return displayStart + lastWrap;
}

void SteerScintillaEdit::refreshDisplayLineCount()
{
    const int display = displayLineCount();
    if (display != m_displayLineCount) {
        m_displayLineCount = display;
        emit displayLineCountChanged();
    }
}

void SteerScintillaEdit::copy()
{
    // SCI_COPY 自带系统剪贴板语义（ScintillaQt::CopyToModeClipboard 直连
    // QClipboard），包装层不再碰剪贴板
    send(SCI_COPY, 0, 0);
    refreshTransient();
}

void SteerScintillaEdit::cut()
{
    send(SCI_CUT, 0, 0); // 文档变更经 modified 信号回灌 textChanged
    refreshTransient();
}

void SteerScintillaEdit::paste()
{
    send(SCI_PASTE, 0, 0);
    refreshTransient();
}

void SteerScintillaEdit::selectAll()
{
    send(SCI_SELECTALL, 0, 0);
    refreshTransient();
}

void SteerScintillaEdit::clear()
{
    // SCI_CLEARALL 会清撤销栈（外层 BEGIN/ENDUNDOACTION 救不回，评审三轮）：
    // 改整文档目标 + 空替换——删除作为普通编辑入撤销栈，fire 清空后 Cmd+Z
    // 可拿回草稿。REPLACETARGET 要求 lParam 非空（PLATFORM_ASSERT），wParam=0
    // 显式零长（非 -1 的 strlen 口径）
    static const char kEmpty[] = "";
    const QString prev = text();
    m_batchEdit = true;
    send(SCI_BEGINUNDOACTION, 0, 0);
    send(SCI_TARGETWHOLEDOCUMENT, 0, 0);
    send(SCI_REPLACETARGET, 0, steer::boundary::ffi::intPtrValue(kEmpty));
    send(SCI_ENDUNDOACTION, 0, 0);
    m_batchEdit = false;
    if (text() != prev)
        emit textChanged();
    refreshTransient();
}

void SteerScintillaEdit::insertAt(int pos, const QString &insertText)
{
    // 光标口径对齐 QQuickTextEdit.insert（五轮评审 nit6；I-4 实证 Qt 6.12.1
    // TextEdit.insert：相等态 cursor==pos 光标随插入平移，故取 >= 而非 >）：
    // 光标在插入点之前不动，在插入点之后或相等时随插入长度平移
    //（Scintilla REPLACESEL 本身留光标于插入尾，须显式回设）
    const int curBefore = cursorPosition();
    const QString prev = text();
    const int docPos = utf16LengthToDocPosition(pos);
    m_batchEdit = true;
    send(SCI_GOTOPOS, static_cast<quintptr>(docPos), 0);
    const QByteArray utf8 = utf8Of(insertText);
    send(SCI_REPLACESEL, 0, steer::boundary::ffi::intPtrValue(utf8.constData()));
    m_batchEdit = false;
    const int curAfter = curBefore >= pos
                             ? curBefore + static_cast<int>(insertText.length())
                             : curBefore;
    setCursorPosition(curAfter);
    if (text() != prev)
        emit textChanged();
    refreshTransient();
}

void SteerScintillaEdit::undo()
{
    const QString before = text();
    m_batchEdit = true;
    send(SCI_UNDO, 0, 0);
    m_batchEdit = false;
    if (text() != before)
        emit textChanged();
    refreshTransient();
}

void SteerScintillaEdit::redo()
{
    const QString before = text();
    m_batchEdit = true;
    send(SCI_REDO, 0, 0);
    m_batchEdit = false;
    if (text() != before)
        emit textChanged();
    refreshTransient();
}

int SteerScintillaEdit::lineHeightPx() const
{
    return static_cast<int>(send(SCI_TEXTHEIGHT, 0, 0));
}

int SteerScintillaEdit::firstVisibleLine() const
{
    return static_cast<int>(send(SCI_GETFIRSTVISIBLELINE));
}

int SteerScintillaEdit::zoom() const
{
    // QML 合同面不承认运行期缩放（M-3）：Ctrl+滚轮不转发，本探针恒 0
    return static_cast<int>(send(SCI_GETZOOM));
}

void SteerScintillaEdit::composePreedit(const QString &preedit)
{
    QInputMethodEvent synthesized(preedit, {});
    inputMethodEvent(&synthesized); // 原路径：TentativeStart + composing 置位
}

void SteerScintillaEdit::commitPreedit(const QString &committed)
{
    QInputMethodEvent synthesized;
    synthesized.setCommitString(committed);
    inputMethodEvent(&synthesized); // 原路径：提交落 text，composing 复位
}

void SteerScintillaEdit::pressReturn()
{
    QKeyEvent synthesized(QEvent::KeyPress, Qt::Key_Return, Qt::NoModifier,
        QStringLiteral("\r"));
    keyPressEvent(&synthesized); // 走包装层键道（含组合态吞 Return 守卫）
}

QPointF SteerScintillaEdit::pointFromPosition(int position) const
{
    const int docPos = utf16LengthToDocPosition(position);
    const int x = static_cast<int>(send(SCI_POINTXFROMPOSITION, 0, docPos));
    const int y = static_cast<int>(send(SCI_POINTYFROMPOSITION, 0, docPos));
    return QPointF(x, y);
}

// Scintilla ColourRGBA 字节序 0xAABBGGRR（R 最低字节，Geometry.h gShift=8/
// bShift=16/aShift=24）；QColor::rgba() 是 0xAARRGGBB——直传 R/B 互换（评审
// A1：近灰主题差 4 不显眼、深紫选区偏棕红）。按通道重排，alpha 保留。
static qintptr PackColour(const QColor &c) {
    // quint32 中转再转回：alpha ≥ 128 时 (int)255 << 24 超 INT_MAX，有符号
    // 左移溢出 UB（评审修复）；通道序 0xAABBGGRR 不变。
    return static_cast<qintptr>((static_cast<quint32>(c.alpha()) << 24)
        | (static_cast<quint32>(c.blue()) << 16) | (static_cast<quint32>(c.green()) << 8)
        | static_cast<quint32>(c.red()));
}

static QColor UnpackColour(qintptr v) {
    // Scintilla 样式色存不透明 RGB（读回 alpha 恒 0）——回读面恒不透明口径
    return QColor(static_cast<int>(v & 0xff), static_cast<int>((v >> 8) & 0xff),
                  static_cast<int>((v >> 16) & 0xff));
}

QColor SteerScintillaEdit::themeForeground() const {
    return UnpackColour(send(SCI_STYLEGETFORE, STYLE_DEFAULT));
}

QColor SteerScintillaEdit::themeBackground() const {
    return UnpackColour(send(SCI_STYLEGETBACK, STYLE_DEFAULT));
}

void SteerScintillaEdit::applyTheme(const QColor &foreground, const QColor &background,
    const QColor &caret, const QColor &selectionBackground)
{
    // Scintilla ColourRGBA 字节序 0xAABBGGRR（R 最低字节，Geometry.h gShift=8/
    // bShift=16/aShift=24），QColor::rgba() 是 0xAARRGGBB——直传 R/B 互换（评审
    // A1：近灰主题差 4 不显眼、深紫选区偏棕红）。按通道重排，alpha 保留。
    const auto rgb = [](const QColor &c) { return PackColour(c); };
    send(SCI_STYLESETFORE, static_cast<quintptr>(STYLE_DEFAULT), rgb(foreground));
    send(SCI_STYLESETBACK, static_cast<quintptr>(STYLE_DEFAULT), rgb(background));
    send(SCI_STYLECLEARALL, 0, 0); // 全量重发（浅深切换不插值不残留）
    send(SCI_SETCARETFORE, static_cast<quintptr>(rgb(caret)), 0);
    send(SCI_SETSELBACK, 1, rgb(selectionBackground));
    send(SCI_SETSELFORE, 0, 0); // 选区不换字色（原型口径）
    requestRepaint();
}

void SteerScintillaEdit::refreshTransient()
{
    if (!m_editor)
        return;
    QInputMethodQueryEvent query(Qt::ImCursorRectangle);
    QCoreApplication::sendEvent(m_editor, &query);
    const QRectF rect = query.value(Qt::ImCursorRectangle).toRectF();
    if (rect != m_cursorRectangle) {
        m_cursorRectangle = rect;
        emit cursorRectangleChanged();
        // IME 候选窗跟手（评审三轮）：光标矩形变化即通知平台重查
        // ImCursorRectangle（TerminalItem 光标移动同款写法）——不通知则
        // 候选窗停在旧位
        updateInputMethod(Qt::ImCursorRectangle);
    }
    const int lines = lineCount();
    if (lines != m_lineCount) {
        m_lineCount = lines;
        emit lineCountChanged();
    }
    // 光标位真值门控（I-3）：refreshTransient 由 updateUi/modified/painted
    // 等高频路径触发，滚动/重绘不改光标位时不再空发
    const int cursor = cursorPosition();
    if (cursor != m_cursorPosition) {
        m_cursorPosition = cursor;
        emit cursorPositionChanged();
    }
    // 软换行视觉行数：仅文本/预编辑脏位时重算——此路径宽度未变、Scintilla
    // 折行布局新鲜（wrapWidth 只在 WrapLines=paint/idle 刷新），计数即真值；
    // 几何宽/字体脏位走 updatePolish 渲染后重算（paint 已跑 WrapLines）
    if (m_wrapDirtyText) {
        m_wrapDirtyText = false;
        refreshDisplayLineCount();
    }
    // I-3 复核（确认无问题，不节流）：每事件 requestRepaint 的 polish()+
    // update() 皆为脏标记语义，Qt Quick 渲染循环 vsync 驱动每帧至多一次
    // polish+paint，同帧多次请求天然合并为一帧全量重绘——不存在「每事件
    // 多帧」；SCI_* 查询本身 O(行)
    // 廉价。真机 profile 如现瓶颈再议节流。
    requestRepaint();
}

void SteerScintillaEdit::requestRepaint()
{
    // polish+update 成对：只有 polish 相位轮到 GUI 线程重产光栅，单独的
    // update 只会让渲染线程贴到旧 m_raster。两者皆幂等，同帧多请求合并
    polish();
    update();
}

void SteerScintillaEdit::updatePolish()
{
    // polish 相位（GUI 线程）：先收敛密度再重产光栅。可见性豁免——不可见
    // 期间贴图面用不上新光栅，省掉整帧 render（回场 geometryChange/请求会
    // 再触发生产）。渲染刷新折行布局（paint 路径的 WrapLines 刷新 wrapWidth）
    // 后重算软换行视觉行数——几何宽/字体脏位的唯一真值点，仍在 GUI 线程
    //（两相纪律：SCN_* 查询与 QWidget::render 同相位，不触渲染线程）
    if (isVisible()) {
        // 密度幂等收敛（渲染前）：contentsScale/dpr 变化没有专属事件钩，
        // 几何/挂窗路径之外在此对账，textureSize 与光栅密度同相（2x 台架帧
        // 的 sharp_canvas_density 门曾因此停 1x）
        syncCanvasDensity();
        renderRaster();
        // 无条件重算（值门控 O(1)）：中段粘贴/undo 改折行数时前缀和要到
        // paint/idle 的 WrapLines 才刷新——refreshTransient 的「文本路径
        // 布局新鲜」只对末行编辑成立（五轮评审必修 2，B-3 残余路径）
        refreshDisplayLineCount();
    }
}

void SteerScintillaEdit::renderRaster()
{
    if (!m_editor)
        return;
    const QSize logical{qRound(width()), qRound(height())};
    if (logical.isEmpty())
        return;
    // dpr 校准（widget render 目标矩形换算）：光栅物理密度 = 逻辑 ×
    // contentsScale × dpr（textureSize 由 syncCanvasDensity 同口径钉死）。
    // 隐藏宿主 widget 的绘制原语（字形/框线）按光栅原生密度光栅化，2x 画布
    // 即 2x 字形（retina 锐利）；1x 画布缩放为 1，零开销
    const qreal density = (contentsScale() > 0 ? contentsScale() : 1.0) * windowDpr();
    QImage target{qRound(logical.width() * density),
                  qRound(logical.height() * density), QImage::Format_ARGB32_Premultiplied};
    {
        QPainter painter(&target);
        painter.scale(target.width() / qreal(logical.width()),
            target.height() / qreal(logical.height()));
        m_editor->render(&painter, QPoint(0, 0));
    }
    // 换手互斥（评审三轮）：threaded loop sync 后 GUI 即放行，本 move 与
    // paint 的读可并发——lock 内交付句柄，旧光栅引用计数归零时释放也在
    // lock 内（paint 已拷走的局部副本不受影响）
    const QMutexLocker locker(&m_rasterMutex);
    m_raster = std::move(target);
}

void SteerScintillaEdit::paint(QPainter *painter)
{
    // 渲染线程纪律（SCINTILLA_SPLIT_FUZZ 钉住的崩溃回归锚）：这里只贴
    // GUI 线程产的光栅，绝不触碰 m_editor/m_host——QWidget::render 与
    // Scintilla 的 timer 启停都在 GUI 线程完成。句柄经 m_rasterMutex 换手：
    // lock 内拷贝到局部 QImage（原子引用计数 bump），unlock 后贴局部副本，
    // GUI 线程随后可自由重产/替换 m_raster（两相可重叠，互斥保安全）
    QImage raster;
    {
        const QMutexLocker locker(&m_rasterMutex);
        raster = m_raster;
    }
    if (raster.isNull())
        return;
    painter->drawImage(QRectF(0, 0, width(), height()), raster);
}

void SteerScintillaEdit::geometryChange(const QRectF &newGeometry, const QRectF &oldGeometry)
{
    QQuickPaintedItem::geometryChange(newGeometry, oldGeometry);
    if (m_editor)
        m_editor->resize(newGeometry.size().toSize());
    // 画布密度无条件收敛（幂等）：纹理尺寸 = 逻辑 × contentsScale × dpr，宽/高
    // 任一变化都须重钉 textureSize（旧 m_layoutDirty 置脏机制已删，不再以宽度
    // 变化为门）。折行视觉行数的真值重算在 updatePolish 渲染后（wrapWidth 在
    // paint/idle 刷新），本路径只做密度对账 + 瞬态属性刷新，不在陈旧布局上空算
    syncCanvasDensity();
    refreshTransient();
    // 几何变化（含 item 本地矩形未变的平移/缩放）也须通知平台重查候选窗
    // 定位——refreshTransient 只在矩形真值变化时通知，此处兜底全几何面
    updateInputMethod(Qt::ImCursorRectangle);
}

void SteerScintillaEdit::itemChange(ItemChange change, const ItemChangeData &value)
{
    // 挂窗/换窗：即刻校准画布密度（挂窗前 window 为空、dpr 按 1 起步，
    // 挂窗后收敛真值）；换窗断开旧观察线。跨屏 dpr 漂移由 screenChanged
    // 观察线收敛（ paint 相位已不做引擎触点，逐帧核对随之迁出渲染线程）
    if (change == ItemSceneChange) {
        if (m_dprWatch)
            disconnect(m_dprWatch);
        if (value.window)
            m_dprWatch = connect(value.window, &QWindow::screenChanged, this,
                [this](QScreen *) { syncCanvasDensity(); });
        syncCanvasDensity();
    }
    // 回场（切页签/画布回场）：不可见期间 polish 豁免没产光栅，回场同帧
    // 安排生产（polish 相位先于 sync，首帧不空屏）
    if (change == ItemVisibleHasChanged && value.boolValue)
        requestRepaint();
    // caret 节拍器只在可见且聚焦时跑：可见性或焦点变化沿收敛启停
    if (change == ItemVisibleHasChanged || change == ItemActiveFocusHasChanged)
        updateBlinkTimer();
    QQuickPaintedItem::itemChange(change, value);
}

void SteerScintillaEdit::updateBlinkTimer()
{
    const bool need = isVisible() && hasActiveFocus();
    if (need && !m_blinkTimer.isActive())
        m_blinkTimer.start();
    else if (!need && m_blinkTimer.isActive())
        m_blinkTimer.stop();
}

void SteerScintillaEdit::forwardEvent(QEvent *event)
{
    if (!m_editor)
        return;
    // 鼠标事件须送 viewport()：ScintillaEditBase 是 QAbstractScrollArea，鼠标
    // 投递经 viewport→viewportEvent 才路由回 mousePress/Move/Release 处理器；
    // 直送 scroll area 本体不触发这些处理器（实证 sendEvent 本体 presses=0、
    // 送 viewport 才命中——测试缺口 2 暴露的鼠标道断链）。NoFrame + 滚动条全关
    // → viewport 与本体同几何，item 本地坐标直用。键/焦点/IME 仍送本体。
    switch (event->type()) {
    case QEvent::MouseButtonPress:
    case QEvent::MouseButtonRelease:
    case QEvent::MouseButtonDblClick:
    case QEvent::MouseMove:
        QCoreApplication::sendEvent(m_editor->viewport(), event);
        break;
    default:
        QCoreApplication::sendEvent(m_editor, event);
        break;
    }
    // 键鼠事件可能改文本/光标（含 IME 提交），统一刷新代理侧属性面
    refreshTransient();
}

bool SteerScintillaEdit::applyEditShortcut(QKeyEvent *event)
{
    // 标准编辑快捷键（选中文本 Cmd+C 等）：QQuickItem 包装不经过 QWidget 的
    // shortcut/action 通路，QML 转发面显式映射 SCI_* 消息。键位判用
    // QKeySequence::StandardKey 平台口径（macOS Cmd、Win/Linux Ctrl 同源）；
    // SCI_COPY/CUT/PASTE 由 Scintilla Qt 端口直连 QClipboard（见 copy() 注），
    // SCI_CUT/SCI_PASTE 在只读态被引擎自身拒掉
    static const struct EditShortcut {
        QKeySequence::StandardKey standard;
        unsigned int message;
    } kEditShortcuts[] = {
        { QKeySequence::Copy, SCI_COPY },
        { QKeySequence::Cut, SCI_CUT },
        { QKeySequence::Paste, SCI_PASTE },
        { QKeySequence::SelectAll, SCI_SELECTALL },
    };
    for (const EditShortcut &shortcut : kEditShortcuts) {
        if (event->matches(shortcut.standard)) {
            send(shortcut.message, 0, 0);
            refreshTransient();
            return true;
        }
    }
    return false;
}

bool SteerScintillaEdit::matchesStandardKey(const QString &standardKey, int key, int modifiers) const
{
    // QML 键道标准键判位（评审三轮：包装面不再拼死 Ctrl/Meta 修饰符）：
    // 与 applyEditShortcut 同 QKeySequence::StandardKey 平台口径（macOS Cmd、
    // Win/Linux Ctrl；Redo 含 Ctrl+Shift+Z 与 Ctrl+Y 双绑定）
    static const struct NamedStandardKey {
        const char *name;
        QKeySequence::StandardKey standard;
    } kNamedKeys[] = {
        { "Undo", QKeySequence::Undo },
        { "Redo", QKeySequence::Redo },
    };
    for (const NamedStandardKey &entry : kNamedKeys) {
        if (standardKey == QLatin1String(entry.name)) {
            const QKeyEvent probe(QEvent::KeyPress, key,
                static_cast<Qt::KeyboardModifiers>(modifiers));
            return probe.matches(entry.standard);
        }
    }
    return false;
}

void SteerScintillaEdit::keyPressEvent(QKeyEvent *event)
{
    if (!hasActiveFocus()) {
        QQuickPaintedItem::keyPressEvent(event);
        return;
    }
    // IME 双守卫之引擎半边：组合中 Return/Enter 不进引擎（防敲定误换行/误发；
    // 提交走 inputMethodEvent 的 commitString 通路，与键道无涉）
    if (m_composing && (event->key() == Qt::Key_Return || event->key() == Qt::Key_Enter)) {
        event->accept();
        return;
    }
    // 标准编辑快捷键（Copy/Cut/Paste/SelectAll）；组合态守卫忽略（与 Return
    // 守卫同纪律：组合中不映射，事件照旧走引擎转发道）
    if (!m_composing && applyEditShortcut(event)) {
        event->accept();
        return;
    }
    forwardEvent(event);
    event->accept();
}

void SteerScintillaEdit::keyReleaseEvent(QKeyEvent *event)
{
    if (!hasActiveFocus()) {
        QQuickPaintedItem::keyReleaseEvent(event);
        return;
    }
    forwardEvent(event);
}

void SteerScintillaEdit::mousePressEvent(QMouseEvent *event)
{
    forceActiveFocus(Qt::MouseFocusReason); // 点击即持焦（caret 即焦点指示）
    m_lastMouseLocalPos = event->position();
    forwardEvent(event);
    event->accept();
}

void SteerScintillaEdit::mouseReleaseEvent(QMouseEvent *event)
{
    forwardEvent(event);
    event->accept();
}

void SteerScintillaEdit::mouseDoubleClickEvent(QMouseEvent *event)
{
    forwardEvent(event);
    event->accept();
}

void SteerScintillaEdit::mouseMoveEvent(QMouseEvent *event)
{
    m_lastMouseLocalPos = event->position();
    forwardEvent(event);
    event->accept();
}

void SteerScintillaEdit::mouseUngrabEvent()
{
    // I-8：QML 抢夺鼠标抓取（Flickable 拦截滚动/兄弟 item grabMouse）时本 item
    // 失抓，但引擎已收 mousePress/mouseMove 进入选择拖拽态（Scintilla ButtonDown）
    // ——永远等不到 mouseRelease，选区悬挂、后续转发 move 误扩展。合成左键
    // release 直送引擎清拖拽态（落点取最近转发鼠标位，保留用户已拖到的选区），
    // 再走基类失抓簿记。无引擎（降级件）空转。ungrabMouse() 非虚，失抓通知
    // 走 mouseUngrabEvent() 虚钩子。
    if (m_editor) {
        QMouseEvent release(QEvent::MouseButtonRelease, m_lastMouseLocalPos,
            m_lastMouseLocalPos, Qt::LeftButton, Qt::NoButton, Qt::NoModifier);
        forwardEvent(&release);
    }
    QQuickPaintedItem::mouseUngrabEvent();
}

void SteerScintillaEdit::hoverMoveEvent(QHoverEvent *event)
{
    forwardEvent(event);
    QQuickPaintedItem::hoverMoveEvent(event);
}

void SteerScintillaEdit::wheelEvent(QWheelEvent *event)
{
    // M-3：Ctrl+滚轮不转发进隐藏引擎。vendored ScintillaEditBase::wheelEvent
    // 读 QApplication::keyboardModifiers() 判 Ctrl → SCI_ZOOMIN/OUT（剥事件修饰
    // 符再转发也拦不住——引擎读全局修饰态而非事件修饰符），运行期缩放会静默
    // 破坏 fontSize/lineHeight 契约（无信号、缓存不动、跨 STYLECLEARALL 持久）。
    // QML 合同面不承认运行期缩放：Ctrl 修饰时吞掉事件（不缩放也不滚动），
    // SCI_GETZOOM 恒 0（zoom() 探针锚）；无 Ctrl 照旧转发滚动。macOS 上
    // Qt::ControlModifier 即 Cmd，与引擎判位同口径。
    if (event->modifiers() & Qt::ControlModifier) {
        event->accept();
        return;
    }
    forwardEvent(event);
    event->accept();
}

void SteerScintillaEdit::focusInEvent(QFocusEvent *event)
{
    forwardEvent(event);
    QQuickPaintedItem::focusInEvent(event);
}

void SteerScintillaEdit::focusOutEvent(QFocusEvent *event)
{
    forwardEvent(event);
    QQuickPaintedItem::focusOutEvent(event);
}

void SteerScintillaEdit::inputMethodEvent(QInputMethodEvent *event)
{
    if (!m_editor)
        return;
    // IME 双守卫（守卫半边在本包装）：preedit 非空 = 组合中；提交/取消 = 空跑
    // 复位。ScintillaEditBase::inputMethodEvent 的 TentativeStart/TentativeUndo
    // 通路照常吃转发事件。
    const bool nowComposing = !event->preeditString().isEmpty();
    QInputMethodEvent forwarded(event->preeditString(), event->attributes());
    forwarded.setCommitString(event->commitString(),
        event->replacementStart(), event->replacementLength());
    QCoreApplication::sendEvent(m_editor, &forwarded);
    if (m_composing != nowComposing) {
        m_composing = nowComposing;
        emit composingChanged();
    }
    // preedit tentative 文本参与折行布局（宽度未变 → 布局新鲜），即刻重算
    m_wrapDirtyText = true;
    refreshTransient();
}

QVariant SteerScintillaEdit::inputMethodQuery(Qt::InputMethodQuery query) const
{
    // ImEnabled 必须答真：ScintillaEditBase 未处理该查询（default 空变体会让
    // 平台输入上下文当编辑器不可输入，跳过 IME 装配）
    if (query == Qt::ImEnabled)
        return true;
    if (!m_editor)
        return QVariant();
    QInputMethodQueryEvent forwarded(query);
    QCoreApplication::sendEvent(m_editor, &forwarded);
    return forwarded.value(query);
}
