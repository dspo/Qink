#include "MathDoc.h"

#include <QClipboard>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QFont>
#include <QGuiApplication>
#include <QImage>
#include <QPainter>
#include <QRegularExpression>
#include <QStandardPaths>
#include <QTextBlock>
#include <QTextCursor>
#include <QTextDocument>
#include <QTimer>
#include <QVariant>
#include <QtQml/qqmlengine.h>
#include <cmath>

namespace {
constexpr qreal kPlaceholderBoxShrink = 0; // 占位矩形不留内缩
}

// ---- MathObjectHandler：只画 PNG，布局全权由 Qt 决定 ----

MathObjectHandler::MathObjectHandler(QObject *parent)
    : QObject(parent)
{
}

QImage MathObjectHandler::imageFor(const QString &path)
{
    auto it = m_images.constFind(path);
    if (it != m_images.constEnd())
        return it.value();
    QImage image(path);
    m_images.insert(path, image);
    return image;
}

QSizeF MathObjectHandler::intrinsicSize(QTextDocument *doc, int posInDocument,
                                        const QTextFormat &format)
{
    Q_UNUSED(doc);
    Q_UNUSED(posInDocument);
    // 基线上盒（P3 泳道 G，display tall-object 行盒补偿）：Qt 对 AlignBaseline
    // 自定义对象的语义是「盒底 = 文本基线」（ascent=高、descent=0）——整高
    // 盒会把 PNG 内部基线抬到文本基线上方 (高-基线)px（display Σ 实测偏上）。
    // 改报「基线以上」高度（min(高, 基线)）：盒顶 = 基线 - 内部基线，盒底 =
    // 文本基线，PNG 内部基线与文本基线精确重合（行内短对象 高≈基线，行为
    // 与 wave2 一致）；下伸墨（根号/和式下限）由 drawObject 全图绘出，
    // 落入行 descent 区。
    const double height = format.property(MathObjectHandler::PropHeight).toDouble();
    const double baseline = format.property(MathObjectHandler::PropBaseline).toDouble();
    return QSizeF(format.property(MathObjectHandler::PropWidth).toDouble(),
                  qMin(height, baseline));
}

void MathObjectHandler::drawObject(QPainter *painter, const QRectF &rect, QTextDocument *doc,
                                   int posInDocument, const QTextFormat &format)
{
    Q_UNUSED(doc);
    Q_UNUSED(posInDocument);
    const QImage image = imageFor(format.property(MathObjectHandler::PropPng).toString());
    painter->save();
    if (!image.isNull()) {
        painter->setRenderHint(QPainter::SmoothPixmapTransform, true);
        // Quick 侧 rect 已归一化到对象自身坐标系（top 恒 0）：全图绘入
        // rect 顶对齐——intrinsicSize 报基线上盒（见 intrinsicSize 注），
        // PNG 内部基线即落在文本基线；下伸墨自然溢出盒底入行 descent。
        // 禁用文档坐标反推（机制 A 证伪记录 §3.3）。
        const qreal scale = rect.width() / image.width();
        painter->drawImage(QRectF(rect.left() + kPlaceholderBoxShrink, rect.top(),
                                  image.width() * scale - 2 * kPlaceholderBoxShrink,
                                  image.height() * scale),
                           image, QRectF(QPointF(0, 0), image.size()));
    } else {
        // PNG 未就绪（占位态）：浅色底提示
        painter->fillRect(rect, QColor(128, 128, 148, 28));
    }
    painter->restore();
}

// ---- MathDoc ----

MathDoc::MathDoc(QObject *parent)
    : QObject(parent)
    , m_handler(new MathObjectHandler(this))
    , m_cacheRoot(QStandardPaths::writableLocation(QStandardPaths::CacheLocation)
                  + QStringLiteral("/math"))
{
    QDir().mkpath(m_cacheRoot);
}

double MathDoc::fontPixels() const
{
    return m_fontPixels;
}

