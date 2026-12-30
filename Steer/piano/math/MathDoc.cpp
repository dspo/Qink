#include "MathDoc.h"

#include <QtQml/qqmlengine.h>

#include <QClipboard>
#include <QCryptographicHash>
#include <QDateTime>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QFont>
#include <QGuiApplication>
#include <QImage>
#include <QPainter>
#include <QRegularExpression>
#include <QSaveFile>
#include <QStandardPaths>
#include <QTextBlock>
#include <QTextCursor>
#include <QTextDocument>
#include <QTimer>
#include <QVariant>
#include <cmath>

#include "boundary/qt_ownership.h"

namespace {
constexpr qreal kPlaceholderBoxShrink = 0;                // 占位矩形不留内缩
constexpr char16_t kStreamDownEmptyPlaceholder = 0x200B;  // StreamDown 空块/空列表项占位

QString filterEmptyPlaceholder(const QString &text) {
    if (!text.contains(QChar(kStreamDownEmptyPlaceholder))) return text;
    QString out;
    out.reserve(text.size());
    for (const QChar ch : text) {
        if (ch.unicode() != kStreamDownEmptyPlaceholder) out += ch;
    }
    return out;
}

// setHtml 后删除「整块只有占位符」的块文本，保留空块与列表格式（QTextDocument
// 由 QTextCursor 删空后不会丢块），避免占位符进入 toPlainText/选区/剪贴板。
void stripEmptyPlaceholderBlocks(QTextDocument *doc) {
    if (!doc) return;
    QVector<int> starts;
    for (QTextBlock block = doc->begin(); block.isValid(); block = block.next()) {
        const QString text = block.text();
        if (text.size() == 1 && text.at(0).unicode() == kStreamDownEmptyPlaceholder)
            starts.append(block.position());
    }
    for (int i = static_cast<int>(starts.size()) - 1; i >= 0; --i) {
        QTextCursor cursor(doc);
        cursor.setPosition(starts.at(i));
        cursor.setPosition(starts.at(i) + 1, QTextCursor::KeepAnchor);
        cursor.removeSelectedText();
    }
}
}  // namespace

// ---- MathObjectHandler：只画 PNG，布局全权由 Qt 决定 ----

MathObjectHandler::MathObjectHandler(QObject *parent) : QObject(parent) {}

QImage MathObjectHandler::imageFor(const QString &path) {
    auto it = m_images.constFind(path);
    if (it != m_images.constEnd()) {
        m_imageTouch.insert(path, ++m_imageClock);
        return it.value();
    }
    QImage image(path);
    if (image.isNull()) return image;  // 读盘失败不占缓存槽（占位灰底呈现，文件就绪后可重载）
    m_images.insert(path, image);
    m_imageTouch.insert(path, ++m_imageClock);
    while (m_images.size() > kMaxImages) {
        // LRU 淘汰：最久未用位图出驻（淘汰低频发生，O(n) 扫描可接受）
        auto oldest = m_imageTouch.begin();
        for (auto touchIt = m_imageTouch.begin(); touchIt != m_imageTouch.end(); ++touchIt) {
            if (touchIt.value() < oldest.value()) oldest = touchIt;
        }
        m_images.remove(oldest.key());
        m_imageTouch.erase(oldest);
    }
    return image;
}

QSizeF MathObjectHandler::intrinsicSize(QTextDocument *doc, int posInDocument,
                                        const QTextFormat &format) {
    Q_UNUSED(doc);
    Q_UNUSED(posInDocument);
    // 基线上盒（P3 泳道 G，display tall-object 行盒补偿）：Qt 对 AlignBaseline
    // 自定义对象的语义是「盒底 = 文本基线」（ascent=高、descent=0）——整高
    // 盒会把 PNG 内部基线抬到文本基线上方 (高-基线)px（display Σ 实测偏上）。
    // 改报「基线以上」高度（min(高, 基线)）：盒顶 = 基线 - 内部基线，盒底 =
    // 文本基线，PNG 内部基线与文本基线精确重合（行内短对象 高≈基线，行为
    // 与 wave2 一致）；下伸墨（根号/和式下限）由 drawObject 全图绘出，
    // 落入行 descent 区。
    const double height =
        format.property(static_cast<int>(MathObjectHandler::Property::PropHeight)).toDouble();
    const double baseline =
        format.property(static_cast<int>(MathObjectHandler::Property::PropBaseline)).toDouble();
    return QSizeF(
        format.property(static_cast<int>(MathObjectHandler::Property::PropWidth)).toDouble(),
        qMin(height, baseline));
}

