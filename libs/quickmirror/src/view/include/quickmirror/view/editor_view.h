// QuickMirror EditorView — Steer.app 本仓代码（libs/quickmirror，见其 README.md）。
// QML 集成面（本仓宿主定制）：
//   - 可注入过滤器 keyHandler（键位）/ mouseHandler（鼠标按下），返回 true 消费事件；
//   - Q_PROPERTY：syntaxHighlightingEnabled / autoCloseEnabled / inputMethodComposing /
//     lineHeightPx（NOTIFY）；
//   - Q_INVOKABLE：applyThemeColors() / foregroundColor / 编辑族 clear/insertAt/undo/redo/
//     copy/cut/paste/selectAll；insertAt 用 non-joinable userEvent "input.insert"；
//   - setText 在 GUI 线程先量测可见行再发度量信号（QML 高度链）。
// M1.5 视图层：EditorView（QQuickItem）——状态集成、渲染骨架、输入接线与读屏（V4）。
//
// 范围：EditorState + DisplayMap（已有）+ QSGTextNode 视口虚拟化 + 光标/选区
// + 坐标映射 + 键盘/鼠标/IME/剪贴板/undo-redo + QAccessible 读屏。示例属 V5。
//
// 渲染与坐标口径移植自 src/spike/spike_text_item.cpp（M0 已验证的
// QSGTextNode 视口虚拟化方案，本仓库自有代码）：
// - 每个文档行一个惰性创建的 QTextLayout（缓存），只把可见视觉行经
//   QSGTextNode::addTextLayout 提交；
// - 光标用 QSGGeometryNode + QSGFlatColorMaterial 绘制，高度取所在视觉行的
//   QTextLine 行高（字体行框），不随 lineHeight factor 拉伸；
// - 行高 rowPitch = QFontMetricsF(font).height() * lineHeight；
// - 文档行 ↔ 视觉行的双坐标来自 DisplayMap，行内「列 ↔ 视觉行」由与测量
//   同源同参的 QTextLayout 决定（保证 point↔position 往返一致）。
//
// 文本不可变：所有写路径最终经 adoptTransaction(const Transaction&) 采纳
// 事务（dispatch(TransactionSpec) 是其 spec 形态的便捷入口）；setText 重建
// EditorState 与 DisplayMap，写属性光标走一次 selection 事务。
//
// M2/S3 增补（docs/design/m2-editor-v0.md §5–§6）：
// - 行号 gutter（视图内绘制；gutterVisible 可关；宽度按最大行号位数自适应，
//   内容宽度扣除 gutter，位数变化重设 DisplayMap 宽度并失效布局）；
// - 查找/替换 API（v0 在视图层：匹配全量、格式只作用于可见行）；
// - 渲染格式合并入口 applyLineFormats()：先写语法前景色，再追加搜索背景
//   （M2/S2 起两者合并；见下方 S2 增补）。
//
// M2/S2 增补（设计稿 §4）：
// - 语法高亮：每视图一份 SyntaxDocument（视图缓存，不进 EditorState）；文档
//   事务先入队，16ms single-shot 定时器按序重放（flushSyntax 可立即重放）；
// - 内置 light/dark 主题（SyntaxTheme）：背景/正文/选区/gutter/搜索配色；
//   背景用场景图矩形节点画在文字节点之前；
// - 可见文档行 ± 40 的高亮缓存（键：首行、末行、语法版本），滚动时按新视口
//   重建；formatsForLine 先写语法前景色、再追加搜索背景（后写入者覆盖）。
//
// M2/S4 增补（设计稿 §7）：
// - 括号匹配高亮：维护光标处（或紧邻左侧）括号的配对位置，仅以背景色标出
//   两个括号字符；语法落后（16ms 去抖窗口）/ 组合输入 / 非空选区时不显示；
//   光标、选区、文档与 flushSyntax 后重算。
// - 自动闭合（简单规则，不做语言感知）：([{ 与引号补对、选区包裹、闭合符
//   跳过、空配对一次退格删两个；单次事务（一次 undo 撤销整对）。
//
// M2/S5b 增补（设计稿 §8）：
// - 折叠状态 m_folds 是「文档行闭区间」集合：首行为可见锚点、末行为折叠尾，
//   每次变化下发 DisplayMap::setFoldedLines；折叠集合保留用户意图，语法树
//   变化不主动丢弃（仅丢弃越界或已不成立的区间）。
// - gutter 折叠标记区（14px）画 ▾/▸，点击命中折叠锚点切换；正文点击不受影响。
// - 文档事务后重映射折叠（变更触及隐藏行即展开该折叠）；光标/选区进入隐藏
//   行（含 goToLine、搜索跳转）自动展开包含它的折叠。
#pragma once

#include <quickmirror/core/changeset.h>
#include <quickmirror/core/state.h>
#include <quickmirror/syntax/syntax_document.h>
#include <quickmirror/view/decorations.h>
#include <quickmirror/view/display_map.h>
#include <quickmirror/view/syntax_theme.h>

#include <QColor>
#include <QFont>
#include <QHash>
#include <QJSValue>
#include <QPair>
#include <QPointF>
#include <QQuickItem>
#include <QRectF>
#include <QSet>
#include <QString>
#include <QStringList>
#include <QTextLayout>
#include <QTimer>
#include <QVariantList>
#include <QVariantMap>
#include <QtQmlIntegration/qqmlintegration.h>

#include <algorithm>
#include <functional>
#include <optional>
#include <utility>
#include <vector>

class QFocusEvent;
class QSGClipNode;
class QSGGeometryNode;
class QSGTextNode;
class QInputMethodEvent;
class QKeyEvent;
class QMouseEvent;
class QWheelEvent;

namespace quickmirror::view {

class EditorViewAccessible;
class SharedEditorState;

class EditorView : public QQuickItem
{
    Q_OBJECT
    QML_ELEMENT

