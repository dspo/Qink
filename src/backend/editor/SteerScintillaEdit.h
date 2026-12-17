// SteerScintillaEdit —— Composer 输入区的 Scintilla 编辑引擎包装。
//
// 架构注（偏离任务原案的实施决策）：纯 QQuickWindow 应用（QQmlApplicationEngine
// 起步）里 Qt 没有任何「QWidget 嵌进 QML 场景」的官方通路——QQuickWidget 是
// QWidget 子类，只能被 widget 层级收养，不能成为 QQuickItem 的视觉子件。故
// 本包装不用 QQuickWidget，改走「隐藏宿主 + 光栅代理」：ScintillaEditBase
// 挂在永不显示的宿主 QWidget 里，键/鼠/IME 事件按 Qt 事件原义全量转发
// （sendEvent 直送 widget 事件处理器，Scintilla 的 preedit/TentativeUndo
// 通路原样工作）。IME 候选窗定位经 ImCursorRectangle 查询转发，随 QML 光
// 标矩形走。
//
// 线程纪律（崩溃回归锚：SCINTILLA_SPLIT_FUZZ 真窗组验证，offscreen 恒 SKIP；
// CI macOS 腿 make selftest-fuzz）：QQuickPaintedItem::
// paint 跑在 QSGRenderThread，而 QWidget/Scintilla 是 GUI 线程专属——paint
// 里直调 QWidget::render 曾让 Scintilla 在渲染线程启停 caret/widen 内建
// timer（QObject::killTimer 跨线程告警）、渲染线程 dispatcher 残留悬垂
// timer 记录，最终 activateTimers 投递到已析构对象 → segfault（真机拖
// sheet 宽度必崩）。故拆成两相：updatePolish（GUI 线程）生产光栅
//（editor→QImage），paint（渲染线程）只贴图不碰引擎。光栅句柄换手经
// QMutex 互斥：GUI 产帧后 lock 内 move 进 m_raster；paint lock 内拷贝句柄
// 到局部 QImage（QImage 拷贝是原子引用计数 bump）后 unlock 贴局部——
// threaded 渲染循环 sync 后即放行 GUI 线程，两相可重叠，「sync 屏障保证
// 两相间隔」不成立，互斥换手才是正确纪律。所有引擎触点（文本/键鼠/IME/
// 几何/主题）一律经 requestRepaint()（polish+update 成对）安排光栅再生。
//
// 契约面（供 ScintillaInput.qml / Composer 集成消费，对齐原 TextEdit 语义）：
//   text             QString（UTF-16 语义；读写）
//   cursorPosition   int（UTF-16 code unit 索引，对齐 QQuickTextEdit 口径）
//   composing        bool（IME 组合态：preedit 非空置位，提交/取消复位）
//   cursorRectangle  QRectF（item 本地坐标；SuggestWidget 锚定消费面）
//   readOnly         bool
//   lineCount        int（物理行数 SCI_GETLINECOUNT，软换行不计）
//   displayLineCount int（软换行视觉行数，O(1)：末行 VISIBLEFROMDOCLINE+WRAPCOUNT）
//   clear()（可撤销：整文档目标替换入撤销栈）/insertAt(pos, text)/undo()/redo()
//   copy()/cut()/paste()/selectAll()（标准编辑族 + QKeySequence 平台快捷键道）
//   pointFromPosition(pos) → QPointF（补全锚定 helper，widget 像素 → item 坐标）
//   applyTheme(fore, back, caret, selectionBack)（Theme.dark 切换全量重发）
//
// 视觉纪律（Composer 原型）：行号 margin 全关；等宽字体 + 字号 14 + 行高
// 1.5（SCI_STYLESETSIZE + SCI_SETEXTRAASCENT/DESCENT 平分落地）；caret 即
// 焦点指示，无焦点描边（描边属 QML 包装面）。
#pragma once

#include <QElapsedTimer>
#include <QImage>
#include <QMetaObject>
#include <QMutex>
#include <QQuickPaintedItem>
#include <QRectF>
#include <QTimer>
#include <memory>