void MathObjectHandler::drawObject(QPainter *painter, const QRectF &rect, QTextDocument *doc,
                                   int posInDocument, const QTextFormat &format) {
    Q_UNUSED(doc);
    Q_UNUSED(posInDocument);
    const QImage image = imageFor(
        format.property(static_cast<int>(MathObjectHandler::Property::PropPng)).toString());
    painter->save();
    if (!image.isNull()) {
        painter->setRenderHint(QPainter::SmoothPixmapTransform, true);
        // Quick 侧 rect 已归一化到对象自身坐标系（top 恒 0）：全图绘入
        // rect 顶对齐——intrinsicSize 报基线上盒（见 intrinsicSize 注），
        // PNG 内部基线即落在文本基线；下伸墨自然溢出盒底入行 descent。
        // 禁用文档坐标反推（机制 A 证伪记录 §3.3）。
        const qreal scale = rect.width() / image.width();
        painter->drawImage(
            QRectF(rect.left() + kPlaceholderBoxShrink, rect.top(),
                   image.width() * scale - 2 * kPlaceholderBoxShrink, image.height() * scale),
            image, QRectF(QPointF(0, 0), image.size()));
    } else {
        // PNG 未就绪（占位态）：浅色底提示
        painter->fillRect(rect, QColor(128, 128, 148, 28));
    }
    painter->restore();
}

// ---- MathDoc ----

MathDoc::MathDoc(QObject *parent)
    : QObject(parent),
      m_cacheRoot(QStandardPaths::writableLocation(QStandardPaths::CacheLocation) +
                  QStringLiteral("/math")),
      m_handler(steer::boundary::qt::createQt<MathObjectHandler>(this)) {
    QDir().mkpath(m_cacheRoot);
    pruneStalePngs();
}

double MathDoc::fontPixels() const { return m_fontPixels; }

QString MathDoc::styleSheet() const { return m_styleSheet; }

void MathDoc::setStyleSheet(const QString &css) {
    if (css == m_styleSheet) return;
    m_styleSheet = css;
    emit styleSheetChanged();
}

void MathDoc::setFontPixels(double pixels) {
    const double q = quantize(pixels);
    if (q <= 0 || q == m_fontPixels) return;
    m_fontPixels = q;
    emit fontPixelsChanged();
}

QUrl MathDoc::renderItemUrl() const {
    // 主应用模块落在 /qt/qml/Steer/piano/...；bench 副本模块（同 URI
    // 双目标）的 QML_FILES 保留源相对路径，多一层 Steer/——两种布局探测兼容
    QUrl mainLayout(QStringLiteral("qrc:///qt/qml/Steer/piano/math/MathRenderItem.qml"));
    if (QFile::exists(QStringLiteral(":/qt/qml/Steer/piano/math/MathRenderItem.qml")))
        return mainLayout;
    QUrl benchLayout(QStringLiteral("qrc:///qt/qml/Steer/Steer/piano/math/MathRenderItem.qml"));
    if (QFile::exists(QStringLiteral(":/qt/qml/Steer/Steer/piano/math/MathRenderItem.qml")))
        return benchLayout;
    return mainLayout;
}

QUrl MathDoc::cacheRootUrl() const { return QUrl::fromLocalFile(m_cacheRoot + QLatin1Char('/')); }

QObject *MathDoc::renderer() const { return m_renderer.data(); }

bool MathDoc::acquireRenderer(QObject *renderer) {
    if (renderer == nullptr) return false;
    if (m_renderer.data() == renderer) return true;
    if (!m_renderer.isNull()) return false;  // 重复注册拒绝：唯一 renderer 已在位
    m_renderer = renderer;
    m_rendererDeath = connect(renderer, &QObject::destroyed, this, [this]() {
        // QPointer 自动置空；此处补广播让闲置实例接管
        if (m_renderer.isNull()) {
            m_rendererDeath = {};
            emit rendererChanged();
        }
    });
    emit rendererChanged();
    return true;
}

void MathDoc::releaseRenderer(QObject *renderer) {
    if (m_renderer.data() != renderer || renderer == nullptr) return;
    disconnect(m_rendererDeath);
    m_rendererDeath = {};
    m_renderer = nullptr;
    emit rendererChanged();
}

void MathDoc::pruneStalePngs() {
    // I-605 过期清理：键级固定文件名复用之外，历史上按递增计数命名的遗留
    // 产物与超期会话产物按修改时间清退（14 天）
    const QFileInfoList stale =
        QDir(m_cacheRoot)
            .entryInfoList({QStringLiteral("ondemand_*.png")}, QDir::Files, QDir::Time);
    const QDateTime cutoff = QDateTime::currentDateTime().addDays(-14);
    for (const QFileInfo &info : stale) {
        if (info.lastModified() < cutoff) QFile::remove(info.absoluteFilePath());
    }
}

