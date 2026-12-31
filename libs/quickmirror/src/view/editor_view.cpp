// QuickMirror EditorView 实现 — Steer.app 本仓代码（QML 集成面见对应头文件）。
#include "quickmirror/view/editor_view.h"

#include "quickmirror/view/shared_editor_state.h"

#include "editor_view_accessible.h"

#include <quickmirror/core/changeset.h>
#include <quickmirror/core/history.h>

#include <QAccessible>
#include <QAccessibleEvent>
#include <QClipboard>
#include <QFocusEvent>
#include <QFontDatabase>
#include <QFontMetricsF>
#include <QGuiApplication>
#include <QInputMethodEvent>
#include <QJSEngine>
#include <QKeyEvent>
#include <QKeySequence>
#include <QMouseEvent>
#include <QQuickWindow>
#include <QQmlEngine>
#include <QRegularExpression>
#include <QStyleHints>
#include <QSGClipNode>
#include <QSGFlatColorMaterial>
#include <QSGGeometry>
#include <QSGGeometryNode>
#include <QSGTextNode>
#include <QSGTransformNode>
#include <QSGVertexColorMaterial>
#include <QTextBoundaryFinder>
#include <QTextCharFormat>
#include <QTextFormat>
#include <QTextLayout>
#include <QTextOption>
#include <QWheelEvent>
#include <QVariantMap>

#include <algorithm>
#include <cmath>
#include <cstring>
#include <limits>
#include <type_traits>
#include <utility>