    Q_PROPERTY(QString text READ text WRITE setText NOTIFY textChanged FINAL)
    // live 文本：含 IME preedit 的当前文档（text() 保留剔除 preedit 的读屏/兼容口径）。
    Q_PROPERTY(QString liveText READ liveText NOTIFY liveTextChanged FINAL)
    Q_PROPERTY(int cursorPosition READ cursorPosition WRITE setCursorPosition NOTIFY
                   cursorPositionChanged FINAL)
    Q_PROPERTY(int selectionStart READ selectionStart NOTIFY selectionChanged FINAL)
    Q_PROPERTY(int selectionEnd READ selectionEnd NOTIFY selectionChanged FINAL)
    Q_PROPERTY(bool composing READ composing NOTIFY composingChanged FINAL)
    Q_PROPERTY(int lineCount READ lineCount NOTIFY lineCountChanged FINAL)
    Q_PROPERTY(int displayLineCount READ displayLineCount NOTIFY displayLineCountChanged FINAL)
    Q_PROPERTY(QRectF cursorRectangle READ cursorRectangle NOTIFY cursorRectangleChanged FINAL)
    Q_PROPERTY(
        QString fontFamily READ fontFamily WRITE setFontFamily NOTIFY fontFamilyChanged FINAL)
    Q_PROPERTY(int fontSize READ fontSize WRITE setFontSize NOTIFY fontSizeChanged FINAL)
    Q_PROPERTY(qreal lineHeight READ lineHeight WRITE setLineHeight NOTIFY lineHeightChanged FINAL)
    // 行框像素高度（字体度量行高 × lineHeight）；随字体/字号/行高重发。
    Q_PROPERTY(qreal lineHeightPx READ lineHeightPx NOTIFY lineHeightPxChanged FINAL)
    Q_PROPERTY(qreal contentHeight READ contentHeight NOTIFY contentHeightChanged FINAL)
    Q_PROPERTY(qreal contentY READ contentY WRITE setContentY NOTIFY contentYChanged FINAL)
    Q_PROPERTY(bool readOnly READ readOnly WRITE setReadOnly NOTIFY readOnlyChanged FINAL)
    // 光标闪烁（有焦点时按 QGuiApplication::styleHints()->cursorFlashTime 闪烁；关闭则恒亮）。
    Q_PROPERTY(bool cursorBlinkEnabled READ cursorBlinkEnabled WRITE setCursorBlinkEnabled NOTIFY
                   cursorBlinkEnabledChanged FINAL)
    Q_PROPERTY(bool gutterVisible READ gutterVisible WRITE setGutterVisible NOTIFY
                   gutterVisibleChanged FINAL)
    Q_PROPERTY(int searchMatchCount READ searchMatchCount NOTIFY searchMatchesChanged FINAL)
    Q_PROPERTY(int currentMatchIndex READ currentMatchIndex NOTIFY searchMatchesChanged FINAL)
    Q_PROPERTY(QColor searchHighlightColor READ searchHighlightColor WRITE setSearchHighlightColor
                   NOTIFY searchHighlightColorChanged FINAL)
    Q_PROPERTY(QString theme READ theme WRITE setTheme NOTIFY themeChanged FINAL)
    Q_PROPERTY(QColor backgroundColor READ backgroundColor NOTIFY themeChanged FINAL)
    Q_PROPERTY(QColor foregroundColor READ foregroundColor NOTIFY themeChanged FINAL)
    Q_PROPERTY(bool syntaxBusy READ syntaxBusy NOTIFY syntaxBusyChanged FINAL)
    Q_PROPERTY(bool syntaxHighlightingEnabled READ syntaxHighlightingEnabled WRITE
                   setSyntaxHighlightingEnabled NOTIFY syntaxHighlightingEnabledChanged FINAL)
    Q_PROPERTY(bool autoCloseEnabled READ autoCloseEnabled WRITE setAutoCloseEnabled NOTIFY
                   autoCloseEnabledChanged FINAL)
    // QQuickTextEdit 同口径别名：组合输入态（与 composing 同一真源）。
    Q_PROPERTY(bool inputMethodComposing READ composing NOTIFY composingChanged FINAL)
    // QML 键位过滤器：function(event) -> bool（event 含 key/modifiers/text）。
    // 返回 true 消费事件；在 C++ setKeyHandler 之后、内置键位之前运行。
    Q_PROPERTY(QJSValue keyHandler READ keyHandler WRITE setQmlKeyHandler NOTIFY keyHandlerChanged
                   FINAL)
    // QML 鼠标过滤器：function(event) -> bool（event 含 button/modifiers/x/y）。
    // 返回 true 消费事件；在一切内置鼠标处理之前运行，false 则继续内置行为
    // （选区、折叠标记、装饰点击）。空 handler 等价于无拦截。
    Q_PROPERTY(QJSValue mouseHandler READ mouseHandler WRITE setQmlMouseHandler NOTIFY
                   mouseHandlerChanged FINAL)

public:
    explicit EditorView(QQuickItem* parent = nullptr);
    ~EditorView() override;

    // ---- QML 表面（对齐 spike 属性集；IME 相关钩子属 V3）----

    [[nodiscard]] QString text() const;
    [[nodiscard]] QString liveText() const;
    void setText(const QString& text);

    // ---- 轻量文档查询（O(log N) / 行级，不物化整篇文本）----
    // 位置与 LSP 口径一致：0-based line / UTF-16 col；越界位置夹取到 [0, length]。
    // 文档长度（rope，不含整篇拷贝）。
    [[nodiscard]] int documentLength() const;
    // pos 所在行的 0-based 行号与行内列。
    [[nodiscard]] QPair<int, int> lineColAt(int pos) const;
    // pos 所在行的正文（不含换行）。
    [[nodiscard]] QString lineTextAt(int pos) const;
    // 光标前当前词前缀（标识符字符：字母/数字/_/$；用于补全过滤）。
    [[nodiscard]] QString wordPrefixAt(int pos) const;
    // LSP 0-based line/col → 文档偏移；越界行返回文档末尾。
    [[nodiscard]] int offsetForPosition(int line, int col) const;

    [[nodiscard]] int cursorPosition() const;
    void setCursorPosition(int pos);

    [[nodiscard]] int selectionStart() const;
    [[nodiscard]] int selectionEnd() const;

    // 组合输入：对外 text() / 读屏文本剔除 preedit 区间（设计稿 §6）。
    [[nodiscard]] bool composing() const { return m_preeditLength > 0; }

    [[nodiscard]] int lineCount() const;
    [[nodiscard]] int displayLineCount() const;

    [[nodiscard]] QRectF cursorRectangle() const;

    [[nodiscard]] QString fontFamily() const { return m_font.family(); }
    void setFontFamily(const QString& family);
    [[nodiscard]] int fontSize() const { return m_font.pixelSize(); }
    void setFontSize(int size);
    [[nodiscard]] qreal lineHeight() const { return m_lineHeight; }
    void setLineHeight(qreal factor);

    [[nodiscard]] qreal contentHeight() const;
    [[nodiscard]] qreal contentY() const { return m_contentY; }
    void setContentY(qreal y);

    // V2 只影响属性值，不拦编辑（编辑入口 V3 才接）。
    [[nodiscard]] bool readOnly() const { return m_readOnly; }
    void setReadOnly(bool readOnly);

    // ---- 行号 gutter（设计稿 §5）----
    // gutter 宽度 = 左右 padding + 折叠标记预留 + 最大行号位数 × 数字宽；
    // 内容宽度扣除 gutter。默认显示；关闭时行号不画，正文从 padding 开始。
    [[nodiscard]] bool gutterVisible() const { return m_gutterVisible; }
    void setGutterVisible(bool visible);

    // 光标闪烁开关（Theme.reduceMotion 等由宿主决定）；缺省开。诊断面
    // cursorVisible() 给出当前相位（无焦点时恒 true）。
    [[nodiscard]] bool cursorBlinkEnabled() const { return m_cursorBlinkEnabled; }
    void setCursorBlinkEnabled(bool enabled);
    [[nodiscard]] bool cursorVisible() const { return m_cursorOn; }

    // 文档行（0-based）的正文行矩形：x 含 gutter 偏移，y 已扣 contentY，
    // 宽度为可用内容宽度，高度覆盖该行全部视觉行。
    Q_INVOKABLE QRectF lineRect(int docLine) const;
    // 1-based 行号 → 0-based 文档行（越界夹取到 [0, lineCount-1]）。
    Q_INVOKABLE int docLineAtLineNumber(int lineNumber) const;
    // 1-based 行号：光标到该行行首、选区折叠、滚入视口（越界夹取）。
    // 目标行若被折叠隐藏，先展开包含它的折叠（与搜索跳转同口径）。
    Q_INVOKABLE void goToLine(int lineNumber);

    // ---- 折叠（M2/S5b，设计稿 §8）----
    // 切换文档行 docLine 的折叠：该行已是折叠锚点则展开；否则按语法折叠范围
    // （先 flushSyntax，避免使用落后树）折叠以该行为首行的区间；不可折叠
    // 则 no-op。折叠区间是文档行闭区间，首行（锚点）始终可见。
    Q_INVOKABLE void toggleFold(int docLine);
    // 折叠全部语法可折叠范围；unfoldAll 清空全部折叠。
    Q_INVOKABLE void foldAll();
    Q_INVOKABLE void unfoldAll();
    // docLine 是否为已折叠区间的锚点（折叠起点）。
    Q_INVOKABLE bool isFolded(int docLine) const;
    // docLine 是否为语法可折叠范围的起点（gutter 标记与 toggleFold 的依据）。
    // 语法树落后（16ms 去抖窗口）时按最近一次 flush 的结果。
    Q_INVOKABLE bool isFoldable(int docLine) const;