double MathDoc::quantize(double px) {
    // 0.5px 档：整数档（x.0）与浮点档（x.5）统一入键
    return std::round(px * 2.0) / 2.0;
}

QString MathDoc::entryKey(const QString &tex, double fontSize, bool display, bool dark) {
    return tex + QLatin1Char('@') + QString::number(fontSize, 'f', 1) +
           (display ? QStringLiteral("#D") : QStringLiteral("#I")) +
           (dark ? QStringLiteral("#dk") : QStringLiteral("#lt"));
}

// ---- QTextDocument 直接面 ----

void MathDoc::attachDoc(QTextDocument *doc) {
    if (!doc || m_docs.contains(doc)) return;
    doc->documentLayout()->registerHandler(MathObjectHandler::ObjectType, m_handler);
    m_docs.append(doc);
}

int MathDoc::setHtmlDoc(QTextDocument *doc, const QString &html, bool dark) {
    if (!doc) return 0;
    attachDoc(doc);

    static const QRegularExpression spanRe(
        QStringLiteral(
            "<span\\s+data-tex=\"([^\"]*)\"(?:\\s+data-display=\"([^\"]*)\")?[^>]*>.*?</span>"),
        QRegularExpression::DotMatchesEverythingOption);

    QVector<Entry> spans;
    QString processed;
    processed.reserve(html.size());
    qsizetype last = 0;
    auto it = spanRe.globalMatch(html);
    while (it.hasNext()) {
        const QRegularExpressionMatch match = it.next();
        processed += html.sliced(last, match.capturedStart() - last);
        const bool display = match.captured(2) == QStringLiteral("true");
        spans.append(entryFor(match.captured(1), m_fontPixels, display, dark));
        // 私有区令牌：setHtml 保真通过后再定位替换
        processed += QChar(0xE000) + QString::number(spans.size() - 1, 16) + QChar(0xE001);
        last = match.capturedEnd();
    }
    processed += html.sliced(last);

    QFont font = doc->defaultFont();
    font.setPixelSize(qRound(m_fontPixels));
    doc->setDefaultFont(font);
    // 默认样式表须在 setHtml 之前生效（表格等结构类的表现由它给；见 styleSheet 属性）
    if (!m_styleSheet.isEmpty()) doc->setDefaultStyleSheet(m_styleSheet);
    doc->setHtml(processed);
    stripEmptyPlaceholderBlocks(doc);
    return placeTokens(doc, spans);
}

int MathDoc::setMarkdownDoc(QTextDocument *doc, const QString &markdown,
                            const QVariantList &spanList, bool dark) {
    if (!doc) return 0;
    attachDoc(doc);

    QVector<Entry> spans;
    spans.reserve(spanList.size());
    for (const QVariant &item : spanList) {
        const QVariantMap map = item.toMap();
        spans.append(entryFor(map.value(QStringLiteral("tex")).toString(), m_fontPixels,
                              map.value(QStringLiteral("display")).toBool(), dark));
    }

    QFont font = doc->defaultFont();
    font.setPixelSize(qRound(m_fontPixels));
    doc->setDefaultFont(font);
    // GitHub 方言（表格/任务列表），与 Qt QML Text 的 Markdown 导入默认一致；私有区令牌
    // 是普通文本字符，穿过解析器不损伤——放置内核按纯文本回扫定位
    doc->setMarkdown(markdown, QTextDocument::MarkdownDialectGitHub);
    return placeTokens(doc, spans);
}