void MathDoc::setFontPixels(double pixels)
{
    const double q = quantize(pixels);
    if (q <= 0 || q == m_fontPixels)
        return;
    m_fontPixels = q;
    emit fontPixelsChanged();
}

QUrl MathDoc::renderItemUrl() const
{
    // 主应用模块落在 /qt/qml/Steer/thinking/...；bench 副本模块（同 URI
    // 双目标）的 QML_FILES 保留源相对路径，多一层 Steer/——两种布局探测兼容
    const QUrl mainLayout(QStringLiteral("qrc:///qt/qml/Steer/thinking/math/MathRenderItem.qml"));
    if (QFile::exists(QStringLiteral(":/qt/qml/Steer/thinking/math/MathRenderItem.qml")))
        return mainLayout;
    const QUrl benchLayout(
        QStringLiteral("qrc:///qt/qml/Steer/Steer/thinking/math/MathRenderItem.qml"));
    if (QFile::exists(QStringLiteral(":/qt/qml/Steer/Steer/thinking/math/MathRenderItem.qml")))
        return benchLayout;
    return mainLayout;
}

QUrl MathDoc::cacheRootUrl() const
{
    return QUrl::fromLocalFile(m_cacheRoot + QLatin1Char('/'));
}

double MathDoc::quantize(double px)
{
    // 0.5px 档：整数档（x.0）与浮点档（x.5）统一入键
    return std::round(px * 2.0) / 2.0;
}

QString MathDoc::entryKey(const QString &tex, double fontSize, bool display, bool dark)
{
    return tex + QLatin1Char('@') + QString::number(fontSize, 'f', 1)
        + (display ? QStringLiteral("#D") : QStringLiteral("#I"))
        + (dark ? QStringLiteral("#dk") : QStringLiteral("#lt"));
}

// ---- QTextDocument 直接面 ----

void MathDoc::attachDoc(QTextDocument *doc)
{
    if (!doc || m_docs.contains(doc))
        return;
    doc->documentLayout()->registerHandler(MathObjectHandler::ObjectType, m_handler);
    m_docs.insert(doc);
}

int MathDoc::setHtmlDoc(QTextDocument *doc, const QString &html, bool dark)
{
    if (!doc)
        return 0;
    attachDoc(doc);

    static const QRegularExpression spanRe(
        QStringLiteral("<span\\s+data-tex=\"([^\"]*)\"(?:\\s+data-display=\"([^\"]*)\")?[^>]*>.*?</span>"),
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
    doc->setHtml(processed);
    return placeTokens(doc, spans);
}

int MathDoc::setMarkdownDoc(QTextDocument *doc, const QString &markdown, const QVariantList &spanList,
                            bool dark)
{
    if (!doc)
        return 0;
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
    // GitHub 方言（表格/任务列表）与 Text.MarkdownText 默认一致；私有区令牌
    // 是普通文本字符，穿过解析器不损伤——放置内核按纯文本回扫定位
    doc->setMarkdown(markdown, QTextDocument::MarkdownDialectGitHub);
    return placeTokens(doc, spans);
}

int MathDoc::placeTokens(QTextDocument *doc, const QVector<Entry> &spans)
{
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
    for (int i = placements.size() - 1; i >= 0; --i) {
        const auto [start, length] = placements.at(i);
        const Entry &entry = spans.at(i);
        QTextCursor cursor(doc);
        cursor.setPosition(start);
        cursor.setPosition(start + length, QTextCursor::KeepAnchor);
        QTextCharFormat format;
        format.setObjectType(MathObjectHandler::ObjectType);
        format.setVerticalAlignment(QTextCharFormat::AlignBaseline);
        format.setProperty(MathObjectHandler::PropTex, entry.tex);
        format.setProperty(MathObjectHandler::PropPng, entry.pngPath);
        format.setProperty(MathObjectHandler::PropBaseline, entry.baseline);
        format.setProperty(MathObjectHandler::PropAxis, entry.axis);
        format.setProperty(MathObjectHandler::PropWidth, entry.width);
        format.setProperty(MathObjectHandler::PropHeight, entry.height);
        format.setProperty(MathObjectHandler::PropDisplay, entry.display);
        format.setProperty(MathObjectHandler::PropFontSize, entry.fontSize);
        format.setProperty(MathObjectHandler::PropDark, entry.dark);
        cursor.insertText(QString(QChar::ObjectReplacementCharacter), format);
        ++placed;
    }
    return placed;
}

void MathDoc::buildProbeDoc(QTextDocument *doc)
{
    if (!doc)
        return;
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
        format.setProperty(MathObjectHandler::PropTex, entry.tex);
        format.setProperty(MathObjectHandler::PropPng, entry.pngPath);
        format.setProperty(MathObjectHandler::PropBaseline, entry.baseline);
        format.setProperty(MathObjectHandler::PropAxis, entry.axis);
        format.setProperty(MathObjectHandler::PropWidth, entry.width);
        format.setProperty(MathObjectHandler::PropHeight, entry.height);
        format.setProperty(MathObjectHandler::PropDisplay, entry.display);
        format.setProperty(MathObjectHandler::PropFontSize, entry.fontSize);
        format.setProperty(MathObjectHandler::PropDark, entry.dark);
        cursor.insertText(QString(QChar::ObjectReplacementCharacter), format);
        cursor.insertText(QStringLiteral(" "));
    }
    cursor.insertText(QStringLiteral("Hh  基线探针 baseline probe"));
    cursor.insertBlock();
    cursor.insertText(QStringLiteral("正文随行：动能 E=mc² 与行内分式 a/b 的基线应对齐上行"));
}