    // ---- 查找/替换（设计稿 §6；v0 在视图层，查找是只读操作，替换走事务）----
    // 以 query 搜索并跳到 from 起（forward）或 from 前（backward）的首个匹配；
    // 返回匹配起点（-1 无）。空查询清空匹配并返回 -1。组合输入期间不生效
    // （返回 -1，避免 preedit 暂态坐标错位）。
    Q_INVOKABLE int find(const QString& query, bool caseSensitive = false, bool regex = false,
                         int from = 0, bool forward = true, bool wrap = true);
    // 沿用上次查询与选项：从当前选区末尾（下一个）/开头（上一个）继续。
    Q_INVOKABLE int findNext();
    Q_INVOKABLE int findPrevious();
    // 清空查询与匹配（不动选区）。
    Q_INVOKABLE void clearSearch();
    [[nodiscard]] int searchMatchCount() const { return static_cast<int>(m_matches.size()); }
    // 当前匹配下标（-1 = 无）。
    [[nodiscard]] int currentMatchIndex() const { return m_currentMatch; }

    // 当前匹配以 text 替换，随后跳到下一个匹配；返回是否发生替换
    // （无当前匹配 / readOnly / 组合输入中为 false）。
    Q_INVOKABLE bool replaceCurrent(const QString& text);
    // 全部匹配以 text 替换（单次事务多变更，userEvent="input.replace"；
    // 一次 undo 全部回退）。返回替换数（readOnly / 组合输入中为 0）。
    Q_INVOKABLE int replaceAll(const QString& text);

    [[nodiscard]] QColor searchHighlightColor() const { return m_searchHighlightColor; }
    void setSearchHighlightColor(const QColor& color);

    // ---- 语法高亮主题（M2/S2，设计稿 §4）----
    // 主题名 "light" / "dark"；非法值忽略并保持原主题。切主题会同步
    // searchHighlightColor（显式 setSearchHighlightColor 的覆盖只持续到下次切主题）。
    [[nodiscard]] QString theme() const { return m_theme.name; }
    void setTheme(const QString& name);
    // 主题背景色（只读；QML 外层垫底色用）。主题变化与 theme 同发 themeChanged。
    [[nodiscard]] QColor backgroundColor() const { return m_theme.background; }
    [[nodiscard]] QColor foregroundColor() const { return m_foreground; }

    // 自定义主题色（消费方令牌注入）：覆盖内置 light/dark 的背景/正文/选区，
    // 退出内置主题名（theme 读回 "custom"）。setTheme("light"|"dark") 可恢复。
    Q_INVOKABLE void applyThemeColors(const QColor& background, const QColor& foreground,
                                      const QColor& selectionBackground,
                                      const QColor& selectionForeground);

    // 立即按序重放全部待解析事务并重建可见窗口高亮缓存（测试/确定性渲染用；
    // 平时由 16ms single-shot 定时器调用）。
    Q_INVOKABLE void flushSyntax();
    // 是否有尚未应用的文档事务（状态栏/测试探针）。
    [[nodiscard]] bool syntaxBusy() const { return !m_pendingSyntaxChanges.empty(); }

    // 仅测试探针：对当前可见文档行走一遍渲染使用的格式合并，回读布局里
    // 实际生效的 FormatRange（供 tests/view 断言搜索背景与语法前景，不参与业务）。
    // 每条含 kind（syntax/search）、docLine、start、length、foreground；语法
    // 片段另有 capture（按 span 反查），搜索片段另有 background。
    Q_INVOKABLE QVariantList debugVisibleFormats() const;

    Q_INVOKABLE QPointF pointFromPosition(int pos) const;
    Q_INVOKABLE int positionFromPoint(const QPointF& point) const;
    // 行框像素高度（rowPitch = 字体度量行高 × lineHeight）；Q_PROPERTY
    // lineHeightPx 的 getter（QML 高度链直接绑定属性，依赖可追踪）。
    [[nodiscard]] qreal lineHeightPx() const;

    // 编辑器级编辑族（QML/宿主直调；与内置键道同语义）。
    Q_INVOKABLE void clear();
    Q_INVOKABLE void insertAt(int pos, const QString& text);
    // 事务级区间替换（补全/选区编辑用）：保留 undo/折叠，一次事务、光标落替换文本末尾。
    Q_INVOKABLE void replaceRange(int from, int to, const QString& text);
    Q_INVOKABLE void undo();
    Q_INVOKABLE void redo();
    Q_INVOKABLE void copy();
    Q_INVOKABLE void cut();
    Q_INVOKABLE void paste();
    Q_INVOKABLE void selectAll();

    // 组合输入测试钩（与 src/spike 同口径）：composePreedit 构造
    // QInputMethodEvent（preedit 路径），commitPreedit 走 commit 路径
    // （空串 = 取消组合）。
    Q_INVOKABLE void composePreedit(const QString& preedit, int caretInPreedit = -1);
    Q_INVOKABLE void commitPreedit(const QString& committed);

    // ---- 文档同步（QM-002）----
    // 应用外部（后端/协作者）变更集：changes 坐标基于当前文档，要求
    // changes.length() == 当前文档长度；selection 是变更后文档的选区；
    // addToHistory=false 时不记入本地 undo 历史；filter 直传事务 filter 开关
    //（false 跳过 changeFilter/transactionFilter）。成功时按普通事务采纳并
    // 返回 true；长度不符或选区越界时状态不变并返回 false。
    // 不发射 changesCommitted（外部应用不回显给变更来源）。
    [[nodiscard]] bool applyChanges(const ChangeSet& changes, const EditorSelection& selection,
                                    bool addToHistory = true, bool filter = false);

    // ---- 多视图共享文档（QM-BASE-4）----
    // 通过 SharedEditorState::attach(view) 加入共享组：文档内容与事务在组内
    // 同步，选区按事务映射、视口/滚动保持独立。sharedDocumentChanged 供共享
    // 组广播，正常使用无需手工连接。
    [[nodiscard]] SharedEditorState* sharedState() const { return m_sharedState; }

    // ---- 装饰 API（QM-003 / QM-005）----
    // 按 source id 管理：只替换该 source 对应的类别（其他 source 保持）；
    // 绘制由视图统一完成，与语法高亮/搜索/选区/折叠共存。装饰不进入
    // EditorState/undo 历史；消费方负责在文档/事件变化时更新。
    void setMarkDecorations(const QString& source, const std::vector<MarkDecoration>& marks);
    void setLineDecorations(const QString& source, std::vector<LineDecoration> lines);
    void setGutterDecorations(const QString& source, std::vector<GutterDecoration> marks);
    // inlay hint 注入布局文本（影响换行/命中/光标几何）；widget 作为只读
    // 覆盖层绘制（inline 贴文档位置 / block 占整行画在行下），点击命中触发回调。
    void setInlayDecorations(const QString& source, std::vector<InlayDecoration> inlays);
    void setWidgetDecorations(const QString& source, std::vector<WidgetDecoration> widgets);
    // 源间绘制优先级（默认 0；大者后绘制覆盖在上，同级按 source 字典序稳定）。
    void setDecorationPriority(const QString& source, int priority);
    void clearDecorations(const QString& source);
    // 开关内置 C++ 语法高亮（QM-BASE-2/多语言：消费方可改用外部高亮数据以
    // Foreground mark 注入，避免与内置语法颜色冲突）。
    [[nodiscard]] bool syntaxHighlightingEnabled() const { return m_syntaxHighlightingEnabled; }
    void setSyntaxHighlightingEnabled(bool enabled);
    // 自动闭合括号/引号开关（默认开；聊天输入等纯文本场景可关）。
    [[nodiscard]] bool autoCloseEnabled() const { return m_autoCloseEnabled; }
    void setAutoCloseEnabled(bool enabled);