int MathDoc::placeTokens(QTextDocument *doc, const QVector<Entry> &spans) {
    int placed = 0;
    QVector<QPair<int, int>> placements;
    static const QRegularExpression tokenRe(QStringLiteral("[\\x{E000}]([0-9a-f]+)[\\x{E001}]"));
    const QString plain = doc->toPlainText();
    auto tokens = tokenRe.globalMatch(plain);
    while (tokens.hasNext()) {
        const QRegularExpressionMatch match = tokens.next();
        const int index = match.captured(1).toInt(nullptr, 16);
        if (index >= 0 && index < spans.size())
            placements.append({match.capturedStart(), match.capturedLength()});
    }
    for (qsizetype i = placements.size() - 1; i >= 0; --i) {
        const auto [start, length] = placements.at(i);
        const Entry &entry = spans.at(i);
        QTextCursor cursor(doc);
        cursor.setPosition(start);
        cursor.setPosition(start + length, QTextCursor::KeepAnchor);
        QTextCharFormat format;
        format.setObjectType(MathObjectHandler::ObjectType);
        format.setVerticalAlignment(QTextCharFormat::AlignBaseline);
        format.setProperty(static_cast<int>(MathObjectHandler::Property::PropTex), entry.tex);
        format.setProperty(static_cast<int>(MathObjectHandler::Property::PropPng), entry.pngPath);
        format.setProperty(static_cast<int>(MathObjectHandler::Property::PropBaseline),
                           entry.baseline);
        format.setProperty(static_cast<int>(MathObjectHandler::Property::PropAxis), entry.axis);
        format.setProperty(static_cast<int>(MathObjectHandler::Property::PropWidth), entry.width);
        format.setProperty(static_cast<int>(MathObjectHandler::Property::PropHeight), entry.height);
        format.setProperty(static_cast<int>(MathObjectHandler::Property::PropDisplay),
                           entry.display);
        format.setProperty(static_cast<int>(MathObjectHandler::Property::PropFontSize),
                           entry.fontSize);
        format.setProperty(static_cast<int>(MathObjectHandler::Property::PropDark), entry.dark);
        cursor.insertText(QString(QChar::ObjectReplacementCharacter), format);
        ++placed;
    }
    return placed;
}

void MathDoc::buildProbeDoc(QTextDocument *doc) {
    if (!doc) return;
    attachDoc(doc);
    doc->clear();
    QFont font = doc->defaultFont();
    font.setPixelSize(qRound(m_fontPixels));
    doc->setDefaultFont(font);

    const Entry emc2 = entryFor(QStringLiteral("E=mc^2"), m_fontPixels, false, false);
    const Entry frac = entryFor(QStringLiteral("\\frac{a}{b}"), m_fontPixels, false, false);
    const Entry sum = entryFor(QStringLiteral("\\sum_{i=1}^{n} i"), m_fontPixels, true, false);

    QTextCursor cursor(doc);
    cursor.insertText(QStringLiteral("H "));
    for (const Entry &entry : {emc2, frac, sum}) {
        QTextCharFormat format;
        format.setObjectType(MathObjectHandler::ObjectType);
        format.setVerticalAlignment(QTextCharFormat::AlignBaseline);
        format.setProperty(static_cast<int>(MathObjectHandler::Property::PropTex), entry.tex);
        format.setProperty(static_cast<int>(MathObjectHandler::Property::PropPng), entry.pngPath);
        format.setProperty(static_cast<int>(MathObjectHandler::Property::PropBaseline),
                           entry.baseline);
        format.setProperty(static_cast<int>(MathObjectHandler::Property::PropAxis), entry.axis);
        format.setProperty(static_cast<int>(MathObjectHandler::Property::PropWidth), entry.width);
        format.setProperty(static_cast<int>(MathObjectHandler::Property::PropHeight), entry.height);
        format.setProperty(static_cast<int>(MathObjectHandler::Property::PropDisplay),
                           entry.display);
        format.setProperty(static_cast<int>(MathObjectHandler::Property::PropFontSize),
                           entry.fontSize);
        format.setProperty(static_cast<int>(MathObjectHandler::Property::PropDark), entry.dark);
        cursor.insertText(QString(QChar::ObjectReplacementCharacter), format);
        cursor.insertText(QStringLiteral(" "));
    }
    cursor.insertText(QStringLiteral("Hh  基线探针 baseline probe"));
    cursor.insertBlock();
    cursor.insertText(QStringLiteral("正文随行：动能 E=mc² 与行内分式 a/b 的基线应对齐上行"));
}

QString MathDoc::selectionMarkdownDoc(QTextDocument *doc, int start, int end) const {
    if (!doc || start < 0 || end <= start) return {};
    QString out;
    QTextBlock block = doc->findBlock(start);
    while (block.isValid() && block.position() < end) {
        for (auto it = block.begin(); !it.atEnd(); ++it) {
            const QTextFragment fragment = it.fragment();
            if (!fragment.isValid()) continue;
            const int fs = fragment.position();
            const int fe = fs + fragment.length();
            const int s = qMax(fs, start);
            const int e = qMin(fe, end);
            if (s >= e) continue;
            const QTextCharFormat format = fragment.charFormat();
            if (format.objectType() == MathObjectHandler::ObjectType) {
                const QString tex =
                    format.property(static_cast<int>(MathObjectHandler::Property::PropTex))
                        .toString();
                const bool display =
                    format.property(static_cast<int>(MathObjectHandler::Property::PropDisplay))
                        .toBool();
                for (int i = s; i < e; ++i)
                    out += display ? QStringLiteral("$$") + tex + QStringLiteral("$$")
                                   : QStringLiteral("$") + tex + QStringLiteral("$");
            } else {
                out += filterEmptyPlaceholder(fragment.text().mid(s - fs, e - s));
            }
        }
        const QTextBlock next = block.next();
        if (next.isValid() && next.position() < end) out += QLatin1Char('\n');
        block = next;
    }
    return out;
}