namespace quickmirror::view {
namespace {

constexpr qreal kPaddingX = 8.0;

[[nodiscard]] const AnnotationType<bool>& linkedEditAnnotation()
{
    static const AnnotationType<bool> annotation = AnnotationType<bool>::define();
    return annotation;
}

// gutter 几何（设计稿 §5）：[左 padding][折叠标记][行号][右 padding]。
// 折叠标记区（M2/S5b）画在行号左侧、只对可见文档行首视觉行绘制；
// 行号右对齐到 gutter 右 padding 前。
constexpr qreal kGutterPaddingLeft = 4.0;
constexpr qreal kGutterPaddingRight = 8.0;
constexpr qreal kFoldMarkerWidth = 14.0;

// 折叠标记字形：▾ = 当前展开，▸ = 当前折叠。
constexpr QChar kFoldOpenMarker(0x25BE);
constexpr QChar kFoldClosedMarker(0x25B8);

// 语法高亮缓存：可见文档行上下各多缓存的行数（滚出视口仍可命中，减少重建）。
constexpr int kSyntaxCacheMargin = 40;

// QTextCharFormat 自定义属性：1 = 括号配对背景。搜索背景与括号背景都是
// background，调试探针（debugVisibleFormats）靠该属性区分 kind=bracket。
constexpr int kBracketFormatProperty = QTextFormat::UserProperty + 1;

// 自动闭合（M2/S4，设计稿 §7）：开括号 → 对应闭括号；空串表示不是开括号。
[[nodiscard]] QString closingForOpen(QChar ch)
{
    if (ch == QLatin1Char('(')) {
        return QStringLiteral(")");
    }
    if (ch == QLatin1Char('[')) {
        return QStringLiteral("]");
    }
    if (ch == QLatin1Char('{')) {
        return QStringLiteral("}");
    }
    return QString();
}

[[nodiscard]] bool isClosingBracketChar(QChar ch)
{
    return ch == QLatin1Char(')') || ch == QLatin1Char(']') || ch == QLatin1Char('}');
}

[[nodiscard]] bool isQuoteChar(QChar ch)
{
    return ch == QLatin1Char('"') || ch == QLatin1Char('\'');
}

// 与补全过滤（wordStartOffset）同口径的标识符字符。
[[nodiscard]] bool isWordChar(QChar ch)
{
    return ch.isLetterOrNumber() || ch == QLatin1Char('_') || ch == QLatin1Char('$');
}

// 词跳（CM6 cursorGroupLeft/Right → EditorView.moveByGroup → byGroup）的字素簇三分类，
// 移植自 CM6 charCategorizer 默认口径（makeCategorizer）：text[from, to) 为一个字素簇——
// 簇内全空白 → Space（含 \n、tab）；任一码点为字母/数字/_（沿用 isWordChar，含 $）→ Word；
// 其余（标点等）→ Other。附标（如 e + U+0301）与代理对（如 U+20000 表意文字）按完整簇
// 判类，不拆开。
enum class CharGroup
{
    Space,
    Word,
    Other,
};

[[nodiscard]] CharGroup charGroupOf(const QString& text, int from, int to)
{
    bool allSpace = true;
    for (int i = from; i < to; ++i) {
        const QChar ch = text.at(i);
        char32_t ucs4 = ch.unicode();
        if (ch.isHighSurrogate() && i + 1 < to && text.at(i + 1).isLowSurrogate()) {
            ucs4 = QChar::surrogateToUcs4(ch, text.at(i + 1));
            ++i;
        }
        if (QChar::isLetterOrNumber(ucs4) || ucs4 == U'_' || ucs4 == U'$') {
            return CharGroup::Word;
        }
        if (!QChar::isSpace(ucs4)) {
            allSpace = false;
        }
    }
    return allSpace ? CharGroup::Space : CharGroup::Other;
}

// 光标左右各一个字符是否构成一次可整对删除的空配对（() [] {} "" ''）。
[[nodiscard]] bool isEmptyPair(const QString& left, const QString& right)
{
    if (left.size() != 1 || right.size() != 1) {
        return false;
    }
    const QChar leftChar = left.at(0);
    const QChar rightChar = right.at(0);
    const QString closing = closingForOpen(leftChar);
    return (!closing.isEmpty() && closing == right)
           || (isQuoteChar(leftChar) && rightChar == leftChar);
}

// 逐行 setLineWidth 驱动折行。渲染用的缓存布局与测量闭包的临时布局必须
// 走同一函数、同一宽度与同一换行模式（双坐标一致性靠它保证）。
void configureLayout(QTextLayout& layout, qreal width)
{
    QTextOption option;
    option.setWrapMode(QTextOption::WrapAtWordBoundaryOrAnywhere);
    layout.setTextOption(option);
    layout.beginLayout();
    qreal y = 0.0;
    for (;;) {
        QTextLine line = layout.createLine();
        if (!line.isValid()) {
            break;
        }
        line.setLineWidth(width);
        line.setPosition(QPointF(0.0, y));
        y += line.height();
    }
    layout.endLayout();
}

// 行级编辑区间：与 DisplayMap::applyTransaction 同口径（旧/新行号闭区间，
// 相邻或重叠的旧区间合并），用于增量失效与重映射 EditorView 的行渲染缓存。
struct LineEditRange
{
    int oldFirst = 0;
    int oldLast = 0;
    int newFirst = 0;
    int newLast = 0;
};

[[nodiscard]] std::vector<LineEditRange> lineEditsForTransaction(const Transaction& tr)
{
    const Text& oldDoc = tr.startState().doc();
    const Text& newDoc = tr.state().doc();
    std::vector<LineEditRange> edits;
    tr.changes().iterChangedRanges([&](int fromA, int toA, int fromB, int toB) {
        LineEditRange edit;
        edit.oldFirst = oldDoc.lineAt(fromA).number - 1;
        edit.oldLast = oldDoc.lineAt(toA).number - 1;
        edit.newFirst = newDoc.lineAt(fromB).number - 1;
        edit.newLast = newDoc.lineAt(toB).number - 1;
        if (!edits.empty() && edit.oldFirst <= edits.back().oldLast + 1) {
            edits.back().oldLast = std::max(edits.back().oldLast, edit.oldLast);
            edits.back().newLast = std::max(edits.back().newLast, edit.newLast);
        } else {
            edits.push_back(edit);
        }
    });
    return edits;
}

[[nodiscard]] int findFirstBlockRec(const std::vector<int>& tree, int node, int left, int right,
                                    int queryLeft, int queryRight, int minValue)
{
    if (right <= queryLeft || queryRight <= left || tree[static_cast<std::size_t>(node)] < minValue) {
        return -1;
    }
    if (right - left == 1) {
        return left;
    }
    const int mid = left + (right - left) / 2;
    const int found = findFirstBlockRec(tree, node * 2, left, mid, queryLeft, queryRight, minValue);
    if (found >= 0) {
        return found;
    }
    return findFirstBlockRec(tree, node * 2 + 1, mid, right, queryLeft, queryRight, minValue);
}

[[nodiscard]] bool marksContainForeground(const std::vector<MarkDecoration>& marks)
{
    for (const MarkDecoration& mark : marks) {
        if (mark.style == MarkStyle::Foreground) {
            return true;
        }
    }
    return false;
}

} // namespace

EditorView::EditorView(QQuickItem* parent)
    : QQuickItem(parent)
    , m_state(EditorState::create(EditorStateConfig {
          .doc = Text::empty(),
          .extensions = Extension(std::vector<Extension> {
              history(), EditorState::allowMultipleSelections().of(true),
              EditorState::transactionFilter().of(TransactionFilter(
                  [this](const Transaction& tr) { return handleLinkedEditTransaction(tr); })),
              m_readOnlyCompartment.of(EditorState::readOnlyFacet().of(false))}),
      }))
    , m_displayMap(m_state.doc(), [this](const QString& line) { return measureWrapCount(line); })
    , m_syntax(m_state.doc(), SyntaxLanguage::cpp())
{
    setFlag(ItemHasContents, true);
    setFlag(ItemAcceptsInputMethod, true);
    setAcceptedMouseButtons(Qt::LeftButton);
    setActiveFocusOnTab(true);
    // 读屏工厂：函数内 static，只注册一次（设计稿 §8）。
    installEditorViewAccessibleFactory();
    m_font = QFontDatabase::systemFont(QFontDatabase::FixedFont);
    m_font.setPixelSize(14);
    m_measureLayout.setFont(m_font);
    m_appliedContentWidth = contentWidth();
    m_displayMap.setWidth(m_appliedContentWidth);
    m_displayMap.setIndexedMeasure(
        [this](const QString&, int docLine) { return measureWrapCountForLine(docLine); });
    // 内置主题默认浅色；成员色与主题保持同步（渲染节点直接读成员）。
    m_theme = SyntaxTheme::light();
    m_foreground = m_theme.foreground;
    m_selectionBackground = m_theme.selectionBackground;
    m_searchHighlightColor = m_theme.searchHighlight;
    // 解析去抖：窗口内的多笔事务入队，16ms 后按序重放（flushSyntax 可提前）。
    m_syntaxTimer.setSingleShot(true);
    m_syntaxTimer.setInterval(16);
    connect(&m_syntaxTimer, &QTimer::timeout, this, &EditorView::flushSyntax);
    // 光标闪烁：单次定时器，到点翻相并按半周期重启（QQuickTextInput 同口径）
    m_cursorBlinkTimer.setSingleShot(true);
    connect(&m_cursorBlinkTimer, &QTimer::timeout, this, [this]() {
        setCursorOn(!m_cursorOn);
        const int flashTime = QGuiApplication::styleHints()->cursorFlashTime();
        if (m_cursorBlinkEnabled && hasActiveFocus() && flashTime > 0)
            m_cursorBlinkTimer.start(std::max(1, flashTime / 2));
    });
    // 拖选出视口的自动滚动（CM6 编辑器惯例）：50ms 步进一行，扩选跟随指针位置。
    m_autoScrollTimer.setInterval(50);
    connect(&m_autoScrollTimer, &QTimer::timeout, this, [this]() {
        if (!m_mouseSelecting || m_autoScrollDirection == 0) {
            stopDragAutoScroll();
            return;
        }
        const qreal pitch = rowPitch();
        if (pitch <= 0.0) {
            return;
        }
        const qreal before = m_contentY;
        setContentY(m_contentY + static_cast<qreal>(m_autoScrollDirection) * pitch);
        if (!qFuzzyCompare(before, m_contentY)) {
            moveCursor(positionFromPoint(m_dragPoint), true);
        }
    });
    // 初次语法树已就绪：折叠锚点缓存（gutter 标记）随之建立。
    refreshFoldAnchors();
}

EditorView::~EditorView()
{
    if (m_sharedState != nullptr) {
        m_sharedState->detach(this);
    }
    for (LineRenderCache& cache : m_lineCaches) {
        delete cache.layout;
    }
    qDeleteAll(m_gutterLayouts);
}

qreal EditorView::contentWidth() const
{
    return std::max<qreal>(0.0, width() - gutterWidth() - 2.0 * kPaddingX);
}

qreal EditorView::rowPitch() const { return QFontMetricsF(m_font).height() * m_lineHeight; }

qreal EditorView::contentHeightRaw() const
{
    return static_cast<qreal>(m_displayMap.displayLineCount()) * rowPitch();
}

int EditorView::measureWrapCount(const QString& line) const
{
    // 复用同一测量 QTextLayout 对象（字体/宽度由外部失效与 configureLayout
    // 统一驱动），避免每次 DisplayMap 测量都新建布局的分配开销。
    m_measureLayout.setText(line);
    configureLayout(m_measureLayout, contentWidth());
    return std::max(1, m_measureLayout.lineCount());
}

int EditorView::measureWrapCountForLine(int docLine) const
{
    return measureWrapCount(lineDisplay(docLine).text);
}

DisplayMap::LineMeasure EditorView::measureFunction() const
{
    return [this](const QString& line) { return measureWrapCount(line); };
}

QString EditorView::inlayDisplayText(const InlayDecoration& inlay)
{
    QString text = inlay.text;
    text.replace(QLatin1Char('\n'), QLatin1Char(' '));
    text.replace(QLatin1Char('\r'), QLatin1Char(' '));
    if (text.isEmpty() && !inlay.paddingLeft && !inlay.paddingRight) {
        return {};
    }
    QString display;
    if (inlay.paddingLeft) {
        display += QLatin1Char(' ');
    }
    display += text;
    if (inlay.paddingRight) {
        display += QLatin1Char(' ');
    }
    return display;
}

EditorView::LineDisplay EditorView::lineDisplay(int docLine) const
{
    const Line line = m_state.doc().line(std::clamp(docLine, 0, std::max(0, lineCount() - 1)) + 1);
    const int lineLength = static_cast<int>(line.text.size());
    struct Pending
    {
        int offset = 0;
        int order = 0;
        QString display;
        const InlayDecoration* decoration = nullptr;
    };
    QVector<Pending> pending;
    // m_cachedInlays 按 pos 稳定排序：二分定位本行区间，只访问落在本行的 inlay。
    auto inlayIt = std::lower_bound(m_cachedInlays.begin(), m_cachedInlays.end(), line.from,
                                    [](const InlayDecoration& inlay, int value) {
                                        return inlay.pos < value;
                                    });
    for (; inlayIt != m_cachedInlays.end() && inlayIt->pos <= line.to; ++inlayIt) {
        const InlayDecoration& inlay = *inlayIt;
        const QString display = inlayDisplayText(inlay);
        if (display.isEmpty()) {
            continue;
        }
        Pending entry;
        entry.offset = std::clamp(inlay.pos - line.from, 0, lineLength);
        entry.order = static_cast<int>(pending.size());
        entry.display = display;
        entry.decoration = &inlay;
        pending.append(std::move(entry));
    }
    std::stable_sort(pending.begin(), pending.end(), [](const Pending& a, const Pending& b) {
        if (a.offset != b.offset) {
            return a.offset < b.offset;
        }
        return a.order < b.order;
    });
    LineDisplay result;
    int logicalPos = 0;
    for (const Pending& entry : pending) {
        result.text += line.text.mid(logicalPos, entry.offset - logicalPos);
        InlayPlacement placement;
        placement.logicalOffset = entry.offset;
        placement.layoutStart = static_cast<int>(result.text.size());
        placement.layoutLength = static_cast<int>(entry.display.size());
        placement.decoration = entry.decoration;
        result.text += entry.display;
        result.placements.append(placement);
        logicalPos = entry.offset;
    }
    result.text += line.text.mid(logicalPos);
    return result;
}

int EditorView::layoutColumnFor(int docLine, int logicalCol, const LineDisplay* display) const
{
    const LineDisplay local = display != nullptr ? LineDisplay() : lineDisplay(docLine);
    const LineDisplay& info = display != nullptr ? *display : local;
    const int lineLength = static_cast<int>(
        m_state.doc().line(std::clamp(docLine, 0, std::max(0, lineCount() - 1)) + 1).text.size());
    const int col = std::clamp(logicalCol, 0, lineLength);
    int shift = 0;
    for (const InlayPlacement& placement : info.placements) {
        const bool trailing = placement.logicalOffset == col && col == lineLength;
        if (placement.logicalOffset < col || trailing) {
            shift += placement.layoutLength;
        } else {
            break;
        }
    }
    return col + shift;
}

int EditorView::logicalColumnFor(int docLine, int layoutCol, const LineDisplay* display) const
{
    const LineDisplay local = display != nullptr ? LineDisplay() : lineDisplay(docLine);
    const LineDisplay& info = display != nullptr ? *display : local;
    const int lineLength = static_cast<int>(
        m_state.doc().line(std::clamp(docLine, 0, std::max(0, lineCount() - 1)) + 1).text.size());
    int removed = 0;
    for (const InlayPlacement& placement : info.placements) {
        const int start = placement.layoutStart;
        const int end = start + placement.layoutLength;
        if (layoutCol < start) {
            break;
        }
        if (layoutCol < end) {
            return std::clamp(placement.logicalOffset, 0, lineLength);
        }
        removed += placement.layoutLength;
    }
    return std::clamp(layoutCol - removed, 0, lineLength);
}

int EditorView::gutterDigitCount() const
{
    return static_cast<int>(QString::number(lineCount()).size());
}

qreal EditorView::digitWidth() const
{
    // 取 0–9 的最大步进：等宽字体恒等，比例数字字体也能保证行号列不抖动。
    // contentWidth → gutterWidth 在逐行测量里被反复调用，故缓存（字体变化失效）。
    if (m_digitWidthCache < 0.0) {
        const QFontMetricsF metrics(m_font);
        qreal width = 0.0;
        for (char digit = '0'; digit <= '9'; ++digit) {
            width = std::max(width, metrics.horizontalAdvance(QLatin1Char(digit)));
        }
        m_digitWidthCache = width;
    }
    return m_digitWidthCache;
}

qreal EditorView::gutterWidth() const
{
    if (!m_gutterVisible) {
        return 0.0;
    }
    return kGutterPaddingLeft + kFoldMarkerWidth
           + static_cast<qreal>(gutterDigitCount()) * digitWidth() + kGutterPaddingRight;
}

qreal EditorView::textOriginX() const { return gutterWidth() + kPaddingX; }

bool EditorView::syncContentWidth()
{
    const qreal target = contentWidth();
    if (target == m_appliedContentWidth) {
        return false;
    }
    m_appliedContentWidth = target;
    // 先让测量闭包看到新宽度（contentWidth 直接读视图状态），再换测量代。
    m_displayMap.setWidth(target);
    invalidateLayouts();
    return true;
}

void EditorView::invalidateGutterLayouts() const
{
    qDeleteAll(m_gutterLayouts);
    m_gutterLayouts.clear();
}

QTextLayout* EditorView::gutterLayoutFor(const QString& number) const
{
    if (auto it = m_gutterLayouts.find(number); it != m_gutterLayouts.end()) {
        return it.value();
    }
    // 行号取值随滚动变化：缓存只用于同屏复用，超过上限整体丢弃（避免无界增长）。
    constexpr int kMaxGutterLayouts = 512;
    if (m_gutterLayouts.size() >= kMaxGutterLayouts) {
        invalidateGutterLayouts();
    }
    auto* layout = new QTextLayout(number, m_font);
    configureLayout(*layout, 1000.0); // 行号不折行；宽度取足够大的值
    m_gutterLayouts.insert(number, layout);
    return layout;
}

QString EditorView::text() const
{
    QString result = m_state.doc().toString();
    if (m_preeditLength > 0) {
        result.remove(m_preeditPos, m_preeditLength);
    }
    return result;
}

QString EditorView::liveText() const { return m_state.doc().toString(); }

int EditorView::documentLength() const { return m_state.doc().length(); }

QPair<int, int> EditorView::lineColAt(int pos) const
{
    const Text& doc = m_state.doc();
    const int clamped = std::clamp(pos, 0, doc.length());
    const Line line = doc.lineAt(clamped);
    return {line.number - 1, clamped - line.from};
}

QString EditorView::lineTextAt(int pos) const
{
    const Text& doc = m_state.doc();
    const int clamped = std::clamp(pos, 0, doc.length());
    return doc.lineAt(clamped).text;
}

QString EditorView::wordPrefixAt(int pos) const
{
    const Text& doc = m_state.doc();
    const int clamped = std::clamp(pos, 0, doc.length());
    const Line line = doc.lineAt(clamped);
    const int col = clamped - line.from;
    int start = col;
    while (start > 0 && isWordChar(line.text.at(start - 1))) {
        --start;
    }
    return line.text.mid(start, col - start);
}

int EditorView::offsetForPosition(int line, int col) const
{
    const Text& doc = m_state.doc();
    if (line < 0) {
        return doc.length();
    }
    const Line target = doc.line(line + 1);
    if (target.number != line + 1) {
        return doc.length();
    }
    return target.from + std::clamp(col, 0, target.to - target.from);
}

int EditorView::lineCount() const { return m_displayMap.lineCount(); }

// displayLineCount / contentHeight 不做可见窗口测量：未测行按 1 个视觉行估计，
// 这是设计允许的近似值（测量由渲染与坐标查询触发，见 ensureVisibleMeasured）。
int EditorView::displayLineCount() const { return m_displayMap.displayLineCount(); }

qreal EditorView::contentHeight() const { return contentHeightRaw(); }

int EditorView::cursorPosition() const { return m_state.selection().main().head(); }

int EditorView::selectionStart() const
{
    const SelectionRange& main = m_state.selection().main();
    return std::min(main.from(), main.to());
}

int EditorView::selectionEnd() const
{
    const SelectionRange& main = m_state.selection().main();
    return std::max(main.from(), main.to());
}

void EditorView::invalidateLayouts()
{
    for (LineRenderCache& cache : m_lineCaches) {
        delete cache.layout;
    }
    m_lineCaches.clear();
    invalidateAllFormats();
    m_paintDirty |= kPaintText | kPaintDecoration;
}

void EditorView::invalidateLineCache(int docLine)
{
    auto it = m_lineCaches.find(docLine);
    if (it == m_lineCaches.end()) {
        return;
    }
    delete it->layout;
    m_lineCaches.erase(it);
    m_paintDirty |= kPaintText | kPaintDecoration;
}

QTextLayout* EditorView::layoutForLine(int docLine) const
{
    auto it = m_lineCaches.find(docLine);
    if (it != m_lineCaches.end() && it->layout != nullptr) {
        return it->layout;
    }
    const LineDisplay display = lineDisplay(docLine);
    auto* layout = new QTextLayout(display.text, m_font);
    // 格式必须在排版前写入：QTextEngine::setFormats 会清空已排行的行数据。
    const QList<QTextLayout::FormatRange>& cached = cachedFormatsForLine(docLine);
    layout->setFormats(cached);
    configureLayout(*layout, contentWidth());
    ++m_debugLayoutCreations;
    auto inserted = m_lineCaches.find(docLine);
    if (inserted == m_lineCaches.end()) {
        LineRenderCache cache;
        cache.layout = layout;
        m_lineCaches.insert(docLine, cache);
    } else {
        inserted->layout = layout;
    }
    return layout;
}

void EditorView::remapLineCachesForTransaction(const Transaction& tr)
{
    const Text& oldDoc = tr.startState().doc();
    const Text& newDoc = tr.state().doc();
    const std::vector<LineEditRange> edits = lineEditsForTransaction(tr);
    std::vector<int> offsetsAfter(edits.size(), 0);
    int offset = 0;
    bool mappingOk = true;
    for (std::size_t i = 0; i < edits.size(); ++i) {
        if (edits[i].newFirst - edits[i].oldFirst != offset) {
            mappingOk = false;
            break;
        }
        offset = edits[i].newLast - edits[i].oldLast;
        offsetsAfter[i] = offset;
    }
    if (!mappingOk) {
        // 防御：行编辑区间不再满足简单位移映射（正常事务不会发生），保守全清。
        invalidateLayouts();
        if (!m_cachedInlays.empty()) {
            m_displayMap.invalidateMeasurements();
        }
        return;
    }
    const auto mapOldLine = [&edits, &offsetsAfter](int oldLine) -> int {
        const auto it = std::upper_bound(
            edits.begin(), edits.end(), oldLine,
            [](int value, const LineEditRange& edit) { return value < edit.oldFirst; });
        if (it == edits.begin()) {
            return oldLine;
        }
        const std::size_t index = static_cast<std::size_t>(it - edits.begin() - 1);
        const LineEditRange& edit = edits[index];
        if (oldLine <= edit.oldLast) {
            return -1; // 落在被替换/修改的旧行区间：缓存失效
        }
        return oldLine + offsetsAfter[index];
    };

    // inlay 以绝对文档位置附着在行布局文本上，文档编辑后其所在旧行/新行都可能
    // 变化：只失效这些受影响行（以及变更行），其余未修改行继续复用缓存。
    std::vector<int> extraInvalidLines;
    if (!m_cachedInlays.empty()) {
        extraInvalidLines.reserve(m_cachedInlays.size() * 2);
        for (const InlayDecoration& inlay : m_cachedInlays) {
            const int oldPos = std::clamp(inlay.pos, 0, oldDoc.length());
            const int oldLine = oldDoc.lineAt(oldPos).number - 1;
            const int mapped = mapOldLine(oldLine);
            if (mapped >= 0 && mapped < newDoc.lines()) {
                extraInvalidLines.push_back(mapped);
            }
            const int newPos = std::clamp(inlay.pos, 0, newDoc.length());
            const int newLine = newDoc.lineAt(newPos).number - 1;
            if (newLine >= 0 && newLine < newDoc.lines()) {
                extraInvalidLines.push_back(newLine);
            }
        }
    }

    QHash<int, LineRenderCache> next;
    next.reserve(m_lineCaches.size());
    for (auto it = m_lineCaches.begin(); it != m_lineCaches.end(); ++it) {
        const int oldLine = it.key();
        const int newLine = mapOldLine(oldLine);
        if (newLine < 0 || newLine >= newDoc.lines()) {
            delete it.value().layout;
            continue;
        }
        LineRenderCache cache = it.value();
        it.value().layout = nullptr; // 所有权转移
        if (next.contains(newLine)) {
            delete cache.layout;
            continue;
        }
        next.insert(newLine, cache);
    }
    m_lineCaches = std::move(next);

    if (!extraInvalidLines.empty()) {
        std::sort(extraInvalidLines.begin(), extraInvalidLines.end());
        extraInvalidLines.erase(std::unique(extraInvalidLines.begin(), extraInvalidLines.end()),
                                extraInvalidLines.end());
        int rangeFirst = -1;
        int rangeLast = -1;
        for (const int line : extraInvalidLines) {
            if (line < 0 || line >= newDoc.lines()) {
                continue;
            }
            invalidateLineCache(line);
            if (rangeFirst < 0) {
                rangeFirst = line;
                rangeLast = line;
            } else if (line == rangeLast + 1) {
                rangeLast = line;
            } else {
                m_displayMap.invalidateLineRange(rangeFirst, rangeLast);
                rangeFirst = line;
                rangeLast = line;
            }
        }
        if (rangeFirst >= 0) {
            m_displayMap.invalidateLineRange(rangeFirst, rangeLast);
        }
    }
}

void EditorView::MarkLineIndex::build(const std::vector<const MarkDecoration*>& marks)
{
    const int count = static_cast<int>(marks.size());
    if (count == 0) {
        buildTreeFromBlockMax({}, false);
        return;
    }
    const int blockCount = (count + kBlockSize - 1) / kBlockSize;
    std::vector<int> blocks(static_cast<std::size_t>(blockCount),
                            std::numeric_limits<int>::min());
    bool inverted = false;
    int index = 0;
    for (int block = 0; block < blockCount; ++block) {
        const int end = std::min(index + kBlockSize, count);
        int maxTo = std::numeric_limits<int>::min();
        for (; index < end; ++index) {
            const MarkDecoration* mark = marks[static_cast<std::size_t>(index)];
            if (mark->from > mark->to) {
                inverted = true;
            }
            if (mark->to > maxTo) {
                maxTo = mark->to;
            }
        }
        blocks[static_cast<std::size_t>(block)] = maxTo;
    }
    buildTreeFromBlockMax(std::move(blocks), inverted);
}

void EditorView::MarkLineIndex::buildTreeFromBlockMax(std::vector<int> blockMax, bool inverted)
{
    hasInverted = inverted;
    blockMaxTo = std::move(blockMax);
    tree.clear();
    treeBase = 1;
    const int blockCount = static_cast<int>(blockMaxTo.size());
    if (blockCount == 0) {
        return;
    }
    while (treeBase < blockCount) {
        treeBase *= 2;
    }
    tree.assign(static_cast<std::size_t>(treeBase * 2), std::numeric_limits<int>::min());
    for (int i = 0; i < blockCount; ++i) {
        tree[static_cast<std::size_t>(treeBase + i)] = blockMaxTo[static_cast<std::size_t>(i)];
    }
    for (int i = treeBase - 1; i >= 1; --i) {
        tree[static_cast<std::size_t>(i)] =
            std::max(tree[static_cast<std::size_t>(i * 2)], tree[static_cast<std::size_t>(i * 2 + 1)]);
    }
}
int EditorView::MarkLineIndex::findFirstBlockAtLeast(int startBlock, int endBlock,
                                                     int minValue) const
{
    const int blockCount = static_cast<int>(blockMaxTo.size());
    if (blockCount == 0) {
        return -1;
    }
    startBlock = std::clamp(startBlock, 0, blockCount);
    endBlock = std::clamp(endBlock, 0, blockCount);
    if (startBlock >= endBlock) {
        return -1;
    }
    return findFirstBlockRec(tree, 1, 0, treeBase, startBlock, endBlock, minValue);
}

void EditorView::ensureVisibleMeasured() const
{
    const qreal pitch = rowPitch();
    if (pitch <= 0.0) {
        return;
    }
    const qreal viewport = std::max<qreal>(0.0, height());
    // 上下各测约一屏：被其他行估计误差影响的可见行也能在下一轮修正。
    const int screenLines = std::max(1, static_cast<int>(std::ceil(viewport / pitch)));
    int previousFirst = -1;
    int previousLast = -1;
    for (int pass = 0; pass < 8; ++pass) {
        const int totalVisual = std::max(1, m_displayMap.displayLineCount());
        const int firstVisual =
            std::clamp(static_cast<int>(std::floor(m_contentY / pitch)), 0, totalVisual - 1);
        const int lastVisual =
            std::clamp(static_cast<int>(std::floor((m_contentY + viewport) / pitch)), firstVisual,
                       totalVisual - 1);
        const int firstDoc = m_displayMap.docLineForVisualLine(firstVisual);
        const int lastDoc = m_displayMap.docLineForVisualLine(lastVisual);
        const int measureFirst = std::max(0, firstDoc - screenLines);
        const int measureLast = std::min(m_displayMap.lineCount() - 1, lastDoc + screenLines);
        // 估计（未测行按 1 行）会随测量写回改变视觉行总数；待测文档区间不变
        // 即视为可见窗口稳定。上限 8 轮兜底，避免极端长行来回振荡。
        if (measureFirst == previousFirst && measureLast == previousLast) {
            break;
        }
        previousFirst = measureFirst;
        previousLast = measureLast;
        m_displayMap.measureRange(measureFirst, measureLast);
    }
    m_contentY = std::clamp(m_contentY, 0.0, std::max<qreal>(0.0, contentHeightRaw() - viewport));
}

EditorView::PositionInfo EditorView::positionInfo(int pos) const
{
    const Text& doc = m_state.doc();
    pos = std::clamp(pos, 0, doc.length());
    const Line line = doc.lineAt(pos);
    const int docLine = line.number - 1;
    // 目标行自身用实值，避免「光标所在行的折行数」还是 1 的估计。
    m_displayMap.measureLine(docLine);
    const int column = pos - line.from;
    const QTextLayout* layout = layoutForLine(docLine);
    const int layoutColumn = layoutColumnFor(docLine, column);
    int localLine = 0;
    if (layout) {
        for (int i = 0; i < layout->lineCount(); ++i) {
            const QTextLine textLine = layout->lineAt(i);
            if (layoutColumn >= textLine.textStart()
                && layoutColumn < textLine.textStart() + textLine.textLength()) {
                localLine = i;
                break;
            }
            localLine = i;
        }
    }
    return {docLine, localLine, column, m_displayMap.firstVisualLine(docLine) + localLine};
}

QRectF EditorView::rectForPosition(int pos) const
{
    ensureVisibleMeasured();
    const PositionInfo info = positionInfo(pos);
    const QTextLayout* layout = layoutForLine(info.docLine);
    const qreal originX = textOriginX();
    qreal x = originX;
    // 光标高度取光标所在视觉行的文本行高（QTextLayout 单行行框 = 字体
    // ascent+descent），而非行距 rowPitch（含 lineHeight factor，可远大于
    // 字体行高）。y 与文本行顶对齐（updatePaintNode 按 visual*rowPitch 画行），
    // 软换行时每视觉行各自取行高，光标只覆盖所在视觉行的文本行框。
    qreal height = QFontMetricsF(m_font).height();
    if (layout && info.localLine >= 0 && info.localLine < layout->lineCount()) {
        const QTextLine textLine = layout->lineAt(info.localLine);
        int cursorColumn = layoutColumnFor(info.docLine, info.column); // 相对布局文本的绝对位置
        x = originX + textLine.cursorToX(&cursorColumn);
        height = textLine.height();
    }
    const qreal y = static_cast<qreal>(info.visualLine) * rowPitch() - m_contentY;
    return QRectF(x, y, 1.0, height);
}

QRectF EditorView::lineRect(int docLine) const
{
    ensureVisibleMeasured();
    docLine = std::clamp(docLine, 0, std::max(0, lineCount() - 1));
    // 先测该行：行矩形高度与首视觉行都依赖实值（估计值可能是 1）。
    m_displayMap.measureLine(docLine);
    const qreal pitch = rowPitch();
    const int visualLine = m_displayMap.firstVisualLine(docLine);
    const int wraps = std::max(1, m_displayMap.wrapCount(docLine));
    return QRectF(textOriginX(), static_cast<qreal>(visualLine) * pitch - m_contentY,
                  contentWidth(), static_cast<qreal>(wraps) * pitch);
}

int EditorView::docLineAtLineNumber(int lineNumber) const
{
    return std::clamp(lineNumber - 1, 0, std::max(0, lineCount() - 1));
}

void EditorView::goToLine(int lineNumber)
{
    const int docLine = docLineAtLineNumber(lineNumber);
    const Line line = m_state.doc().line(docLine + 1);
    const qreal oldContentY = m_contentY;
    const int oldDisplayLineCount = displayLineCount();
    moveCursor(line.from, false);
    // moveCursor 未变化时不会走 adoptTransaction 的自动展开与滚动，这里补齐：
    // 目标行被折叠隐藏时先展开包含它的折叠（与搜索跳转同口径）。
    if (!m_folds.empty() && removeFoldsContainingPosition(line.from)) {
        commitFoldState(oldDisplayLineCount, oldContentY);
    }
    ensureCursorVisible();
    if (!qFuzzyCompare(oldContentY, m_contentY)) {
        emit contentYChanged();
        emit cursorRectangleChanged();
        update();
    }
}

// ---------------------------------------------------------------------------
// 折叠（M2/S5b，设计稿 §8）
// ---------------------------------------------------------------------------

void EditorView::toggleFold(int docLine)
{
    docLine = std::clamp(docLine, 0, std::max(0, lineCount() - 1));
    // 用户折叠以最新语法树为准：去抖窗口内的待解析事务先重放。
    flushSyntax();

    const int oldDisplayLineCount = displayLineCount();
    const qreal oldContentY = m_contentY;
    // 已有折叠锚点 → 展开（同锚点的重复区间一并移除，保证一次点击全展开）。
    const auto folded =
        std::find_if(m_folds.begin(), m_folds.end(),
                     [docLine](const std::pair<int, int>& fold) { return fold.first == docLine; });
    if (folded != m_folds.end()) {
        std::erase_if(m_folds,
                      [docLine](const std::pair<int, int>& fold) { return fold.first == docLine; });
    } else {
        const std::vector<SyntaxFoldRange> ranges = m_syntax.foldRanges();
        const auto range =
            std::find_if(ranges.begin(), ranges.end(), [docLine](const SyntaxFoldRange& candidate) {
                return candidate.firstLine == docLine;
            });
        if (range == ranges.end()) {
            return; // 不可折叠：no-op
        }
        m_folds.emplace_back(range->firstLine, range->lastLine);
    }
    commitFoldState(oldDisplayLineCount, oldContentY);
}

void EditorView::foldAll()
{
    flushSyntax();
    const int oldDisplayLineCount = displayLineCount();
    const qreal oldContentY = m_contentY;
    bool changed = false;
    for (const SyntaxFoldRange& range : m_syntax.foldRanges()) {
        const std::pair<int, int> fold {range.firstLine, range.lastLine};
        const bool exists =
            std::any_of(m_folds.begin(), m_folds.end(),
                        [&fold](const std::pair<int, int>& current) { return current == fold; });
        if (!exists) {
            m_folds.push_back(fold);
            changed = true;
        }
    }
    if (changed) {
        commitFoldState(oldDisplayLineCount, oldContentY);
    }
}

void EditorView::unfoldAll()
{
    if (m_folds.empty()) {
        return;
    }
    const int oldDisplayLineCount = displayLineCount();
    const qreal oldContentY = m_contentY;
    m_folds.clear();
    commitFoldState(oldDisplayLineCount, oldContentY);
}

bool EditorView::isFolded(int docLine) const { return isFoldAnchor(docLine); }

bool EditorView::isFoldable(int docLine) const { return m_foldAnchors.contains(docLine); }

bool EditorView::isFoldAnchor(int docLine) const
{
    return std::any_of(m_folds.begin(), m_folds.end(), [docLine](const std::pair<int, int>& fold) {
        return fold.first == docLine;
    });
}

void EditorView::applyFoldState()
{
    m_displayMap.setFoldedLines(m_folds);
    // 折叠只改变可见行集合，不改变行内容/换行/格式缓存：保留布局与格式缓存，
    // 仅标记文本/装饰需要按新可见范围重绘。
    m_paintDirty |= kPaintText | kPaintDecoration;
}

void EditorView::commitFoldState(int oldDisplayLineCount, qreal oldContentY)
{
    applyFoldState();
    // 让 displayLineCount 从估计收敛到实值（展开后隐藏行回到未测量）。
    ensureVisibleMeasured();
    if (displayLineCount() != oldDisplayLineCount) {
        emit displayLineCountChanged();
    }
    emit contentHeightChanged();
    emit cursorRectangleChanged();
    if (!qFuzzyCompare(oldContentY, m_contentY)) {
        emit contentYChanged();
    }
    update();
}

std::vector<std::pair<int, int>> EditorView::remapFoldsFor(const Transaction& tr) const
{
    std::vector<std::pair<int, int>> result;
    if (m_folds.empty() || !tr.docChanged()) {
        return result;
    }
    const Text& oldDoc = tr.startState().doc();
    const Text& newDoc = tr.state().doc();
    if (oldDoc.lines() <= 0 || newDoc.lines() <= 0) {
        return result;
    }
    const int oldLastLine = oldDoc.lines() - 1;
    const int newLastLine = newDoc.lines() - 1;
    const ChangeSet& changes = tr.changes();
    result.reserve(m_folds.size());
    for (const std::pair<int, int>& fold : m_folds) {
        const int first = std::clamp(fold.first, 0, oldLastLine);
        const int last = std::clamp(fold.second, 0, oldLastLine);
        if (last <= first) {
            continue;
        }
        // 变更触及隐藏段 [first+1, last]（含插入点落在隐藏行）→ 该折叠展开。
        bool touchedHidden = false;
        changes.iterChangedRanges([&](int fromA, int toA, int, int) {
            if (touchedHidden) {
                return;
            }
            const int changedFirst = oldDoc.lineAt(fromA).number - 1;
            const int changedLast = oldDoc.lineAt(toA).number - 1;
            touchedHidden = changedLast >= first + 1 && changedFirst <= last;
        });
        if (touchedHidden) {
            continue;
        }
        // 边界插入归属折叠之外：起点 affinities 后置（内容下移时锚点跟随），
        // 终点前置（在折叠末尾插入的换行不把新行吞进折叠）。
        const int oldStart = oldDoc.line(first + 1).from;
        const int oldEnd = oldDoc.line(last + 1).to;
        const int newStart = changes.mapPos(oldStart, 1);
        const int newEnd = changes.mapPos(oldEnd, -1);
        const int newFirst = std::clamp(newDoc.lineAt(newStart).number - 1, 0, newLastLine);
        const int newLast = std::clamp(newDoc.lineAt(newEnd).number - 1, 0, newLastLine);
        if (newLast <= newFirst) {
            continue;
        }
        result.emplace_back(newFirst, newLast);
    }
    return result;
}

bool EditorView::removeFoldsContainingPosition(int pos)
{
    if (m_folds.empty()) {
        return false;
    }
    const int docLine = m_state.doc().lineAt(pos).number - 1;
    const std::size_t before = m_folds.size();
    std::erase_if(m_folds, [docLine](const std::pair<int, int>& fold) {
        return docLine > fold.first && docLine <= fold.second;
    });
    return m_folds.size() != before;
}

bool EditorView::expandFoldsForCursorOrSelection()
{
    // 选区两端都检查：goToLine 折叠选区、搜索跳转给的是 [start, end)，
    // 光标（head）在末尾；任一端落入隐藏行都展开包含它的折叠。
    bool changed = removeFoldsContainingPosition(cursorPosition());
    changed = removeFoldsContainingPosition(selectionStart()) || changed;
    changed = removeFoldsContainingPosition(selectionEnd()) || changed;
    return changed;
}

void EditorView::refreshFoldAnchors()
{
    QSet<int> anchors;
    for (const SyntaxFoldRange& range : m_syntax.foldRanges()) {
        anchors.insert(range.firstLine);
    }
    m_foldAnchors = std::move(anchors);
}

QRectF EditorView::cursorRectangle() const { return rectForPosition(cursorPosition()); }

QPointF EditorView::pointFromPosition(int pos) const { return rectForPosition(pos).topLeft(); }

int EditorView::positionFromPoint(const QPointF& point) const
{
    ensureVisibleMeasured();
    const qreal pitch = rowPitch();
    if (pitch <= 0.0) {
        return 0;
    }
    const int totalVisual = std::max(1, m_displayMap.displayLineCount());
    int visualLine = static_cast<int>(std::floor((point.y() + m_contentY) / pitch));
    visualLine = std::clamp(visualLine, 0, totalVisual - 1);
    const int docLine = m_displayMap.docLineForVisualLine(visualLine);
    const QTextLayout* layout = layoutForLine(docLine);
    int localLine = visualLine - m_displayMap.firstVisualLine(docLine);
    if (layout) {
        localLine = std::clamp(localLine, 0, layout->lineCount() - 1);
    } else {
        localLine = 0;
    }
    int layoutColumn = 0;
    if (layout) {
        layoutColumn = layout->lineAt(localLine).xToCursor(point.x() - textOriginX());
    }
    const Line line = m_state.doc().line(docLine + 1);
    const int lineLength = static_cast<int>(line.text.size());
    const int column = logicalColumnFor(docLine, layoutColumn);
    return std::clamp(line.from + std::clamp(column, 0, lineLength), 0, m_state.doc().length());
}

int EditorView::previousGraphemePosition(int pos) const
{
    const Text& doc = m_state.doc();
    pos = std::clamp(pos, 0, doc.length());
    if (pos == 0) {
        return 0;
    }
    const Line line = doc.lineAt(pos);
    if (pos == line.from) {
        return pos - 1; // 换行符（独立字素簇边界）→ 上一行行尾
    }
    QTextBoundaryFinder finder(QTextBoundaryFinder::Grapheme, line.text);
    finder.setPosition(pos - line.from);
    const qsizetype boundary = finder.toPreviousBoundary();
    return line.from + (boundary < 0 ? 0 : static_cast<int>(boundary));
}

int EditorView::nextGraphemePosition(int pos) const
{
    const Text& doc = m_state.doc();
    pos = std::clamp(pos, 0, doc.length());
    if (pos == doc.length()) {
        return pos;
    }
    const Line line = doc.lineAt(pos);
    if (pos == line.to) {
        return pos + 1; // 换行符之后 → 下一行行首
    }
    QTextBoundaryFinder finder(QTextBoundaryFinder::Grapheme, line.text);
    finder.setPosition(pos - line.from);
    const qsizetype boundary = finder.toNextBoundary();
    return line.from
           + (boundary < 0 ? static_cast<int>(line.text.size()) : static_cast<int>(boundary));
}

// 词跳目标语义移植自 CM6 cursorGroupLeft/Right → EditorView.moveByGroup → byGroup（驱动
// moveByChar 逐字素簇移动）：沿方向逐字素簇移动，至少移一个；首个移过的簇定类别
// （charGroupOf），其后类别相同才继续，首类别为空白时改采下一类别（空白与其后的词/标点
// 一并越过）。跨行时把换行符当作一个空白字符喂入（换行归 Space，故行首/行尾没有独立
// 停点：行首 ← 越过换行与前导空白后改采上一行的组，行尾 → 同理）；文档首尾夹取。
// ← 落组起始、→ 落组末尾。键位为本应用按平台惯例自选（mac ⌥←/→、其他平台 Ctrl+←/→）。
int EditorView::groupBoundary(int pos, bool forward) const
{
    const Text& doc = m_state.doc();
    pos = std::clamp(pos, 0, doc.length());
    Line line = doc.lineAt(pos);
    QTextBoundaryFinder finder(QTextBoundaryFinder::Grapheme, line.text);
    bool started = false;
    CharGroup cat = CharGroup::Space;
    const auto feed = [&started, &cat](CharGroup nextCat) {
        if (!started) {
            started = true;
            cat = nextCat;
            return true;
        }
        if (cat == CharGroup::Space) {
            cat = nextCat;
        }
        return cat == nextCat;
    };
    for (;;) {
        if (forward ? pos == doc.length() : pos == 0) {
            return pos;
        }
        if (forward ? pos == line.to : pos == line.from) {
            if (!feed(CharGroup::Space)) {
                return pos;
            }
            pos += forward ? 1 : -1;
            const Line nextLine = doc.lineAt(pos);
            finder = QTextBoundaryFinder(QTextBoundaryFinder::Grapheme, nextLine.text);
            line = nextLine;
            continue;
        }
        const int col = pos - line.from;
        finder.setPosition(col);
        const qsizetype boundary = forward ? finder.toNextBoundary() : finder.toPreviousBoundary();
        const int next = boundary < 0
                             ? (forward ? static_cast<int>(line.text.size()) : 0)
                             : static_cast<int>(boundary);
        if (!feed(charGroupOf(line.text, std::min(col, next), std::max(col, next)))) {
            return pos;
        }
        pos = line.from + next;
    }
}

// 导航目标位置。各类别的 CM6 行为出处：
//   WordBackward/Forward  cursorGroupLeft/Right（moveByGroup → byGroup）
//   LineStart/End         cursorLineBoundaryBackward/Forward（moveByLineBoundary：视觉行停点
//                         + smart-home，见 lineBoundaryTarget）
//   LogicalLineStart/End  cursorLineStart/End（moveToLineBoundary(range, forward,
//                         includeWrap=false)：逻辑行首尾，无视觉行停点、无 smart-home）
//   DocumentStart/End     cursorDocStart/End（setSel 单 range）
int EditorView::navigationTarget(NavigationTarget target, int pos) const
{
    switch (target) {
    case NavigationTarget::WordBackward:
        return groupBoundary(pos, false);
    case NavigationTarget::WordForward:
        return groupBoundary(pos, true);
    case NavigationTarget::LineStart:
        return lineBoundaryTarget(pos, false);
    case NavigationTarget::LineEnd:
        return lineBoundaryTarget(pos, true);
    case NavigationTarget::LogicalLineStart:
        return m_state.doc().lineAt(pos).from;
    case NavigationTarget::LogicalLineEnd:
        return m_state.doc().lineAt(pos).to;
    case NavigationTarget::DocumentStart:
        return 0;
    case NavigationTarget::DocumentEnd:
        return m_state.doc().length();
    }
    return std::clamp(pos, 0, m_state.doc().length());
}

// 视觉行边界（CM6 EditorView.moveToLineBoundary 的 includeWrap 分支）。CM6 按光标的 y 坐标
// 用 posAtCoords 在可视区最左/最右取位置，即光标所在视觉行的首/尾；QuickMirror 的视觉行由
// 与渲染、Up/Down 同源的行布局（positionInfo 定位 + layoutForLine 的 QTextLayout）直接
// 给出：包含 pos 的 QTextLine 的 textStart()（首）/ textStart()+textLength()（尾），经
// logicalColumnFor 折回文档列（剔除 inlay 注入文本）。该逻辑行只有一个视觉行（未折行；
// 折行开关落地后不折行的行同此）时无视觉行停点，返回 nullopt 交由调用方落逻辑行边界。
//
// 交界位置按移动方向归属。CM6 以光标 assoc 表达到达方向（moveToLineBoundary 用
// coordsAtPos(start.assoc < 0 ? head - 1 : head) 取坐标）：backward 移动落下的光标关联
// 前一字符，软折行交界在该语境下属于前一视觉行。QuickMirror 导航落点经
// EditorSelection::cursor(pos) 不带 assoc，故以移动方向等价表达该行为：
//   forward   交界归其后的视觉行（positionInfo 的归属，光标也画在下一视觉行行首）→
//             落下一视觉行尾；
//   backward  光标恰在某视觉行首（且不是逻辑行首）时取前一视觉行 → 落前一视觉行首。
// 由此 Home / End 均逐视觉行对称推进（Home 从行尾恰按「视觉行数」次到列 0）。
// backward 视觉行停点（CM6 EditorView.moveToLineBoundary 的 includeWrap 分支，backward 方向）：
// 取光标所在视觉行的行首，经 logicalColumnFor 折回文档列（剔除 inlay 注入文本）。该逻辑行
// 只有一个视觉行（未折行；折行开关落地后不折行的行同此）时无视觉行停点，返回 nullopt 交由
// 调用方落逻辑行边界。
//
// 交界位置按移动方向归属。CM6 以光标 assoc 表达到达方向（moveToLineBoundary 用
// coordsAtPos(start.assoc < 0 ? head - 1 : head) 取坐标）：backward 移动落下的光标关联
// 前一字符，软折行交界在该语境下属于前一视觉行。QuickMirror 导航落点经
// EditorSelection::cursor(pos) 不带 assoc，故以移动方向等价表达：光标恰在某视觉行首（且
// 不是逻辑行首）时取前一视觉行 → 落前一视觉行首。forward 方向见 visualLineEndTarget。
// 由此 Home / End 均逐视觉行对称推进（Home 从行尾恰按「视觉行数」次到列 0）。
std::optional<int> EditorView::visualLineBoundary(int pos) const
{
    const PositionInfo info = positionInfo(pos);
    const QTextLayout* layout = layoutForLine(info.docLine);
    if (layout == nullptr || layout->lineCount() <= 1 || info.localLine >= layout->lineCount()) {
        return std::nullopt;
    }
    const Line line = m_state.doc().line(info.docLine + 1);
    // 起始目标：光标所在视觉行；光标恰在其行首（交界，且不是首视觉行）则归前一视觉行。
    const bool atLineStart =
        layoutColumnFor(info.docLine, info.column) == layout->lineAt(info.localLine).textStart();
    int target = info.localLine - (atLineStart ? 1 : 0);
    // 从目标行起逐行向前找行首。行首折回后与光标同文档位的停点没有独立的文档位置可停留
    //（inlay 落在逻辑行尾时，layoutColumnFor 的 trailing 规则把 line.to 映射到 inlay 之后，
    // 光标落在末尾的纯 inlay 视觉行内，其行首折回即 line.to），退到前一视觉行再找；退到首
    // 视觉行仍同位则整行没有可停留的行首，返回 nullopt 交由调用方落逻辑行首（smart-home 在
    // 那里接手）。与 forward 的 visualLineEndTarget「同位越过」镜像对称。
    for (; target >= 0; --target) {
        const QTextLine textLine = layout->lineAt(target);
        const int boundary = line.from + logicalColumnFor(info.docLine, textLine.textStart());
        if (boundary != pos) {
            return boundary;
        }
    }
    return std::nullopt;
}

// forward 视觉行停点（同上，forward 方向）：光标所在视觉行的行尾折回文档位；交界位置
// 归其后的视觉行（positionInfo 的归属，光标也画在下一视觉行行首）。
//
// 若行尾折回后与光标同文档位，该停点没有独立的文档位置可供停留——纯 inlay 视觉行（行内
// 只有注入文本、无文档字符）经 logicalColumnFor 整行折回其起点；此时继续取下一视觉行行尾，
// 直到得到不同于光标的文档位，没有则返回 nullopt（落逻辑行尾）。不这样做则从该行内按 End
// 永远停在同一文档位（不动点）。CM6 的 inlay 走 widget 不占文档坐标，行尾总有独立文档位；
// 这是 QuickMirror 把 inlay 注入布局的固有差异的等价处理。
std::optional<int> EditorView::visualLineEndTarget(int pos) const
{
    const PositionInfo info = positionInfo(pos);
    const QTextLayout* layout = layoutForLine(info.docLine);
    if (layout == nullptr || layout->lineCount() <= 1 || info.localLine >= layout->lineCount()) {
        return std::nullopt;
    }
    const Line line = m_state.doc().line(info.docLine + 1);
    for (int localLine = info.localLine; localLine < layout->lineCount(); ++localLine) {
        const QTextLine textLine = layout->lineAt(localLine);
        const int boundary =
            line.from + logicalColumnFor(info.docLine, textLine.textStart() + textLine.textLength());
        if (boundary != pos) {
            return boundary;
        }
    }
    return std::nullopt;
}

// CM6 moveByLineBoundary（@codemirror/commands，Home/End 与 mac ⌘←/→ 的行为出处）：
//   1. moved = moveToLineBoundary(range, forward)（includeWrap 缺省 true）——软折行下先落
//      光标所在视觉行的首/尾（backward visualLineBoundary / forward visualLineEndTarget，
//      交界按移动方向归属）；
//   2. 若 moved 与光标同位且不是逻辑行首/尾（已在视觉行边界），改落逻辑行首/尾
//      （moveToLineBoundary(..., includeWrap=false)）。两方向的视觉行停点都不与光标同位
//      ——同位的停点没有独立的文档位置可停留（见 visualLineBoundary / visualLineEndTarget），
//      均已逐视觉行越过；故此处落到逻辑边界即对应「无视觉行停点」：已到逻辑边界、所在
//      逻辑行未折行，或整行没有可停留的视觉行边界（如 inlay 落在逻辑行尾时的 Home）。
//   3. backward 且结果为 line.from 且行非空：smart-home——行首前导空白数 space（最多看前
//      100 个字符，空白按 QChar::isSpace，即 Unicode 空白）非零且光标不在 line.from + space
//      时改落 line.from + space。列 0 与首个非空白字符之间往返；全空白行的该位置即行尾。
// ⌃A/⌃E 的 cursorLineStart/End 不走此处（includeWrap=false，直接逻辑行首尾，无 smart-home）。
int EditorView::lineBoundaryTarget(int pos, bool forward) const
{
    const Text& doc = m_state.doc();
    pos = std::clamp(pos, 0, doc.length());
    const Line line = doc.lineAt(pos);
    const int logicalBoundary = forward ? line.to : line.from;
    int moved = logicalBoundary;
    // 视觉行停点；未折行或没有可停留的停点（返回 nullopt）时保持逻辑边界。与光标同文档位
    // 的视觉行边界没有独立的文档位置可停留，两个方向都会逐视觉行越过（backward 见
    // visualLineBoundary，forward 见 visualLineEndTarget）；整行没有可停留的边界时落逻辑边界，
    // backward 的 smart-home 在那里接手。这是 CM6「视觉行边界停点」在 QuickMirror inlay 占
    // 文档坐标下的等价表达。
    if (const std::optional<int> visual =
            forward ? visualLineEndTarget(pos) : visualLineBoundary(pos)) {
        moved = *visual;
    }
    // smart-home：仅 backward、落 line.from 且行非空时生效。
    if (!forward && moved == line.from && line.to > line.from) {
        int space = 0;
        constexpr int kMaxSmartHomeScan = 100;
        while (space < kMaxSmartHomeScan && space < static_cast<int>(line.text.size())
               && line.text.at(space).isSpace()) {
            ++space;
        }
        if (space > 0 && pos != line.from + space) {
            moved = line.from + space;
        }
    }
    return moved;
}

// 导航落点。无 ⇧：CM6 moveSel 逐 range（cursorGroup*、cursorLineBoundary* 皆然）；文档
// 首尾例外——cursorDocStart/End 是 setSel({anchor: 0 | doc.length}) 单 range，收成单光标。
// ⇧：CM6 extendSel 逐 range 扩选（extendEachRange，各 range 保留 anchor）；文档首尾的 ⇧
// 变体（selectDocStart/End）沿用主 range anchor 的单 range 扩选（既有口径）。
void EditorView::navigate(NavigationTarget target, bool keepAnchor)
{
    const EditorSelection& current = m_state.selection();
    const bool singleRange = target == NavigationTarget::DocumentStart
                             || target == NavigationTarget::DocumentEnd;
    if (keepAnchor) {
        if (singleRange) {
            moveCursor(navigationTarget(target, cursorPosition()), true);
        } else {
            extendEachRange([this, target](int head) { return navigationTarget(target, head); });
        }
        return;
    }
    if (!singleRange && current.ranges().size() > 1) {
        std::vector<SelectionRange> moved;
        moved.reserve(current.ranges().size());
        for (const SelectionRange& range : current.ranges()) {
            moved.push_back(EditorSelection::cursor(navigationTarget(target, range.head())));
        }
        dispatch(TransactionSpec {
            .selection = EditorSelection::create(std::move(moved), current.mainIndex()),
        });
        return;
    }
    moveCursor(navigationTarget(target, cursorPosition()), false);
}

// CM6 extendSel：对每个 range 以 range.head() 起算目标、range.extend(newHead) 保留 anchor
// 只更新 head；全部 range 经 EditorSelection::create 规范化（排序、合并重叠/相触 range，
// 保持 main 指向）后一次 dispatch。所有 range 均未变化时不 dispatch（与 moveCursor 的
// 无变化早退一致，避免多余的光标/选区信号）。
void EditorView::extendEachRange(const std::function<int(int)>& moveTo)
{
    const EditorSelection& current = m_state.selection();
    std::vector<SelectionRange> extended;
    extended.reserve(current.ranges().size());
    bool changed = false;
    for (const SelectionRange& range : current.ranges()) {
        const int head = std::clamp(moveTo(range.head()), 0, m_state.doc().length());
        changed = changed || head != range.head();
        extended.push_back(range.extend(head));
    }
    if (!changed) {
        return;
    }
    dispatch(TransactionSpec {
        .selection = EditorSelection::create(std::move(extended), current.mainIndex()),
    });
}

#if defined(Q_OS_MACOS)
// macOS 原生导航组合（键位为本应用按平台惯例自选），行为出处：
//   ⌥←/→   cursorGroupLeft/Right（moveByGroup → byGroup）
//   ⌘←/→   cursorLineBoundaryLeft/Right（moveByLineBoundary：视觉行停点 + smart-home，与
//          Home/End 同 lineBoundaryTarget）
//   ⌘↑/↓   cursorDocStart/End
//   ⌃A/⌃E  cursorLineStart/End（moveToLineBoundary(range, forward, includeWrap=false)，
//          逻辑行首尾，无视觉行停点、无 smart-home）
// 均可附 ⇧ 扩选（extendSel 逐 range）。
// 修饰位按 Qt 对换事实（物理 ⌘ 报 ControlModifier、物理 ⌃ 报 MetaModifier、⌥ 报
// AltModifier；TerminalItem::mapModifiers 同源）精确匹配，仅允许附加 ⇧。
bool EditorView::handleMacNavigationKey(QKeyEvent* event)
{
    const Qt::KeyboardModifiers mods = event->modifiers()
                                       & (Qt::ShiftModifier | Qt::ControlModifier | Qt::AltModifier
                                          | Qt::MetaModifier);
    const bool shift = mods.testFlag(Qt::ShiftModifier);
    const auto exact = [mods](Qt::KeyboardModifiers base) {
        return mods == base || mods == (base | Qt::ShiftModifier);
    };
    switch (event->key()) {
    case Qt::Key_Left: // ⌥← cursorGroupLeft；⌘← cursorLineBoundaryLeft
        if (exact(Qt::AltModifier)) {
            navigate(NavigationTarget::WordBackward, shift);
            return true;
        }
        if (exact(Qt::ControlModifier)) {
            navigate(NavigationTarget::LineStart, shift);
            return true;
        }
        return false;
    case Qt::Key_Right: // ⌥→ cursorGroupRight；⌘→ cursorLineBoundaryRight
        if (exact(Qt::AltModifier)) {
            navigate(NavigationTarget::WordForward, shift);
            return true;
        }
        if (exact(Qt::ControlModifier)) {
            navigate(NavigationTarget::LineEnd, shift);
            return true;
        }
        return false;
    case Qt::Key_Up: // ⌘↑ cursorDocStart
        if (exact(Qt::ControlModifier)) {
            navigate(NavigationTarget::DocumentStart, shift);
            return true;
        }
        return false;
    case Qt::Key_Down: // ⌘↓ cursorDocEnd
        if (exact(Qt::ControlModifier)) {
            navigate(NavigationTarget::DocumentEnd, shift);
            return true;
        }
        return false;
    case Qt::Key_A: // ⌃A cursorLineStart（逻辑行首，无 smart-home）
        if (exact(Qt::MetaModifier)) {
            navigate(NavigationTarget::LogicalLineStart, shift);
            return true;
        }
        return false;
    case Qt::Key_E: // ⌃E cursorLineEnd（逻辑行尾，无视觉行停点）
        if (exact(Qt::MetaModifier)) {
            navigate(NavigationTarget::LogicalLineEnd, shift);
            return true;
        }
        return false;
    default:
        return false;
    }
}
#endif

int EditorView::positionOnAdjacentVisualLine(int deltaVisual) const
{
    return positionOnAdjacentVisualLineFrom(cursorPosition(), deltaVisual);
}

int EditorView::positionOnAdjacentVisualLineFrom(int pos, int deltaVisual) const
{
    const PositionInfo info = positionInfo(pos);
    // 源列换算成「源视觉行内」的相对列，跨软换行时保持水平位置。
    int relativeColumn = layoutColumnFor(info.docLine, info.column);
    if (const QTextLayout* sourceLayout = layoutForLine(info.docLine);
        sourceLayout && info.localLine >= 0 && info.localLine < sourceLayout->lineCount()) {
        relativeColumn -= sourceLayout->lineAt(info.localLine).textStart();
    }
    const int totalVisual = std::max(1, m_displayMap.displayLineCount());
    const int targetVisual = std::clamp(info.visualLine + deltaVisual, 0, totalVisual - 1);
    const int docLine = m_displayMap.docLineForVisualLine(targetVisual);
    const Line line = m_state.doc().line(docLine + 1);
    const QTextLayout* layout = layoutForLine(docLine);
    if (!layout || layout->lineCount() == 0) {
        return line.from;
    }
    const int localLine = std::clamp(targetVisual - m_displayMap.firstVisualLine(docLine), 0,
                                     layout->lineCount() - 1);
    const QTextLine textLine = layout->lineAt(localLine);
    // 目标视觉行的列按该行 textLength 夹取（行尾 = 折行符之前）。
    const int layoutColumn =
        textLine.textStart() + std::clamp(relativeColumn, 0, textLine.textLength());
    const int column = logicalColumnFor(docLine, layoutColumn);
    return std::clamp(line.from + column, 0, m_state.doc().length());
}

void EditorView::ensureCursorVisible()
{
    const qreal pitch = rowPitch();
    const qreal viewport = height();
    if (pitch <= 0.0 || viewport <= 0.0) {
        return;
    }
    // 测量是惰性的：滚动到新视口后可见行才收敛，迭代几轮让光标视觉行稳定。
    for (int pass = 0; pass < 4; ++pass) {
        ensureVisibleMeasured();
        const int visualLine = positionInfo(cursorPosition()).visualLine;
        const qreal top = static_cast<qreal>(visualLine) * pitch;
        qreal target = m_contentY;
        if (top < target) {
            target = top;
        } else if (top + pitch > target + viewport) {
            target = top + pitch - viewport;
        }
        const qreal maxY = std::max<qreal>(0.0, contentHeightRaw() - viewport);
        target = std::clamp(std::round(target), 0.0, maxY);
        if (qFuzzyCompare(target, m_contentY)) {
            break;
        }
        m_contentY = target;
    }
}

void EditorView::publishMetricChanges(int oldLineCount, int oldDisplayLineCount)
{
    if (lineCount() != oldLineCount) {
        emit lineCountChanged();
    }
    if (displayLineCount() != oldDisplayLineCount) {
        emit displayLineCountChanged();
    }
}

void EditorView::dispatch(const TransactionSpec& spec) { adoptTransaction(m_state.update(spec)); }

// ---------------------------------------------------------------------------
// 装饰 API（QM-003 / QM-005）
// ---------------------------------------------------------------------------

void EditorView::setKeyHandler(KeyHandler handler) { m_keyHandler = std::move(handler); }

void EditorView::clearKeyHandler() { m_keyHandler = {}; }

int EditorView::cursorCount() const
{
    return static_cast<int>(m_state.selection().ranges().size());
}

QVariantList EditorView::cursorPositions() const
{
    QVariantList result;
    for (const SelectionRange& range : m_state.selection().ranges()) {
        result.append(range.head());
    }
    return result;
}

void EditorView::addCursorAt(int pos)
{
    if (composing() || m_preeditLength > 0) {
        return; // IME 组合暂态只作用于主光标
    }
    pos = std::clamp(pos, 0, m_state.doc().length());
    const EditorSelection& current = m_state.selection();
    for (const SelectionRange& range : current.ranges()) {
        if (range.empty() && range.head() == pos) {
            return;
        }
    }
    const EditorSelection next = current.addRange(EditorSelection::cursor(pos), false);
    dispatch(TransactionSpec {.selection = next});
}

void EditorView::clearAdditionalCursors()
{
    if (m_state.selection().ranges().size() <= 1) {
        return;
    }
    dispatch(TransactionSpec {.selection = EditorSelection::single(cursorPosition())});
}

void EditorView::moveCursorsVertically(int deltaVisual)
{
    if (composing() || m_preeditLength > 0) {
        return;
    }
    const EditorSelection& current = m_state.selection();
    if (current.ranges().size() <= 1) {
        moveCursor(positionOnAdjacentVisualLine(deltaVisual), false);
        return;
    }
    std::vector<SelectionRange> moved;
    moved.reserve(current.ranges().size());
    for (const SelectionRange& range : current.ranges()) {
        moved.push_back(
            EditorSelection::cursor(positionOnAdjacentVisualLineFrom(range.head(), deltaVisual)));
    }
    dispatch(TransactionSpec {
        .selection = EditorSelection::create(std::move(moved), current.mainIndex()),
    });
}

void EditorView::registerCommand(const QString& name, CommandHandler handler)
{
    m_commands.insert(name, std::move(handler));
}

void EditorView::unregisterCommand(const QString& name) { m_commands.remove(name); }

void EditorView::registerKeyBinding(const QString& sequence, const QString& command)
{
    if (sequence.trimmed().isEmpty()) {
        return;
    }
    m_keyBindings.insert(sequence.trimmed(), command);
}

void EditorView::unregisterKeyBinding(const QString& sequence)
{
    m_keyBindings.remove(sequence.trimmed());
}

QStringList EditorView::registeredCommands() const
{
    QStringList names = m_commands.keys();
    names.sort();
    return names;
}

QStringList EditorView::keyBindings() const
{
    QStringList bindings;
    for (auto it = m_keyBindings.cbegin(); it != m_keyBindings.cend(); ++it) {
        bindings.append(it.key() + QLatin1Char('=') + it.value());
    }
    bindings.sort();
    return bindings;
}

bool EditorView::triggerCommand(const QString& name)
{
    const auto it = m_commands.constFind(name);
    if (it == m_commands.cend() || !it.value()) {
        return false;
    }
    it.value()();
    return true;
}

bool EditorView::tryRunKeyBinding(QKeyEvent* event)
{
    if (m_keyBindings.isEmpty() || event == nullptr) {
        return false;
    }
    const Qt::KeyboardModifiers mask =
        Qt::ControlModifier | Qt::AltModifier | Qt::ShiftModifier | Qt::MetaModifier;
    const QKeyCombination combo(static_cast<Qt::KeyboardModifiers>(event->modifiers() & mask),
                                static_cast<Qt::Key>(event->key()));
    for (auto it = m_keyBindings.cbegin(); it != m_keyBindings.cend(); ++it) {
        const QKeySequence sequence(it.key());
        bool matches = false;
        for (int i = 0; i < sequence.count(); ++i) {
            if (sequence[static_cast<uint>(i)] == combo) {
                matches = true;
                break;
            }
        }
        if (matches && triggerCommand(it.value())) {
            return true;
        }
    }
    return false;
}

void EditorView::setMarkDecorations(const QString& source, const std::vector<MarkDecoration>& marks)
{
    // 只有变更前后该 source 含 Foreground mark 时才可能影响文本格式（Background/
    // Underline 等只影响装饰几何）；先记旧覆盖缓存行，重建后再记新覆盖行。
    const bool hasCachedLines = !m_lineCaches.isEmpty();
    bool oldForeground = false;
    if (hasCachedLines) {
        const auto oldIt = m_decorations.constFind(source);
        oldForeground = oldIt != m_decorations.cend() && marksContainForeground(oldIt.value().marks);
    }
    if (oldForeground) {
        invalidateDecorationFormatLinesTouchingMarks();
    }
    // 复用同 source 既有 vector 容量（size 相同时原地 memcpy，避免每轮释放/
    // 重建整块 marks 存储）；rebuildDecorationCache 随后重建指针缓存与行索引。
    static_assert(std::is_trivially_copyable_v<MarkDecoration>);
    std::vector<MarkDecoration>& target = m_decorations[source].marks;
    if (target.capacity() < marks.size()) {
        // 首次/扩容：用拷贝构造一次性分配并复制，避免 resize 对 6 万条
        // MarkDecoration 逐个默认构造的高开销。
        std::vector<MarkDecoration> replacement(marks);
        target.swap(replacement);
    } else {
        if (target.size() != marks.size()) {
            target.resize(marks.size());
        }
        if (!marks.empty()) {
            std::memcpy(target.data(), marks.data(), marks.size() * sizeof(MarkDecoration));
        }
    }
    rebuildDecorationCache();
    if (hasCachedLines && marksContainForeground(marks)) {
        invalidateDecorationFormatLinesTouchingMarks();
    }
    m_paintDirty |= kPaintDecoration;
    update();
}

void EditorView::setLineDecorations(const QString& source, std::vector<LineDecoration> lines)
{
    m_decorations[source].lines = std::move(lines);
    rebuildDecorationCache();
    m_paintDirty |= kPaintDecoration;
    update();
}

void EditorView::setGutterDecorations(const QString& source, std::vector<GutterDecoration> marks)
{
    m_decorations[source].gutter = std::move(marks);
    rebuildDecorationCache();
    m_paintDirty |= kPaintDecoration;
    update();
}

void EditorView::setInlayDecorations(const QString& source, std::vector<InlayDecoration> inlays)
{
    std::vector<int> affected;
    if (const auto it = m_decorations.constFind(source); it != m_decorations.cend()) {
        std::vector<int> oldLines = decorationLinesForInlays(it.value().inlays);
        affected.insert(affected.end(), oldLines.begin(), oldLines.end());
    }
    {
        std::vector<int> newLines = decorationLinesForInlays(inlays);
        affected.insert(affected.end(), newLines.begin(), newLines.end());
    }
    m_decorations[source].inlays = std::move(inlays);
    rebuildDecorationCache();
    refreshDecorationMetrics(affected);
}

void EditorView::setWidgetDecorations(const QString& source, std::vector<WidgetDecoration> widgets)
{
    std::vector<int> affected;
    if (const auto it = m_decorations.constFind(source); it != m_decorations.cend()) {
        std::vector<int> oldLines = decorationLinesForWidgets(it.value().widgets);
        affected.insert(affected.end(), oldLines.begin(), oldLines.end());
    }
    {
        std::vector<int> newLines = decorationLinesForWidgets(widgets);
        affected.insert(affected.end(), newLines.begin(), newLines.end());
    }
    m_decorations[source].widgets = std::move(widgets);
    rebuildDecorationCache();
    refreshDecorationMetrics(affected);
}

QString EditorView::linkedEditTypedName() const
{
    if (!m_linkedEditActive) {
        return {};
    }
    const int length = m_state.doc().length();
    return m_state.doc().sliceString(std::clamp(m_linkedFrom, 0, length),
                                     std::clamp(m_linkedTo, 0, length));
}

void EditorView::beginLinkedEdit(int primaryFrom, int primaryTo,
                                 std::vector<std::pair<int, int>> linkedRanges)
{
    const int length = m_state.doc().length();
    primaryFrom = std::clamp(primaryFrom, 0, length);
    primaryTo = std::clamp(primaryTo, primaryFrom, length);
    if (primaryTo <= primaryFrom || m_readOnly || m_preeditLength > 0) {
        return;
    }
    m_linkedEditActive = true;
    m_linkedFrom = primaryFrom;
    m_linkedTo = primaryTo;
    m_linkedOriginal = m_state.doc().sliceString(primaryFrom, primaryTo);
    m_linkedRanges.clear();
    for (auto [from, to] : linkedRanges) {
        from = std::clamp(from, 0, length);
        to = std::clamp(to, from, length);
        if (to <= from || (to > primaryFrom && from < primaryTo)) {
            continue;
        }
        m_linkedRanges.emplace_back(from, to);
    }
    std::sort(m_linkedRanges.begin(), m_linkedRanges.end());
    emit linkedEditChanged();
    dispatch(TransactionSpec {.selection = EditorSelection::single(primaryFrom, primaryTo),
                              .scrollIntoView = true});
    ensureCursorVisible();
}

bool EditorView::setLinkedEditText(const QString& text)
{
    if (!m_linkedEditActive || m_readOnly || m_preeditLength > 0) {
        return false;
    }
    const int length = m_state.doc().length();
    const int from = std::clamp(m_linkedFrom, 0, length);
    const int to = std::clamp(m_linkedTo, from, length);
    dispatch(TransactionSpec {
        .changes = ChangeSpec(SingleChangeSpec {from, to, Text::fromString(text)}),
        .selection = EditorSelection::single(from, from + static_cast<int>(text.size())),
        .scrollIntoView = true,
    });
    return true;
}

QString EditorView::endLinkedEdit()
{
    if (!m_linkedEditActive) {
        return {};
    }
    const int length = m_state.doc().length();
    const int from = std::clamp(m_linkedFrom, 0, length);
    const int to = std::clamp(m_linkedTo, from, length);
    const QString typed = m_state.doc().sliceString(from, to);
    const QString original = m_linkedOriginal;
    const int oldHead = m_state.selection().main().head();
    std::vector<std::pair<int, int>> spans;
    spans.emplace_back(from, to);
    for (const auto& [linkedFrom, linkedTo] : m_linkedRanges) {
        const int lf = std::clamp(linkedFrom, 0, length);
        const int lt = std::clamp(linkedTo, lf, length);
        if (lt > lf) {
            spans.emplace_back(lf, lt);
        }
    }
    std::sort(spans.begin(), spans.end());
    std::vector<ChangeSpec> specs;
    int deltaBeforePrimary = 0;
    for (const auto& [spanFrom, spanTo] : spans) {
        specs.emplace_back(SingleChangeSpec {spanFrom, spanTo, Text::fromString(original)});
        if (spanTo <= from) {
            deltaBeforePrimary += static_cast<int>(original.size()) - (spanTo - spanFrom);
        }
    }
    int caret = oldHead;
    if (oldHead >= from && oldHead <= to) {
        const int inName = std::clamp(oldHead - from, 0, static_cast<int>(original.size()));
        caret = from + deltaBeforePrimary + inName;
    } else {
        const ChangeSet mapping = ChangeSet::of(ChangeSpec(std::move(specs)), length);
        caret = mapping.mapPos(oldHead, -1);
        const int mappedFrom = mapping.mapPos(from, -1);
        const int mappedTo = mapping.mapPos(to, 1);
        m_linkedEditApplying = true;
        adoptTransaction(m_state.update(TransactionSpec {
            .changes = mapping,
            .selection = EditorSelection::single(caret),
            .annotations = {Transaction::addToHistory().of(false), linkedEditAnnotation().of(true)},
            .filter = false,
        }));
        m_linkedEditApplying = false;
        resetLinkedEditState();
        emit linkedEditChanged();
        (void)mappedFrom;
        (void)mappedTo;
        return typed;
    }
    const ChangeSet changes = ChangeSet::of(ChangeSpec(std::move(specs)), length);
    m_linkedEditApplying = true;
    adoptTransaction(m_state.update(TransactionSpec {
        .changes = changes,
        .selection = EditorSelection::single(caret),
        .annotations = {Transaction::addToHistory().of(false), linkedEditAnnotation().of(true)},
        .filter = false,
    }));
    m_linkedEditApplying = false;
    resetLinkedEditState();
    emit linkedEditChanged();
    return typed;
}

QString EditorView::cancelLinkedEdit() { return endLinkedEdit(); }

void EditorView::resetLinkedEditState()
{
    const bool wasActive = m_linkedEditActive;
    m_linkedEditActive = false;
    m_linkedFrom = 0;
    m_linkedTo = 0;
    m_linkedOriginal.clear();
    m_linkedRanges.clear();
    m_linkedExitScheduled = false;
    if (wasActive) {
        emit linkedEditChanged();
    }
}

TransactionFilterResult EditorView::handleLinkedEditTransaction(const Transaction& tr) const
{
    TransactionFilterResult result;
    result.value = tr;
    if (!m_linkedEditActive || !tr.docChanged() || m_linkedEditApplying
        || tr.annotation(linkedEditAnnotation())) {
        return result;
    }
    bool inside = true;
    tr.changes().iterChangedRanges([this, &inside](int fromA, int toA, int, int) {
        if (fromA < m_linkedFrom || toA > m_linkedTo) {
            inside = false;
        }
    });
    if (!inside) {
        const_cast<EditorView*>(this)->scheduleLinkedEditExitRequest();
        return result;
    }
    const int newFrom = tr.changes().mapPos(m_linkedFrom, -1);
    const int newTo = tr.changes().mapPos(m_linkedTo, 1);
    const QString name = tr.newDoc().sliceString(newFrom, newTo);
    std::vector<ChangeSpec> mirrored;
    for (const auto& [from, to] : m_linkedRanges) {
        const int mappedFrom = tr.changes().mapPos(from, -1);
        const int mappedTo = tr.changes().mapPos(to, 1);
        mirrored.emplace_back(SingleChangeSpec {mappedFrom, mappedTo, Text::fromString(name)});
    }
    TransactionSpec original = TransactionSpec::of(tr);
    original.annotations.push_back(Transaction::addToHistory().of(false));
    original.annotations.push_back(linkedEditAnnotation().of(true));
    TransactionSpec mirrorSpec;
    mirrorSpec.changes = ChangeSpec(std::move(mirrored));
    mirrorSpec.sequential = true;
    mirrorSpec.filter = false;
    mirrorSpec.annotations = {Transaction::addToHistory().of(false),
                              linkedEditAnnotation().of(true)};
    result.value = std::vector<TransactionSpec> {std::move(original), std::move(mirrorSpec)};
    return result;
}

void EditorView::scheduleLinkedEditExitRequest()
{
    if (m_linkedExitScheduled) {
        return;
    }
    m_linkedExitScheduled = true;
    QTimer::singleShot(0, this, [this]() {
        m_linkedExitScheduled = false;
        if (m_linkedEditActive && !m_linkedEditApplying) {
            emit linkedEditExitRequested();
        }
    });
}

void EditorView::setSyntaxHighlightingEnabled(bool enabled)
{
    if (m_syntaxHighlightingEnabled == enabled) {
        return;
    }
    m_syntaxHighlightingEnabled = enabled;
    invalidateSyntaxHighlightCache();
    invalidateAllFormats();
    emit syntaxHighlightingEnabledChanged();
    update();
}

void EditorView::setAutoCloseEnabled(bool enabled)
{
    if (m_autoCloseEnabled == enabled) {
        return;
    }
    m_autoCloseEnabled = enabled;
    emit autoCloseEnabledChanged();
}

void EditorView::setDecorationPriority(const QString& source, int priority)
{
    if (m_decorations[source].priority == priority) {
        return;
    }
    if (!m_lineCaches.isEmpty()) {
        invalidateDecorationFormatLinesTouchingMarks();
    }
    m_decorations[source].priority = priority;
    rebuildDecorationCache();
    m_paintDirty |= kPaintDecoration;
    update();
}

void EditorView::clearDecorations(const QString& source)
{
    const auto it = m_decorations.constFind(source);
    if (it == m_decorations.cend()) {
        return;
    }
    const bool removedForeground = !m_lineCaches.isEmpty()
                                   && marksContainForeground(it.value().marks);
    const bool layoutAffecting = !it.value().inlays.empty() || !it.value().widgets.empty();
    std::vector<int> affected;
    if (!it.value().inlays.empty()) {
        std::vector<int> lines = decorationLinesForInlays(it.value().inlays);
        affected.insert(affected.end(), lines.begin(), lines.end());
    }
    if (!it.value().widgets.empty()) {
        std::vector<int> lines = decorationLinesForWidgets(it.value().widgets);
        affected.insert(affected.end(), lines.begin(), lines.end());
    }
    if (removedForeground) {
        invalidateDecorationFormatLinesTouchingMarks();
    }
    m_decorations.remove(source);
    rebuildDecorationCache();
    m_paintDirty |= kPaintDecoration;
    if (layoutAffecting) {
        refreshDecorationMetrics(affected);
    } else {
        update();
    }
}

std::vector<int> EditorView::decorationLinesForInlays(
    const std::vector<InlayDecoration>& inlays) const
{
    std::vector<int> lines;
    if (inlays.empty()) {
        return lines;
    }
    const Text& doc = m_state.doc();
    const int docLength = doc.length();
    lines.reserve(inlays.size());
    for (const InlayDecoration& inlay : inlays) {
        const int pos = std::clamp(inlay.pos, 0, docLength);
        lines.push_back(doc.lineAt(pos).number - 1);
    }
    return lines;
}

std::vector<int> EditorView::decorationLinesForWidgets(
    const std::vector<WidgetDecoration>& widgets) const
{
    std::vector<int> lines;
    if (widgets.empty()) {
        return lines;
    }
    const Text& doc = m_state.doc();
    const int docLength = doc.length();
    lines.reserve(widgets.size());
    for (const WidgetDecoration& widget : widgets) {
        const int pos = std::clamp(widget.pos, 0, docLength);
        lines.push_back(doc.lineAt(pos).number - 1);
    }
    return lines;
}

void EditorView::refreshDecorationMetrics(const std::vector<int>& affectedDocLines)
{
    const int oldDisplayLineCount = displayLineCount();
    const qreal oldContentY = m_contentY;
    std::vector<int> lines;
    lines.reserve(affectedDocLines.size());
    const int docLines = std::max(1, m_state.doc().lines());
    for (const int line : affectedDocLines) {
        if (line >= 0 && line < docLines) {
            lines.push_back(line);
        }
    }
    std::sort(lines.begin(), lines.end());
    lines.erase(std::unique(lines.begin(), lines.end()), lines.end());
    for (const int line : lines) {
        invalidateLineCache(line);
    }
    int rangeFirst = -1;
    int rangeLast = -1;
    for (const int line : lines) {
        if (rangeFirst < 0) {
            rangeFirst = line;
            rangeLast = line;
        } else if (line == rangeLast + 1) {
            rangeLast = line;
        } else {
            m_displayMap.invalidateLineRange(rangeFirst, rangeLast);
            rangeFirst = line;
            rangeLast = line;
        }
    }
    if (rangeFirst >= 0) {
        m_displayMap.invalidateLineRange(rangeFirst, rangeLast);
    }
    m_paintDirty |= kPaintText | kPaintDecoration;
    ensureVisibleMeasured();
    if (displayLineCount() != oldDisplayLineCount) {
        emit displayLineCountChanged();
    }
    emit contentHeightChanged();
    emit cursorRectangleChanged();
    if (!qFuzzyCompare(oldContentY, m_contentY)) {
        emit contentYChanged();
    }
    update();
}

void EditorView::rebuildDecorationCache()
{
    m_cachedMarks.clear();
    m_markView = MarkListView {};
    m_cachedLineBackgrounds.clear();
    m_cachedGutterMarks.clear();
    m_cachedInlays.clear();
    m_cachedWidgets.clear();
    m_hasForegroundMarks = false;
    QStringList sources = m_decorations.keys();
    std::sort(sources.begin(), sources.end(), [this](const QString& a, const QString& b) {
        const auto itA = m_decorations.constFind(a);
        const auto itB = m_decorations.constFind(b);
        const int pa = itA == m_decorations.cend() ? 0 : itA->priority;
        const int pb = itB == m_decorations.cend() ? 0 : itB->priority;
        if (pa != pb) {
            return pa < pb; // 低优先级先加入，高优先级后绘制覆盖在上
        }
        return a < b; // 同级按 source 字典序，跨平台确定
    });
    std::size_t markCount = 0;
    for (const QString& source : sources) {
        const auto setIt = m_decorations.constFind(source);
        if (setIt != m_decorations.cend()) {
            markCount += setIt->marks.size();
        }
    }
    static_assert(MarkLineIndex::kBlockSize == 64);
    const auto scanMarks = [this](const MarkDecoration* data, std::size_t count, bool* sorted,
                                  bool* inverted, std::vector<int>* blockMax) {
        const int blockCount = static_cast<int>((count + MarkLineIndex::kBlockSize - 1)
                                                / MarkLineIndex::kBlockSize);
        blockMax->assign(static_cast<std::size_t>(blockCount), std::numeric_limits<int>::min());
        int* blockMaxPtr = blockMax->data();
        int currentBlockMax = std::numeric_limits<int>::min();
        int blockRemaining = MarkLineIndex::kBlockSize;
        int lastFrom = std::numeric_limits<int>::min();
        int lastTo = std::numeric_limits<int>::min();
        bool marksSorted = true;
        bool marksInverted = false;
        for (const MarkDecoration* markPtr = data; markPtr != data + count; ++markPtr) {
            const MarkDecoration& mark = *markPtr;
            if (mark.to > currentBlockMax) {
                currentBlockMax = mark.to;
            }
            if (--blockRemaining == 0) {
                *blockMaxPtr++ = currentBlockMax;
                currentBlockMax = std::numeric_limits<int>::min();
                blockRemaining = MarkLineIndex::kBlockSize;
            }
            if (mark.from > mark.to) {
                marksInverted = true;
            }
            if (mark.style == MarkStyle::Foreground) {
                m_hasForegroundMarks = true;
            }
            if (mark.from < lastFrom || (mark.from == lastFrom && mark.to < lastTo)) {
                marksSorted = false;
            }
            lastFrom = mark.from;
            lastTo = mark.to;
        }
        if (blockRemaining != MarkLineIndex::kBlockSize) {
            *blockMaxPtr = currentBlockMax;
        }
        *sorted = marksSorted;
        *inverted = marksInverted;
    };
    if (sources.size() == 1) {
        // 单 source：零拷贝直读（source marks 已按文档顺序时仅一次顺序扫描；
        // 乱序时就地 stable_sort）。多 source 才维护合并指针数组。
        auto setIt = m_decorations.find(sources.first());
        if (setIt != m_decorations.end()) {
            std::vector<MarkDecoration>& marks = setIt.value().marks;
            bool sorted = true;
            bool inverted = false;
            std::vector<int> blockMax;
            scanMarks(marks.data(), marks.size(), &sorted, &inverted, &blockMax);
            if (!sorted) {
                const auto markLessValue = [](const MarkDecoration& a, const MarkDecoration& b) {
                    if (a.from != b.from) {
                        return a.from < b.from;
                    }
                    return a.to < b.to;
                };
                std::stable_sort(marks.begin(), marks.end(), markLessValue);
                scanMarks(marks.data(), marks.size(), &sorted, &inverted, &blockMax);
            }
            m_markView.direct = &marks;
            m_markIndex.buildTreeFromBlockMax(std::move(blockMax), inverted);
        } else {
            m_markIndex.buildTreeFromBlockMax({}, false);
        }
    } else if (markCount > 0) {
        // 多 source：一次遍历填充指针缓存，同时判断是否已按 (from,to) 有序、
        // 标记前景 mark，并在有序路径顺带累积每块最大 to（避免再跑全表索引）。
        m_cachedMarks.resize(markCount);
        const MarkDecoration** outPtr = m_cachedMarks.data();
        const int blockCount = static_cast<int>((markCount + MarkLineIndex::kBlockSize - 1)
                                                / MarkLineIndex::kBlockSize);
        std::vector<int> sortedBlockMax(static_cast<std::size_t>(blockCount),
                                        std::numeric_limits<int>::min());
        int* blockMaxPtr = sortedBlockMax.data();
        int currentBlockMax = std::numeric_limits<int>::min();
        int blockRemaining = MarkLineIndex::kBlockSize;
        int lastFrom = std::numeric_limits<int>::min();
        int lastTo = std::numeric_limits<int>::min();
        bool marksSorted = true;
        bool marksInverted = false;
        for (const QString& source : sources) {
            const auto setIt = m_decorations.constFind(source);
            if (setIt == m_decorations.cend()) {
                continue;
            }
            const std::vector<MarkDecoration>& marks = setIt.value().marks;
            const MarkDecoration* markPtr = marks.data();
            const MarkDecoration* const markEnd = markPtr + marks.size();
            for (; markPtr != markEnd; ++markPtr, ++outPtr) {
                const MarkDecoration& mark = *markPtr;
                *outPtr = &mark;
                if (mark.to > currentBlockMax) {
                    currentBlockMax = mark.to;
                }
                if (--blockRemaining == 0) {
                    *blockMaxPtr++ = currentBlockMax;
                    currentBlockMax = std::numeric_limits<int>::min();
                    blockRemaining = MarkLineIndex::kBlockSize;
                }
                if (mark.from > mark.to) {
                    marksInverted = true;
                }
                if (mark.style == MarkStyle::Foreground) {
                    m_hasForegroundMarks = true;
                }
                if (mark.from < lastFrom || (mark.from == lastFrom && mark.to < lastTo)) {
                    marksSorted = false;
                }
                lastFrom = mark.from;
                lastTo = mark.to;
            }
        }
        if (blockRemaining != MarkLineIndex::kBlockSize) {
            *blockMaxPtr = currentBlockMax;
        }
        const auto markLess = [](const MarkDecoration* a, const MarkDecoration* b) {
            if (a->from != b->from) {
                return a->from < b->from;
            }
            return a->to < b->to;
        };
        if (marksSorted) {
            m_markIndex.buildTreeFromBlockMax(std::move(sortedBlockMax), marksInverted);
        } else {
            std::stable_sort(m_cachedMarks.begin(), m_cachedMarks.end(), markLess);
            m_markIndex.build(m_cachedMarks);
        }
        m_markView.pointers = &m_cachedMarks;
    } else {
        m_markIndex.buildTreeFromBlockMax({}, false);
    }
    // 其余装饰类别（行背景 / gutter 标记 / inlay / widget）按 source 优先级
    // 合并到缓存（marks 已在上面按 source 顺序/优先级建立视图与索引）。
    for (const QString& source : sources) {
        const auto setIt = m_decorations.constFind(source);
        if (setIt == m_decorations.cend()) {
            continue;
        }
        const DecorationSet& set = setIt.value();
        for (const LineDecoration& line : set.lines) {
            m_cachedLineBackgrounds.insert(line.line, line.background);
        }
        for (const GutterDecoration& mark : set.gutter) {
            m_cachedGutterMarks[mark.line].append(mark);
        }
        for (const InlayDecoration& inlay : set.inlays) {
            m_cachedInlays.push_back(InlayDecoration(inlay));
        }
        for (const WidgetDecoration& widget : set.widgets) {
            m_cachedWidgets.push_back(WidgetDecoration(widget));
        }
    }
    const auto inlayLess = [](const InlayDecoration& a, const InlayDecoration& b) {
        return a.pos < b.pos;
    };
    if (!std::is_sorted(m_cachedInlays.begin(), m_cachedInlays.end(), inlayLess)) {
        std::stable_sort(m_cachedInlays.begin(), m_cachedInlays.end(), inlayLess);
    }
    const auto widgetLess = [](const WidgetDecoration& a, const WidgetDecoration& b) {
        return a.pos < b.pos;
    };
    if (!std::is_sorted(m_cachedWidgets.begin(), m_cachedWidgets.end(), widgetLess)) {
        std::stable_sort(m_cachedWidgets.begin(), m_cachedWidgets.end(), widgetLess);
    }
}
void EditorView::appendMarkRects(const MarkDecoration& mark, std::vector<ColoredRect>& out,
                                 int visibleFirstDocLine, int visibleLastDocLine) const
{
    if (mark.style == MarkStyle::Foreground) {
        return; // 前景 mark 走每行格式缓存，不产生装饰几何
    }
    const Text& doc = m_state.doc();
    const int docLength = doc.length();
    int from = std::clamp(mark.from, 0, docLength);
    int to = std::clamp(mark.to, 0, docLength);
    if (from > to) {
        std::swap(from, to);
    }
    if (from == to) {
        return;
    }
    const qreal pitch = rowPitch();
    if (pitch <= 0.0 || height() <= 0.0) {
        return;
    }
    const qreal originX = textOriginX();
    const int firstLine = std::max(doc.lineAt(from).number - 1, visibleFirstDocLine);
    const int lastLine = std::min(doc.lineAt(to - 1).number - 1, visibleLastDocLine);
    for (int docLine = firstLine; docLine <= lastLine; ++docLine) {
        const Line line = doc.line(docLine + 1);
        const int segFrom = layoutColumnFor(docLine, std::max(from, line.from) - line.from);
        const int segTo = layoutColumnFor(docLine, std::min(to, line.to) - line.from);
        if (segTo <= segFrom) {
            continue;
        }
        const QTextLayout* layout = layoutForLine(docLine);
        if (!layout || layout->lineCount() <= 0) {
            continue;
        }
        const int firstVisual = m_displayMap.firstVisualLine(docLine);
        for (int localLine = 0; localLine < layout->lineCount(); ++localLine) {
            const QTextLine textLine = layout->lineAt(localLine);
            const int lineTextStart = textLine.textStart();
            const int lineTextEnd = lineTextStart + textLine.textLength();
            if (lineTextEnd < segFrom || lineTextStart >= segTo) {
                continue;
            }
            const int colStart = std::clamp(segFrom, lineTextStart, lineTextEnd);
            const int colEnd = std::clamp(segTo, lineTextStart, lineTextEnd);
            if (colEnd <= colStart) {
                continue;
            }
            qreal x1 = originX + textLine.cursorToX(colStart);
            qreal x2 = originX + textLine.cursorToX(colEnd);
            if (x2 < x1) {
                std::swap(x1, x2);
            }
            if (x2 - x1 < 1.0) {
                x2 = x1 + 2.0;
            }
            const qreal y = static_cast<qreal>(firstVisual + localLine) * pitch - m_contentY;
            if (y + pitch < 0.0 || y > height()) {
                continue;
            }
            switch (mark.style) {
            case MarkStyle::Foreground:
                break;
            case MarkStyle::Background:
                out.push_back(ColoredRect {QRectF(x1, y, x2 - x1, pitch), mark.color,
                                           QStringLiteral("mark-background")});
                break;
            case MarkStyle::Underline:
                out.push_back(ColoredRect {QRectF(x1, y + pitch - 3.0, x2 - x1, 1.5), mark.color,
                                           QStringLiteral("mark-underline")});
                break;
            case MarkStyle::WavyUnderline: {
                constexpr qreal kStep = 4.0;
                int index = 0;
                for (qreal x = x1; x < x2; x += kStep) {
                    const qreal width = std::min(kStep, x2 - x);
                    const qreal offset = (index % 2 == 0) ? 0.5 : 2.5;
                    out.push_back(ColoredRect {QRectF(x, y + pitch - 4.0 + offset, width, 1.5),
                                               mark.color, QStringLiteral("mark-underline")});
                    ++index;
                }
                break;
            }
            }
        }
    }
}

QRectF EditorView::widgetRect(const WidgetDecoration& widget) const
{
    const int docLength = m_state.doc().length();
    const int pos = std::clamp(widget.pos, 0, docLength);
    const qreal pitch = rowPitch();
    const qreal width = widget.width > 0.0
                            ? widget.width
                            : QFontMetricsF(m_font).horizontalAdvance(widget.text) + 8.0;
    const qreal height = widget.height > 0.0 ? widget.height : (widget.block ? pitch * 1.5 : pitch);
    if (widget.block) {
        const int docLine =
            std::clamp(m_state.doc().lineAt(pos).number - 1, 0, std::max(0, lineCount() - 1));
        const QRectF line = lineRect(docLine);
        return QRectF(textOriginX(), line.bottom() + 2.0, std::max(width, contentWidth()), height);
    }
    const QRectF base = rectForPosition(pos);
    return QRectF(base.x(), base.y() + (pitch - height) / 2.0, width, height);
}

std::vector<EditorView::DecorationHit> EditorView::collectDecorationHits() const
{
    std::vector<DecorationHit> hits;
    if (m_cachedInlays.empty() && m_cachedWidgets.empty()) {
        return hits;
    }
    ensureVisibleMeasured();
    const qreal pitch = rowPitch();
    const int totalVisual = m_displayMap.displayLineCount();
    if (pitch <= 0.0 || height() <= 0.0 || totalVisual <= 0) {
        return hits;
    }
    const int firstVisual = std::max(0, static_cast<int>(std::floor(m_contentY / pitch)));
    const int lastVisual =
        std::min(totalVisual - 1, static_cast<int>(std::floor((m_contentY + height()) / pitch)));
    const qreal originX = textOriginX();
    for (int visual = firstVisual; visual <= lastVisual; ++visual) {
        const int docLine = m_displayMap.docLineForVisualLine(visual);
        const int localLine = visual - m_displayMap.firstVisualLine(docLine);
        QTextLayout* layout = layoutForLine(docLine);
        if (!layout || localLine < 0 || localLine >= layout->lineCount()) {
            continue;
        }
        const LineDisplay display = lineDisplay(docLine);
        if (display.placements.isEmpty()) {
            continue;
        }
        QTextLine textLine = layout->lineAt(localLine);
        const int textStart = textLine.textStart();
        const int textEnd = textStart + textLine.textLength();
        const bool lastLocal = localLine == layout->lineCount() - 1;
        const qreal y = static_cast<qreal>(visual) * pitch - m_contentY;
        for (const InlayPlacement& placement : display.placements) {
            if (placement.layoutLength <= 0 || placement.decoration == nullptr) {
                continue;
            }
            const bool onLine =
                lastLocal ? placement.layoutStart >= textStart
                          : (placement.layoutStart >= textStart && placement.layoutStart < textEnd);
            if (!onLine) {
                continue;
            }
            int col1 = placement.layoutStart;
            int col2 = placement.layoutStart + placement.layoutLength;
            qreal x1 = originX + textLine.cursorToX(&col1);
            qreal x2 = originX + textLine.cursorToX(&col2);
            if (x2 < x1) {
                std::swap(x1, x2);
            }
            if (x2 - x1 < 1.0) {
                x2 = x1 + 1.0;
            }
            DecorationHit hit;
            hit.rect = QRectF(x1, y + 2.0, x2 - x1, std::max<qreal>(1.0, pitch - 4.0));
            hit.color = placement.decoration->background.isValid()
                            ? placement.decoration->background
                            : placement.decoration->color;
            hit.kind = QStringLiteral("inlay");
            hit.inlay = placement.decoration;
            hits.push_back(std::move(hit));
        }
    }
    for (const WidgetDecoration& widget : m_cachedWidgets) {
        const QRectF rect = widgetRect(widget);
        if (rect.bottom() < 0.0 || rect.top() > height()) {
            continue;
        }
        DecorationHit hit;
        hit.rect = rect;
        hit.color = widget.background.isValid() ? widget.background : QColor(240, 240, 240);
        hit.kind = widget.block ? QStringLiteral("widget-block") : QStringLiteral("widget");
        hit.widget = &widget;
        hits.push_back(std::move(hit));
    }
    return hits;
}

bool EditorView::tryHandleDecorationClick(const QPointF& point)
{
    for (const DecorationHit& hit : collectDecorationHits()) {
        if (!hit.rect.contains(point)) {
            continue;
        }
        if (hit.inlay != nullptr && hit.inlay->onClick) {
            hit.inlay->onClick();
            return true;
        }
        if (hit.widget != nullptr && hit.widget->onClick) {
            hit.widget->onClick();
            return true;
        }
    }
    return false;
}

std::vector<ColoredRect> EditorView::collectDecorationRects() const
{
    std::vector<ColoredRect> out;
    const auto& cursorRanges = m_state.selection().ranges();
    const bool hasSelection = std::ranges::any_of(cursorRanges, [](const SelectionRange& r) {
        return !r.empty();
    });
    if (m_decorations.isEmpty() && cursorRanges.size() <= 1 && !hasSelection) {
        return out;
    }
    ensureVisibleMeasured();
    const qreal pitch = rowPitch();
    if (pitch <= 0.0 || height() <= 0.0) {
        return out;
    }
    const int totalVisual = m_displayMap.displayLineCount();
    if (totalVisual <= 0) {
        return out;
    }
    const int firstVisual = std::max(0, static_cast<int>(std::floor(m_contentY / pitch)));
    const int lastVisual =
        std::min(totalVisual - 1, static_cast<int>(std::floor((m_contentY + height()) / pitch)));

    // 行背景（整行，含折行）。
    for (int visual = firstVisual; visual <= lastVisual; ++visual) {
        const int docLine = m_displayMap.docLineForVisualLine(visual);
        const auto it = m_cachedLineBackgrounds.constFind(docLine);
        if (it == m_cachedLineBackgrounds.cend()) {
            continue;
        }
        const QRectF rect = lineRect(docLine);
        out.push_back(ColoredRect {rect, it.value(), QStringLiteral("line")});
    }
    // gutter 标记（只画在文档行首视觉行，左侧 4px 条）。
    if (m_gutterVisible) {
        for (int visual = firstVisual; visual <= lastVisual; ++visual) {
            const int docLine = m_displayMap.docLineForVisualLine(visual);
            const auto it = m_cachedGutterMarks.constFind(docLine);
            if (it == m_cachedGutterMarks.cend()) {
                continue;
            }
            const int localLine = visual - m_displayMap.firstVisualLine(docLine);
            if (localLine != 0) {
                continue;
            }
            const qreal y = static_cast<qreal>(visual) * pitch - m_contentY;
            for (const GutterDecoration& mark : it.value()) {
                out.push_back(ColoredRect {QRectF(1.0, y + 2.0, 3.0, pitch - 4.0), mark.color,
                                           QStringLiteral("gutter")});
            }
        }
    }
    // mark 装饰：只处理与可见文档行范围有交集的。
    const int firstDocLine = m_displayMap.docLineForVisualLine(firstVisual);
    const int lastDocLine = m_displayMap.docLineForVisualLine(lastVisual);
    const Line firstLineInfo = m_state.doc().line(firstDocLine + 1);
    const Line lastLineInfo = m_state.doc().line(lastDocLine + 1);
    const int visibleFrom = firstLineInfo.from;
    const int visibleTo = lastLineInfo.to;
    // 行索引只遍历与可见字符范围相交的 marks（宽松边界与旧过滤条件等价：
    // mark.to >= visibleFrom && mark.from <= visibleTo）。
    m_markIndex.forEachIntersecting(
        m_markView, visibleFrom, visibleTo, true, [&](const MarkDecoration& mark) {
            if (mark.style == MarkStyle::Foreground) {
                return;
            }
            if (mark.to < visibleFrom || mark.from > visibleTo) {
                return;
            }
            appendMarkRects(mark, out, firstDocLine, lastDocLine);
        });
    for (const DecorationHit& hit : collectDecorationHits()) {
        out.push_back(ColoredRect {hit.rect, hit.color, hit.kind});
    }
    // 选区底纹（主选区与额外 range 同路）：按视觉行裁剪 + cursorToX 定矩形，
    // 与 mark-background 同款几何，折行续行也能正确覆盖。
    for (const SelectionRange& range : cursorRanges) {
        if (range.empty()) {
            continue;
        }
        MarkDecoration selectionMark;
        selectionMark.from = range.from();
        selectionMark.to = range.to();
        selectionMark.color = m_selectionBackground;
        selectionMark.style = MarkStyle::Background;
        std::vector<ColoredRect> selectionRects;
        appendMarkRects(selectionMark, selectionRects, firstDocLine, lastDocLine);
        for (ColoredRect& rect : selectionRects) {
            rect.kind = QStringLiteral("selection");
        }
        out.insert(out.end(), std::make_move_iterator(selectionRects.begin()),
                   std::make_move_iterator(selectionRects.end()));
    }
    // 多光标：额外光标以装饰矩形绘制（主光标仍由场景图光标节点绘制）。
    const int mainIndex = m_state.selection().mainIndex();
    for (int i = 0; i < static_cast<int>(cursorRanges.size()); ++i) {
        if (i == mainIndex) {
            continue;
        }
        const QRectF rect = rectForPosition(cursorRanges[static_cast<std::size_t>(i)].head());
        out.push_back(ColoredRect {rect, m_foreground, QStringLiteral("cursor")});
    }
    return out;
}

QVariantList EditorView::debugDecorationRects() const
{
    QVariantList result;
    const std::vector<ColoredRect> rects = collectDecorationRects();
    result.reserve(static_cast<qsizetype>(rects.size()));
    for (const ColoredRect& decoration : rects) {
        QVariantMap entry;
        entry.insert(QStringLiteral("kind"), decoration.kind);
        entry.insert(QStringLiteral("color"), decoration.color);
        entry.insert(QStringLiteral("x"), decoration.rect.x());
        entry.insert(QStringLiteral("y"), decoration.rect.y());
        entry.insert(QStringLiteral("width"), decoration.rect.width());
        entry.insert(QStringLiteral("height"), decoration.rect.height());
        result.append(entry);
    }
    return result;
}

bool EditorView::applyChanges(const ChangeSet& changes, const EditorSelection& selection,
                              bool addToHistory, bool filter)
{
    if (m_preeditLength > 0) {
        clearPreedit();
    }
    if (changes.length() != m_state.doc().length()) {
        return false;
    }
    TransactionSpec spec;
    spec.changes = changes;
    spec.selection = selection;
    spec.filter = filter;
    if (!addToHistory) {
        spec.annotations.push_back(Transaction::addToHistory().of(false));
    }
    try {
        const Transaction tr = m_state.update(spec);
        adoptTransaction(tr, true, false);
    } catch (const std::invalid_argument&) {
        return false;
    }
    return true;
}

bool EditorView::applySharedChanges(const ChangeSet& changes, bool addToHistory)
{
    if (changes.length() != m_state.doc().length()) {
        return false;
    }
    const EditorSelection mapped = m_state.selection().map(changes, -1);
    m_applyingShared = true;
    const bool ok = applyChanges(changes, mapped, addToHistory, false);
    m_applyingShared = false;
    return ok;
}

void EditorView::adoptTransaction(const Transaction& tr, bool emitTextSignal,
                                  bool emitChangesSignal)
{
    const int oldLineCount = lineCount();
    const int oldDisplayLineCount = m_displayMap.displayLineCount();
    const qreal oldContentY = m_contentY;
    const int oldCursor = cursorPosition();
    const int oldSelectionStart = selectionStart();
    const int oldSelectionEnd = selectionEnd();
    const int oldSelectionRangeCount = static_cast<int>(m_state.selection().ranges().size());
    const int oldDisplayRevision = m_displayMap.revision();
    const bool docChanged = tr.docChanged();

    // 读屏文本事件：只针对真实文本事务（preedit 暂态不发）；以变更区间包络
    // 截取旧/新片段，避免整文档 toString()。事件在新状态落定后发送（仅 GUI
    // 线程的 adoptTransaction 会走到这里）。
    QAccessibleInterface* accessibleIface = nullptr;
    int textUpdatePosition = -1;
    QString oldFragment;
    QString newFragment;
    if (docChanged && emitTextSignal && m_preeditLength == 0) {
        accessibleIface = QAccessible::queryAccessibleInterface(this);
        if (accessibleIface) {
            int firstA = -1;
            int lastA = -1;
            int firstB = -1;
            int lastB = -1;
            tr.changes().iterChangedRanges([&](int fromA, int toA, int fromB, int toB) {
                if (firstA < 0) {
                    firstA = fromA;
                    firstB = fromB;
                }
                lastA = toA;
                lastB = toB;
            });
            if (firstA >= 0) {
                textUpdatePosition = firstA;
                oldFragment = m_state.doc().sliceString(firstA, lastA);
                newFragment = tr.state().doc().sliceString(firstB, lastB);
            }
        }
    }

    bool syntaxBusyStarted = false;
    bool foldsChanged = false;
    if (docChanged) {
        // 折叠先按旧文档 + 事务重映射（触及隐藏行的折叠直接展开），再让
        // DisplayMap 应用事务；它按旧行号保持折叠，这里用重映射结果覆盖。
        std::vector<std::pair<int, int>> remappedFolds = remapFoldsFor(tr);
        m_displayMap.applyTransaction(tr);
        if (!remappedFolds.empty() || !m_folds.empty()) {
            m_folds = std::move(remappedFolds);
            m_displayMap.setFoldedLines(m_folds);
            foldsChanged = true;
        }
        // 按 ChangeSet 的行编辑区间增量失效受影响行，并重映射未修改行号；
        // 宽度/字体/主题变化才在对应 setter 中全清（设计稿 §4）。
        remapLineCachesForTransaction(tr);
        // 外部前景 mark 以绝对文档坐标存储，文档内容/偏移变化后缓存格式可能
        // 失效：只失效格式缓存（布局几何无关），避免全量重建布局。
        if (m_hasForegroundMarks) {
            invalidateAllFormats();
        }
        // 语法解析不同步做：事务按序入队，16ms single-shot 后重放
        // （flushSyntax 可立即重放；组合输入暂态事务同样入队，保持镜像同步）。
        const bool syntaxWasBusy = syntaxBusy();
        m_pendingSyntaxChanges.push_back(tr.changes());
        invalidateSyntaxHighlightCache();
        if (!syntaxWasBusy) {
            m_syntaxTimer.start();
            syntaxBusyStarted = true;
        }
    }
    m_state = tr.state();
    if (docChanged && m_linkedEditActive && !m_linkedEditApplying) {
        m_linkedFrom = tr.changes().mapPos(m_linkedFrom, -1);
        m_linkedTo = tr.changes().mapPos(m_linkedTo, 1);
        for (auto& [from, to] : m_linkedRanges) {
            from = tr.changes().mapPos(from, -1);
            to = tr.changes().mapPos(to, 1);
        }
    }
    // 光标/选区进入隐藏行（键盘定位、goToLine、搜索跳转、编辑后的位置映射）
    // 时自动展开包含它的折叠；必须在 ensureCursorVisible 之前完成。
    if (!m_folds.empty() && expandFoldsForCursorOrSelection()) {
        applyFoldState();
        foldsChanged = true;
    }
    // 括号配对随光标/选区/文档重算：语法落后（刚入队的变更未解析）或组合
    // 输入期自动清空，flushSyntax 后恢复（与语法高亮暂停一致）。
    recomputeBracketMatch(docChanged);
    if (docChanged) {
        // 行号位数变化 → gutter 宽度与内容宽度变化：重设 DisplayMap 宽度。
        syncContentWidth();
        // 文档变更重算搜索匹配（组合期坐标含 preedit 暂态，跳过；提交后再算）。
        if (m_preeditLength == 0) {
            const int oldMatchCount = searchMatchCount();
            const int oldCurrentMatch = m_currentMatch;
            const bool searchWasActive = !m_searchQuery.isEmpty() || !m_matches.empty();
            recomputeSearchMatches();
            if (searchWasActive || !m_searchQuery.isEmpty() || !m_matches.empty()) {
                invalidateAllFormats();
            }
            notifySearchStateChanged(oldMatchCount, oldCurrentMatch);
        }
    }
    ensureCursorVisible();
    // 真值门控：只有文档/光标/选区/指标/视口/折叠真实变化时才发对应信号，
    // 避免每次编辑让控制层重复同步（编辑一次只应触发一次控制层刷新）。
    const int newCursor = cursorPosition();
    const int newSelectionStart = selectionStart();
    const int newSelectionEnd = selectionEnd();
    const int newSelectionRangeCount = static_cast<int>(m_state.selection().ranges().size());
    const bool cursorChanged = newCursor != oldCursor;
    const bool selectionDidChange = newSelectionStart != oldSelectionStart ||
                                    newSelectionEnd != oldSelectionEnd ||
                                    newSelectionRangeCount != oldSelectionRangeCount;
    const bool contentYDidChange = !qFuzzyCompare(oldContentY, m_contentY);
    const bool displayLinesChanged = displayLineCount() != oldDisplayLineCount;
    const bool displayRevisionChanged = m_displayMap.revision() != oldDisplayRevision;
    const bool cursorRectChanged = docChanged || cursorChanged || selectionDidChange ||
                                   contentYDidChange || displayLinesChanged || foldsChanged;
    if (docChanged) {
        m_paintDirty |= kPaintText | kPaintDecoration;
    }
    if (foldsChanged || contentYDidChange || displayRevisionChanged) {
        m_paintDirty |= kPaintText | kPaintDecoration;
    }
    if (selectionDidChange) {
        const bool oldHasSelection = oldSelectionStart != oldSelectionEnd;
        const bool newHasSelection = newSelectionStart != newSelectionEnd;
        if (oldHasSelection || newHasSelection) {
            m_paintDirty |= kPaintDecoration;
        }
        if (oldSelectionRangeCount > 1 || newSelectionRangeCount > 1) {
            m_paintDirty |= kPaintDecoration;
        }
    }
    if (newSelectionRangeCount > 1 && (cursorChanged || selectionDidChange)) {
        m_paintDirty |= kPaintDecoration;
    }
    if (docChanged && emitTextSignal) {
        emit textChanged();
    }
    if (docChanged) {
        emit liveTextChanged();
    }
    // 本地变更上报（QM-002）：preedit 暂态同样发出（emitTextSignal=false），
    // 外部 applyChanges 不发（emitChangesSignal=false）。
    if (docChanged && emitChangesSignal) {
        emit changesCommitted(tr.changes());
    }
    if (docChanged && !m_applyingShared && m_sharedState != nullptr) {
        emit sharedDocumentChanged(tr.changes(), emitChangesSignal);
    }
    // 非文档变更（如移动光标）也可能触发可见行测量，使 displayLineCount /
    // contentHeight 从估计收敛到实值——指标信号必须无条件按差值发布。
    publishMetricChanges(oldLineCount, oldDisplayLineCount);
    if (docChanged || displayLinesChanged) {
        emit contentHeightChanged();
    }
    if (m_linkedEditActive && !m_linkedEditApplying) {
        const EditorSelection& selection = m_state.selection();
        const int head = selection.main().head();
        if (selection.ranges().size() > 1 || head < m_linkedFrom || head > m_linkedTo) {
            scheduleLinkedEditExitRequest();
        }
    }
    if (cursorChanged) {
        emit cursorPositionChanged();
    }
    if (selectionDidChange) {
        emit selectionChanged();
    }
    if (cursorRectChanged) {
        emit cursorRectangleChanged();
        if (cursorChanged) {
            restartCursorBlink(); // 光标移动/键入：相位回到亮并重新计时
        }
    }
    if (contentYDidChange) {
        emit contentYChanged();
    }
    if (syntaxBusyStarted) {
        emit syntaxBusyChanged(); // 状态已落定后再通知（QML 绑定可能回读视图）
    }

    // 读屏事件（状态已落定）：文本更新 → 选区 → 光标。组合期偏移以剔除
    // preedit 的文本为准，光标/选区事件不发（设计稿 §6 的保守取舍）。
    if (accessibleIface && textUpdatePosition >= 0) {
        QAccessibleTextUpdateEvent event(accessibleIface, textUpdatePosition, oldFragment,
                                         newFragment);
        QAccessible::updateAccessibility(&event);
    }
    if (m_preeditLength == 0 && (cursorChanged || selectionDidChange)) {
        if (QAccessibleInterface* iface = QAccessible::queryAccessibleInterface(this)) {
            if (selectionDidChange) {
                QAccessibleTextSelectionEvent event(iface, selectionStart(), selectionEnd());
                QAccessible::updateAccessibility(&event);
            }
            if (cursorChanged) {
                QAccessibleTextCursorEvent event(iface, cursorPosition());
                QAccessible::updateAccessibility(&event);
            }
        }
    }
    if (docChanged || cursorChanged || selectionDidChange) {
        updateInputMethodState();
    }
    update();
}

void EditorView::setText(const QString& text)
{
    clearPreedit();
    if (m_state.doc().toString() == text) {
        return;
    }
    resetLinkedEditState();
    const int oldDocLength = m_state.doc().length();
    const int oldLineCount = lineCount();
    const int oldDisplayLineCount = displayLineCount();
    const qreal oldContentY = m_contentY;
    const int oldCursor = cursorPosition();
    const int oldSelectionStart = selectionStart();
    const int oldSelectionEnd = selectionEnd();
    m_state = EditorState::create(EditorStateConfig {
        .doc = Text::fromString(text),
        .extensions = Extension(std::vector<Extension> {
            history(), EditorState::allowMultipleSelections().of(true),
            EditorState::transactionFilter().of(TransactionFilter(
                [this](const Transaction& tr) { return handleLinkedEditTransaction(tr); })),
            m_readOnlyCompartment.of(EditorState::readOnlyFacet().of(m_readOnly))}),
    });
    m_displayMap = DisplayMap(m_state.doc(), measureFunction());
    m_displayMap.setIndexedMeasure(
        [this](const QString&, int docLine) { return measureWrapCountForLine(docLine); });
    m_appliedContentWidth = contentWidth();
    m_displayMap.setWidth(m_appliedContentWidth);
    // 整文档替换：旧折叠的行号已无意义，折叠状态清空。
    m_folds.clear();
    invalidateLayouts();
    // 整文档替换：丢弃待解析事务，语法镜像全量重建（错误容忍，不抛异常）。
    const bool syntaxWasBusy = syntaxBusy();
    m_pendingSyntaxChanges.clear();
    m_syntaxTimer.stop();
    m_syntax.setText(m_state.doc());
    ++m_syntaxVersion;
    invalidateSyntaxHighlightCache();
    refreshFoldAnchors();
    if (syntaxWasBusy) {
        emit syntaxBusyChanged();
    }
    // 新文档光标在 0：按重建后的语法树重算括号配对。
    recomputeBracketMatch(true);
    // 新文档：按当前查询重算匹配（无查询时立即返回）。
    const int oldMatchCount = searchMatchCount();
    const int oldCurrentMatch = m_currentMatch;
    recomputeSearchMatches();
    notifySearchStateChanged(oldMatchCount, oldCurrentMatch);
    // 整文档替换后立即在 GUI 线程量测可见窗口：让 displayLineCount /
    // contentHeight 从「每行 1 视觉行」估计收敛到实值并随 publishMetricChanges
    // 发出信号（QML 高度链才能随 setText 折行增高，而不是等渲染静默改写缓存）。
    ensureVisibleMeasured();
    m_contentY = std::clamp(m_contentY, 0.0, std::max<qreal>(0.0, contentHeightRaw() - height()));
    ensureCursorVisible();
    emit textChanged();
    emit liveTextChanged();
    emit cursorPositionChanged();
    emit selectionChanged();
    publishMetricChanges(oldLineCount, oldDisplayLineCount);
    emit cursorRectangleChanged();
    emit contentHeightChanged();
    if (!qFuzzyCompare(oldContentY, m_contentY)) {
        emit contentYChanged();
    }
    // 整文档替换不是增量事务，读屏用值变更事件；光标/选区随之复位。
    if (QAccessibleInterface* iface = QAccessible::queryAccessibleInterface(this)) {
        QAccessibleValueChangeEvent valueEvent(iface, text);
        QAccessible::updateAccessibility(&valueEvent);
        if (oldSelectionStart != oldSelectionEnd) {
            QAccessibleTextSelectionEvent selectionEvent(iface, selectionStart(), selectionEnd());
            QAccessible::updateAccessibility(&selectionEvent);
        }
        if (oldCursor != cursorPosition()) {
            QAccessibleTextCursorEvent cursorEvent(iface, cursorPosition());
            QAccessible::updateAccessibility(&cursorEvent);
        }
    }
    if (!m_applyingShared && m_sharedState != nullptr) {
        const ChangeSet replacement = ChangeSet::of(
            ChangeSpec(SingleChangeSpec {0, oldDocLength, Text::fromString(text)}), oldDocLength);
        emit sharedDocumentChanged(replacement, false);
    }
    updateInputMethodState();
    update();
}

void EditorView::setCursorPosition(int pos)
{
    pos = std::clamp(pos, 0, m_state.doc().length());
    const SelectionRange& main = m_state.selection().main();
    if (main.empty() && main.head() == pos) {
        return;
    }
    dispatch(TransactionSpec {.selection = EditorSelection::single(pos)});
}

void EditorView::setContentY(qreal y)
{
    const int oldLineCount = lineCount();
    const int oldDisplayLineCount = displayLineCount();
    const qreal maxY = std::max<qreal>(0.0, contentHeight() - height());
    y = std::clamp(std::round(y), 0.0, maxY);
    if (qFuzzyCompare(y, m_contentY)) {
        return;
    }
    m_contentY = y;
    m_paintDirty |= kPaintText | kPaintDecoration;
    // 滚动后立即按新视口测量：让 displayLineCount/contentHeight 在 GUI 线程
    // 收敛，而不是等下一次渲染（渲染线程只能悄悄改缓存，发不了信号）。
    ensureVisibleMeasured();
    publishMetricChanges(oldLineCount, oldDisplayLineCount);
    emit contentYChanged();
    emit cursorRectangleChanged();
    update();
}

void EditorView::setFontFamily(const QString& family)
{
    if (m_font.family() == family) {
        return;
    }
    const int oldLineCount = lineCount();
    const int oldDisplayLineCount = displayLineCount();
    const qreal oldContentY = m_contentY;
    m_font.setFamily(family);
    m_measureLayout.setFont(m_font);
    m_digitWidthCache = -1.0;
    invalidateLayouts();
    invalidateGutterLayouts();
    // 字体变化改变数字宽 → gutter 宽度；syncContentWidth 比较后按需重设。
    syncContentWidth();
    // DisplayMap 没有独立字体令牌：字体变化等同测量参数变化，强制作废。
    m_displayMap.invalidateMeasurements();
    ensureVisibleMeasured();
    emit fontFamilyChanged();
    emit lineHeightPxChanged();
    publishMetricChanges(oldLineCount, oldDisplayLineCount);
    emit contentHeightChanged();
    emit cursorRectangleChanged();
    if (!qFuzzyCompare(oldContentY, m_contentY)) {
        emit contentYChanged();
    }
    update();
}

void EditorView::setFontSize(int size)
{
    if (m_font.pixelSize() == size || size <= 0) {
        return;
    }
    const int oldLineCount = lineCount();
    const int oldDisplayLineCount = displayLineCount();
    const qreal oldContentY = m_contentY;
    m_font.setPixelSize(size);
    m_measureLayout.setFont(m_font);
    m_digitWidthCache = -1.0;
    invalidateLayouts();
    invalidateGutterLayouts();
    syncContentWidth();
    m_displayMap.invalidateMeasurements();
    ensureVisibleMeasured();
    emit fontSizeChanged();
    emit lineHeightPxChanged();
    publishMetricChanges(oldLineCount, oldDisplayLineCount);
    emit contentHeightChanged();
    emit cursorRectangleChanged();
    if (!qFuzzyCompare(oldContentY, m_contentY)) {
        emit contentYChanged();
    }
    update();
}

void EditorView::setLineHeight(qreal factor)
{
    if (qFuzzyCompare(factor, m_lineHeight) || factor <= 0.0) {
        return;
    }
    // lineHeight 只影响行距（pitch），不参与折行，故不作废 DisplayMap。
    const qreal oldContentY = m_contentY;
    m_lineHeight = factor;
    m_paintDirty |= kPaintText | kPaintDecoration;
    ensureVisibleMeasured();
    emit lineHeightChanged();
    emit lineHeightPxChanged();
    emit contentHeightChanged();
    emit cursorRectangleChanged();
    if (!qFuzzyCompare(oldContentY, m_contentY)) {
        emit contentYChanged();
    }
    update();
}

void EditorView::setReadOnly(bool readOnly)
{
    if (m_readOnly == readOnly) {
        return;
    }
    m_readOnly = readOnly;
    // 只读是内核 facet：undo/redo 命令内部据此拦截（设计稿 §5）。
    dispatch(TransactionSpec {
        .effects = {m_readOnlyCompartment.reconfigure(EditorState::readOnlyFacet().of(readOnly))}});
    emit readOnlyChanged();
}

void EditorView::setGutterVisible(bool visible)
{
    if (m_gutterVisible == visible) {
        return;
    }
    // 先取旧指标：syncContentWidth 会换测量代，displayLineCount 立即回落到估计值。
    const int oldLineCount = lineCount();
    const int oldDisplayLineCount = displayLineCount();
    const qreal oldContentY = m_contentY;
    m_gutterVisible = visible;
    m_paintDirty |= kPaintText | kPaintDecoration;
    // gutter 宽度变化改变内容宽度 → DisplayMap 宽度与行布局都要重来。
    syncContentWidth();
    ensureVisibleMeasured();
    emit gutterVisibleChanged();
    publishMetricChanges(oldLineCount, oldDisplayLineCount);
    emit contentHeightChanged();
    emit cursorRectangleChanged();
    if (!qFuzzyCompare(oldContentY, m_contentY)) {
        emit contentYChanged();
    }
    update();
}

// ---------------------------------------------------------------------------
// 搜索（设计稿 §6）
// ---------------------------------------------------------------------------

void EditorView::recomputeSearchMatches()
{
    m_matches.clear();
    m_currentMatch = -1;
    if (m_searchQuery.isEmpty()) {
        return;
    }
    const QString hay = text(); // 与对外文本同口径（无 preedit；调用方已排除组合期）
    if (m_searchRegex) {
        QRegularExpression expression(m_searchQuery);
        if (!expression.isValid()) {
            return;
        }
        if (!m_searchCaseSensitive) {
            expression.setPatternOptions(QRegularExpression::CaseInsensitiveOption);
        }
        QRegularExpressionMatchIterator it = expression.globalMatch(hay);
        while (it.hasNext()) {
            const QRegularExpressionMatch match = it.next();
            const int start = static_cast<int>(match.capturedStart());
            const int end = static_cast<int>(match.capturedEnd());
            if (start >= 0 && end >= start) {
                m_matches.emplace_back(start, end); // 零长度匹配照收（如 ^）
            }
        }
        return;
    }
    const int queryLength = static_cast<int>(m_searchQuery.size());
    const Qt::CaseSensitivity sensitivity =
        m_searchCaseSensitive ? Qt::CaseSensitive : Qt::CaseInsensitive;
    int searchFrom = 0;
    for (;;) {
        const qsizetype found = hay.indexOf(m_searchQuery, searchFrom, sensitivity);
        if (found < 0) {
            break;
        }
        const int start = static_cast<int>(found);
        m_matches.emplace_back(start, start + queryLength);
        searchFrom = start + std::max(1, queryLength);
    }
}

int EditorView::locateMatch(int from, bool forward, bool wrap) const
{
    if (m_matches.empty()) {
        return -1;
    }
    if (forward) {
        const auto it = std::lower_bound(
            m_matches.begin(), m_matches.end(), from,
            [](const std::pair<int, int>& match, int value) { return match.first < value; });
        if (it != m_matches.end()) {
            return static_cast<int>(it - m_matches.begin());
        }
        return wrap ? 0 : -1;
    }
    // 反向：严格位于 from 之前（匹配末尾 <= from）的最后一个。
    const auto it = std::lower_bound(
        m_matches.begin(), m_matches.end(), from,
        [](const std::pair<int, int>& match, int value) { return match.second <= value; });
    if (it != m_matches.begin()) {
        return static_cast<int>(it - m_matches.begin()) - 1;
    }
    return wrap ? static_cast<int>(m_matches.size()) - 1 : -1;
}

bool EditorView::hasCurrentMatch() const
{
    return m_currentMatch >= 0 && m_currentMatch < searchMatchCount();
}

void EditorView::notifySearchStateChanged(int oldMatchCount, int oldCurrentMatch)
{
    if (oldMatchCount == searchMatchCount() && oldCurrentMatch == m_currentMatch) {
        return;
    }
    // 搜索背景属于每行格式缓存依赖：失效格式缓存（保留布局，按需重排）。
    invalidateAllFormats();
    emit searchMatchesChanged();
    update();
}

int EditorView::find(const QString& query, bool caseSensitive, bool regex, int from, bool forward,
                     bool wrap)
{
    if (m_preeditLength > 0) {
        return -1; // 组合输入期间文档坐标含 preedit 暂态，搜索不可靠
    }
    const int oldMatchCount = searchMatchCount();
    const int oldCurrentMatch = m_currentMatch;
    const QString oldQuery = m_searchQuery;
    const bool queryChanged = query != m_searchQuery;
    const bool optionsChanged =
        queryChanged || caseSensitive != m_searchCaseSensitive || regex != m_searchRegex;
    const bool searchActiveBefore = !oldQuery.isEmpty() || oldMatchCount > 0;
    m_searchQuery = query;
    m_searchCaseSensitive = caseSensitive;
    m_searchRegex = regex;
    m_searchWrap = wrap;

    if (query.isEmpty()) {
        m_matches.clear();
        m_currentMatch = -1;
        if (searchActiveBefore || oldCurrentMatch >= 0) {
            invalidateAllFormats();
        }
        notifySearchStateChanged(oldMatchCount, oldCurrentMatch);
        return -1;
    }
    if (optionsChanged) {
        recomputeSearchMatches();
    }

    from = std::clamp(from, 0, m_state.doc().length());
    const int index = locateMatch(from, forward, wrap);
    int result = -1;
    if (index >= 0) {
        const std::pair<int, int> match = m_matches[static_cast<std::size_t>(index)];
        m_currentMatch = index;
        result = match.first;
        const int oldDisplayLineCount = displayLineCount();
        const qreal oldContentY = m_contentY;
        // 当前匹配额外选中（选区仍由 addTextLayout 的 selection 参数绘制）。
        setSelectionRange(match.first, match.second);
        // 选区未变化时 setSelectionRange 不会走事务；这里补齐「跳到被折叠
        // 隐藏的匹配时自动展开」（与 goToLine 同口径）。
        if (!m_folds.empty() && expandFoldsForCursorOrSelection()) {
            commitFoldState(oldDisplayLineCount, oldContentY);
        }
        ensureCursorVisible();
    } else {
        m_currentMatch = -1;
    }
    if (optionsChanged || oldCurrentMatch != m_currentMatch) {
        invalidateAllFormats();
    }
    notifySearchStateChanged(oldMatchCount, oldCurrentMatch);
    return result;
}

int EditorView::findNext()
{
    if (m_searchQuery.isEmpty()) {
        return -1;
    }
    return find(m_searchQuery, m_searchCaseSensitive, m_searchRegex, selectionEnd(), true,
                m_searchWrap);
}

int EditorView::findPrevious()
{
    if (m_searchQuery.isEmpty()) {
        return -1;
    }
    return find(m_searchQuery, m_searchCaseSensitive, m_searchRegex, selectionStart(), false,
                m_searchWrap);
}

void EditorView::clearSearch()
{
    const int oldMatchCount = searchMatchCount();
    const int oldCurrentMatch = m_currentMatch;
    const bool hadQuery = !m_searchQuery.isEmpty();
    m_searchQuery.clear();
    m_matches.clear();
    m_currentMatch = -1;
    if (hadQuery || oldMatchCount > 0 || oldCurrentMatch >= 0) {
        invalidateAllFormats();
    }
    notifySearchStateChanged(oldMatchCount, oldCurrentMatch);
}

bool EditorView::replaceCurrent(const QString& text)
{
    if (m_readOnly || m_preeditLength > 0 || !hasCurrentMatch()) {
        return false;
    }
    const std::pair<int, int> match = m_matches[static_cast<std::size_t>(m_currentMatch)];
    const Text insert = Text::fromString(text);
    const int caret = match.first + insert.length();
    dispatch(TransactionSpec {
        .changes = ChangeSpec(SingleChangeSpec {match.first, match.second, insert}),
        .selection = EditorSelection::single(caret),
        .userEvent = QStringLiteral("input.replace"),
    });
    // 文档变更已在 adoptTransaction 里重算匹配；从替换文本之后继续找下一个。
    (void)find(m_searchQuery, m_searchCaseSensitive, m_searchRegex, caret, true, m_searchWrap);
    return true;
}

int EditorView::replaceAll(const QString& text)
{
    if (m_readOnly || m_preeditLength > 0 || m_matches.empty()) {
        return 0;
    }
    const Text insert = Text::fromString(text);
    const int insertLength = insert.length();
    std::vector<ChangeSpec> changeSpecs;
    changeSpecs.reserve(m_matches.size());
    for (const std::pair<int, int>& match : m_matches) {
        if (match.first == match.second && insertLength == 0) {
            continue; // 空匹配换成空串：无变更
        }
        changeSpecs.emplace_back(SingleChangeSpec {match.first, match.second, insert});
    }
    if (changeSpecs.empty()) {
        return 0;
    }
    const int count = static_cast<int>(changeSpecs.size());
    const int oldLength = m_state.doc().length();
    const ChangeSet changeSet = ChangeSet::of(ChangeSpec(std::move(changeSpecs)), oldLength);
    // 选区覆盖「首个替换起点 → 末个替换终点」，两端都映射到新文档坐标
    // （删除可能把新文档缩得比旧坐标小，不能直接沿用旧位置）。
    const int selectionFrom = changeSet.mapPos(m_matches.front().first, -1);
    const int selectionTo = changeSet.mapPos(m_matches.back().second, 1);
    dispatch(TransactionSpec {
        .changes = ChangeSpec(changeSet),
        .selection = EditorSelection::single(selectionFrom, selectionTo),
        .userEvent = QStringLiteral("input.replace"),
    });
    return count;
}

void EditorView::applyThemeColors(const QColor& background, const QColor& foreground,
                                  const QColor& selectionBackground,
                                  const QColor& selectionForeground)
{
    m_theme.name = QStringLiteral("custom");
    m_theme.background = background;
    m_theme.foreground = foreground;
    m_theme.selectionBackground = selectionBackground;
    m_theme.selectionForeground = selectionForeground;
    m_foreground = foreground;
    m_selectionBackground = selectionBackground;
    // 行布局的 FormatRange 与主题色绑定：整体失效，下次渲染按新色重建。
    invalidateLayouts();
    invalidateSyntaxHighlightCache();
    m_paintDirty |= kPaintBackground;
    emit themeChanged();
    update();
}

void EditorView::setSearchHighlightColor(const QColor& color)
{
    if (m_searchHighlightColor == color) {
        return;
    }
    // 显式覆盖：只持续到下次 setTheme（主题切换会重置为 m_theme.searchHighlight）。
    m_searchHighlightColor = color;
    invalidateAllFormats();
    emit searchHighlightColorChanged();
    update();
}

// ---------------------------------------------------------------------------
// 主题与解析调度（M2/S2，设计稿 §4）
// ---------------------------------------------------------------------------

void EditorView::setTheme(const QString& name)
{
    if (name == m_theme.name) {
        return;
    }
    SyntaxTheme next;
    if (name == QStringLiteral("light")) {
        next = SyntaxTheme::light();
    } else if (name == QStringLiteral("dark")) {
        next = SyntaxTheme::dark();
    } else {
        return; // 非法主题名：忽略，保持当前主题
    }
    m_theme = std::move(next);
    m_foreground = m_theme.foreground;
    m_selectionBackground = m_theme.selectionBackground;
    // 搜索高亮随主题重置；显式 setSearchHighlightColor 的覆盖只持续到下次切主题。
    const QColor oldSearchHighlight = m_searchHighlightColor;
    m_searchHighlightColor = m_theme.searchHighlight;
    // 行布局的 FormatRange 与主题色绑定：整体失效，下次渲染按新色重建。
    invalidateLayouts();
    invalidateSyntaxHighlightCache();
    m_paintDirty |= kPaintBackground;
    if (m_searchHighlightColor != oldSearchHighlight) {
        emit searchHighlightColorChanged();
    }
    emit themeChanged();
    update();
}

void EditorView::flushSyntax()
{
    m_syntaxTimer.stop();
    if (m_pendingSyntaxChanges.empty()) {
        return;
    }
    // 按序重放：每笔 ChangeSet 都基于其前一笔产出的文档（不能只取最后一笔）。
    std::vector<ChangeSet> pending = std::move(m_pendingSyntaxChanges);
    m_pendingSyntaxChanges.clear();
    for (const ChangeSet& changes : pending) {
        if (changes.length() != m_syntax.text().length()) {
            // 防御：队列与语法镜像失配（正常路径不应发生），退回全量重建。
            m_syntax.setText(m_state.doc());
            break;
        }
        m_syntax.applyChanges(changes);
    }
    ++m_syntaxVersion;
    invalidateSyntaxHighlightCache();
    // 语法树已跟上文档：刷新 gutter 折叠标记的锚点集合。用户折叠不因树
    // 变化而丢弃（折叠区间仍按行号保留），只更新「哪些行可折叠」。
    refreshFoldAnchors();
    // 语法树已跟上文档：按当前光标重算括号配对（落后期间不显示）。
    recomputeBracketMatch();
    // 语法格式与 gutter 折叠标记都可能随语法树更新；标记文本重绘。
    m_paintDirty |= kPaintText;
    emit syntaxBusyChanged();
    update();
}

// ---------------------------------------------------------------------------
// 渲染格式合并：语法前景色 + 搜索背景 + 括号配对背景（M2/S2、S4，设计稿 §4/§7）
// ---------------------------------------------------------------------------

const std::vector<SyntaxSpan>& EditorView::syntaxSpansForLine(int docLine) const
{
    static const std::vector<SyntaxSpan> kNoSpans;
    ensureSyntaxHighlightCache();
    if (!m_highlightCache.built || docLine < m_highlightCache.firstDoc
        || docLine > m_highlightCache.lastDoc) {
        // 缓存范围外（离可见窗口过远）：不在格式合并里现查，滚动时按新视口重建。
        return kNoSpans;
    }
    const auto it = m_highlightCache.byLine.constFind(docLine);
    return it == m_highlightCache.byLine.cend() ? kNoSpans : it.value();
}

void EditorView::ensureSyntaxHighlightCache() const
{
    // 语法落后于文档（16ms 去抖窗口内）：暂停高亮，flush 后按新树重建，
    // 避免把旧树的 span 套到新文档坐标上。
    const bool syntaxLagging = !m_pendingSyntaxChanges.empty();
    const qreal pitch = rowPitch();
    const int totalVisual = m_displayMap.displayLineCount();
    int firstVisibleDoc = 0;
    int lastVisibleDoc = 0;
    if (pitch > 0.0 && totalVisual > 0) {
        const int firstVisual =
            std::clamp(static_cast<int>(std::floor(m_contentY / pitch)), 0, totalVisual - 1);
        const int lastVisual =
            std::clamp(static_cast<int>(std::floor((m_contentY + height()) / pitch)), firstVisual,
                       totalVisual - 1);
        firstVisibleDoc = m_displayMap.docLineForVisualLine(firstVisual);
        lastVisibleDoc = m_displayMap.docLineForVisualLine(lastVisual);
    }
    const int wantFirst = std::max(0, firstVisibleDoc - kSyntaxCacheMargin);
    const int wantLast =
        std::min(std::max(0, lineCount() - 1), lastVisibleDoc + kSyntaxCacheMargin);
    if (syntaxLagging) {
        if (!m_highlightCache.built && m_highlightCache.syntaxVersion == m_syntaxVersion) {
            return; // 已是同一代落后状态：保持空缓存，不重复重置/递增格式代
        }
    } else if (m_highlightCache.built && m_highlightCache.syntaxVersion == m_syntaxVersion
               && m_highlightCache.firstDoc == wantFirst && m_highlightCache.lastDoc == wantLast) {
        return;
    }
    ++m_syntaxFormatEpoch;
    m_highlightCache.built = !syntaxLagging;
    m_highlightCache.firstDoc = wantFirst;
    m_highlightCache.lastDoc = wantLast;
    m_highlightCache.syntaxVersion = m_syntaxVersion;
    m_highlightCache.byLine.clear();
    if (syntaxLagging) {
        return; // 树与文档暂不一致：等 flush 后重建
    }
    // 只查询「可见 ± margin」的字节范围（设计稿 §4.1）；跨行 span 按行裁剪，
    // 行内坐标与 formatsForLine 的口径一致。
    const Text& doc = m_state.doc();
    const Line firstLine = doc.line(wantFirst + 1);
    const Line lastLine = doc.line(wantLast + 1);
    const std::vector<SyntaxSpan> spans = m_syntax.highlights(firstLine.from, lastLine.to);
    for (const SyntaxSpan& span : spans) {
        const int spanFirstLine = doc.lineAt(span.from).number - 1;
        const int spanLastLine = doc.lineAt(std::max(span.from, span.to - 1)).number - 1;
        for (int docLine = spanFirstLine; docLine <= spanLastLine; ++docLine) {
            if (docLine < wantFirst || docLine > wantLast) {
                continue;
            }
            const Line line = doc.line(docLine + 1);
            const int start = std::max(span.from, line.from) - line.from;
            const int end = std::min(span.to, line.to) - line.from;
            if (end <= start) {
                continue;
            }
            m_highlightCache.byLine[docLine].push_back(SyntaxSpan {start, end, span.capture});
        }
    }
}

void EditorView::invalidateSyntaxHighlightCache() const
{
    m_highlightCache.built = false;
    m_highlightCache.byLine.clear();
    ++m_syntaxFormatEpoch;
}

QColor EditorView::syntaxForegroundAt(int docLine, int lineOffset) const
{
    QColor color = m_theme.foreground;
    for (const SyntaxSpan& span : syntaxSpansForLine(docLine)) {
        if (span.from <= lineOffset && lineOffset < span.to) {
            color = m_theme.colorForCapture(span.capture); // 后写入者覆盖
        }
    }
    return color;
}

QList<QTextLayout::FormatRange> EditorView::formatsForLine(int docLine) const
{
    QList<QTextLayout::FormatRange> formats;
    if (m_syntaxHighlightingEnabled || m_hasForegroundMarks || !m_matches.empty()
        || m_bracketPair || !m_cachedInlays.empty()) {
        formats.reserve(8);
    }
    // 1) 语法前景色：先写入，重叠时后写入的 span 覆盖（查询顺序即覆盖顺序）。
    if (m_syntaxHighlightingEnabled)
        for (const SyntaxSpan& span : syntaxSpansForLine(docLine)) {
            QTextLayout::FormatRange range;
            range.start = span.from;
            range.length = span.to - span.from;
            range.format.setForeground(m_theme.colorForCapture(span.capture));
            formats.append(range);
        }
    const Line lineInfo = m_state.doc().line(docLine + 1);
    // 2) 搜索背景：S3 语义保持（全部匹配以背景色高亮）。前景与背景是
    // QTextFormat 的不同属性，重叠时互不覆盖（QTextEngine 合并只填已设属性）。
    // 组合输入期文档坐标含 preedit 暂态，搜索偏移不可靠：不画搜索高亮。
    if (!m_matches.empty() && m_preeditLength == 0) {
        // 匹配升序且互不重叠：二分定位首个覆盖该行的匹配，再顺序收集。
        auto it = std::lower_bound(
            m_matches.begin(), m_matches.end(), lineInfo.from,
            [](const std::pair<int, int>& match, int value) { return match.second <= value; });
        for (; it != m_matches.end() && it->first < lineInfo.to; ++it) {
            const int start = std::max(it->first, lineInfo.from) - lineInfo.from;
            const int end = std::min(it->second, lineInfo.to) - lineInfo.from;
            if (end <= start) {
                continue;
            }
            QTextLayout::FormatRange range;
            range.start = start;
            range.length = end - start;
            range.format.setBackground(m_searchHighlightColor);
            formats.append(range);
        }
    }
    // 3) 括号配对背景（M2/S4）：只画配对的两个括号字符本身（()[]{} 均为
    // 单个 UTF-16 code unit）。最后写入：与搜索背景重叠时括号色覆盖搜索色。
    // 语法落后 / 组合输入时 m_bracketPair 为空，自然不画。
    if (m_bracketPair && m_preeditLength == 0) {
        for (const int pos : {m_bracketPair->first, m_bracketPair->second}) {
            if (pos < lineInfo.from || pos >= lineInfo.to) {
                continue; // 配对括号跨行：只画落在本行的那个
            }
            QTextLayout::FormatRange range;
            range.start = pos - lineInfo.from;
            range.length = 1;
            range.format.setBackground(m_theme.bracketMatch);
            range.format.setProperty(kBracketFormatProperty, 1);
            formats.append(range);
        }
    }
    // 4) 逻辑列 → 注入 inlay 后的布局列迁移，再叠上 inlay 自身格式。
    // 无 inlay 行（绝大多数）直接走恒等映射，避免每条 range 查文档行。
    LineDisplay display;
    if (!m_cachedInlays.empty()) {
        display = lineDisplay(docLine);
    }
    const bool hasInlays = !display.placements.isEmpty();
    const int lineLength = static_cast<int>(lineInfo.text.size());
    const auto toLayoutColumn = [&display, lineLength](int logicalCol) {
        const int col = std::clamp(logicalCol, 0, lineLength);
        int shift = 0;
        for (const InlayPlacement& placement : display.placements) {
            const bool trailing = placement.logicalOffset == col && col == lineLength;
            if (placement.logicalOffset < col || trailing) {
                shift += placement.layoutLength;
            } else {
                break;
            }
        }
        return col + shift;
    };
    if (hasInlays) {
        for (QTextLayout::FormatRange& range : formats) {
            const int start = toLayoutColumn(range.start);
            const int end = toLayoutColumn(range.start + range.length);
            range.start = start;
            range.length = std::max(0, end - start);
        }
        for (const InlayPlacement& placement : display.placements) {
            if (placement.decoration == nullptr || placement.layoutLength <= 0) {
                continue;
            }
            QTextLayout::FormatRange range;
            range.start = placement.layoutStart;
            range.length = placement.layoutLength;
            range.format.setForeground(placement.decoration->color.isValid()
                                           ? placement.decoration->color
                                           : QColor(110, 110, 110));
            if (placement.decoration->background.isValid()) {
                range.format.setBackground(placement.decoration->background);
            }
            formats.append(range);
        }
    }
    // 5) 外部前景色 mark（如多语言语法高亮）：最后写入覆盖语法/普通前景。
    m_markIndex.forEachIntersecting(
        m_markView, lineInfo.from, lineInfo.to, false, [&](const MarkDecoration& mark) {
            if (mark.style != MarkStyle::Foreground || mark.to <= lineInfo.from
                || mark.from >= lineInfo.to) {
                return;
            }
            const int from = std::max(mark.from, lineInfo.from) - lineInfo.from;
            const int to = std::min(mark.to, lineInfo.to) - lineInfo.from;
            if (to <= from) {
                return;
            }
            QTextLayout::FormatRange range;
            if (hasInlays) {
                range.start = toLayoutColumn(from);
                range.length = toLayoutColumn(to) - range.start;
            } else {
                range.start = from;
                range.length = to - from;
            }
            range.format.setForeground(mark.color);
            formats.append(range);
        });
    return formats;
}

quint64 EditorView::currentFormatSignature() const
{
    quint64 signature = m_formatEpoch;
    if (m_syntaxHighlightingEnabled) {
        signature ^= m_syntaxFormatEpoch * 0x9e3779b97f4a7c15ULL;
        signature ^= static_cast<quint64>(m_syntaxVersion) * 0xbf58476d1ce4e5b9ULL;
    }
    return signature;
}

void EditorView::invalidateAllFormats()
{
    ++m_formatEpoch;
    if (m_formatEpoch == 0) {
        m_formatEpoch = 1;
    }
    m_paintDirty |= kPaintText;
}

bool EditorView::invalidateFormatsForLine(int docLine)
{
    auto it = m_lineCaches.find(docLine);
    if (it == m_lineCaches.end()) {
        return false;
    }
    const bool touched = it->hasFormats || it->layout != nullptr;
    // 保留旧 formats 以便重新计算后做等值比较（相同则跳过 setFormats 重排），
    // 仅作废签名使缓存失效。
    it->formatSignature = 0;
    return touched;
}

void EditorView::invalidateFormatsForLines(const std::vector<int>& lines)
{
    if (lines.empty()) {
        return;
    }
    std::vector<int> uniqueLines = lines;
    std::sort(uniqueLines.begin(), uniqueLines.end());
    uniqueLines.erase(std::unique(uniqueLines.begin(), uniqueLines.end()), uniqueLines.end());
    bool touched = false;
    for (const int line : uniqueLines) {
        touched = invalidateFormatsForLine(line) || touched;
    }
    if (touched) {
        m_paintDirty |= kPaintText;
    }
}

const QList<QTextLayout::FormatRange>& EditorView::cachedFormatsForLine(int docLine) const
{
    LineRenderCache& cache = m_lineCaches[docLine];
    const quint64 signature = currentFormatSignature();
    if (!cache.hasFormats || cache.formatSignature != signature) {
        cache.formats = formatsForLine(docLine);
        cache.formatSignature = currentFormatSignature();
        cache.hasFormats = true;
        ++m_debugFormatComputations;
    }
    return cache.formats;
}

void EditorView::applyLineFormats(QTextLayout* layout, int docLine) const
{
    if (!layout) {
        return;
    }
    auto it = m_lineCaches.find(docLine);
    if (it == m_lineCaches.end()) {
        it = m_lineCaches.insert(docLine, LineRenderCache {});
    }
    const quint64 signature = currentFormatSignature();
    if (it->hasFormats && it->formatSignature == signature) {
        return;
    }
    // 前景/背景格式与选区共存：选区由 addTextLayout 的 selection 参数绘制在上层。
    const QList<QTextLayout::FormatRange> formats = formatsForLine(docLine);
    const quint64 signatureAfter = currentFormatSignature();
    auto target = m_lineCaches.find(docLine);
    if (target == m_lineCaches.end()) {
        target = m_lineCaches.insert(docLine, LineRenderCache {});
    }
    const bool sameFormats = target->hasFormats && target->formats == formats;
    target->formats = formats;
    target->formatSignature = signatureAfter;
    target->hasFormats = true;
    ++m_debugFormatComputations;
    if (sameFormats) {
        return;
    }
    // QTextEngine::setFormats 末尾 invalidate + clearLineData：已排好的行数据被
    // 清空，必须按同一宽度重新排版（布局缓存因此与格式绑定）。
    layout->setFormats(formats);
    configureLayout(*layout, contentWidth());
    ++m_debugFormatSetCalls;
    m_paintDirty |= kPaintText;
}

std::vector<int> EditorView::cachedLinesWithForegroundMarks() const
{
    std::vector<int> lines;
    if (!m_hasForegroundMarks || m_lineCaches.isEmpty()) {
        return lines;
    }
    const int docLines = m_state.doc().lines();
    lines.reserve(static_cast<std::size_t>(m_lineCaches.size()));
    for (auto it = m_lineCaches.constBegin(); it != m_lineCaches.constEnd(); ++it) {
        const int docLine = it.key();
        if (docLine < 0 || docLine >= docLines) {
            continue;
        }
        const Line line = m_state.doc().line(docLine + 1);
        bool hasForeground = false;
        m_markIndex.forEachIntersecting(
            m_markView, line.from, line.to, false, [&](const MarkDecoration& mark) {
                if (!hasForeground && mark.style == MarkStyle::Foreground
                    && mark.to > line.from && mark.from < line.to) {
                    hasForeground = true;
                }
            });
        if (hasForeground) {
            lines.push_back(docLine);
        }
    }
    return lines;
}

void EditorView::invalidateDecorationFormatLinesTouchingMarks()
{
    invalidateFormatsForLines(cachedLinesWithForegroundMarks());
}

QVariantList EditorView::debugVisibleFormats() const
{
    QVariantList result;
    const qreal pitch = rowPitch();
    if (pitch <= 0.0 || height() <= 0.0) {
        return result;
    }
    ensureVisibleMeasured();
    const int totalVisual = m_displayMap.displayLineCount();
    if (totalVisual <= 0) {
        return result;
    }
    const int firstVisual = std::max(0, static_cast<int>(std::floor(m_contentY / pitch)));
    const int lastVisual =
        std::min(totalVisual - 1, static_cast<int>(std::floor((m_contentY + height()) / pitch)));
    if (m_syntaxHighlightingEnabled || m_hasForegroundMarks || !m_matches.empty()
        || m_bracketPair || !m_cachedInlays.empty()) {
        result.reserve(static_cast<qsizetype>(lastVisual - firstVisual + 1) * 8);
    }
    int lastDocLine = -1;
    for (int visual = firstVisual; visual <= lastVisual; ++visual) {
        const int docLine = m_displayMap.docLineForVisualLine(visual);
        if (docLine == lastDocLine) {
            continue; // 折行续行与首行同一文档行，只报一次
        }
        lastDocLine = docLine;
        QTextLayout* layout = layoutForLine(docLine);
        applyLineFormats(layout, docLine);
        const QList<QTextLayout::FormatRange>& formats = cachedFormatsForLine(docLine);
        const std::vector<SyntaxSpan>* lineSyntaxSpans = nullptr;
        for (const QTextLayout::FormatRange& range : formats) {
            const bool isSyntax = range.format.hasProperty(QTextFormat::ForegroundBrush);
            const bool isBracket = range.format.intProperty(kBracketFormatProperty) == 1;
            QVariantMap entry;
            entry.insert(QStringLiteral("docLine"), docLine);
            entry.insert(QStringLiteral("start"), range.start);
            entry.insert(QStringLiteral("length"), range.length);
            if (isSyntax) {
                entry.insert(QStringLiteral("kind"), QStringLiteral("syntax"));
                const QColor foreground = range.format.foreground().color();
                entry.insert(QStringLiteral("foreground"), foreground);
                // 按 (行内区间, 颜色) 反查 span 的 capture；同区间多层捕获取最后
                // 写入且颜色一致的（与渲染覆盖顺序一致）。语法高亮关闭时渲染
                // 并不会应用语法 span，跳过 cache 查询避免滚动时重建高亮缓存。
                if (m_syntaxHighlightingEnabled) {
                    if (lineSyntaxSpans == nullptr) {
                        lineSyntaxSpans = &syntaxSpansForLine(docLine);
                    }
                    QString capture;
                    for (const SyntaxSpan& span : *lineSyntaxSpans) {
                        if (span.from == range.start && span.to == range.start + range.length
                            && m_theme.colorForCapture(span.capture) == foreground) {
                            capture = span.capture;
                        }
                    }
                    if (!capture.isEmpty()) {
                        entry.insert(QStringLiteral("capture"), capture);
                    }
                }
            } else {
                entry.insert(QStringLiteral("kind"), isBracket ? QStringLiteral("bracket")
                                                               : QStringLiteral("search"));
                entry.insert(QStringLiteral("background"), range.format.background().color());
                if (!isBracket) {
                    // 搜索片段自身不设前景：报出该位置实际生效的语法前景色。
                    QColor foreground = m_theme.foreground;
                    if (m_syntaxHighlightingEnabled) {
                        if (lineSyntaxSpans == nullptr) {
                            lineSyntaxSpans = &syntaxSpansForLine(docLine);
                        }
                        for (const SyntaxSpan& span : *lineSyntaxSpans) {
                            if (span.from <= range.start && range.start < span.to) {
                                foreground = m_theme.colorForCapture(span.capture);
                            }
                        }
                    }
                    entry.insert(QStringLiteral("foreground"), foreground);
                }
            }
            result.append(entry);
        }
    }
    return result;
}
void EditorView::moveCursor(int pos, bool keepAnchor)
{
    pos = std::clamp(pos, 0, m_state.doc().length());
    const SelectionRange& main = m_state.selection().main();
    if (keepAnchor ? main.head() == pos : (main.empty() && main.head() == pos)) {
        return;
    }
    const EditorSelection selection =
        keepAnchor ? EditorSelection::single(main.anchor(), pos) : EditorSelection::single(pos);
    dispatch(TransactionSpec {.selection = selection});
}

void EditorView::insertText(const QString& text, const QString& userEvent)
{
    if (m_readOnly) {
        return;
    }
    clearPreedit();
    const Text insert = Text::fromString(text);
    const auto& ranges = m_state.selection().ranges();
    if (ranges.size() > 1) {
        std::vector<std::pair<int, int>> spans;
        spans.reserve(ranges.size());
        for (const SelectionRange& range : ranges) {
            spans.emplace_back(std::min(range.anchor(), range.head()),
                               std::max(range.anchor(), range.head()));
        }
        std::sort(spans.begin(), spans.end());
        std::vector<ChangeSpec> specs;
        std::vector<SelectionRange> cursors;
        int delta = 0;
        int lastTo = -1;
        for (const auto& [from, to] : spans) {
            if (from < lastTo) {
                continue; // 重叠/重复光标：保留靠前者
            }
            const int newPos = from + delta + insert.length();
            cursors.push_back(EditorSelection::cursor(newPos));
            specs.emplace_back(SingleChangeSpec {from, to, insert});
            delta += insert.length() - (to - from);
            lastTo = to;
        }
        if (specs.empty()) {
            return;
        }
        dispatch(TransactionSpec {
            .changes = ChangeSpec(std::move(specs)),
            .selection = EditorSelection::create(std::move(cursors), 0),
            .userEvent = userEvent,
        });
        return;
    }
    const int from = selectionStart();
    const int to = selectionEnd();
    if (from == to && insert.length() == 0) {
        return;
    }
    dispatch(TransactionSpec {
        .changes = ChangeSpec(SingleChangeSpec {from, to, insert}),
        .selection = EditorSelection::single(from + insert.length()),
        .userEvent = userEvent,
    });
}

void EditorView::deleteSelectionOrGrapheme(bool forward, const QString& userEvent)
{
    if (m_readOnly) {
        return;
    }
    clearPreedit();
    const auto& ranges = m_state.selection().ranges();
    if (ranges.size() > 1) {
        const int docLength = m_state.doc().length();
        std::vector<std::pair<int, int>> spans;
        spans.reserve(ranges.size());
        for (const SelectionRange& range : ranges) {
            int from = std::min(range.anchor(), range.head());
            int to = std::max(range.anchor(), range.head());
            if (from == to) {
                if (forward) {
                    if (to < docLength) {
                        to = nextGraphemePosition(to);
                    }
                } else if (from > 0) {
                    from = previousGraphemePosition(from);
                    to = std::min(range.head(), docLength);
                }
                if (from == to) {
                    continue;
                }
            }
            spans.emplace_back(from, to);
        }
        std::sort(spans.begin(), spans.end());
        std::vector<ChangeSpec> specs;
        std::vector<SelectionRange> cursors;
        int delta = 0;
        int lastTo = -1;
        for (const auto& [from, to] : spans) {
            if (from < lastTo) {
                continue;
            }
            const int newPos = from + delta;
            cursors.push_back(EditorSelection::cursor(newPos));
            specs.emplace_back(SingleChangeSpec {from, to, Text::fromString(QString())});
            delta -= (to - from);
            lastTo = to;
        }
        if (specs.empty()) {
            return;
        }
        dispatch(TransactionSpec {
            .changes = ChangeSpec(std::move(specs)),
            .selection = EditorSelection::create(std::move(cursors), 0),
            .userEvent = userEvent,
        });
        return;
    }
    int from = selectionStart();
    int to = selectionEnd();
    if (from == to) {
        if (forward) {
            if (to >= m_state.doc().length()) {
                return;
            }
            to = nextGraphemePosition(to);
        } else {
            if (from <= 0) {
                return;
            }
            from = previousGraphemePosition(from);
        }
    }
    dispatch(TransactionSpec {
        .changes = ChangeSpec(SingleChangeSpec {from, to, Text::fromString(QString())}),
        .selection = EditorSelection::single(from),
        .userEvent = userEvent,
    });
}

// ---------------------------------------------------------------------------
// 括号匹配与自动闭合（M2/S4，设计稿 §7）
// ---------------------------------------------------------------------------

void EditorView::recomputeBracketMatch(bool docChanged)
{
    const std::optional<std::pair<int, int>> oldPair = m_bracketPair;
    m_bracketPair.reset();
    // 语法落后（16ms 去抖窗口内）或组合输入期：不显示，与语法高亮暂停一致；
    // flushSyntax 后会再调用本函数恢复。
    if (m_pendingSyntaxChanges.empty() && m_preeditLength == 0) {
        // 非空选区不显示配对高亮（常见编辑器口径；也避免包裹选区后残留高亮）。
        const SelectionRange& main = m_state.selection().main();
        if (main.empty()) {
            // bracketPairAt 自带「pos 处优先、否则紧邻左侧」的判定，并跳过字符串/注释。
            m_bracketPair = m_syntax.bracketPairAt(main.head());
        }
    }
    if (oldPair == m_bracketPair) {
        return;
    }
    if (docChanged) {
        // 旧配对坐标属于旧文档：行号可能已重映射，保守失效全部格式缓存。
        invalidateAllFormats();
        return;
    }
    std::vector<int> lines;
    const int docLength = m_state.doc().length();
    const auto addPosition = [&](int pos) {
        if (pos >= 0 && pos <= docLength) {
            lines.push_back(m_state.doc().lineAt(pos).number - 1);
        }
    };
    if (oldPair) {
        addPosition(oldPair->first);
        addPosition(oldPair->second);
    }
    if (m_bracketPair) {
        addPosition(m_bracketPair->first);
        addPosition(m_bracketPair->second);
    }
    invalidateFormatsForLines(lines);
}

bool EditorView::tryAutoCloseTyped(const QString& typed)
{
    // 组合输入期/多光标不拦截自动闭合（多光标走通用多 range 插入）。
    if (!m_autoCloseEnabled || m_readOnly || composing()
        || m_state.selection().ranges().size() > 1 || typed.size() != 1) {
        return false;
    }
    const QChar ch = typed.at(0);
    const QString closing = closingForOpen(ch);
    const bool quote = isQuoteChar(ch);
    const int from = selectionStart();
    const int to = selectionEnd();
    const bool hasSelection = from != to;
    if (closing.isEmpty() && !quote) {
        // 闭合符：右侧恰为同种闭合符且无选区时只右移光标，不重复插入。
        if (!isClosingBracketChar(ch) || hasSelection || from >= m_state.doc().length()
            || m_state.doc().sliceString(from, from + 1) != typed) {
            return false; // 走通用插入（含替换选区）
        }
        dispatch(TransactionSpec {.selection = EditorSelection::single(from + 1)});
        return true;
    }
    // 引号：右侧已是同种引号时跳过（不再补对）。
    if (quote && !hasSelection && from < m_state.doc().length()
        && m_state.doc().sliceString(from, from + 1) == typed) {
        dispatch(TransactionSpec {.selection = EditorSelection::single(from + 1)});
        return true;
    }
    // 不做语言感知：字符串/注释内也会补对（设计稿 §7 的已知限制）。
    if (!hasSelection) {
        // 无选区：插入 open+close，光标居中。
        dispatch(TransactionSpec {
            .changes = ChangeSpec(
                SingleChangeSpec {from, from, Text::fromString(typed + (quote ? typed : closing))}),
            .selection = EditorSelection::single(from + 1),
            .userEvent = QStringLiteral("input.type"),
        });
        return true;
    }
    // 有选区：包裹选区（open 插在 from、close 插在 to），原文本保持选中。
    dispatch(TransactionSpec {
        .changes = ChangeSpec(std::vector<ChangeSpec> {
            ChangeSpec(SingleChangeSpec {from, from, Text::fromString(typed)}),
            ChangeSpec(SingleChangeSpec {to, to, Text::fromString(quote ? typed : closing)}),
        }),
        .selection = EditorSelection::single(from + 1, to + 1),
        .userEvent = QStringLiteral("input.type"),
    });
    return true;
}

bool EditorView::tryAutoCloseBackspace()
{
    if (!m_autoCloseEnabled || m_state.selection().ranges().size() > 1) {
        return false;
    }
    if (m_readOnly || composing()) {
        return false;
    }
    const int from = selectionStart();
    const int to = selectionEnd();
    // 只处理「无选区、光标左右各一个字符」的空配对；其余走既有字素删除。
    if (from != to || from <= 0 || from >= m_state.doc().length()) {
        return false;
    }
    const QString left = m_state.doc().sliceString(from - 1, from);
    const QString right = m_state.doc().sliceString(from, from + 1);
    if (!isEmptyPair(left, right)) {
        return false;
    }
    // 一次事务删除两个字符（一次 undo 撤销整对）；自动闭合路径统一 userEvent。
    dispatch(TransactionSpec {
        .changes = ChangeSpec(SingleChangeSpec {from - 1, from + 1, Text::fromString(QString())}),
        .selection = EditorSelection::single(from - 1),
        .userEvent = QStringLiteral("input.type"),
    });
    return true;
}

qreal EditorView::lineHeightPx() const { return rowPitch(); }

void EditorView::clear()
{
    if (m_readOnly) {
        return;
    }
    clearPreedit();
    const int length = m_state.doc().length();
    if (length == 0) {
        return;
    }
    dispatch(TransactionSpec {
        .changes = ChangeSpec(SingleChangeSpec {0, length, Text::fromString(QString())}),
        .selection = EditorSelection::single(0),
        .userEvent = QStringLiteral("delete.document"),
    });
}

void EditorView::insertAt(int pos, const QString& text)
{
    if (m_readOnly || text.isEmpty()) {
        return;
    }
    clearPreedit();
    pos = std::clamp(pos, 0, m_state.doc().length());
    dispatch(TransactionSpec {
        .changes = ChangeSpec(SingleChangeSpec {pos, pos, Text::fromString(text)}),
        .selection = EditorSelection::single(pos + static_cast<int>(text.size())),
        // 程序化插入不并入键入分组（input.type 会按 500ms 时间窗合并 undo）
        .userEvent = QStringLiteral("input.insert"),
    });
}

void EditorView::replaceRange(int from, int to, const QString& text)
{
    replaceTextRange(from, to, text);
}

void EditorView::undo()
{
    clearPreedit();
    if (const std::optional<Transaction> tr = quickmirror::undo(m_state)) {
        adoptTransaction(*tr);
    }
}

void EditorView::redo()
{
    clearPreedit();
    if (const std::optional<Transaction> tr = quickmirror::redo(m_state)) {
        adoptTransaction(*tr);
    }
}

void EditorView::copy()
{
    if (m_preeditLength > 0) {
        return;
    }
    const int from = selectionStart();
    const int to = selectionEnd();
    if (to > from) {
        QGuiApplication::clipboard()->setText(m_state.doc().sliceString(from, to));
    }
}

void EditorView::cut()
{
    if (m_readOnly || m_preeditLength > 0) {
        return;
    }
    const int from = selectionStart();
    const int to = selectionEnd();
    if (to <= from) {
        return;
    }
    QGuiApplication::clipboard()->setText(m_state.doc().sliceString(from, to));
    clearPreedit();
    dispatch(TransactionSpec {
        .changes = ChangeSpec(SingleChangeSpec {from, to, Text::fromString(QString())}),
        .selection = EditorSelection::single(from),
        .userEvent = QStringLiteral("delete.forward"),
    });
}

void EditorView::paste()
{
    if (m_readOnly) {
        return;
    }
    insertText(QGuiApplication::clipboard()->text(), QStringLiteral("input.paste"));
}

void EditorView::selectAll()
{
    clearPreedit();
    dispatch(TransactionSpec {
        .selection = EditorSelection::single(0, m_state.doc().length()),
    });
}

void EditorView::setSelectionRange(int start, int end)
{
    if (m_preeditLength > 0) {
        clearPreedit();
    }
    const int length = m_state.doc().length();
    start = std::clamp(start, 0, length);
    end = std::clamp(end, 0, length);
    if (start == selectionStart() && end == selectionEnd()) {
        return;
    }
    dispatch(TransactionSpec {.selection = EditorSelection::single(start, end)});
}

void EditorView::replaceTextRange(int from, int to, const QString& text)
{
    if (m_readOnly) {
        return;
    }
    if (m_preeditLength > 0) {
        clearPreedit();
    }
    const int length = m_state.doc().length();
    from = std::clamp(from, 0, length);
    to = std::clamp(to, 0, length);
    if (from > to) {
        std::swap(from, to);
    }
    const Text insert = Text::fromString(text);
    if (from == to && insert.length() == 0) {
        return;
    }
    dispatch(TransactionSpec {
        .changes = ChangeSpec(SingleChangeSpec {from, to, insert}),
        .selection = EditorSelection::single(from + insert.length()),
        .userEvent =
            insert.length() == 0 ? QStringLiteral("delete.forward") : QStringLiteral("input.type"),
    });
}

void EditorView::applyPreedit(const QString& preedit, int caretInPreedit)
{
    if (m_readOnly) {
        return;
    }
    if (preedit.isEmpty()) {
        clearPreedit();
        return;
    }
    int from = 0;
    int to = 0;
    if (m_preeditLength > 0) {
        from = m_preeditPos;
        to = m_preeditPos + m_preeditLength;
    } else {
        from = selectionStart();
        to = selectionEnd();
    }
    const Text insert = Text::fromString(preedit);
    const int length = insert.length();
    const int caret = std::clamp(caretInPreedit >= 0 ? caretInPreedit : length, 0, length);
    m_preeditPos = from;
    m_preeditLength = length;
    // 组合态切换/更新会抑制搜索与括号高亮格式：失效格式缓存后重算。
    invalidateAllFormats();
    // preedit 是暂态：不进 history，且对外 text() 不含它（不发布 textChanged）。
    adoptTransaction(m_state.update(TransactionSpec {
                         .changes = ChangeSpec(SingleChangeSpec {from, to, insert}),
                         .selection = EditorSelection::single(from + caret),
                         .annotations = {Transaction::addToHistory().of(false)},
                     }),
                     false);
    emit composingChanged();
}

void EditorView::clearPreedit()
{
    if (m_preeditLength <= 0) {
        return;
    }
    const int from = m_preeditPos;
    const int length = m_preeditLength;
    m_preeditLength = 0;
    invalidateAllFormats();
    adoptTransaction(m_state.update(TransactionSpec {
                         .changes = ChangeSpec(
                             SingleChangeSpec {from, from + length, Text::fromString(QString())}),
                         .selection = EditorSelection::single(from),
                         .annotations = {Transaction::addToHistory().of(false)},
                     }),
                     false);
    emit composingChanged();
}

void EditorView::composePreedit(const QString& preedit, int caretInPreedit)
{
    QList<QInputMethodEvent::Attribute> attrs;
    if (caretInPreedit >= 0) {
        attrs.append(
            QInputMethodEvent::Attribute(QInputMethodEvent::Cursor, caretInPreedit, 1, QVariant()));
    }
    QInputMethodEvent event(preedit, attrs);
    inputMethodEvent(&event);
}

void EditorView::commitPreedit(const QString& committed)
{
    QInputMethodEvent event;
    event.setCommitString(committed);
    inputMethodEvent(&event);
}

void EditorView::inputMethodEvent(QInputMethodEvent* event)
{
    const QString commit = event->commitString();
    const QString preedit = event->preeditString();
    int caret = -1;
    for (const QInputMethodEvent::Attribute& attr : event->attributes()) {
        if (attr.type == QInputMethodEvent::Cursor) {
            caret = attr.start;
        }
    }

    if (!commit.isEmpty()) {
        clearPreedit();
        insertText(commit, QStringLiteral("input.type"));
    }
    if (!preedit.isEmpty()) {
        applyPreedit(preedit, caret);
    } else if (commit.isEmpty()) {
        clearPreedit(); // 取消组合
    }
    event->accept();
}

QVariant EditorView::inputMethodQuery(Qt::InputMethodQuery query) const
{
    switch (query) {
    case Qt::ImEnabled:
        return !m_readOnly;
    case Qt::ImCursorRectangle:
        return cursorRectangle();
    case Qt::ImAnchorRectangle: {
        const SelectionRange& main = m_state.selection().main();
        return rectForPosition(main.anchor());
    }
    case Qt::ImCursorPosition:
    case Qt::ImAbsolutePosition:
        return cursorPosition();
    case Qt::ImAnchorPosition:
        return m_state.selection().main().anchor();
    case Qt::ImSurroundingText:
        // 与 ImCursorPosition/ImAnchorPosition 同口径：live 文档 + 文档偏移（含 preedit）。
        return m_state.doc().toString();
    case Qt::ImCurrentSelection:
        return m_state.doc().sliceString(selectionStart(), selectionEnd());
    case Qt::ImFont:
        return m_font;
    case Qt::ImHints:
        return static_cast<int>(Qt::ImhNone);
    default:
        return QVariant();
    }
}

bool EditorView::invokeQmlKeyHandler(QKeyEvent* event)
{
    if (!m_qmlKeyHandler.isCallable()) {
        return false;
    }
    QQmlEngine* engine = qmlEngine(this);
    if (engine == nullptr) {
        return false;
    }
    QJSValue jsEvent = engine->newObject();
    jsEvent.setProperty(QStringLiteral("key"), event->key());
    jsEvent.setProperty(QStringLiteral("isAutoRepeat"), event->isAutoRepeat());
    jsEvent.setProperty(QStringLiteral("modifiers"), event->modifiers().toInt());
    jsEvent.setProperty(QStringLiteral("text"), event->text());
    jsEvent.setProperty(QStringLiteral("accepted"), false);
    const QJSValue result = m_qmlKeyHandler.call(QJSValueList {jsEvent});
    return !result.isError() && result.toBool();
}

void EditorView::setQmlKeyHandler(const QJSValue& handler)
{
    m_qmlKeyHandler = handler;
    emit keyHandlerChanged();
}

bool EditorView::invokeQmlMouseHandler(QMouseEvent* event)
{
    if (!m_qmlMouseHandler.isCallable()) {
        return false;
    }
    QQmlEngine* engine = qmlEngine(this);
    if (engine == nullptr) {
        return false;
    }
    QJSValue jsEvent = engine->newObject();
    jsEvent.setProperty(QStringLiteral("button"), event->button());
    jsEvent.setProperty(QStringLiteral("modifiers"), event->modifiers().toInt());
    jsEvent.setProperty(QStringLiteral("x"), event->position().x());
    jsEvent.setProperty(QStringLiteral("y"), event->position().y());
    const QJSValue result = m_qmlMouseHandler.call(QJSValueList {jsEvent});
    return !result.isError() && result.toBool();
}

void EditorView::setQmlMouseHandler(const QJSValue& handler)
{
    m_qmlMouseHandler = handler;
    emit mouseHandlerChanged();
}

void EditorView::setMouseHandler(MouseHandler handler) { m_mouseHandler = std::move(handler); }

void EditorView::clearMouseHandler() { m_mouseHandler = {}; }

void EditorView::keyPressEvent(QKeyEvent* event)
{
    // QM-004：键位处理器先于一切内置键位（可拦截/覆盖内置行为）。
    if (m_keyHandler && m_keyHandler(event)) {
        event->accept();
        return;
    }
    if (invokeQmlKeyHandler(event)) {
        event->accept();
        return;
    }
    if (tryRunKeyBinding(event)) {
        event->accept();
        return;
    }
    // 组合中 Return 交给 IME 敲定，不插换行（spike 口径）。
    if (composing() && (event->key() == Qt::Key_Return || event->key() == Qt::Key_Enter)) {
        event->accept();
        return;
    }

    // undo/redo：history 命令返回待派发事务；readOnly 由命令内部拦截。
    if (event->matches(QKeySequence::Undo)) {
        clearPreedit();
        if (const std::optional<Transaction> tr = quickmirror::undo(m_state)) {
            adoptTransaction(*tr);
        }
        event->accept();
        return;
    }
    if (event->matches(QKeySequence::Redo)) {
        clearPreedit();
        if (const std::optional<Transaction> tr = quickmirror::redo(m_state)) {
            adoptTransaction(*tr);
        }
        event->accept();
        return;
    }

    if (event->matches(QKeySequence::SelectAll)) {
        dispatch(TransactionSpec {
            .selection = EditorSelection::single(0, m_state.doc().length()),
        });
        event->accept();
        return;
    }
    if (event->matches(QKeySequence::Copy)) {
        if (m_preeditLength > 0) {
            event->accept();
            return;
        }
        const auto& ranges = m_state.selection().ranges();
        if (ranges.size() > 1) {
            QStringList parts;
            for (const SelectionRange& range : ranges) {
                const int from = std::min(range.anchor(), range.head());
                const int to = std::max(range.anchor(), range.head());
                if (to > from) {
                    parts.append(m_state.doc().sliceString(from, to));
                }
            }
            if (!parts.isEmpty()) {
                QGuiApplication::clipboard()->setText(parts.join(QLatin1Char('\n')));
            }
        } else if (selectionEnd() > selectionStart()) {
            QGuiApplication::clipboard()->setText(
                m_state.doc().sliceString(selectionStart(), selectionEnd()));
        }
        event->accept();
        return;
    }
    if (event->matches(QKeySequence::Cut)) {
        if (m_preeditLength > 0) {
            event->accept();
            return;
        }
        if (!m_readOnly) {
            clearPreedit();
            const auto& ranges = m_state.selection().ranges();
            if (ranges.size() > 1) {
                QStringList parts;
                std::vector<std::pair<int, int>> spans;
                spans.reserve(ranges.size());
                for (const SelectionRange& range : ranges) {
                    const int from = std::min(range.anchor(), range.head());
                    const int to = std::max(range.anchor(), range.head());
                    spans.emplace_back(from, to);
                    if (to > from) {
                        parts.append(m_state.doc().sliceString(from, to));
                    }
                }
                if (!parts.isEmpty()) {
                    QGuiApplication::clipboard()->setText(parts.join(QLatin1Char('\n')));
                }
                std::sort(spans.begin(), spans.end());
                std::vector<ChangeSpec> specs;
                std::vector<SelectionRange> cursors;
                int delta = 0;
                int lastTo = -1;
                for (const auto& [from, to] : spans) {
                    if (from < lastTo) {
                        continue;
                    }
                    cursors.push_back(EditorSelection::cursor(from + delta));
                    if (to > from) {
                        specs.emplace_back(
                            SingleChangeSpec {from, to, Text::fromString(QString())});
                        delta -= (to - from);
                    }
                    lastTo = to;
                }
                if (!specs.empty()) {
                    dispatch(TransactionSpec {
                        .changes = ChangeSpec(std::move(specs)),
                        .selection = EditorSelection::create(std::move(cursors), 0),
                        .userEvent = QStringLiteral("delete.forward"),
                    });
                }
            } else {
                const int from = selectionStart();
                const int to = selectionEnd();
                if (to > from) {
                    QGuiApplication::clipboard()->setText(m_state.doc().sliceString(from, to));
                    dispatch(TransactionSpec {
                        .changes =
                            ChangeSpec(SingleChangeSpec {from, to, Text::fromString(QString())}),
                        .selection = EditorSelection::single(from),
                        .userEvent = QStringLiteral("delete.forward"),
                    });
                }
            }
        }
        event->accept();
        return;
    }
    if (event->matches(QKeySequence::Paste)) {
        if (!m_readOnly) {
            insertText(QGuiApplication::clipboard()->text(), QStringLiteral("input.paste"));
        }
        event->accept();
        return;
    }

    const bool shift = event->modifiers().testFlag(Qt::ShiftModifier);

    // ---- 导航键道（issues-1222 #2 §3.5）----
    // 导航不改文本，readOnly 下照常可用。行为出处（键位为本应用按平台惯例自选）：
    //   词跳      cursorGroupLeft/Right（moveByGroup → byGroup）
    //   行首尾    cursorLineBoundaryBackward/Forward（moveByLineBoundary：视觉行停点 +
    //             smart-home，见 lineBoundaryTarget）；mac ⌃A/⌃E 为 cursorLineStart/End
    //             （逻辑行首尾）
    //   文档首尾  cursorDocStart/End
    // 无 ⇧：moveSel 逐 range；⇧：extendSel 逐 range 扩选（各 range 保留 anchor）。
    // macOS 原生组合须先于 StandardKey 分派：Qt 在 mac 把 MoveToPreviousWord/MoveToNextWord
    // 绑到 ⌘←/→，与平台惯例（⌘←/→ 行首尾）冲突，而 ⌥←/→、⌘↑/↓、⌃A/⌃E 无 StandardKey 绑定。
#if defined(Q_OS_MACOS)
    if (handleMacNavigationKey(event)) {
        event->accept();
        return;
    }
#endif
    // 其余平台（及 mac 上的 ⌘↖/⌘↘）按平台 StandardKey 分派：Qt 给出 Linux/Windows
    // 的 Ctrl+←/→、Ctrl+Home/End 与 ⇧ 扩选变体。
    if (event->matches(QKeySequence::MoveToPreviousWord)
        || event->matches(QKeySequence::SelectPreviousWord)) {
        navigate(NavigationTarget::WordBackward, shift);
        event->accept();
        return;
    }
    if (event->matches(QKeySequence::MoveToNextWord)
        || event->matches(QKeySequence::SelectNextWord)) {
        navigate(NavigationTarget::WordForward, shift);
        event->accept();
        return;
    }
    if (event->matches(QKeySequence::MoveToStartOfDocument)
        || event->matches(QKeySequence::SelectStartOfDocument)) {
        navigate(NavigationTarget::DocumentStart, shift);
        event->accept();
        return;
    }
    if (event->matches(QKeySequence::MoveToEndOfDocument)
        || event->matches(QKeySequence::SelectEndOfDocument)) {
        navigate(NavigationTarget::DocumentEnd, shift);
        event->accept();
        return;
    }

    switch (event->key()) {
    case Qt::Key_Backspace:
        if (!m_readOnly) {
            // 空配对中间一次删两个；多光标时按各光标字素删除。
            if (m_state.selection().ranges().size() <= 1 && tryAutoCloseBackspace()) {
                // 已消费
            } else {
                deleteSelectionOrGrapheme(false, QStringLiteral("delete.backward"));
            }
            event->accept();
            return;
        }
        break;
    case Qt::Key_Delete:
        if (!m_readOnly) {
            deleteSelectionOrGrapheme(true, QStringLiteral("delete.forward"));
            event->accept();
            return;
        }
        break;
    case Qt::Key_Return:
    case Qt::Key_Enter:
        if (!m_readOnly) {
            insertText(QStringLiteral("\n"), QStringLiteral("input.type"));
            event->accept();
            return;
        }
        break;
    case Qt::Key_Left:
    case Qt::Key_Right: {
        const bool forward = event->key() == Qt::Key_Right;
        if (shift) {
            // ⇧：CM6 extendSel 逐 range 扩选（各 range 保留 anchor）。
            extendEachRange([this, forward](int pos) {
                return forward ? nextGraphemePosition(pos) : previousGraphemePosition(pos);
            });
        } else if (m_state.selection().ranges().size() > 1) {
            const EditorSelection& current = m_state.selection();
            std::vector<SelectionRange> moved;
            moved.reserve(current.ranges().size());
            for (const SelectionRange& range : current.ranges()) {
                const int pos = forward ? nextGraphemePosition(range.head())
                                        : previousGraphemePosition(range.head());
                moved.push_back(EditorSelection::cursor(pos));
            }
            dispatch(TransactionSpec {
                .selection = EditorSelection::create(std::move(moved), current.mainIndex()),
            });
        } else {
            const int target = forward ? nextGraphemePosition(cursorPosition())
                                       : previousGraphemePosition(cursorPosition());
            moveCursor(target, false);
        }
        event->accept();
        return;
    }
    // Home/End：cursorLineBoundaryBackward/Forward（moveSel / extendSel 逐 range；软折行
    // 先停视觉行边界，Home 带 smart-home）
    case Qt::Key_Home:
        navigate(NavigationTarget::LineStart, shift);
        event->accept();
        return;
    case Qt::Key_End:
        navigate(NavigationTarget::LineEnd, shift);
        event->accept();
        return;
    case Qt::Key_Up:
    case Qt::Key_Down: {
        const int deltaVisual = event->key() == Qt::Key_Up ? -1 : 1;
        if (shift) {
            // ⇧：CM6 extendSel 逐 range 扩选，各 range 的 head 落各自相邻视觉行。
            extendEachRange([this, deltaVisual](int pos) {
                return positionOnAdjacentVisualLineFrom(pos, deltaVisual);
            });
        } else if (m_state.selection().ranges().size() > 1) {
            moveCursorsVertically(deltaVisual);
        } else {
            moveCursor(positionOnAdjacentVisualLine(deltaVisual), false);
        }
        event->accept();
        return;
    }
    default:
        break;
    }

    const QString typed = event->text();
    const Qt::KeyboardModifiers mods = event->modifiers();
    const bool commandKey = mods.testFlag(Qt::ControlModifier) || mods.testFlag(Qt::MetaModifier);
    if (!m_readOnly && !commandKey && !typed.isEmpty() && typed.at(0).isPrint()) {
        // 括号/引号的自动闭合拦截；未命中则走通用插入（含替换选区）。
        if (m_state.selection().ranges().size() > 1 || !tryAutoCloseTyped(typed)) {
            insertText(typed, QStringLiteral("input.type"));
        }
        event->accept();
        return;
    }
    QQuickItem::keyPressEvent(event);
}

void EditorView::stopDragAutoScroll()
{
    m_autoScrollTimer.stop();
    m_autoScrollDirection = 0;
}

void EditorView::selectWordAt(int pos)
{
    const Text& doc = m_state.doc();
    pos = std::clamp(pos, 0, doc.length());
    const Line line = doc.lineAt(pos);
    const QString lineText = line.text;
    const int lineLength = static_cast<int>(lineText.size());
    const int col = std::clamp(pos - line.from, 0, lineLength);
    const auto isWordAt = [&lineText](int index) {
        return index >= 0 && index < static_cast<int>(lineText.size())
               && isWordChar(lineText.at(index));
    };
    int anchorCol = col;
    if (!isWordAt(anchorCol) && anchorCol > 0 && isWordAt(anchorCol - 1)) {
        --anchorCol;
    }
    if (!isWordAt(anchorCol)) {
        return;
    }
    int from = anchorCol;
    int to = anchorCol + 1;
    while (from > 0 && isWordAt(from - 1)) {
        --from;
    }
    while (to < lineLength && isWordAt(to)) {
        ++to;
    }
    dispatch(TransactionSpec {
        .selection = EditorSelection::single(line.from + from, line.from + to),
    });
}

void EditorView::selectLineAt(int pos)
{
    const Text& doc = m_state.doc();
    pos = std::clamp(pos, 0, doc.length());
    const Line line = doc.lineAt(pos);
    dispatch(TransactionSpec {
        .selection = EditorSelection::single(line.from, line.from + static_cast<int>(line.text.size())),
    });
}

void EditorView::wheelEvent(QWheelEvent* event)
{
    const QPoint angle = event->angleDelta();
    const QPoint pixel = event->pixelDelta();
    if ((angle.isNull() && pixel.isNull()) || rowPitch() <= 0.0) {
        event->ignore();
        return;
    }
    // 触控板优先 pixelDelta（精确滚动）；鼠标 3 行/格。setContentY 取整并夹取，
    // 避免文本落在分数像素上发虚。
    const qreal pixels = !pixel.isNull()
                             ? static_cast<qreal>(pixel.y())
                             : static_cast<qreal>(angle.y()) / 120.0 * rowPitch() * 3.0;
    setContentY(m_contentY - pixels);
    event->accept();
}

void EditorView::mousePressEvent(QMouseEvent* event)
{
    // 鼠标过滤器先于一切内置鼠标处理（可拦截/覆盖内置行为），与 keyHandler 同口径。
    if ((m_mouseHandler && m_mouseHandler(event)) || invokeQmlMouseHandler(event)) {
        m_mouseSelecting = false;
        stopDragAutoScroll();
        event->accept();
        return;
    }
    forceActiveFocus(Qt::MouseFocusReason);
    if (event->button() == Qt::LeftButton && tryHandleDecorationClick(event->position())) {
        m_mouseSelecting = false;
        stopDragAutoScroll();
        event->accept();
        return;
    }
    // gutter 折叠标记区命中：只切换折叠、不移动光标（M2/S5b）。
    if (m_gutterVisible && event->button() == Qt::LeftButton) {
        const QPointF point = event->position();
        if (point.x() >= kGutterPaddingLeft && point.x() < kGutterPaddingLeft + kFoldMarkerWidth) {
            ensureVisibleMeasured();
            const qreal pitch = rowPitch();
            if (pitch > 0.0) {
                const int totalVisual = std::max(1, displayLineCount());
                const int visualLine =
                    std::clamp(static_cast<int>(std::floor((point.y() + m_contentY) / pitch)), 0,
                               totalVisual - 1);
                const int docLine = m_displayMap.docLineForVisualLine(visualLine);
                const int localLine = visualLine - m_displayMap.firstVisualLine(docLine);
                // 标记只画在首视觉行；已折叠但语法范围消失的锚点也允许展开。
                if (localLine == 0 && (isFoldable(docLine) || isFolded(docLine))) {
                    toggleFold(docLine);
                    m_mouseSelecting = false;
                    stopDragAutoScroll();
                    event->accept();
                    return;
                }
            }
        }
    }
    const quint64 now = event->timestamp();
    const bool sameSpot = (event->position() - m_lastClickPoint).manhattanLength() <= 4.0;
    const bool withinInterval = now >= m_lastClickTimestamp
                                && (now == m_lastClickTimestamp
                                    || now - m_lastClickTimestamp <= 500);
    const int pos = positionFromPoint(event->position());
    // 三击若以 press 送达（而非 DblClick），在此选整行。
    if (event->button() == Qt::LeftButton && withinInterval && sameSpot && m_clickCount >= 2) {
        m_clickCount = 3;
        m_lastClickTimestamp = now;
        m_lastClickPoint = event->position();
        m_mouseSelecting = false;
        stopDragAutoScroll();
        selectLineAt(pos);
        event->accept();
        return;
    }
    if (event->button() == Qt::LeftButton) {
        m_clickCount = 1;
        m_lastClickTimestamp = now;
        m_lastClickPoint = event->position();
        stopDragAutoScroll();
    }
    moveCursor(pos, event->modifiers().testFlag(Qt::ShiftModifier));
    m_mouseSelecting = event->button() == Qt::LeftButton;
    if (m_mouseSelecting) {
        m_dragPoint = event->position();
    }
    event->accept();
}

void EditorView::mouseDoubleClickEvent(QMouseEvent* event)
{
    if ((m_mouseHandler && m_mouseHandler(event)) || invokeQmlMouseHandler(event)) {
        event->accept();
        return;
    }
    if (event->button() != Qt::LeftButton) {
        event->ignore();
        return;
    }
    forceActiveFocus(Qt::MouseFocusReason);
    const int pos = positionFromPoint(event->position());
    const quint64 now = event->timestamp();
    const bool sameSpot = (event->position() - m_lastClickPoint).manhattanLength() <= 4.0;
    const bool withinInterval = now >= m_lastClickTimestamp
                                && (now == m_lastClickTimestamp
                                    || now - m_lastClickTimestamp <= 500);
    if (withinInterval && sameSpot && m_clickCount >= 2) {
        m_clickCount = 3;
    } else {
        m_clickCount = 2;
    }
    m_lastClickTimestamp = now;
    m_lastClickPoint = event->position();
    m_mouseSelecting = false;
    stopDragAutoScroll();
    if (m_clickCount >= 3) {
        selectLineAt(pos);
    } else {
        selectWordAt(pos);
    }
    event->accept();
}

void EditorView::mouseMoveEvent(QMouseEvent* event)
{
    if (m_mouseSelecting) {
        m_dragPoint = event->position();
        int direction = 0;
        if (m_dragPoint.y() < 0.0) {
            direction = -1;
        } else if (m_dragPoint.y() > height()) {
            direction = 1;
        }
        m_autoScrollDirection = direction;
        if (direction != 0) {
            if (!m_autoScrollTimer.isActive()) {
                m_autoScrollTimer.start();
            }
        } else {
            m_autoScrollTimer.stop();
        }
        moveCursor(positionFromPoint(m_dragPoint), true);
        event->accept();
    }
}

void EditorView::mouseReleaseEvent(QMouseEvent* event)
{
    m_mouseSelecting = false;
    stopDragAutoScroll();
    event->accept();
}

void EditorView::mouseUngrabEvent()
{
    m_mouseSelecting = false;
    stopDragAutoScroll();
    QQuickItem::mouseUngrabEvent();
}

void EditorView::setCursorBlinkEnabled(const bool enabled)
{
    if (m_cursorBlinkEnabled == enabled) {
        return;
    }
    m_cursorBlinkEnabled = enabled;
    emit cursorBlinkEnabledChanged();
    restartCursorBlink();
}

void EditorView::setCursorOn(const bool on)
{
    if (m_cursorOn == on) {
        return;
    }
    m_cursorOn = on;
    // 光标矩形由 updatePaintNode 按 m_cursorOn 置空/落位；只翻光标几何，不重建文本
    m_paintedCursorValid = false;
    update();
}

void EditorView::restartCursorBlink()
{
    m_cursorBlinkTimer.stop();
    setCursorOn(true);
    if (!m_cursorBlinkEnabled || !hasActiveFocus()) {
        return;
    }
    const int flashTime = QGuiApplication::styleHints()->cursorFlashTime();
    if (flashTime <= 0) {
        return; // 系统关闭了光标闪烁
    }
    m_cursorBlinkTimer.start(std::max(1, flashTime / 2));
}

void EditorView::focusInEvent(QFocusEvent* event)
{
    QQuickItem::focusInEvent(event);
    updateInputMethodState();
    restartCursorBlink();
}

void EditorView::focusOutEvent(QFocusEvent* event)
{
    QQuickItem::focusOutEvent(event);
    m_mouseSelecting = false;
    stopDragAutoScroll();
    updateInputMethodState();
    // 失焦：停止闪烁、光标保持可见（Qt 填充控件惯例）
    m_cursorBlinkTimer.stop();
    setCursorOn(true);
}

void EditorView::updateInputMethodState()
{
    if (hasActiveFocus()) {
        updateInputMethod(Qt::ImQueryInput);
    }
}

void EditorView::geometryChange(const QRectF& newGeometry, const QRectF& oldGeometry)
{
    const qreal beforePitch = rowPitch();
    const qreal cursorTopBefore = beforePitch > 0.0
                                      ? static_cast<qreal>(positionInfo(cursorPosition()).visualLine)
                                                * beforePitch
                                            - m_contentY
                                      : 0.0;
    const bool cursorWasVisible = beforePitch > 0.0 && cursorTopBefore + beforePitch > 0.0
                                  && cursorTopBefore < oldGeometry.height();
    QQuickItem::geometryChange(newGeometry, oldGeometry);
    const bool widthChanged = !qFuzzyCompare(newGeometry.width(), oldGeometry.width());
    const bool heightChanged = !qFuzzyCompare(newGeometry.height(), oldGeometry.height());
    if (!widthChanged && !heightChanged) {
        return;
    }
    const int oldLineCount = lineCount();
    const int oldDisplayLineCount = displayLineCount();
    const qreal oldContentY = m_contentY;
    m_paintDirty |= kPaintText | kPaintDecoration | kPaintBackground;
    if (widthChanged) {
        invalidateLayouts();
        // 窗口宽度或 gutter 宽度（内容宽度）变化：重设 DisplayMap 宽度。
        syncContentWidth();
    }
    ensureVisibleMeasured();
    // 折行（宽度变化）或视口缩高导致光标可能掉出视口时保持光标可见；
    // 用户主动滚走阅读且未聚焦时缩窗不强行拉回光标。
    if (widthChanged || (heightChanged && (hasActiveFocus() || cursorWasVisible))) {
        ensureCursorVisible();
    }
    if (widthChanged) {
        publishMetricChanges(oldLineCount, oldDisplayLineCount);
        emit contentHeightChanged();
        emit cursorRectangleChanged();
    }
    if (!qFuzzyCompare(oldContentY, m_contentY)) {
        emit contentYChanged();
        emit cursorRectangleChanged();
    }
    updateInputMethodState();
    update();
}

void EditorView::invalidateSceneGraph()
{
    m_textNode = nullptr;
    m_gutterNode = nullptr;
    m_cursorNode = nullptr;
    m_backgroundNode = nullptr;
    m_decorationNode = nullptr;
    m_clipNode = nullptr;
    m_paintDirty = kPaintText | kPaintDecoration | kPaintBackground;
    m_paintedCursorValid = false;
}

QSGNode* EditorView::updatePaintNode(QSGNode* oldNode, UpdatePaintNodeData*)
{
    if (!window()) {
        return nullptr;
    }
    auto* root = static_cast<QSGTransformNode*>(oldNode);
    if (!root) {
        root = new QSGTransformNode;
        m_textNode = nullptr;
        m_gutterNode = nullptr;
        m_cursorNode = nullptr;
        m_backgroundNode = nullptr;
        m_decorationNode = nullptr;
        m_clipNode = nullptr;
        m_paintDirty = kPaintText | kPaintDecoration | kPaintBackground;
        m_paintedCursorValid = false;
    }
    // 背景矩形：铺满 item，作为 root 的首个子节点（先于文字/gutter/光标绘制）。
    if (!m_backgroundNode) {
        m_backgroundNode = new QSGGeometryNode;
        auto* backgroundGeometry = new QSGGeometry(QSGGeometry::defaultAttributes_Point2D(), 4);
        backgroundGeometry->setDrawingMode(QSGGeometry::DrawTriangleStrip);
        auto* backgroundMaterial = new QSGFlatColorMaterial;
        backgroundMaterial->setColor(m_theme.background);
        m_backgroundNode->setGeometry(backgroundGeometry);
        m_backgroundNode->setMaterial(backgroundMaterial);
        m_backgroundNode->setFlag(QSGNode::OwnsGeometry, true);
        m_backgroundNode->setFlag(QSGNode::OwnsMaterial, true);
        root->prependChildNode(m_backgroundNode);
        m_paintDirty |= kPaintBackground;
    }
    if (m_paintDirty & kPaintBackground) {
        QSGGeometry::updateRectGeometry(m_backgroundNode->geometry(),
                                        QRectF(0.0, 0.0, width(), height()));
        m_backgroundNode->markDirty(QSGNode::DirtyGeometry);
        auto* backgroundMaterial = static_cast<QSGFlatColorMaterial*>(m_backgroundNode->material());
        if (backgroundMaterial->color() != m_theme.background) {
            backgroundMaterial->setColor(m_theme.background);
            m_backgroundNode->markDirty(QSGNode::DirtyMaterial);
        }
        m_paintDirty &= ~kPaintBackground;
    }
    // 自绘内容裁剪：decoration/text/gutter/cursor 统一挂到 clip node（裁到 item 边界，
    // 避免长内容滚动时光标/部分可见行画穿工具栏与 Composer 外）。背景留在 root 下。
    if (!m_clipNode) {
        m_clipNode = new QSGClipNode;
        auto* clipGeometry = new QSGGeometry(QSGGeometry::defaultAttributes_Point2D(), 4);
        clipGeometry->setDrawingMode(QSGGeometry::DrawTriangleStrip);
        m_clipNode->setGeometry(clipGeometry);
        m_clipNode->setFlag(QSGNode::OwnsGeometry, true);
        m_clipNode->setIsRectangular(true);
        root->appendChildNode(m_clipNode);
        m_paintDirty |= kPaintText | kPaintDecoration;
        m_paintedCursorValid = false;
    }
    const QRectF clipRect(0.0, 0.0, width(), height());
    if (m_clipNode->clipRect() != clipRect) {
        QSGGeometry::updateRectGeometry(m_clipNode->geometry(), clipRect);
        m_clipNode->setClipRect(clipRect);
        m_clipNode->markDirty(QSGNode::DirtyGeometry);
    }
    // 装饰几何节点（背景之后、文字之前）：行背景 / mark / gutter 标记。
    if (!m_decorationNode) {
        m_decorationNode = new QSGGeometryNode;
        auto* decorationGeometry =
            new QSGGeometry(QSGGeometry::defaultAttributes_ColoredPoint2D(), 0);
        decorationGeometry->setDrawingMode(QSGGeometry::DrawTriangles);
        m_decorationNode->setGeometry(decorationGeometry);
        m_decorationNode->setMaterial(new QSGVertexColorMaterial);
        m_decorationNode->setFlag(QSGNode::OwnsGeometry, true);
        m_decorationNode->setFlag(QSGNode::OwnsMaterial, true);
        m_clipNode->appendChildNode(m_decorationNode);
        m_paintDirty |= kPaintDecoration;
    }
    if (m_paintDirty & kPaintDecoration) {
        const std::vector<ColoredRect> rects = collectDecorationRects();
        ++m_debugDecorationRebuilds;
        QSGGeometry* geometry = m_decorationNode->geometry();
        geometry->allocate(static_cast<int>(rects.size()) * 6, 0);
        geometry->setDrawingMode(QSGGeometry::DrawTriangles);
        QSGGeometry::ColoredPoint2D* vertices = geometry->vertexDataAsColoredPoint2D();
        int vertex = 0;
        for (const ColoredRect& decoration : rects) {
            const float x1 = static_cast<float>(decoration.rect.left());
            const float y1 = static_cast<float>(decoration.rect.top());
            const float x2 = static_cast<float>(decoration.rect.right());
            const float y2 = static_cast<float>(decoration.rect.bottom());
            const unsigned char r = static_cast<unsigned char>(decoration.color.red());
            const unsigned char g = static_cast<unsigned char>(decoration.color.green());
            const unsigned char b = static_cast<unsigned char>(decoration.color.blue());
            const unsigned char a = static_cast<unsigned char>(decoration.color.alpha());
            vertices[vertex++].set(x1, y1, r, g, b, a);
            vertices[vertex++].set(x2, y1, r, g, b, a);
            vertices[vertex++].set(x2, y2, r, g, b, a);
            vertices[vertex++].set(x1, y1, r, g, b, a);
            vertices[vertex++].set(x2, y2, r, g, b, a);
            vertices[vertex++].set(x1, y2, r, g, b, a);
        }
        geometry->markVertexDataDirty();
        m_decorationNode->markDirty(QSGNode::DirtyGeometry);
        m_paintDirty &= ~kPaintDecoration;
    }
    bool textNodeCreated = false;
    if (!m_textNode) {
        m_textNode = window()->createTextNode();
        if (!m_textNode) {
            m_gutterNode = nullptr;
            m_cursorNode = nullptr; // 若 root 是旧帧的树，一并随 root 析构
            m_backgroundNode = nullptr;
            m_decorationNode = nullptr;
            m_clipNode = nullptr;
            delete root;
            return nullptr;
        }
        m_clipNode->appendChildNode(m_textNode);
        textNodeCreated = true;
    }
    if (!m_gutterNode) {
        m_gutterNode = window()->createTextNode();
        if (!m_gutterNode) {
            delete root; // 整棵树随 root 析构（含 m_textNode）
            m_textNode = nullptr;
            m_cursorNode = nullptr;
            m_backgroundNode = nullptr;
            m_decorationNode = nullptr;
            m_clipNode = nullptr;
            return nullptr;
        }
        m_clipNode->appendChildNode(m_gutterNode);
        textNodeCreated = true;
    }
    if (textNodeCreated) {
        m_paintDirty |= kPaintText;
    }
    if (m_paintDirty & kPaintText) {
        ++m_debugTextNodeRebuilds;
        m_textNode->clear();
        m_textNode->setColor(m_foreground);
        // 选区底纹由装饰几何自绘（见 collectDecorationRects），文本节点不再接收选区参数
        m_gutterNode->clear();
        m_gutterNode->setColor(m_theme.gutterForeground);

        ensureVisibleMeasured();
        const qreal pitch = rowPitch();
        const int totalVisual = m_displayMap.displayLineCount();
        const qreal originX = textOriginX();
        if (pitch > 0.0 && height() > 0.0 && totalVisual > 0) {
            const int firstVisual = std::max(0, static_cast<int>(std::floor(m_contentY / pitch)));
            const int lastVisual = std::min(
                totalVisual - 1, static_cast<int>(std::floor((m_contentY + height()) / pitch)));
            const qreal gutterRight = gutterWidth() - kGutterPaddingRight;
            for (int visual = firstVisual; visual <= lastVisual; ++visual) {
                const int docLine = m_displayMap.docLineForVisualLine(visual);
                const int localLine = visual - m_displayMap.firstVisualLine(docLine);
                QTextLayout* layout = layoutForLine(docLine);
                if (!layout || localLine < 0 || localLine >= layout->lineCount()) {
                    continue;
                }
                const qreal y = static_cast<qreal>(visual) * pitch - m_contentY;
                // 行号只画在文档行的首视觉行（折行续行留空）。
                if (m_gutterVisible && localLine == 0) {
                    const QString number = QString::number(docLine + 1);
                    if (QTextLayout* numberLayout = gutterLayoutFor(number)) {
                        const qreal advance = numberLayout->lineAt(0).naturalTextWidth();
                        m_gutterNode->addTextLayout(QPointF(gutterRight - advance, y),
                                                    numberLayout, -1, -1, 0, 1);
                    }
                    // 折叠标记（M2/S5b）：可折叠锚点画 ▾/▸，水平居中于 14px 标记区。
                    const bool folded = isFolded(docLine);
                    if (folded || isFoldable(docLine)) {
                        const QString marker(folded ? kFoldClosedMarker : kFoldOpenMarker);
                        if (QTextLayout* markerLayout = gutterLayoutFor(marker)) {
                            const qreal advance = markerLayout->lineAt(0).naturalTextWidth();
                            const qreal markerX =
                                kGutterPaddingLeft + (kFoldMarkerWidth - advance) / 2.0;
                            m_gutterNode->addTextLayout(QPointF(markerX, y), markerLayout, -1, -1,
                                                        0, 1);
                        }
                    }
                }
                const Line line = m_state.doc().line(docLine + 1);
                // 选区底纹由 collectDecorationRects 的 selection 几何绘制（Qt
                // QSGTextNode::addTextLayout 在 lineStart>0 的折行续行上不画选区，
                // 相对/绝对两种 selectionStart 口径均实测为空），文本节点只画文字。
                // 格式（语法前景色 + 搜索背景 + 括号配对背景）在提交布局前合并。
                // 折行同一文档行只应用一次即可（布局是复用的）。
                if (localLine == 0 || visual == firstVisual) {
                    applyLineFormats(layout, docLine);
                }
                // addTextLayout 会叠加 QTextLayout 内部行偏移 lineAt(local).y()；
                // 减去它，让每个视觉行精确落在 visual*pitch，折行行不与下一文档行
                // 粘连（与 spike 同口径）。
                m_textNode->addTextLayout(QPointF(originX, y - layout->lineAt(localLine).y()),
                                          layout, -1, -1, localLine, 1);
            }
            // widget 文字（覆盖层，背景由装饰几何节点绘制）。
            for (const WidgetDecoration& widget : m_cachedWidgets) {
                if (widget.text.isEmpty()) {
                    continue;
                }
                const QRectF rect = widgetRect(widget);
                if (rect.bottom() < 0.0 || rect.top() > height()) {
                    continue;
                }
                if (QTextLayout* widgetLayout = gutterLayoutFor(widget.text)) {
                    const qreal textY =
                        rect.y() + std::max<qreal>(0.0, (rect.height() - rowPitch()) / 2.0);
                    m_textNode->addTextLayout(QPointF(rect.x() + 4.0, textY), widgetLayout, -1, -1,
                                              0, 1);
                }
            }
        }
        // 本帧已按最新格式重建文本节点；清掉重建期间 applyLineFormats 触发的脏位。
        m_paintDirty &= ~kPaintText;
    }

    // 光标节点独立更新：光标移动/闪烁/主题换色只更新本节点，不牵动文本/装饰。
    // 滚轮把光标滚出视口后不再绘制（并受 clip node 兜底裁剪）。
    QRectF cursorRect = m_cursorOn ? cursorRectangle() : QRectF();
    if (!cursorRect.isEmpty()
        && (cursorRect.right() <= 0.0 || cursorRect.left() >= width()
            || cursorRect.bottom() <= 0.0 || cursorRect.top() >= height())) {
        cursorRect = QRectF();
    }
    if (!m_cursorNode) {
        m_cursorNode = new QSGGeometryNode;
        auto* geometry = new QSGGeometry(QSGGeometry::defaultAttributes_Point2D(), 4);
        geometry->setDrawingMode(QSGGeometry::DrawTriangleStrip);
        auto* material = new QSGFlatColorMaterial;
        material->setColor(m_foreground);
        m_cursorNode->setGeometry(geometry);
        m_cursorNode->setMaterial(material);
        m_cursorNode->setFlag(QSGNode::OwnsGeometry, true);
        m_cursorNode->setFlag(QSGNode::OwnsMaterial, true);
        m_clipNode->appendChildNode(m_cursorNode);
        m_paintedCursorValid = false;
    }
    auto* cursorMaterial = static_cast<QSGFlatColorMaterial*>(m_cursorNode->material());
    if (cursorMaterial->color() != m_foreground) {
        cursorMaterial->setColor(m_foreground);
        m_cursorNode->markDirty(QSGNode::DirtyMaterial);
    }
    if (!m_paintedCursorValid || cursorRect != m_paintedCursorRect) {
        QSGGeometry::updateRectGeometry(m_cursorNode->geometry(), cursorRect);
        m_cursorNode->markDirty(QSGNode::DirtyGeometry);
        m_paintedCursorRect = cursorRect;
        m_paintedCursorValid = true;
    }

    return root;
}

QVariantMap EditorView::debugCacheStats() const
{
    QVariantMap stats;
    stats.insert(QStringLiteral("text_node_rebuilds"),
                 static_cast<qulonglong>(m_debugTextNodeRebuilds));
    stats.insert(QStringLiteral("decoration_rebuilds"),
                 static_cast<qulonglong>(m_debugDecorationRebuilds));
    stats.insert(QStringLiteral("layout_creations"),
                 static_cast<qulonglong>(m_debugLayoutCreations));
    stats.insert(QStringLiteral("format_computations"),
                 static_cast<qulonglong>(m_debugFormatComputations));
    stats.insert(QStringLiteral("format_set_calls"),
                 static_cast<qulonglong>(m_debugFormatSetCalls));
    stats.insert(QStringLiteral("cached_lines"), m_lineCaches.size());
    stats.insert(QStringLiteral("mark_blocks"),
                 static_cast<int>(m_markIndex.blockMaxTo.size()));
    return stats;
}
} // namespace quickmirror::view