    // ---- 联动临时编辑会话（通用原语，供就地 rename 等扩展）----
    // begin：primary 作为可编辑主范围（预选中），linked 为同步镜像的其他范围；
    // 会话内只允许修改 primary 内文本，修改会以同一文本镜像到所有 linked 范围，
    // 且整个会话的编辑不进入 undo 历史。end/cancel：先恢复全部范围的原始文本
    // 再结束，返回输入过的新文本（cancel 等价于忽略返回值）。会话结束前外部
    // 选区离开 primary、或在 primary 外发生编辑会发出 linkedEditExitRequested。
    [[nodiscard]] bool linkedEditActive() const { return m_linkedEditActive; }
    [[nodiscard]] int linkedEditPrimaryFrom() const { return m_linkedFrom; }
    [[nodiscard]] int linkedEditPrimaryTo() const { return m_linkedTo; }
    [[nodiscard]] QString linkedEditTypedName() const;
    void beginLinkedEdit(int primaryFrom, int primaryTo,
                         std::vector<std::pair<int, int>> linkedRanges);
    // 用 text 替换 primary 当前文本并镜像到所有 linked 范围（如选择建议名称），
    // 选区覆盖新文本；同样不进入 undo 历史。会话未激活/只读/IME 组合中返回 false。
    Q_INVOKABLE bool setLinkedEditText(const QString& text);
    Q_INVOKABLE QString endLinkedEdit();
    Q_INVOKABLE QString cancelLinkedEdit();
    // 测试/调试探针：当前视口内实际绘制的装饰矩形（与场景几何同源）。
    Q_INVOKABLE QVariantList debugDecorationRects() const;
    // 测试/调试探针：内部缓存与渲染结构计数（不改变现有 debug API 语义）。
    Q_INVOKABLE QVariantMap debugCacheStats() const;

    // ---- 键位处理器扩展点（QM-004）----
    // 在一切内置键位处理之前调用；返回 true 表示事件已消费（内置行为跳过），
    // false 则继续走内置键位。空 handler 等价于无拦截（clearKeyHandler）。
    using KeyHandler = std::function<bool(QKeyEvent*)>;
    void setKeyHandler(KeyHandler handler);
    void clearKeyHandler();
    [[nodiscard]] bool hasKeyHandler() const { return static_cast<bool>(m_keyHandler); }
    [[nodiscard]] QJSValue keyHandler() const { return m_qmlKeyHandler; }
    void setQmlKeyHandler(const QJSValue& handler);

    // ---- 鼠标过滤器扩展点 ----
    // 在一切内置鼠标处理之前调用；返回 true 表示事件已消费（内置行为跳过），
    // false 则继续内置处理。空 handler 等价于无拦截（clearMouseHandler）。
    using MouseHandler = std::function<bool(QMouseEvent*)>;
    void setMouseHandler(MouseHandler handler);
    void clearMouseHandler();
    [[nodiscard]] bool hasMouseHandler() const { return static_cast<bool>(m_mouseHandler); }
    [[nodiscard]] QJSValue mouseHandler() const { return m_qmlMouseHandler; }
    void setQmlMouseHandler(const QJSValue& handler);
    [[nodiscard]] bool hasAnyMouseHandler() const
    {
        return static_cast<bool>(m_mouseHandler) || m_qmlMouseHandler.isCallable();
    }
    [[nodiscard]] bool hasAnyKeyHandler() const
    {
        return static_cast<bool>(m_keyHandler) || m_qmlKeyHandler.isCallable();
    }

    // ---- 多光标（QM-BASE-1，最小通用原语）----
    // 选区状态本身支持多 range；这些 API 暴露多光标添加/查询/纵向移动，
    // 文本插入与删除在多个 range 上以单次事务应用（一次 undo 全部撤销）。
    // IME 组合输入期间禁止新增光标（组合暂态只覆盖主光标）。
    Q_INVOKABLE [[nodiscard]] int cursorCount() const;
    Q_INVOKABLE [[nodiscard]] QVariantList cursorPositions() const;
    Q_INVOKABLE void addCursorAt(int pos);
    Q_INVOKABLE void clearAdditionalCursors();
    Q_INVOKABLE void moveCursorsVertically(int deltaVisual);

    // ---- 命令与键位注册（QM-BASE-5，最小通用扩展点）----
    // 先于内置键位执行（在 setKeyHandler 之后、内置命令之前）；注册的键位
    // 序列命中时调用命令处理器并消费事件。未注册/重复注册按覆盖处理。
    using CommandHandler = std::function<void()>;
    void registerCommand(const QString& name, CommandHandler handler);
    void unregisterCommand(const QString& name);
    void registerKeyBinding(const QString& sequence, const QString& command);
    void unregisterKeyBinding(const QString& sequence);
    [[nodiscard]] QStringList registeredCommands() const;
    [[nodiscard]] QStringList keyBindings() const;
    Q_INVOKABLE bool triggerCommand(const QString& name);

    QSGNode* updatePaintNode(QSGNode* oldNode, UpdatePaintNodeData* data) override;
    void geometryChange(const QRectF& newGeometry, const QRectF& oldGeometry) override;
    // 场景图节点指针复位钩子（照 spike）。注意 QQuickItem 没有同名虚函数、
    // Qt 不会自动调用它；场景图重建时 updatePaintNode 收到空 oldNode 会自复位。
    void invalidateSceneGraph();

signals:
    void textChanged();
    // 含 preedit 的 live 文档变化；preedit 暂态也发出（textChanged 仍只在提交后发）。
    void liveTextChanged();
    void cursorPositionChanged();
    void selectionChanged();
    void composingChanged();
    void lineCountChanged();
    void displayLineCountChanged();
    void cursorRectangleChanged();
    void cursorBlinkEnabledChanged();
    void fontFamilyChanged();
    void fontSizeChanged();
    void lineHeightChanged();
    void lineHeightPxChanged();
    void contentHeightChanged();
    void contentYChanged();
    void readOnlyChanged();
    void gutterVisibleChanged();
    void searchMatchesChanged();
    void searchHighlightColorChanged();
    void themeChanged();
    void syntaxBusyChanged();
    void syntaxHighlightingEnabledChanged();
    void autoCloseEnabledChanged();
    void keyHandlerChanged();
    void mouseHandlerChanged();
    // 本地文档变更（用户编辑、自动闭合、搜索替换、IME preedit 暂态与提交）。
    // preedit 期间照常按序发出每笔变更以保持后端版本连续（后端会看到暂态
    // 文本，提交后由后续变更覆盖为最终文本）；setText（整文档重载）与
    // applyChanges（外部应用）不发。changes 逐笔基于上一笔结果文档，可重放。
    void changesCommitted(const quickmirror::ChangeSet& changes);
    // 文档发生任意事务变化（含 applyChanges/setText 整文档替换）时发出；
    // 由 SharedEditorState 订阅并广播到组内其它视图。
    void sharedDocumentChanged(const quickmirror::ChangeSet& changes, bool addToHistory);
    void linkedEditChanged();
    void linkedEditExitRequested();

protected:
    // 唯一写入口的 spec 形态：state.update(spec) → adoptTransaction。
    void dispatch(const TransactionSpec& spec);