void MathDoc::copySelectionDoc(QTextDocument *doc, int start, int end) {
    if (!doc) return;
    const QString text = selectionMarkdownDoc(doc, start, end);
    if (text.isEmpty()) return;
    // 延迟覆盖：让 TextEdit 先跑默认 copy（纯文本），下一拍以重建结果覆盖，
    // 保留非对象部分的语义（链接/加粗等富文本语义走默认通道）
    QTimer::singleShot(0, this, [text] {
        if (QGuiApplication::clipboard()) QGuiApplication::clipboard()->setText(text);
    });
}

void MathDoc::cutSelectionDoc(QTextDocument *doc, int start, int end) {
    if (!doc) return;
    const QString text = selectionMarkdownDoc(doc, start, end);
    if (text.isEmpty()) return;
    QTimer::singleShot(0, this, [this, doc, start, end] {
        if (QGuiApplication::clipboard())
            QGuiApplication::clipboard()->setText(selectionMarkdownDoc(doc, start, end));
        QTextCursor cursor(doc);
        cursor.setPosition(start);
        cursor.setPosition(end, QTextCursor::KeepAnchor);
        cursor.removeSelectedText();
    });
}

int MathDoc::objectCountDoc(QTextDocument *doc) const {
    if (!doc) return -1;
    int count = 0;
    for (QTextBlock block = doc->begin(); block.isValid(); block = block.next()) {
        for (auto it = block.begin(); !it.atEnd(); ++it) {
            const QTextFragment fragment = it.fragment();
            if (fragment.isValid() &&
                fragment.charFormat().objectType() == MathObjectHandler::ObjectType)
                count += fragment.length();
        }
    }
    return count;
}

// ---- QML 面（QQuickTextDocument 薄包装）----

void MathDoc::attach(QQuickTextDocument *textDocument) {
    if (textDocument) attachDoc(textDocument->textDocument());
}

int MathDoc::setHtml(QQuickTextDocument *textDocument, const QString &html, bool dark) {
    if (!textDocument) return 0;
    return setHtmlDoc(textDocument->textDocument(), html, dark);
}

int MathDoc::setMarkdown(QQuickTextDocument *textDocument, const QString &markdown,
                         const QVariantList &spans, bool dark) {
    if (!textDocument) return 0;
    return setMarkdownDoc(textDocument->textDocument(), markdown, spans, dark);
}

void MathDoc::buildProbe(QQuickTextDocument *textDocument) {
    if (textDocument) buildProbeDoc(textDocument->textDocument());
}

QString MathDoc::selectionMarkdown(QQuickTextDocument *textDocument, int start, int end) const {
    if (!textDocument) return {};
    return selectionMarkdownDoc(textDocument->textDocument(), start, end);
}

void MathDoc::copySelection(QQuickTextDocument *textDocument, int start, int end) {
    if (textDocument) copySelectionDoc(textDocument->textDocument(), start, end);
}

void MathDoc::cutSelection(QQuickTextDocument *textDocument, int start, int end) {
    if (textDocument) cutSelectionDoc(textDocument->textDocument(), start, end);
}

int MathDoc::objectCount(QQuickTextDocument *textDocument) const {
    if (!textDocument) return -1;
    return objectCountDoc(textDocument->textDocument());
}

MathDoc::Entry MathDoc::entryFor(const QString &tex, double fontSize, bool display, bool dark) {
    const QString key = entryKey(tex, fontSize, display, dark);
    auto it = m_entries.constFind(key);
    if (it != m_entries.constEnd()) {
        touchEntry(key);
        return it.value();
    }
    // 跨色借用（P3 泳道 G 颜色维度）：反色键已渲染条目同 tex@size 几何
    // 完全相同（同一渲染树仅字形色不同）——先行顶上免主题切换闪烁，
    // 新色键经 renderRequested 出队渲染后由 relayout 换 PNG
    const QString otherKey = entryKey(tex, fontSize, display, !dark);
    Entry crossColor;
    {
        const auto otherIt = m_entries.constFind(otherKey);
        if (otherIt != m_entries.constEnd()) {
            crossColor = otherIt.value();
            touchEntry(otherKey);
        }
    }
    if (!crossColor.placeholder && !crossColor.pngPath.isEmpty()) {
        if (!m_pending.contains(key)) {
            m_pending.insert(key);
            emit renderRequested(tex, fontSize, display, dark);
        }
        // 借用条目覆写为请求档：fragment PropDark 记请求键，relayout 在
        // 新色档就绪后按请求键换真图（几何同反色档，仅字形色不同）
        crossColor.dark = dark;
        return crossColor;
    }
    // 占位：请求离屏渲染，先给近似尺寸避免布局跳动
    Entry placeholder;
    placeholder.tex = tex;
    placeholder.display = display;
    placeholder.dark = dark;
    placeholder.placeholder = true;
    placeholder.fontSize = fontSize;
    placeholder.width = fontSize * 3.0;
    placeholder.height = fontSize * 1.8;
    placeholder.baseline = fontSize * 1.35;
    placeholder.axis = fontSize * 0.25;
    if (!m_pending.contains(key)) {
        m_pending.insert(key);
        emit renderRequested(tex, fontSize, display, dark);
    }
    return placeholder;
}