QString MathDoc::selectionMarkdownDoc(QTextDocument *doc, int start, int end) const
{
    if (!doc || start < 0 || end <= start)
        return {};
    QString out;
    QTextBlock block = doc->findBlock(start);
    while (block.isValid() && block.position() < end) {
        for (auto it = block.begin(); !it.atEnd(); ++it) {
            const QTextFragment fragment = it.fragment();
            if (!fragment.isValid())
                continue;
            const int fs = fragment.position();
            const int fe = fs + fragment.length();
            const int s = qMax(fs, start);
            const int e = qMin(fe, end);
            if (s >= e)
                continue;
            const QTextCharFormat format = fragment.charFormat();
            if (format.objectType() == MathObjectHandler::ObjectType) {
                const QString tex = format.property(MathObjectHandler::PropTex).toString();
                const bool display = format.property(MathObjectHandler::PropDisplay).toBool();
                for (int i = s; i < e; ++i)
                    out += display ? QStringLiteral("$$") + tex + QStringLiteral("$$")
                                   : QStringLiteral("$") + tex + QStringLiteral("$");
            } else {
                out += fragment.text().mid(s - fs, e - s);
            }
        }
        const QTextBlock next = block.next();
        if (next.isValid() && next.position() < end)
            out += QLatin1Char('\n');
        block = next;
    }
    return out;
}

void MathDoc::copySelectionDoc(QTextDocument *doc, int start, int end)
{
    if (!doc)
        return;
    const QString text = selectionMarkdownDoc(doc, start, end);
    if (text.isEmpty())
        return;
    // 延迟覆盖：让 TextEdit 先跑默认 copy（纯文本），下一拍以重建结果覆盖，
    // 保留非对象部分的语义（链接/加粗等富文本语义走默认通道）
    QTimer::singleShot(0, this, [text] {
        if (QGuiApplication::clipboard())
            QGuiApplication::clipboard()->setText(text);
    });
}