class QWidget;
class ScintillaEditBase;
class SteerScintillaEditAccessible;

class SteerScintillaEdit : public QQuickPaintedItem {
    Q_OBJECT
    QML_ELEMENT

    // UTF-16 语义文本（对齐 QQuickTextEdit；内部 UTF-8 转换收口在此）
    // QML_ELEMENT 叶子类型新属性一律 FINAL（防 QML 侧遮蔽；M-4，仓库先例
    // ThinkingLink.effort / MermaidService 同款）
    Q_PROPERTY(QString text READ text WRITE setText NOTIFY textChanged FINAL)
    Q_PROPERTY(int cursorPosition READ cursorPosition WRITE setCursorPosition NOTIFY
                   cursorPositionChanged FINAL)
    Q_PROPERTY(bool composing READ composing NOTIFY composingChanged FINAL)
    // QQuickTextEdit 同口径别名（SuggestWidget IME 守卫等 TextEdit 契约消费面
    // 直读 inputMethodComposing；与 composing 同一真源）
    Q_PROPERTY(bool inputMethodComposing READ composing NOTIFY composingChanged FINAL)
    Q_PROPERTY(QRectF cursorRectangle READ cursorRectangle NOTIFY cursorRectangleChanged FINAL)
    Q_PROPERTY(bool readOnly READ readOnly WRITE setReadOnly NOTIFY readOnlyChanged FINAL)
    Q_PROPERTY(int lineCount READ lineCount NOTIFY lineCountChanged FINAL)
    // 软换行视觉行数（O(1) 口径，高度链消费面——lineCount 是物理行数，
    // 软换行不计，长段中文会只露一行）
    Q_PROPERTY(int displayLineCount READ displayLineCount NOTIFY displayLineCountChanged FINAL)
    // 字体族/字号/行高倍数（QML 面绑 Theme.monoFont 与原型 14/1.5）
    Q_PROPERTY(
        QString fontFamily READ fontFamily WRITE setFontFamily NOTIFY fontFamilyChanged FINAL)
    Q_PROPERTY(int fontSize READ fontSize WRITE setFontSize NOTIFY fontSizeChanged FINAL)
    Q_PROPERTY(qreal lineHeight READ lineHeight WRITE setLineHeight NOTIFY lineHeightChanged FINAL)

public:
    explicit SteerScintillaEdit(QQuickItem *parent = nullptr);
    ~SteerScintillaEdit() override;

    QString text() const;
    void setText(const QString &text);

    int cursorPosition() const;
    void setCursorPosition(int position);

    bool composing() const { return m_composing; }
    QRectF cursorRectangle() const { return m_cursorRectangle; }

    bool readOnly() const;
    void setReadOnly(bool readOnly);

    // 主题色回读（applyTheme 的逆面，评审 B3 真值断言用）：SCI 读回按
    // ColourRGBA 字节序解包，round-trip 与注入色逐通道相等
    Q_INVOKABLE QColor themeForeground() const;
    Q_INVOKABLE QColor themeBackground() const;

    int lineCount() const;
    // 软换行视觉行数（property 同源 getter）：SCI_VISIBLEFROMDOCLINE(末行)
    // + SCI_WRAPCOUNT(末行)——前者是 ContractionState Partitioning 前缀和
    //（O(log 行数)、无 AutoSurface），后者只布局末行，整体 O(1) 消息数。
    // 引擎折行宽度只在 WrapLines（paint/idle）刷新，故真值点为 polish 渲染后
    // 无条件重算（值门控）＋文本变更路径即刻重算（末行编辑布局新鲜）；
    // 中段编辑的前缀和陈旧由 polish 渲染后重算兜底（五轮评审必修 2）
    Q_INVOKABLE int displayLineCount() const;

    QString fontFamily() const { return m_fontFamily; }
    void setFontFamily(const QString &family);
    int fontSize() const { return m_fontSize; }
    void setFontSize(int size);
    qreal lineHeight() const { return m_lineHeight; }
    void setLineHeight(qreal factor);