void MathDoc::registerRendered(const QString &tex, double fontSize, bool display, bool dark,
                               const QString &pngPath, double width, double height, double baseline,
                               double axis) {
    const QString key = entryKey(tex, fontSize, display, dark);
    // QML 侧常传 file:// URL（cacheRootUrl 拼接），归一到本地路径
    const QUrl asUrl(pngPath);
    const QString absolute =
        QFileInfo(asUrl.isLocalFile() ? asUrl.toLocalFile() : pngPath).absoluteFilePath();
    Entry entry;
    entry.tex = tex;
    entry.pngPath = absolute;
    entry.width = width;
    entry.height = height;
    entry.baseline = baseline;
    entry.axis = axis;
    entry.fontSize = fontSize;
    entry.display = display;
    entry.dark = dark;
    entry.placeholder = false;

    // 黑图检测：Quick 离屏 grab 在分式/根号带 Scale 变换（≥20px 档）时产出
    // 全不透明黑图——回退最近更小档等比缩放
    const QImage probe(absolute);
    // I-2 残缺拒绝：probe 解码失败 = PNG 缺失/截断（QML grabToImage 直写最终
    // 文件名非原子，崩窗可留半截文件；或磁盘失败）。坏产物永不登记（否则灰框
    // 到 LRU 淘汰）——有限重试重发渲染请求（MathCache 重渲覆写同一键级文件），
    // 耗尽降级占位（同黑图路径，pending 清键不堵死）。
    if (probe.isNull()) {
        const int attempts = m_blackRetries.value(key, 0) + 1;
        if (attempts <= 3) {
            m_blackRetries.insert(key, attempts);
            m_pending.insert(key);
            emit renderRequested(tex, fontSize, display, dark);
            return;
        }
        qInfo("MathDoc: corrupt/missing PNG %s@%.1f -> placeholder after retries", qPrintable(tex),
              fontSize);
        degradeToPlaceholder(key, tex, fontSize, display, dark);
        return;
    }
    bool allOpaque = true;  // probe 非空，逐像素探全不透明黑图
    for (int y = 0; y < probe.height() && allOpaque; y += 3) {
        for (int x = 0; x < probe.width(); x += 3) {
            if (qAlpha(probe.pixel(x, y)) < 250) {
                allOpaque = false;
                break;
            }
        }
    }
    if (allOpaque) {
        Entry base;
        for (auto it = m_entries.constBegin(); it != m_entries.constEnd(); ++it) {
            const Entry &candidate = it.value();
            if (candidate.tex != tex || candidate.display != display || candidate.dark != dark ||
                candidate.placeholder || candidate.pngPath.isEmpty() || candidate.fontSize <= 0)
                continue;
            if (candidate.fontSize >= fontSize) continue;
            if (candidate.width > base.width) base = candidate;
        }
        if (base.width > 0) {
            const double scale = fontSize / base.fontSize;
            entry.pngPath = base.pngPath;
            entry.width = base.width * scale;
            entry.height = base.height * scale;
            entry.baseline = base.baseline * scale;
            entry.axis = base.axis * scale;
            qInfo("MathDoc: opaque grab fallback %s@%.1f -> scale from @%.1f (x%.2f)",
                  qPrintable(tex), fontSize, base.fontSize, scale);
        } else {
            // 黑图且无更小档可退（D-602）：有限重试渲染；重试耗尽降级为
            // 占位条目（drawObject 画浅色提示底），黑图永不登记
            const int attempts = m_blackRetries.value(key, 0) + 1;
            if (attempts <= 3) {
                m_blackRetries.insert(key, attempts);
                m_pending.insert(key);
                emit renderRequested(tex, fontSize, display, dark);
                return;
            }
            qInfo("MathDoc: opaque grab no-fallback %s@%.1f -> placeholder after retries",
                  qPrintable(tex), fontSize);
            degradeToPlaceholder(key, tex, fontSize, display, dark);
            return;
        }
    }
    // I-2 原子收尾：QML grabToImage 直写最终文件名（非原子），崩窗可留截断
    // PNG。probe 已成功解码——经 QSaveFile 重编码到同目录临时文件再 commit
    //（rename 原子覆写最终路径），读者只见旧完整图或新完整图，绝无半截文件。
    // PNG 重编码像素无损；仅对真正登记的本档产物收尾（黑图回退引用小档文件，
    // entry.pngPath != absolute，不在此重写）。收尾失败保留 QML 原文件（已解码
    // 验证完整）仍登记。
    if (entry.pngPath == absolute) {
        QSaveFile atomic(absolute);
        if (atomic.open(QIODevice::WriteOnly)) {
            if (probe.save(&atomic, "PNG"))
                atomic.commit();
            else
                atomic.cancelWriting();
        }
    }
    m_blackRetries.remove(key);
    m_entries.insert(key, entry);
    touchEntry(key);
    evictEntries();
    m_pending.remove(key);
    relayoutPlaceholders();
}