void MathDoc::cutSelectionDoc(QTextDocument *doc, int start, int end)
{
    if (!doc)
        return;
    const QString text = selectionMarkdownDoc(doc, start, end);
    if (text.isEmpty())
        return;
    QTimer::singleShot(0, this, [this, doc, start, end] {
        if (QGuiApplication::clipboard())
            QGuiApplication::clipboard()->setText(selectionMarkdownDoc(doc, start, end));
        QTextCursor cursor(doc);
        cursor.setPosition(start);
        cursor.setPosition(end, QTextCursor::KeepAnchor);
        cursor.removeSelectedText();
    });
}

int MathDoc::objectCountDoc(QTextDocument *doc) const
{
    if (!doc)
        return -1;
    int count = 0;
    for (QTextBlock block = doc->begin(); block.isValid(); block = block.next()) {
        for (auto it = block.begin(); !it.atEnd(); ++it) {
            const QTextFragment fragment = it.fragment();
            if (fragment.isValid() && fragment.charFormat().objectType()
                    == MathObjectHandler::ObjectType)
                count += fragment.length();
        }
    }
    return count;
}

// ---- QML 面（QQuickTextDocument 薄包装）----

void MathDoc::attach(QQuickTextDocument *textDocument)
{
    if (textDocument)
        attachDoc(textDocument->textDocument());
}

int MathDoc::setHtml(QQuickTextDocument *textDocument, const QString &html, bool dark)
{
    if (!textDocument)
        return 0;
    return setHtmlDoc(textDocument->textDocument(), html, dark);
}

int MathDoc::setMarkdown(QQuickTextDocument *textDocument, const QString &markdown,
                         const QVariantList &spans, bool dark)
{
    if (!textDocument)
        return 0;
    return setMarkdownDoc(textDocument->textDocument(), markdown, spans, dark);
}

void MathDoc::buildProbe(QQuickTextDocument *textDocument)
{
    if (textDocument)
        buildProbeDoc(textDocument->textDocument());
}

QString MathDoc::selectionMarkdown(QQuickTextDocument *textDocument, int start, int end)
{
    if (!textDocument)
        return {};
    return selectionMarkdownDoc(textDocument->textDocument(), start, end);
}

void MathDoc::copySelection(QQuickTextDocument *textDocument, int start, int end)
{
    if (textDocument)
        copySelectionDoc(textDocument->textDocument(), start, end);
}

void MathDoc::cutSelection(QQuickTextDocument *textDocument, int start, int end)
{
    if (textDocument)
        cutSelectionDoc(textDocument->textDocument(), start, end);
}

int MathDoc::objectCount(QQuickTextDocument *textDocument)
{
    if (!textDocument)
        return -1;
    return objectCountDoc(textDocument->textDocument());
}

MathDoc::Entry MathDoc::entryFor(const QString &tex, double fontSize, bool display, bool dark)
{
    const QString key = entryKey(tex, fontSize, display, dark);
    auto it = m_entries.constFind(key);
    if (it != m_entries.constEnd())
        return it.value();
    // 跨色借用（P3 泳道 G 颜色维度）：反色键已渲染条目同 tex@size 几何
    // 完全相同（同一渲染树仅字形色不同）——先行顶上免主题切换闪烁，
    // 新色键经 renderRequested 出队渲染后由 relayout 换 PNG
    const QString otherKey = entryKey(tex, fontSize, display, !dark);
    Entry crossColor;
    {
        const auto otherIt = m_entries.constFind(otherKey);
        if (otherIt != m_entries.constEnd())
            crossColor = otherIt.value();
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
                               const QString &pngPath, double width, double height,
                               double baseline, double axis)
{
    const QString key = entryKey(tex, fontSize, display, dark);
    // QML 侧常传 file:// URL（cacheRootUrl 拼接），归一到本地路径
    const QUrl asUrl(pngPath);
    const QString absolute = QFileInfo(asUrl.isLocalFile() ? asUrl.toLocalFile() : pngPath)
                                 .absoluteFilePath();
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
    bool allOpaque = !probe.isNull();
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
            if (candidate.tex != tex || candidate.display != display || candidate.dark != dark
                || candidate.placeholder || candidate.pngPath.isEmpty()
                || candidate.fontSize <= 0)
                continue;
            if (candidate.fontSize >= fontSize)
                continue;
            if (candidate.width > base.width)
                base = candidate;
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
        }
    }
    m_entries.insert(key, entry);
    m_pending.remove(key);
    relayoutPlaceholders();
}