    // 键盘 / 鼠标 / IME（照 spike 的已验证通路）。
    void keyPressEvent(QKeyEvent* event) override;
    void mousePressEvent(QMouseEvent* event) override;
    void mouseDoubleClickEvent(QMouseEvent* event) override;
    void mouseMoveEvent(QMouseEvent* event) override;
    void mouseReleaseEvent(QMouseEvent* event) override;
    void mouseUngrabEvent() override;
    void wheelEvent(QWheelEvent* event) override;
    void focusInEvent(QFocusEvent* event) override;
    void focusOutEvent(QFocusEvent* event) override;
    void inputMethodEvent(QInputMethodEvent* event) override;
    [[nodiscard]] QVariant inputMethodQuery(Qt::InputMethodQuery query) const override;

private:
    friend class EditorViewAccessible;
    friend class SharedEditorState;

    [[nodiscard]] bool applySharedChanges(const ChangeSet& changes, bool addToHistory);
    [[nodiscard]] TransactionFilterResult handleLinkedEditTransaction(const Transaction& tr) const;
    void resetLinkedEditState();
    void scheduleLinkedEditExitRequest();

    // 一个文本位置的双坐标分解：文档行 + 行内视觉行 + 行内列 + 全局视觉行。
    struct PositionInfo
    {
        int docLine = 0;
        int localLine = 0;
        int column = 0;
        int visualLine = 0;
    };

    void selectWordAt(int pos);
    void selectLineAt(int pos);
    void stopDragAutoScroll();
    void updateInputMethodState();

    [[nodiscard]] qreal contentWidth() const;
    [[nodiscard]] qreal rowPitch() const;
    [[nodiscard]] qreal contentHeightRaw() const;
    [[nodiscard]] int measureWrapCount(const QString& line) const;
    [[nodiscard]] DisplayMap::LineMeasure measureFunction() const;

    // ---- gutter 几何与渲染（设计稿 §5）----
    [[nodiscard]] int gutterDigitCount() const;
    [[nodiscard]] qreal digitWidth() const;
    [[nodiscard]] qreal gutterWidth() const;
    // 正文左边界 = gutterWidth + kPaddingX（光标/选区/命中测试都加这个偏移）。
    [[nodiscard]] qreal textOriginX() const;
    // 内容宽度变化（窗口宽度 / 字体 / gutter 位数或开关）：重设 DisplayMap
    // 宽度并失效行布局。返回是否变化。
    bool syncContentWidth();
    // 行号布局缓存（与正文同字体；随字体变化清空，条目数有上限）。
    [[nodiscard]] QTextLayout* gutterLayoutFor(const QString& number) const;
    void invalidateGutterLayouts() const;

    // ---- 折叠（M2/S5b，设计稿 §8）----
    // 把 m_folds 下发给 DisplayMap 并失效行布局（纯状态更新，不发信号）。
    void applyFoldState();
    // applyFoldState 之后的对外通知：可见窗口测量收敛、指标/contentY 信号、重绘。
    void commitFoldState(int oldDisplayLineCount, qreal oldContentY);
    // 事务前按旧文档坐标重映射折叠：变更触及隐藏行（或插入点在隐藏区间）的
    // 折叠直接展开；其余取 (lineAt(first).from, lineAt(last).to)，起点 assoc=+1、
    // 终点 assoc=-1（边界插入落在折叠之外，内容整体位移时区间跟随内容），
    // 再按新文档求行号；last <= first 或越界的丢弃。
    [[nodiscard]] std::vector<std::pair<int, int>> remapFoldsFor(const Transaction& tr) const;
    // 若 pos 所在文档行被折叠隐藏，移除包含它的折叠；返回是否变化。
    [[nodiscard]] bool removeFoldsContainingPosition(int pos);
    // 光标/选区两端进入隐藏行时展开（goToLine、搜索跳转与事务后统一入口）。
    [[nodiscard]] bool expandFoldsForCursorOrSelection();
    // 按最近一次语法树重建 m_foldAnchors（isFoldable 的缓存）。
    void refreshFoldAnchors();
    [[nodiscard]] bool isFoldAnchor(int docLine) const;

    // ---- 搜索（设计稿 §6）----
    // 对 text() 全量重算 m_matches（排序、互不重叠）；重置当前匹配。
    void recomputeSearchMatches();
    // 在 m_matches 中定位 from 起（forward）/之前（backward）的匹配下标。
    [[nodiscard]] int locateMatch(int from, bool forward, bool wrap) const;
    [[nodiscard]] bool hasCurrentMatch() const;
    // 搜索状态（匹配集合 / 当前匹配）变化的通知：清布局格式、发信号、重绘。
    void notifySearchStateChanged(int oldMatchCount, int oldCurrentMatch);

    // 每文档行布局的 FormatRange 合并 + 应用（语法前景色在前、搜索背景次之、
    // 括号配对背景最后）。formatsForLine 为纯合并；cachedFormatsForLine 按行缓存
    // （签名覆盖全局格式代与语法缓存代，行级依赖通过定向失效维护）；
    // applyLineFormats 仅当该行缓存失效/签名变化且输出与布局不同才 setFormats。
    [[nodiscard]] QList<QTextLayout::FormatRange> formatsForLine(int docLine) const;
    [[nodiscard]] const QList<QTextLayout::FormatRange>& cachedFormatsForLine(int docLine) const;
    void applyLineFormats(QTextLayout* layout, int docLine) const;
    [[nodiscard]] quint64 currentFormatSignature() const;
    void invalidateAllFormats();
    [[nodiscard]] bool invalidateFormatsForLine(int docLine);
    void invalidateFormatsForLines(const std::vector<int>& lines);
    [[nodiscard]] std::vector<int> cachedLinesWithForegroundMarks() const;

    // ---- 括号匹配与自动闭合（M2/S4，设计稿 §7）----
    // 按主光标位置重算配对：语法落后（待解析事务非空）、组合输入或非空选区
    // 时清空（与语法高亮暂停一致）；光标/选区/文档变化后调用。配对变化时失效
    // 受影响行的格式缓存（docChanged 时旧坐标不可靠，保守失效全部格式缓存）。
    void recomputeBracketMatch(bool docChanged = false);
    // 可打印字符自动闭合拦截；返回 true 表示事件已消费（否则走通用插入）。
    // 规则：([{ 补对；引号成对/右侧同种引号跳过；有选区时包裹；) ] } 右侧
    // 恰为同种闭合符时只右移。不做语言感知（字符串/注释内也会触发，已知
    // 限制，设计稿 §7）。组合输入期不拦截。
    bool tryAutoCloseTyped(const QString& typed);
    // 空配对（() [] {} "" ''）中间按退格：一次事务删除两个字符；返回是否
    // 消费事件（否则走既有字素删除）。
    bool tryAutoCloseBackspace();

    // ---- 语法高亮与可见窗口缓存（M2/S2，设计稿 §4）----
    // 缓存「可见文档行 ± kSyntaxCacheMargin」的 spans（键：首行/末行/语法树版本）。
    // 语法落后（待解析事务非空）时暂停高亮；缓存范围外的行返回空片段
    // （滚动时按新视口重建）。返回值按文档序，坐标是行内相对位置。
    [[nodiscard]] const std::vector<SyntaxSpan>& syntaxSpansForLine(int docLine) const;
    void ensureSyntaxHighlightCache() const;
    void invalidateSyntaxHighlightCache() const;
    // 行内某位置的有效语法前景色（重叠时后写入者覆盖；调试探针用）。
    [[nodiscard]] QColor syntaxForegroundAt(int docLine, int lineOffset) const;