void MathDoc::degradeToPlaceholder(const QString &key, const QString &tex, double fontSize,
                                   bool display, bool dark) {
    // 渲染产物不可用（黑图无档可退重试耗尽 / 残缺 PNG 重试耗尽）：降级占位条目
    // 与渲染条目同入 LRU 台账（M-3 收口）——反复失败的不同 tex 不绕过容量上限；
    // 被淘汰键活片段引用时由后续 relayout 未命中重发 renderRequested（同抖动
    // 语义）。drawObject 对占位画浅色提示底，坏产物永不登记；pending 清键防堵死。
    m_blackRetries.remove(key);
    Entry placeholder;
    placeholder.tex = tex;
    placeholder.display = display;
    placeholder.dark = dark;
    placeholder.placeholder = true;
    placeholder.fontSize = fontSize;
    placeholder.width = fontSize * 3.0;
    placeholder.height = fontSize * 1.8;
    placeholder.baseline = fontSize * 1.35;
    placeholder.axis = fontSize * 0.25;
    m_entries.insert(key, placeholder);
    touchEntry(key);
    evictEntries();
    m_pending.remove(key);
    relayoutPlaceholders();
}

void MathDoc::touchEntry(const QString &key) { m_entryTouch.insert(key, ++m_entryClock); }

void MathDoc::evictEntries() {
    // 空表兜底（M-3）：insert 与 touch 理论上成对入账，但防御性保证任何
    // 入驻路径失配时 begin() 不会撞上 end()（对 end() 解引用是 UB）
    if (m_entryTouch.isEmpty()) return;
    while (m_entries.size() > kMaxEntries) {
        // LRU 淘汰：最久未用渲染条目出驻。活片段仍引用被淘汰键时，下一次
        // relayoutPlaceholders 按未命中重发 renderRequested（PNG 键级文件名
        // 固定，重渲产物确定）——有界抖动换进程内存有界
        auto oldest = m_entryTouch.begin();
        for (auto touchIt = m_entryTouch.begin(); touchIt != m_entryTouch.end(); ++touchIt) {
            if (touchIt.value() < oldest.value()) oldest = touchIt;
        }
        m_entries.remove(oldest.key());
        m_blackRetries.remove(oldest.key());
        m_entryTouch.erase(oldest);
    }
}

int MathDoc::pendingCount() const { return static_cast<int>(m_pending.size()); }

int MathDoc::entryCount() const { return static_cast<int>(m_entries.size()); }

void MathDoc::rejectPending(const QString &tex, double fontSize, bool display, bool dark) {
    m_pending.remove(entryKey(tex, fontSize, display, dark));
}

QString MathDoc::cacheFileKey(const QString &tex, double fontSize, bool display, bool dark) const {
    QCryptographicHash hash(QCryptographicHash::Sha256);
    hash.addData(entryKey(tex, fontSize, display, dark).toUtf8());
    return QString::fromLatin1(hash.result().toHex().left(16));
}

void MathDoc::replayPending() {
    // 键形：tex@size#D|#I#dk|#lt（tex 自身可含 @/#，故从尾部解析）
    for (const QString &key : std::as_const(m_pending)) {
        const qsizetype at = key.lastIndexOf(QLatin1Char('@'));
        if (at < 0) continue;
        const QStringList segments = key.mid(at + 1).split(QLatin1Char('#'));
        if (segments.size() < 3) continue;
        const QString tex = key.left(at);
        const double size = segments.at(0).toDouble();
        const bool display = segments.at(1) == QStringLiteral("D");
        const bool dark = segments.at(2) == QStringLiteral("dk");
        emit renderRequested(tex, size, display, dark);
    }
}