    // ---- QML 契约（Composer fire 后清空 / suggest 接受补全）----
    // clear 可撤销（整文档目标替换入撤销栈；SCI_CLEARALL 会清栈故不用）
    Q_INVOKABLE void clear();
    // pos 为 UTF-16 索引（SuggestWidget 接受面同口径）
    Q_INVOKABLE void insertAt(int pos, const QString &text);
    Q_INVOKABLE void undo();
    Q_INVOKABLE void redo();
    // 标准编辑族（专业编辑器口径：选区剪贴板语义；键盘道映射同款消息——
    // QKeySequence::StandardKey 平台判位 macOS Cmd / Win/Linux Ctrl）
    Q_INVOKABLE void copy();
    Q_INVOKABLE void cut();
    Q_INVOKABLE void paste();
    Q_INVOKABLE void selectAll();
    // QML 键道标准键匹配（与 applyEditShortcut 同 QKeySequence::StandardKey
    // 平台口径；QML 无 QKeySequence 面，判位收口 C++ 单源）。standardKey 取
    // "Undo"/"Redo"；key/modifiers 为 QML KeyEvent 的 key/modifiers 原值
    Q_INVOKABLE bool matchesStandardKey(const QString &standardKey, int key, int modifiers) const;

    // ---- 测试/台架驱动钩（真路径注入：合成 Qt 事件走同一转发通路）----
    // preedit 合成（平台 IME 等义输入；走 inputMethodEvent 原路径置 composing）
    Q_INVOKABLE void composePreedit(const QString &preedit);
    // 提交合成（组合直接落 text；空串 = 取消组合）
    Q_INVOKABLE void commitPreedit(const QString &committed);
    // Return 键合成（走 forwardEvent 原路径，QML 包装面键道断言用）
    Q_INVOKABLE void pressReturn();
    // 诊断探针（测试/台架用）：当前行框像素与首可见行
    Q_INVOKABLE int lineHeightPx() const;
    Q_INVOKABLE int firstVisibleLine() const;
    // 引擎缩放级（SCI_GETZOOM）：QML 合同面不承认运行期缩放，Ctrl+滚轮不转发
    // 进引擎（见 wheelEvent），本探针恒 0——M-3 回归锚
    Q_INVOKABLE int zoom() const;

    // ---- 补全锚定通道 ----
    // 文档位置（UTF-16 索引）→ Scintilla 像素（SCI_POINTXFROMPOSITION/
    // POINTYFROMPOSITION，逻辑像素）→ item 本地坐标。QML 面再 mapToItem(null)
    // 得场景坐标（QQuickItem 内建方法，无 widget↔QML 折算泄漏）。
    Q_INVOKABLE QPointF pointFromPosition(int position) const;

    // ---- 主题映射（Theme.dark 切换全量重发；不渐变不插值）----
    Q_INVOKABLE void applyTheme(const QColor &foreground, const QColor &background,
                                const QColor &caret, const QColor &selectionBackground);

    // ---- QQuickPaintedItem / QQuickItem 事件转发面 ----
    void paint(QPainter *painter) override;
    void geometryChange(const QRectF &newGeometry, const QRectF &oldGeometry) override;
    void itemChange(ItemChange change, const ItemChangeData &value) override;
    void updatePolish() override;

protected:
    void keyPressEvent(QKeyEvent *event) override;
    void keyReleaseEvent(QKeyEvent *event) override;
    void mousePressEvent(QMouseEvent *event) override;
    void mouseReleaseEvent(QMouseEvent *event) override;
    void mouseDoubleClickEvent(QMouseEvent *event) override;
    void mouseMoveEvent(QMouseEvent *event) override;
    void hoverMoveEvent(QHoverEvent *event) override;
    void wheelEvent(QWheelEvent *event) override;
    // QML 抢夺鼠标抓取（Flickable 拦截/兄弟 item grab）时清引擎选择拖拽态（I-8）：
    // ungrabMouse() 非虚，mouseUngrabEvent() 才是失抓通知虚钩子
    void mouseUngrabEvent() override;
    void focusInEvent(QFocusEvent *event) override;
    void focusOutEvent(QFocusEvent *event) override;
    void inputMethodEvent(QInputMethodEvent *event) override;
    QVariant inputMethodQuery(Qt::InputMethodQuery query) const override;

signals:
    void textChanged();
    void cursorPositionChanged();
    void composingChanged();
    void cursorRectangleChanged();
    void readOnlyChanged();
    void lineCountChanged();
    void displayLineCountChanged();
    void fontFamilyChanged();
    void fontSizeChanged();
    void lineHeightChanged();

private:
    // 读屏文本桥（QAccessibleTextInterface/EditableTextInterface 映射 SCI）：
    // friend 直用 send()/索引换算/refreshTransient，不扩公有契约面
    friend class SteerScintillaEditAccessible;