    // 测量视口可能覆盖的文档行（上下各约一屏），迭代至可见视觉行范围稳定；
    // 再把 contentY 夹取到 [0, max(0, contentHeight - height)]。渲染与坐标
    // 查询前都会调用（开销与视口成正比，与文档总行数无关）。
    void ensureVisibleMeasured() const;

    // ---- 行渲染缓存（QTextLayout + 每行 FormatRange 缓存）----
    struct LineRenderCache
    {
        QTextLayout* layout = nullptr;
        QList<QTextLayout::FormatRange> formats;
        quint64 formatSignature = 0;
        bool hasFormats = false;
    };

    // 排序后的 marks 视图：单 source 时直接读 source vector（零拷贝），
    // 多 source 时读合并后的指针数组（保留 source 优先级 + 稳定排序顺序）。
    struct MarkListView
    {
        const std::vector<const MarkDecoration*>* pointers = nullptr;
        const std::vector<MarkDecoration>* direct = nullptr;

        [[nodiscard]] int size() const
        {
            if (direct != nullptr) {
                return static_cast<int>(direct->size());
            }
            return pointers != nullptr ? static_cast<int>(pointers->size()) : 0;
        }

        [[nodiscard]] const MarkDecoration* at(int index) const
        {
            if (direct != nullptr) {
                return &(*direct)[static_cast<std::size_t>(index)];
            }
            return (*pointers)[static_cast<std::size_t>(index)];
        }
    };

    // marks 行索引：marks 按 (from,to) 排序后，块内记录最大 to，
    // 块级线段树支持 O(log B + 命中块) 顺序遍历与查询区间相交的 marks。
    // 超大跨行 mark 只占一个条目，不做逐行复制。
    struct MarkLineIndex
    {
        static constexpr int kBlockSize = 64;
        std::vector<int> blockMaxTo;
        int treeBase = 1;
        std::vector<int> tree;
        bool hasInverted = false;

        void build(const std::vector<const MarkDecoration*>& marks);
        // 已排序 marks 可在填充/检测阶段同步得到每块最大 to：直接构建线段树，
        // 避免二次全表扫描。
        void buildTreeFromBlockMax(std::vector<int> blockMax, bool inverted);
        [[nodiscard]] int findFirstBlockAtLeast(int startBlock, int endBlock,
                                                int minValue) const;

        template <typename Fn>
        void forEachIntersecting(const MarkListView& marks, int rangeFrom, int rangeTo,
                                 bool inclusiveBounds, Fn&& fn) const
        {
            if (rangeTo < rangeFrom) {
                return;
            }
            const int count = marks.size();
            if (count <= 0) {
                return;
            }
            if (hasInverted) {
                for (int i = 0; i < count; ++i) {
                    const MarkDecoration& mark = *marks.at(i);
                    const int lo = std::min(mark.from, mark.to);
                    const int hi = std::max(mark.from, mark.to);
                    const bool hit = inclusiveBounds ? (lo <= rangeTo && hi >= rangeFrom)
                                                     : (lo < rangeTo && hi > rangeFrom);
                    if (hit) {
                        fn(mark);
                    }
                }
                return;
            }
            int lo = 0;
            int hi = count;
            while (lo < hi) {
                const int mid = lo + (hi - lo) / 2;
                const int from = marks.at(mid)->from;
                const bool before = inclusiveBounds ? (from <= rangeTo) : (from < rangeTo);
                if (before) {
                    lo = mid + 1;
                } else {
                    hi = mid;
                }
            }
            const int limit = lo;
            if (limit <= 0) {
                return;
            }
            const int lastBlock = (limit - 1) / kBlockSize;
            const int minValue = inclusiveBounds ? rangeFrom : rangeFrom + 1;
            int block = findFirstBlockAtLeast(0, lastBlock + 1, minValue);
            while (block >= 0) {
                const int begin = block * kBlockSize;
                const int end = std::min(begin + kBlockSize, limit);
                for (int i = begin; i < end; ++i) {
                    const MarkDecoration& mark = *marks.at(i);
                    const bool hit = inclusiveBounds
                                         ? (mark.from <= rangeTo && mark.to >= rangeFrom)
                                         : (mark.from < rangeTo && mark.to > rangeFrom);
                    if (hit) {
                        fn(mark);
                    }
                }
                if (block >= lastBlock) {
                    break;
                }
                block = findFirstBlockAtLeast(block + 1, lastBlock + 1, minValue);
            }
        }
    };
    void invalidateLayouts();
    void invalidateLineCache(int docLine);
    void remapLineCachesForTransaction(const Transaction& tr);
    [[nodiscard]] QTextLayout* layoutForLine(int docLine) const;
    [[nodiscard]] PositionInfo positionInfo(int pos) const;
    [[nodiscard]] QRectF rectForPosition(int pos) const;

    // 行数/视觉行数变化信号（比较测量后的实值再决定是否发）。
    void publishMetricChanges(int oldLineCount, int oldDisplayLineCount);

    // 装饰：合并缓存 + 视口几何生成（updatePaintNode 与 debug 探针共用）。
    void rebuildDecorationCache();
    [[nodiscard]] std::vector<ColoredRect> collectDecorationRects() const;
    void appendMarkRects(const MarkDecoration& mark, std::vector<ColoredRect>& out,
                         int visibleFirstDocLine, int visibleLastDocLine) const;
    // 仅失效 affectedDocLines 的行布局/格式/DisplayMap 测量；传入当前文档行号。
    void refreshDecorationMetrics(const std::vector<int>& affectedDocLines);
    [[nodiscard]] std::vector<int> decorationLinesForInlays(
        const std::vector<InlayDecoration>& inlays) const;
    [[nodiscard]] std::vector<int> decorationLinesForWidgets(
        const std::vector<WidgetDecoration>& widgets) const;
    void invalidateDecorationFormatLinesTouchingMarks();

    // ---- inlay / widget（QM-005）----
    struct InlayPlacement
    {
        int logicalOffset = 0; // 行内逻辑列（UTF-16）
        int layoutStart = 0;   // 注入后布局文本列
        int layoutLength = 0;
        const InlayDecoration* decoration = nullptr;
    };
    struct LineDisplay
    {
        QString text; // 原始行 + 注入的 inlay 文本（单行）
        QVector<InlayPlacement> placements;
    };
    [[nodiscard]] static QString inlayDisplayText(const InlayDecoration& inlay);
    [[nodiscard]] LineDisplay lineDisplay(int docLine) const;
    [[nodiscard]] int layoutColumnFor(int docLine, int logicalCol,
                                      const LineDisplay* display = nullptr) const;
    [[nodiscard]] int logicalColumnFor(int docLine, int layoutCol,
                                       const LineDisplay* display = nullptr) const;
    [[nodiscard]] int measureWrapCountForLine(int docLine) const;
    [[nodiscard]] QRectF widgetRect(const WidgetDecoration& widget) const;
    struct DecorationHit
    {
        QRectF rect;
        QColor color;
        QString kind;
        const InlayDecoration* inlay = nullptr;
        const WidgetDecoration* widget = nullptr;
    };
    [[nodiscard]] std::vector<DecorationHit> collectDecorationHits() const;
    [[nodiscard]] bool tryHandleDecorationClick(const QPointF& point);

    // 统一事务采纳：DisplayMap 增量应用（docChanged 时）→ 按 ChangeSet 行编辑
    // 增量失效/重映射行缓存 → m_state = tr.state() → 测量/光标可见 → 信号 → update()。
    // emitTextSignal=false 用于 preedit 暂态事务（对外 text() 不变，不发布）。
    // emitChangesSignal=false 用于 applyChanges（外部应用不回显）。
    void adoptTransaction(const Transaction& tr, bool emitTextSignal = true,
                          bool emitChangesSignal = true);