int MathDoc::pendingCount() const
{
    return m_pending.size();
}

void MathDoc::replayPending()
{
    // 键形：tex@size#D|#I#dk|#lt（tex 自身可含 @/#，故从尾部解析）
    for (const QString &key : std::as_const(m_pending)) {
        const int at = key.lastIndexOf(QLatin1Char('@'));
        if (at < 0)
            continue;
        const QStringList segments = key.mid(at + 1).split(QLatin1Char('#'));
        if (segments.size() < 3)
            continue;
        const QString tex = key.left(at);
        const double size = segments.at(0).toDouble();
        const bool display = segments.at(1) == QStringLiteral("D");
        const bool dark = segments.at(2) == QStringLiteral("dk");
        emit renderRequested(tex, size, display, dark);
    }
}

void MathDoc::relayoutPlaceholders()
{
    for (QTextDocument *doc : std::as_const(m_docs)) {
        // 收集阶段即留驻 fragment 格式：回灌以 fragment 自身格式为基
        // （cursor.charFormat() 语义是「选区起点左侧字符」的格式，对象片段
        // 上会拿到相邻普通文本格式——P3 泳道 G 实证占位回灌丢失的根因）
        struct PendingUpdate
        {
            int position = 0;
            int length = 0;
            QTextCharFormat format;
        };
        QVector<PendingUpdate> updates;
        for (QTextBlock block = doc->begin(); block.isValid(); block = block.next()) {
            for (auto it = block.begin(); !it.atEnd(); ++it) {
                const QTextFragment fragment = it.fragment();
                if (!fragment.isValid())
                    continue;
                const QTextCharFormat format = fragment.charFormat();
                if (format.objectType() != MathObjectHandler::ObjectType)
                    continue;
                const QString tex = format.property(MathObjectHandler::PropTex).toString();
                const double size = format.property(MathObjectHandler::PropFontSize).toDouble();
                const bool display = format.property(MathObjectHandler::PropDisplay).toBool();
                const bool dark = format.property(MathObjectHandler::PropDark).toBool();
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
                if (format.property(MathObjectHandler::PropPng).toString() == entry->pngPath)
                    continue;
                updates.append({fragment.position(), fragment.length(), format});
            }
        }
        for (const auto &update : updates) {
            QTextCharFormat format = update.format;
            const QString tex = format.property(MathObjectHandler::PropTex).toString();
            const double size = format.property(MathObjectHandler::PropFontSize).toDouble();
            const bool display = format.property(MathObjectHandler::PropDisplay).toBool();
            const bool dark = format.property(MathObjectHandler::PropDark).toBool();
            auto entry = m_entries.constFind(entryKey(tex, size, display, dark));
            if (entry == m_entries.constEnd())
                continue;
            format.setProperty(MathObjectHandler::PropPng, entry->pngPath);
            format.setProperty(MathObjectHandler::PropWidth, entry->width);
            format.setProperty(MathObjectHandler::PropHeight, entry->height);
            format.setProperty(MathObjectHandler::PropBaseline, entry->baseline);
            format.setProperty(MathObjectHandler::PropAxis, entry->axis);
            // 换 ORC 本体（insertText 带 format）而非 setCharFormat：
            // setCharFormat 对对象替换字符片段不落盘（P3 泳道 G 实证——
            // 回灌后 drawObject 仍拿到空 pngPath）；ORC 等长替换不扰动布局
            QTextCursor cursor(doc);
            cursor.setPosition(update.position);
            cursor.setPosition(update.position + update.length, QTextCursor::KeepAnchor);
            cursor.insertText(QString(update.length, QChar::ObjectReplacementCharacter),
                              format);
        }
    }
}