    // Scintilla 消息直通（内部收口，QML 不见裸消息）
    qintptr send(unsigned int message, quintptr wParam = 0, qintptr lParam = 0) const;
    // 文档 UTF-8 字节位 ↔ UTF-16 code unit 索引（QML 契约口径）
    int utf16LengthToDocPosition(int utf16Index) const;
    int docPositionToUtf16Length(int docPosition) const;
    void refreshTransient();                   // 光标矩形/文本脏位 → 属性信号 + 重绘请求
    void refreshDisplayLineCount();            // displayLineCount 重算 + 变更信号门控
    bool applyEditShortcut(QKeyEvent *event);  // 标准编辑快捷键 → SCI_* 映射
    void applyTypographicDefaults();           // 字号/行高/等宽落地（SCI_STYLESET*）
    void forwardEvent(
        QEvent *event);  // 原对象直送 ScintillaEditBase（仅 IME 路径克隆，见 inputMethodEvent）
    // GUI 线程光栅生产（updatePolish 相位）：editor → m_raster 全量重画。
    // 重绘请求一律经 requestRepaint 成对 polish+update，同帧合并防忙环
    void renderRaster();
    // 重绘总入口（线程无关，须在 GUI 线程调用）：polish+update 成对——只有
    // polish 相位才轮到 GUI 线程重产光栅，光贴图帧拿到的还是旧 m_raster
    void requestRepaint();
    // dpr 校准：画布纹理密度 = 逻辑尺寸 × contentsScale × window dpr
    //（几何变化/挂窗/dpr 变化点重算；2x retina 下纹理 2x，renderRaster 按
    // 同密度做 widget render 目标矩形换算）
    void syncCanvasDensity();
    void updateBlinkTimer();  // caret 节拍器只在可见且聚焦时跑（itemChange 驱动启停）
    qreal windowDpr() const;

    // 永不显示的宿主（ScintillaEditBase 的 widget 父链，RAII 收养）
    std::unique_ptr<QWidget> m_host;
    ScintillaEditBase *m_editor = nullptr;

    bool m_composing = false;
    QRectF m_cursorRectangle;
    QPointF m_lastMouseLocalPos;  // 最近转发鼠标的 item 本地坐标（ungrabMouse 合成 release 落点）
    int m_cursorPosition = 0;     // cursorPositionChanged 真值门控（I-3 消滚动/重绘噪声）
    int m_lineCount = 1;
    int m_displayLineCount = 1;    // displayLineCountChanged 真值门控缓存
    bool m_batchEdit = false;      // 批编辑操作面期间屏蔽 modified 回声双发（nit7）
    bool m_wrapDirtyText = false;  // 文本/预编辑变更 → refreshTransient 即刻重算
    QString m_fontFamily;
    int m_fontSize = 14;
    qreal m_lineHeight = 1.5;
    QImage m_raster;       // GUI 线程生产的光栅；与 paint 的换手经 m_rasterMutex
    QMutex m_rasterMutex;  // 光栅句柄换手锁（GUI lock 内 move 入 / paint lock 内拷贝出）
    QMetaObject::Connection m_dprWatch;  // 挂窗后的 screenChanged 观察线
    QTimer m_blinkTimer;
};