    // ---- 编辑命令（全部经 dispatch/adoptTransaction，readOnly 由调用方判）----
    // 用 text 替换当前选区/插入点；光标落到插入文本末尾。
    void insertText(const QString& text, const QString& userEvent);
    // 删除选区；无选区时删除一个字素簇（forward 决定方向）。
    void deleteSelectionOrGrapheme(bool forward, const QString& userEvent);
    // 移动光标（keepAnchor 保留 anchor 扩展选区）。
    void moveCursor(int pos, bool keepAnchor);
    // 字素簇边界（QTextBoundaryFinder；行间换行本身是独立边界）。
    [[nodiscard]] int previousGraphemePosition(int pos) const;
    [[nodiscard]] int nextGraphemePosition(int pos) const;
    // ---- 导航键道（issues-1222 #2 §3.5）----
    // 导航目标类别及其 CM6 行为出处（键位为本应用按平台惯例自选）：
    //   词组     cursorGroupLeft/Right（moveByGroup → byGroup）
    //   行首尾   cursorLineBoundaryBackward/Forward（moveByLineBoundary：软折行先停视觉行
    //            边界，backward 带 smart-home；见 lineBoundaryTarget）
    //   逻辑行首尾 cursorLineStart/End（⌃A/⌃E：moveToLineBoundary(range, forward,
    //            includeWrap=false)，逻辑行首尾，无视觉行停点、无 smart-home）
    //   文档首尾 cursorDocStart/End（setSel 单 range）
    enum class NavigationTarget {
        WordBackward,
        WordForward,
        LineStart,
        LineEnd,
        LogicalLineStart,
        LogicalLineEnd,
        DocumentStart,
        DocumentEnd,
    };
    // 以 pos 为起点的目标位置（文档首尾夹取）。
    [[nodiscard]] int navigationTarget(NavigationTarget target, int pos) const;
    // backward 视觉行停点（CM6 EditorView.moveToLineBoundary 的 includeWrap 分支）：光标所在
    // 视觉行的行首，复用 positionInfo / layoutForLine 的行布局（与 Up/Down、光标绘制同源）。
    // 两视觉行交界按移动方向归属（CM6 以光标 assoc 表达到达方向，QuickMirror 导航落点不带
    // assoc，以方向等价）：光标恰在某视觉行首且非逻辑行首时取前一视觉行。行首折回后与光标
    // 同文档位时（inlay 落在逻辑行尾：layoutColumnFor 把 line.to 映射到 inlay 之后，光标落在
    // 末尾的纯 inlay 视觉行内，其行首折回即 line.to）退到前一视觉行再找，避免停点与光标同位
    // 形成不动点；整行没有可停留的行首（未折行，或退到首视觉行仍同位）则 nullopt，由
    // lineBoundaryTarget 落逻辑行首。
    [[nodiscard]] std::optional<int> visualLineBoundary(int pos) const;
    // forward 视觉行停点：光标所在视觉行（交界归其后视觉行）的行尾折回文档位。行尾与光标
    // 同文档位时（纯 inlay 视觉行：行内只有注入文本，折回整行即其起点）越过它取下一视觉行
    // 行尾，避免停点与光标同位形成不动点；没有可停留的行尾则 nullopt。
    [[nodiscard]] std::optional<int> visualLineEndTarget(int pos) const;
    // CM6 moveByLineBoundary（Home/End 与 mac ⌘←/→）：有视觉行停点则先落视觉行边界，否则落
    // 逻辑行首/尾；backward 再做 smart-home——落 line.from 且行有前导空白时，光标不在首个
    // 非空白字符前则改落 line.from + 前导空白数（列 0 与首个非空白之间往返）。已知固有差异：
    // 与光标同文档位的视觉行边界不作为独立停点（QuickMirror inlay 占布局列，该边界无独立
    // 文档位）：纯 inlay 视觉行的行尾（End 越过）、inlay 落在逻辑行尾时末尾纯 inlay 行的行首
    //（Home 退到前一视觉行），详见 editor_view.cpp。
    [[nodiscard]] int lineBoundaryTarget(int pos, bool forward) const;
    // 词跳：移植自 CM6 cursorGroupLeft/Right → moveByGroup → byGroup：沿方向逐字素簇移动，
    // 至少移一个；三分类（空白含换行 / 词 / 其他，见 charGroupOf）同类别才继续，首类别为
    // 空白时改采下一类别；跨行把换行符当作一个空白喂入（无行首/行尾独立停点）；文档首尾
    // 夹取。← 落组起始、→ 落组末尾。
    [[nodiscard]] int groupBoundary(int pos, bool forward) const;
    // 导航统一落点：无 ⇧ 时 CM6 moveSel 逐 range（文档首尾 cursorDocStart/End 为单 range，
    // 收成单光标）；⇧ 时 CM6 extendSel 逐 range 扩选——每个 range 保留各自 anchor、head 落
    // 目标位置（文档首尾的 ⇧ 变体沿用主 range anchor 的单 range 扩选，既有口径不动）。
    void navigate(NavigationTarget target, bool keepAnchor);
    // CM6 extendSel：对每个 range 保留 anchor、head 移到 moveTo(range.head())，经
    // EditorSelection::create 规范化后一次 dispatch（重叠/相触 range 按 create 既有口径合并）。
    // 所有 range 的 anchor/head 均未变化时不 dispatch（同 moveCursor 的无变化早退）。
    void extendEachRange(const std::function<int(int)>& moveTo);
#if defined(Q_OS_MACOS)
    // macOS 原生导航组合：⌥←/→ cursorGroupLeft/Right、⌘←/→ cursorLineBoundaryLeft/Right、
    // ⌘↑/↓ cursorDocStart/End、⌃A/⌃E cursorLineStart/End（逻辑行首尾），均可附 ⇧ 扩选
    //（行为出处详见 editor_view.cpp）；命中则已分派并返回 true。须先于 StandardKey 分派
    // 调用。
    bool handleMacNavigationKey(QKeyEvent* event);
#endif
    // 上下移动的目标位置（按视觉行；列按目标行布局夹取）。
    [[nodiscard]] int positionOnAdjacentVisualLine(int deltaVisual) const;
    [[nodiscard]] int positionOnAdjacentVisualLineFrom(int pos, int deltaVisual) const;

    // ---- 读屏窄接口（EditorViewAccessible；偏移以 text() 为口径）----
    // [start, end) 选区（anchor=start、head=end）；组合中先结束组合。
    void setSelectionRange(int start, int end);
    // 替换 [from, to) 为 text；readOnly 时 no-op，光标落到替换文本末尾。
    void replaceTextRange(int from, int to, const QString& text);

    // ---- 组合输入（preedit 以 addToHistory:false 的事务临时写入）----
    void applyPreedit(const QString& preedit, int caretInPreedit);
    void clearPreedit();

    // 按光标视觉行把 contentY 调整到视口内（上下各留 0 行）。
    void ensureCursorVisible();

    // 不可变状态与显示映射（均为缓存的唯一真相来源）。
    // readOnly 经 compartment 写入状态，undo/redo 命令由 history 内部拦截。
    Compartment m_readOnlyCompartment;
    EditorState m_state;
    QFont m_font;
    qreal m_lineHeight = 1.5;
    mutable qreal m_contentY = 0.0;
    bool m_readOnly = false;

    // gutter 开关与内容宽度记账（行号颜色取 m_theme.gutterForeground）。
    bool m_gutterVisible = true;
    bool m_syntaxHighlightingEnabled = true;
    bool m_autoCloseEnabled = true;
    qreal m_appliedContentWidth = 0.0;
    mutable qreal m_digitWidthCache = -1.0;

