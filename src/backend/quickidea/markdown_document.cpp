#include "markdown_document.h"

#include <QDir>
#include <QFileInfo>
#include <QRegularExpression>
#include <QStringList>
#include <QUrl>
#include <QVariantMap>
#include <algorithm>

namespace quickidea {

namespace {

[[nodiscard]] bool isTableSeparator(const QString &line) {
    const QString trimmed = line.trimmed();
    if (!trimmed.contains(QLatin1Char('-'))) {
        return false;
    }
    return std::ranges::all_of(trimmed, [](QChar ch) {
        return ch == QLatin1Char('-') || ch == QLatin1Char(':') || ch == QLatin1Char('|') ||
               ch == QLatin1Char(' ');
    });
}

[[nodiscard]] QStringList splitTableRow(const QString &line) {
    QString trimmed = line.trimmed();
    if (trimmed.startsWith(QLatin1Char('|'))) {
        trimmed.remove(0, 1);
    }
    if (trimmed.endsWith(QLatin1Char('|'))) {
        trimmed.chop(1);
    }
    QStringList cells;
    for (const QString &cell : trimmed.split(QLatin1Char('|'))) {
        cells.append(cell.trimmed());
    }
    return cells;
}

}  // namespace

MarkdownDocument::MarkdownDocument(QObject *parent) : QObject(parent) {}

void MarkdownDocument::clear() {
    if (m_source.isEmpty() && m_blocks.isEmpty() && m_baseDir.isEmpty()) {
        return;
    }
    m_source.clear();
    m_baseDir.clear();
    m_blocks.clear();
    emit changed();
}

void MarkdownDocument::setProjectRoot(const QString &root) { m_projectRoot = root; }

void MarkdownDocument::setAllowRemoteImages(bool allow) {
    if (m_allowRemoteImages == allow) {
        return;
    }
    m_allowRemoteImages = allow;
    if (m_source.isEmpty()) {
        emit changed();
        return;
    }
    const QString source = m_source;
    const QString base = m_baseDir;
    m_source.clear();
    setSource(source, base);
}

void MarkdownDocument::setSource(const QString &text, const QString &baseDir) {
    if (text == m_source && baseDir == m_baseDir) {
        return;
    }
    m_source = text;
    m_baseDir = baseDir;
    m_blocks.clear();

    const QStringList lines = text.split(QLatin1Char('\n'));
    const QRegularExpression headingRe(QStringLiteral("^(#{1,6})\\s+(.*)$"));
    const QRegularExpression listRe(QStringLiteral("^\\s*([-*+]|\\d+[.)])\\s+(.*)$"));
    const QRegularExpression imageRe(QStringLiteral("^!\\[([^\\]]*)\\]\\(([^)]+)\\)\\s*$"));
    const QRegularExpression hrRe(QStringLiteral("^\\s*(\\*\\*\\*|---|___)\\s*$"));
    const QRegularExpression quoteRe(QStringLiteral("^>\\s?(.*)$"));

    int i = 0;
    const int lineCount = static_cast<int>(lines.size());
    while (i < lineCount) {
        const QString &line = lines.at(i);
        const QString trimmed = line.trimmed();
        if (trimmed.isEmpty()) {
            ++i;
            continue;
        }
        // 围栏代码块
        if (trimmed.startsWith(QStringLiteral("```"))) {
            const QString language = trimmed.mid(3).trimmed();
            ++i;
            QStringList codeLines;
            while (i < lineCount && !lines.at(i).trimmed().startsWith(QStringLiteral("```"))) {
                codeLines.append(lines.at(i));
                ++i;
            }
            if (i < lineCount) {
                ++i;
            }
            QVariantMap block;
            block.insert(QStringLiteral("kind"), QStringLiteral("code"));
            block.insert(QStringLiteral("language"), language);
            block.insert(QStringLiteral("text"), codeLines.join(QLatin1Char('\n')));
            m_blocks.append(block);
            continue;
        }
        const QRegularExpressionMatch heading = headingRe.match(line);
        if (heading.hasMatch()) {
            QVariantMap block;
            block.insert(QStringLiteral("kind"), QStringLiteral("heading"));
            block.insert(QStringLiteral("level"), heading.captured(1).size());
            block.insert(QStringLiteral("text"), heading.captured(2).trimmed());
            m_blocks.append(block);
            ++i;
            continue;
        }
        if (hrRe.match(line).hasMatch()) {
            QVariantMap block;
            block.insert(QStringLiteral("kind"), QStringLiteral("hr"));
            m_blocks.append(block);
            ++i;
            continue;
        }
        const QRegularExpressionMatch image = imageRe.match(trimmed);
        if (image.hasMatch()) {
            QVariantMap block;
            const QString resolved = resolveUrl(image.captured(2));
            const QString scheme = QUrl(resolved).scheme().toLower();
            const bool remote = scheme == QLatin1String("http") || scheme == QLatin1String("https");
            const bool blocked = remote && !m_allowRemoteImages;
            block.insert(QStringLiteral("kind"), QStringLiteral("image"));
            block.insert(QStringLiteral("alt"), image.captured(1));
            block.insert(QStringLiteral("url"), resolved);
            block.insert(QStringLiteral("remote"), remote);
            block.insert(QStringLiteral("remoteBlocked"), blocked);
            block.insert(QStringLiteral("imageSource"),
                         resolved.isEmpty() || blocked
                             ? QString()
                             : (remote ? resolved : QUrl::fromLocalFile(resolved).toString()));
            block.insert(QStringLiteral("text"), image.captured(1));
            m_blocks.append(block);
            ++i;
            continue;
        }
        // 表格：当前行含 | 且下一行是分隔行
        if (line.contains(QLatin1Char('|')) && i + 1 < lineCount &&
            isTableSeparator(lines.at(i + 1))) {
            QVariantList rows;
            const QStringList header = splitTableRow(line);
            rows.append(QVariant(header));
            i += 2;
            while (i < lineCount && lines.at(i).contains(QLatin1Char('|')) &&
                   !lines.at(i).trimmed().isEmpty()) {
                rows.append(QVariant(splitTableRow(lines.at(i))));
                ++i;
            }
            QVariantMap block;
            block.insert(QStringLiteral("kind"), QStringLiteral("table"));
            block.insert(QStringLiteral("columns"), static_cast<int>(header.size()));
            block.insert(QStringLiteral("rows"), rows);
            m_blocks.append(block);
            continue;
        }
        const QRegularExpressionMatch list = listRe.match(line);
        if (list.hasMatch()) {
            const QString marker = list.captured(1);
            const bool ordered = marker.at(0).isDigit();
            QVariantMap block;
            block.insert(QStringLiteral("kind"), QStringLiteral("list"));
            block.insert(QStringLiteral("marker"),
                         ordered ? marker + QStringLiteral(" ") : QStringLiteral("• "));
            block.insert(QStringLiteral("text"), list.captured(2).trimmed());
            m_blocks.append(block);
            ++i;
            continue;
        }
        const QRegularExpressionMatch quote = quoteRe.match(line);
        if (quote.hasMatch()) {
            QStringList quoteLines;
            while (i < lineCount) {
                const QRegularExpressionMatch part = quoteRe.match(lines.at(i));
                if (!part.hasMatch()) {
                    break;
                }
                quoteLines.append(part.captured(1));
                ++i;
            }
            QVariantMap block;
            block.insert(QStringLiteral("kind"), QStringLiteral("quote"));
            block.insert(QStringLiteral("text"), quoteLines.join(QLatin1Char(' ')));
            m_blocks.append(block);
            continue;
        }
        // 段落：连续非空且不匹配其他块起始的行。
        QStringList paragraph;
        while (i < lineCount) {
            const QString &current = lines.at(i);
            const QString currentTrimmed = current.trimmed();
            if (currentTrimmed.isEmpty() || currentTrimmed.startsWith(QStringLiteral("```")) ||
                headingRe.match(current).hasMatch() || hrRe.match(current).hasMatch() ||
                imageRe.match(currentTrimmed).hasMatch() || listRe.match(current).hasMatch() ||
                quoteRe.match(current).hasMatch()) {
                break;
            }
            if (current.contains(QLatin1Char('|')) && i + 1 < lineCount &&
                isTableSeparator(lines.at(i + 1))) {
                break;
            }
            paragraph.append(currentTrimmed);
            ++i;
        }
        QVariantMap block;
        block.insert(QStringLiteral("kind"), QStringLiteral("paragraph"));
        block.insert(QStringLiteral("text"), paragraph.join(QLatin1Char(' ')));
        m_blocks.append(block);
    }
    emit changed();
}

QString MarkdownDocument::resolveUrl(const QString &url) const {
    QString trimmed = url.trimmed();
    if (trimmed.isEmpty()) {
        return {};
    }
    const QUrl parsed(trimmed);
    const QString scheme = parsed.scheme().toLower();
    if (scheme == QLatin1String("http") || scheme == QLatin1String("https") ||
        scheme == QLatin1String("mailto")) {
        return trimmed;
    }
    const auto canonicalPath = [](const QString &path) {
        const QFileInfo info(path);
        const QString canonical = info.canonicalFilePath();
        return canonical.isEmpty() ? QDir::cleanPath(info.absoluteFilePath()) : canonical;
    };
    const auto withinProject = [this, &canonicalPath](const QString &path) {
        if (m_projectRoot.isEmpty()) {
            return true;
        }
        const QString root = canonicalPath(m_projectRoot);
        const QString target = canonicalPath(path);
        return target == root || target.startsWith(root + QLatin1Char('/'));
    };
    const auto isWindowsDrivePath = [](const QString &path) {
        return path.size() >= 3 && path.at(0).isLetter() && path.at(1) == QLatin1Char(':') &&
               (path.at(2) == QLatin1Char('/') || path.at(2) == QLatin1Char('\\'));
    };
    const auto decodeDestination = [](const QString &raw) {
        QString local = raw;
        const qsizetype fragment = local.indexOf(QLatin1Char('#'));
        if (fragment >= 0) {
            local.truncate(fragment);
        }
        const qsizetype query = local.indexOf(QLatin1Char('?'));
        if (query >= 0) {
            local.truncate(query);
        }
        return QUrl::fromPercentEncoding(local.toUtf8());
    };
    if (scheme == QLatin1String("file")) {
        const QString local = parsed.toLocalFile();
        return withinProject(local) ? canonicalPath(local) : QString();
    }
    const bool windowsDrive = isWindowsDrivePath(trimmed);
    if (!scheme.isEmpty() && !windowsDrive) {
        return {};
    }
    QString decoded = decodeDestination(trimmed);
    if (decoded.isEmpty()) {
        return {};
    }
    if (windowsDrive || QDir::isAbsolutePath(trimmed) || trimmed.startsWith(QLatin1Char('/')) ||
        trimmed.startsWith(QLatin1Char('\\'))) {
        if (windowsDrive && m_projectRoot.isEmpty()) {
            return QDir::cleanPath(decoded);
        }
        return withinProject(decoded) ? canonicalPath(decoded) : QString();
    }
    if (m_baseDir.isEmpty()) {
        return decoded;
    }
    QString relative = decoded;
    if (relative.startsWith(QStringLiteral("./"))) {
        relative.remove(0, 2);
    }
    const QString resolved = QDir(m_baseDir).absoluteFilePath(relative);
    return withinProject(resolved) ? QDir::cleanPath(resolved) : QString();
}

void MarkdownDocument::openLink(const QString &url) { emit openLinkRequested(resolveUrl(url)); }

}  // namespace quickidea