void MathDoc::relayoutPlaceholders() {
    // 压实已销毁文档的空引用（I-1 防悬垂：delegate 复用池回收/页面卸载后
    // QPointer 自动置空，尸位引用在此出队——绝无悬垂原始指针可解引用）
    const QPointer<QTextDocument> nullDoc;
    m_docs.removeAll(nullDoc);
    for (const auto &docRef : std::as_const(m_docs)) {
        QTextDocument *doc = docRef.data();
        if (!doc) continue;
        // 收集阶段即留驻 fragment 格式：回灌以 fragment 自身格式为基
        // （cursor.charFormat() 语义是「选区起点左侧字符」的格式，对象片段
        // 上会拿到相邻普通文本格式——P3 泳道 G 实证占位回灌丢失的根因）
        struct PendingUpdate {
            int position = 0;
            int length = 0;
            QTextCharFormat format;
        };
        QVector<PendingUpdate> updates;
        for (QTextBlock block = doc->begin(); block.isValid(); block = block.next()) {
            for (auto it = block.begin(); !it.atEnd(); ++it) {
                const QTextFragment fragment = it.fragment();
                if (!fragment.isValid()) continue;
                const QTextCharFormat format = fragment.charFormat();
                if (format.objectType() != MathObjectHandler::ObjectType) continue;
                const QString tex =
                    format.property(static_cast<int>(MathObjectHandler::Property::PropTex))
                        .toString();
                const double size =
                    format.property(static_cast<int>(MathObjectHandler::Property::PropFontSize))
                        .toDouble();
                const bool display =
                    format.property(static_cast<int>(MathObjectHandler::Property::PropDisplay))
                        .toBool();
                const bool dark =
                    format.property(static_cast<int>(MathObjectHandler::Property::PropDark))
                        .toBool();
                auto entry = m_entries.constFind(entryKey(tex, size, display, dark));
                if (entry == m_entries.constEnd()) {
                    // 主题切换后新色键尚未渲染：片段保持现图（旧色或占位）
                    // 不闪灰盒；重请求交 pending 集合去重，就绪后随下一次
                    // registerRendered 的 relayout 换图
                    const QString key = entryKey(tex, size, display, dark);
                    if (!m_pending.contains(key)) {
                        m_pending.insert(key);
                        emit renderRequested(tex, size, display, dark);
                    }
                    continue;
                }
                if (format.property(static_cast<int>(MathObjectHandler::Property::PropPng))
                        .toString() == entry->pngPath)
                    continue;
                updates.append({fragment.position(), fragment.length(), format});
            }
        }
        // 回灌前再查引用：同步信号链（renderRequested 直连回注）极端下可在
        // 收集阶段销毁文档——QPointer 已置空则本轮回灌跳过
        if (docRef.isNull()) continue;
        for (const auto &update : updates) {
            QTextCharFormat format = update.format;
            const QString tex =
                format.property(static_cast<int>(MathObjectHandler::Property::PropTex)).toString();
            const double size =
                format.property(static_cast<int>(MathObjectHandler::Property::PropFontSize))
                    .toDouble();
            const bool display =
                format.property(static_cast<int>(MathObjectHandler::Property::PropDisplay))
                    .toBool();
            const bool dark =
                format.property(static_cast<int>(MathObjectHandler::Property::PropDark)).toBool();
            auto entry = m_entries.constFind(entryKey(tex, size, display, dark));
            if (entry == m_entries.constEnd()) continue;
            format.setProperty(static_cast<int>(MathObjectHandler::Property::PropPng),
                               entry->pngPath);
            format.setProperty(static_cast<int>(MathObjectHandler::Property::PropWidth),
                               entry->width);
            format.setProperty(static_cast<int>(MathObjectHandler::Property::PropHeight),
                               entry->height);
            format.setProperty(static_cast<int>(MathObjectHandler::Property::PropBaseline),
                               entry->baseline);
            format.setProperty(static_cast<int>(MathObjectHandler::Property::PropAxis),
                               entry->axis);
            // 换 ORC 本体（insertText 带 format）而非 setCharFormat：
            // setCharFormat 对对象替换字符片段不落盘（P3 泳道 G 实证——
            // 回灌后 drawObject 仍拿到空 pngPath）；ORC 等长替换不扰动布局
            QTextCursor cursor(doc);
            cursor.setPosition(update.position);
            cursor.setPosition(update.position + update.length, QTextCursor::KeepAnchor);
            cursor.insertText(QString(update.length, QChar::ObjectReplacementCharacter), format);
        }
    }
}