    // 折叠状态（M2/S5b）：文档行闭区间 [锚点首行, 折叠尾行]。保留用户的嵌套
    // 意图（内层折叠在父折叠展开后仍生效），DisplayMap 侧自行规范化隐藏集合。
    std::vector<std::pair<int, int>> m_folds;
    // 语法可折叠范围的首行集合（flushSyntax / setText 后重建；gutter 标记用）。
    QSet<int> m_foldAnchors;

    // 搜索状态：查询/选项、匹配（升序 [start, end)，UTF-16）、当前匹配下标。
    // 文档变更或查询/选项变化时重算；组合输入期间不参与（preedit 暂态）。
    QString m_searchQuery;
    bool m_searchCaseSensitive = false;
    bool m_searchRegex = false;
    bool m_searchWrap = true;
    std::vector<std::pair<int, int>> m_matches;
    int m_currentMatch = -1;
    QColor m_searchHighlightColor = QColor(255, 235, 59);

    // 组合输入暂态区间（文档坐标，含于 m_state.doc()；对外 text() 剔除）。
    int m_preeditPos = 0;
    int m_preeditLength = 0;

    bool m_mouseSelecting = false;
    // 拖选出视口自动滚动（CM6 编辑器惯例：拖到视口外持续滚动扩选）。
    QTimer m_autoScrollTimer;
    QPointF m_dragPoint;
    int m_autoScrollDirection = 0;
    // 多击（双击选词/三击选行）判定。
    int m_clickCount = 0;
    quint64 m_lastClickTimestamp = 0;
    QPointF m_lastClickPoint;

    // DisplayMap 的测量会写回缓存，故在 const 查询里以 mutable 持有。
    mutable DisplayMap m_displayMap;
    // 行渲染缓存：QTextLayout（GUI 线程对象，裸指针自持）+ 每行格式缓存。
    mutable QHash<int, LineRenderCache> m_lineCaches;
    // 可复用的测量用 QTextLayout（measureWrapCount 不再每次新建布局）。
    mutable QTextLayout m_measureLayout;
    // 行号布局缓存（键为行号文本；与正文同字体）。
    mutable QHash<QString, QTextLayout*> m_gutterLayouts;

    // 格式缓存签名：m_formatEpoch 覆盖全局格式依赖（主题/搜索/预编辑/字号宽度/
    // 前景 mark 等）；m_syntaxFormatEpoch/m_syntaxVersion 仅在语法开启时进入签名。
    quint64 m_formatEpoch = 1;
    mutable quint64 m_syntaxFormatEpoch = 0;

    // 渲染脏标记：文本节点（内容/布局/格式/选区/可见范围/gutter/widget 文本）、
    // 装饰几何、背景。无相关变化时 updatePaintNode 不清空重建文本节点。
    enum PaintDirty : quint32
    {
        kPaintText = 1u << 0,
        kPaintDecoration = 1u << 1,
        kPaintBackground = 1u << 2,
    };
    mutable quint32 m_paintDirty = kPaintText | kPaintDecoration | kPaintBackground;
    QRectF m_paintedCursorRect;
    bool m_paintedCursorValid = false;

    // 光标闪烁：有 activeFocus 且开启时按 cursorFlashTime/2 翻相；失焦/关闭恒亮。
    // 键入与光标移动重置相位为亮（与 QQuickTextInput 的 QWidgetLineControl 同口径）。
    QTimer m_cursorBlinkTimer;
    bool m_cursorBlinkEnabled = true;
    bool m_cursorOn = true;
    void restartCursorBlink();
    void setCursorOn(bool on);

    // 调试/结构测试计数（仅在缓存未命中/真实重建路径递增）。
    mutable quint64 m_debugTextNodeRebuilds = 0;
    mutable quint64 m_debugDecorationRebuilds = 0;
    mutable quint64 m_debugLayoutCreations = 0;
    mutable quint64 m_debugFormatComputations = 0;
    mutable quint64 m_debugFormatSetCalls = 0;

    // 场景图节点（OwnedByParent；invalidateSceneGraph 时置空交由场景图析构）。
    QSGTextNode* m_textNode = nullptr;
    QSGTextNode* m_gutterNode = nullptr;
    QSGGeometryNode* m_cursorNode = nullptr;
    // 背景矩形（主题色铺满 item），画在文字节点之前。
    QSGGeometryNode* m_backgroundNode = nullptr;
    // 装饰几何节点（QSGVertexColorMaterial，画在背景之后、文字之前）。
    QSGGeometryNode* m_decorationNode = nullptr;
    // 自绘内容裁剪节点（decoration/text/gutter/cursor 挂在它下面，裁到 item 边界）。
    QSGClipNode* m_clipNode = nullptr;

    // 装饰：按 source 存储 + 合并缓存（每次 set/clear 重建缓存）。
    QHash<QString, DecorationSet> m_decorations;
    // 多 source 时合并缓存只保存指向 m_decorations 内各 source marks 的指针
    //（重建时按 source 优先级 + 稳定排序建立索引）；单 source 走零拷贝直读视图。
    std::vector<const MarkDecoration*> m_cachedMarks;
    MarkListView m_markView;
    MarkLineIndex m_markIndex;
    bool m_hasForegroundMarks = false;
    QHash<int, QColor> m_cachedLineBackgrounds;
    QHash<int, QVector<GutterDecoration>> m_cachedGutterMarks;
    std::vector<InlayDecoration> m_cachedInlays;
    std::vector<WidgetDecoration> m_cachedWidgets;

    KeyHandler m_keyHandler;
    QJSValue m_qmlKeyHandler;
    MouseHandler m_mouseHandler;
    QJSValue m_qmlMouseHandler;
    bool invokeQmlMouseHandler(QMouseEvent* event);
    bool invokeQmlKeyHandler(QKeyEvent* event);
    SharedEditorState* m_sharedState = nullptr;
    bool m_applyingShared = false;
    bool m_linkedEditActive = false;
    bool m_linkedEditApplying = false;
    int m_linkedFrom = 0;
    int m_linkedTo = 0;
    QString m_linkedOriginal;
    std::vector<std::pair<int, int>> m_linkedRanges;
    bool m_linkedExitScheduled = false;
    QHash<QString, CommandHandler> m_commands;
    QHash<QString, QString> m_keyBindings;
    bool tryRunKeyBinding(QKeyEvent* event);

    QColor m_foreground = QColor(0, 0, 0);
    QColor m_selectionBackground = QColor(0, 0, 128);

    // 语法（M2/S2）：视图缓存 + 延迟解析队列。队列按事务顺序保存 ChangeSet
    // （每笔都基于前一笔的结果文档），定时器触发或 flushSyntax 时按序重放。
    SyntaxDocument m_syntax;
    QTimer m_syntaxTimer;
    std::vector<ChangeSet> m_pendingSyntaxChanges;
    quint64 m_syntaxVersion = 0; // 语法树内容版本（flush/setText 时 +1）

    // 光标处（或紧邻左侧）括号的配对位置（UTF-16，较小/较大）；无配对、
    // 语法落后、组合输入或非空选区时为 nullopt。括号背景直接读它。
    std::optional<std::pair<int, int>> m_bracketPair;

    // 可见窗口高亮缓存：按行切分的 spans（行内相对坐标，保留查询顺序）。
    struct SyntaxHighlightCache
    {
        bool built = false;
        int firstDoc = -1;
        int lastDoc = -1;
        quint64 syntaxVersion = 0;
        QHash<int, std::vector<SyntaxSpan>> byLine;
    };
    mutable SyntaxHighlightCache m_highlightCache;

    SyntaxTheme m_theme;
};

} // namespace quickmirror::view

Q_DECLARE_METATYPE(quickmirror::ChangeSet)