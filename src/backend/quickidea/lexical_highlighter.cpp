#include "lexical_highlighter.h"

#include <QColor>
#include <QFileInfo>
#include <QSet>
#include <QString>
#include <algorithm>

namespace quickidea {

namespace {

[[nodiscard]] QColor colorFor(const QString &kind, bool dark) {
    if (kind == QLatin1String("keyword") || kind == QLatin1String("label") ||
        kind == QLatin1String("operator")) {
        return dark ? QColor(207, 142, 109) : QColor(0, 51, 179);
    }
    if (kind == QLatin1String("string") || kind == QLatin1String("stringSpecial") ||
        kind == QLatin1String("escape") || kind == QLatin1String("regexp")) {
        return dark ? QColor(106, 171, 115) : QColor(6, 125, 23);
    }
    if (kind == QLatin1String("number") || kind == QLatin1String("constant") ||
        kind == QLatin1String("atom")) {
        return dark ? QColor(104, 151, 187) : QColor(23, 80, 235);
    }
    if (kind == QLatin1String("comment") || kind == QLatin1String("docComment")) {
        return dark ? QColor(122, 126, 133) : QColor(140, 140, 140);
    }
    if (kind == QLatin1String("function") || kind == QLatin1String("functionCall") ||
        kind == QLatin1String("builtin")) {
        return dark ? QColor(86, 200, 216) : QColor(0, 98, 122);
    }
    if (kind == QLatin1String("type") || kind == QLatin1String("namespace") ||
        kind == QLatin1String("attribute")) {
        return dark ? QColor(192, 132, 252) : QColor(122, 62, 157);
    }
    if (kind == QLatin1String("tag") || kind == QLatin1String("macro") ||
        kind == QLatin1String("property") || kind == QLatin1String("variable") ||
        kind == QLatin1String("selfVariable")) {
        return dark ? QColor(152, 118, 170) : QColor(135, 16, 148);
    }
    return dark ? QColor(200, 200, 200) : QColor(31, 31, 31);
}

[[nodiscard]] QSet<QString> keywordsFor(const QString &lang) {
    if (lang == QLatin1String("go")) {
        return {
            QStringLiteral("package"),  QStringLiteral("import"),    QStringLiteral("func"),
            QStringLiteral("var"),      QStringLiteral("const"),     QStringLiteral("type"),
            QStringLiteral("struct"),   QStringLiteral("interface"), QStringLiteral("map"),
            QStringLiteral("chan"),     QStringLiteral("go"),        QStringLiteral("defer"),
            QStringLiteral("select"),   QStringLiteral("case"),      QStringLiteral("default"),
            QStringLiteral("if"),       QStringLiteral("else"),      QStringLiteral("for"),
            QStringLiteral("range"),    QStringLiteral("return"),    QStringLiteral("break"),
            QStringLiteral("continue"), QStringLiteral("switch"),    QStringLiteral("fallthrough"),
            QStringLiteral("goto")};
    }
    if (lang == QLatin1String("rust")) {
        return {QStringLiteral("fn"),     QStringLiteral("let"),      QStringLiteral("mut"),
                QStringLiteral("const"),  QStringLiteral("static"),   QStringLiteral("struct"),
                QStringLiteral("enum"),   QStringLiteral("impl"),     QStringLiteral("trait"),
                QStringLiteral("use"),    QStringLiteral("mod"),      QStringLiteral("pub"),
                QStringLiteral("crate"),  QStringLiteral("self"),     QStringLiteral("Self"),
                QStringLiteral("super"),  QStringLiteral("match"),    QStringLiteral("if"),
                QStringLiteral("else"),   QStringLiteral("loop"),     QStringLiteral("while"),
                QStringLiteral("for"),    QStringLiteral("in"),       QStringLiteral("return"),
                QStringLiteral("break"),  QStringLiteral("continue"), QStringLiteral("async"),
                QStringLiteral("await"),  QStringLiteral("move"),     QStringLiteral("ref"),
                QStringLiteral("dyn"),    QStringLiteral("where"),    QStringLiteral("unsafe"),
                QStringLiteral("extern"), QStringLiteral("type"),     QStringLiteral("as")};
    }
    if (lang == QLatin1String("python")) {
        return {QStringLiteral("def"),      QStringLiteral("class"),    QStringLiteral("return"),
                QStringLiteral("if"),       QStringLiteral("elif"),     QStringLiteral("else"),
                QStringLiteral("for"),      QStringLiteral("while"),    QStringLiteral("in"),
                QStringLiteral("not"),      QStringLiteral("and"),      QStringLiteral("or"),
                QStringLiteral("is"),       QStringLiteral("import"),   QStringLiteral("from"),
                QStringLiteral("as"),       QStringLiteral("try"),      QStringLiteral("except"),
                QStringLiteral("finally"),  QStringLiteral("raise"),    QStringLiteral("with"),
                QStringLiteral("yield"),    QStringLiteral("lambda"),   QStringLiteral("pass"),
                QStringLiteral("break"),    QStringLiteral("continue"), QStringLiteral("global"),
                QStringLiteral("nonlocal"), QStringLiteral("assert"),   QStringLiteral("del"),
                QStringLiteral("async"),    QStringLiteral("await")};
    }
    if (lang == QLatin1String("ts") || lang == QLatin1String("js") ||
        lang == QLatin1String("qml")) {
        QSet<QString> words = {
            QStringLiteral("var"),        QStringLiteral("let"),       QStringLiteral("const"),
            QStringLiteral("function"),   QStringLiteral("return"),    QStringLiteral("if"),
            QStringLiteral("else"),       QStringLiteral("for"),       QStringLiteral("while"),
            QStringLiteral("do"),         QStringLiteral("switch"),    QStringLiteral("case"),
            QStringLiteral("default"),    QStringLiteral("break"),     QStringLiteral("continue"),
            QStringLiteral("new"),        QStringLiteral("class"),     QStringLiteral("extends"),
            QStringLiteral("implements"), QStringLiteral("interface"), QStringLiteral("type"),
            QStringLiteral("enum"),       QStringLiteral("import"),    QStringLiteral("export"),
            QStringLiteral("from"),       QStringLiteral("as"),        QStringLiteral("async"),
            QStringLiteral("await"),      QStringLiteral("try"),       QStringLiteral("catch"),
            QStringLiteral("finally"),    QStringLiteral("throw"),     QStringLiteral("typeof"),
            QStringLiteral("instanceof"), QStringLiteral("in"),        QStringLiteral("of"),
            QStringLiteral("this"),       QStringLiteral("super"),     QStringLiteral("void"),
            QStringLiteral("yield"),      QStringLiteral("static"),    QStringLiteral("public"),
            QStringLiteral("private"),    QStringLiteral("protected"), QStringLiteral("readonly"),
            QStringLiteral("declare"),    QStringLiteral("namespace"), QStringLiteral("module"),
            QStringLiteral("require")};
        if (lang == QLatin1String("qml")) {
            for (const QString &word :
                 {QStringLiteral("property"), QStringLiteral("readonly"), QStringLiteral("signal"),
                  QStringLiteral("component"), QStringLiteral("on"), QStringLiteral("required"),
                  QStringLiteral("alias"), QStringLiteral("pragma"), QStringLiteral("parent"),
                  QStringLiteral("int"), QStringLiteral("string"), QStringLiteral("bool"),
                  QStringLiteral("real"), QStringLiteral("double"), QStringLiteral("list"),
                  QStringLiteral("color"), QStringLiteral("url"), QStringLiteral("date")}) {
                words.insert(word);
            }
        }
        return words;
    }
    if (lang == QLatin1String("css") || lang == QLatin1String("scss")) {
        return {QStringLiteral("important"), QStringLiteral("media"),    QStringLiteral("import"),
                QStringLiteral("keyframes"), QStringLiteral("supports"), QStringLiteral("charset"),
                QStringLiteral("font-face"), QStringLiteral("root"),     QStringLiteral("and"),
                QStringLiteral("or"),        QStringLiteral("not"),      QStringLiteral("only")};
    }
    // cpp / default
    return {QStringLiteral("int"),       QStringLiteral("void"),     QStringLiteral("char"),
            QStringLiteral("bool"),      QStringLiteral("auto"),     QStringLiteral("const"),
            QStringLiteral("constexpr"), QStringLiteral("static"),   QStringLiteral("extern"),
            QStringLiteral("return"),    QStringLiteral("if"),       QStringLiteral("else"),
            QStringLiteral("for"),       QStringLiteral("while"),    QStringLiteral("switch"),
            QStringLiteral("case"),      QStringLiteral("default"),  QStringLiteral("break"),
            QStringLiteral("continue"),  QStringLiteral("class"),    QStringLiteral("struct"),
            QStringLiteral("namespace"), QStringLiteral("using"),    QStringLiteral("template"),
            QStringLiteral("typename"),  QStringLiteral("public"),   QStringLiteral("private"),
            QStringLiteral("protected"), QStringLiteral("virtual"),  QStringLiteral("override"),
            QStringLiteral("final"),     QStringLiteral("new"),      QStringLiteral("delete"),
            QStringLiteral("this"),      QStringLiteral("operator"), QStringLiteral("inline"),
            QStringLiteral("noexcept"),  QStringLiteral("try"),      QStringLiteral("catch"),
            QStringLiteral("throw"),     QStringLiteral("enum"),     QStringLiteral("union"),
            QStringLiteral("unsigned"),  QStringLiteral("double"),   QStringLiteral("float"),
            QStringLiteral("long"),      QStringLiteral("short"),    QStringLiteral("signed")};
}

[[nodiscard]] QSet<QString> constantsFor(const QString &lang) {
    if (lang == QLatin1String("python")) {
        return {QStringLiteral("True"), QStringLiteral("False"), QStringLiteral("None")};
    }
    if (lang == QLatin1String("go")) {
        return {QStringLiteral("true"), QStringLiteral("false"), QStringLiteral("nil"),
                QStringLiteral("iota")};
    }
    if (lang == QLatin1String("rust")) {
        return {QStringLiteral("true"), QStringLiteral("false")};
    }
    return {QStringLiteral("true"),    QStringLiteral("false"),     QStringLiteral("null"),
            QStringLiteral("nullptr"), QStringLiteral("undefined"), QStringLiteral("NaN"),
            QStringLiteral("Infinity")};
}

[[nodiscard]] bool isIdentStart(QChar ch) {
    return ch.isLetter() || ch == QLatin1Char('_') || ch == QLatin1Char('$');
}

[[nodiscard]] bool isIdentPart(QChar ch) {
    return ch.isLetterOrNumber() || ch == QLatin1Char('_') || ch == QLatin1Char('$');
}

[[nodiscard]] std::vector<quickmirror::view::MarkDecoration> scanHtml(const QString &text,
                                                                      bool dark) {
    std::vector<quickmirror::view::MarkDecoration> marks;
    const int size = static_cast<int>(text.size());
    const auto add = [&marks](int from, int to, const QString &kind, bool isDark) {
        if (to > from) {
            marks.push_back(quickmirror::view::MarkDecoration{
                from, to, colorFor(kind, isDark), quickmirror::view::MarkStyle::Foreground});
        }
    };
    int i = 0;
    while (i < size) {
        if (text.mid(i, 4) == QLatin1String("<!--")) {
            int end = static_cast<int>(text.indexOf(QStringLiteral("-->"), i + 4));
            end = end < 0 ? size : end + 3;
            add(i, end, QStringLiteral("comment"), dark);
            i = end;
            continue;
        }
        if (text.at(i) == QLatin1Char('<')) {
            const bool closing = i + 1 < size && text.at(i + 1) == QLatin1Char('/');
            int j = i + (closing ? 2 : 1);
            while (j < size && (text.at(j).isLetterOrNumber() || text.at(j) == QLatin1Char('-') ||
                                text.at(j) == QLatin1Char(':'))) {
                ++j;
            }
            if (j > i + (closing ? 2 : 1)) {
                add(i, j, QStringLiteral("tag"), dark);
            }
            int k = j;
            while (k < size) {
                while (k < size && text.at(k).isSpace()) {
                    ++k;
                }
                if (k >= size || text.at(k) == QLatin1Char('>')) {
                    if (k < size) {
                        ++k;
                    }
                    break;
                }
                if (text.at(k) == QLatin1Char('/') && k + 1 < size &&
                    text.at(k + 1) == QLatin1Char('>')) {
                    k += 2;
                    break;
                }
                if (isIdentStart(text.at(k))) {
                    const int start = k;
                    while (k < size &&
                           (isIdentPart(text.at(k)) || text.at(k) == QLatin1Char('-'))) {
                        ++k;
                    }
                    add(start, k, QStringLiteral("property"), dark);
                    continue;
                }
                if (text.at(k) == QLatin1Char('=')) {
                    add(k, k + 1, QStringLiteral("operator"), dark);
                    ++k;
                    continue;
                }
                if (text.at(k) == QLatin1Char('"') || text.at(k) == QLatin1Char('\'')) {
                    const QChar quote = text.at(k);
                    const int start = k;
                    ++k;
                    while (k < size && text.at(k) != quote) {
                        if (text.at(k) == QLatin1Char('\\') && k + 1 < size) {
                            k += 2;
                            continue;
                        }
                        ++k;
                    }
                    if (k < size) {
                        ++k;
                    }
                    add(start, k, QStringLiteral("string"), dark);
                    continue;
                }
                ++k;
            }
            i = k;
            continue;
        }
        if (text.at(i) == QLatin1Char('&')) {
            const int end = static_cast<int>(text.indexOf(QLatin1Char(';'), i + 1));
            if (end > i && end - i <= 12) {
                add(i, end + 1, QStringLiteral("constant"), dark);
                i = end + 1;
                continue;
            }
        }
        ++i;
    }
    return marks;
}

}  // namespace

QString languageForPath(const QString &path) {
    const QString suffix = QFileInfo(path).suffix().toLower();
    if (suffix == QLatin1String("cpp") || suffix == QLatin1String("cc") ||
        suffix == QLatin1String("cxx") || suffix == QLatin1String("h") ||
        suffix == QLatin1String("hpp") || suffix == QLatin1String("hh") ||
        suffix == QLatin1String("hxx")) {
        return QStringLiteral("cpp");
    }
    if (suffix == QLatin1String("go")) {
        return QStringLiteral("go");
    }
    if (suffix == QLatin1String("rs")) {
        return QStringLiteral("rust");
    }
    if (suffix == QLatin1String("ts") || suffix == QLatin1String("tsx") ||
        suffix == QLatin1String("mts") || suffix == QLatin1String("cts")) {
        return QStringLiteral("ts");
    }
    if (suffix == QLatin1String("js") || suffix == QLatin1String("jsx") ||
        suffix == QLatin1String("mjs") || suffix == QLatin1String("cjs")) {
        return QStringLiteral("js");
    }
    if (suffix == QLatin1String("css") || suffix == QLatin1String("scss") ||
        suffix == QLatin1String("less")) {
        return QStringLiteral("css");
    }
    if (suffix == QLatin1String("html") || suffix == QLatin1String("htm") ||
        suffix == QLatin1String("vue")) {
        return QStringLiteral("html");
    }
    if (suffix == QLatin1String("py")) {
        return QStringLiteral("python");
    }
    if (suffix == QLatin1String("qml") || suffix == QLatin1String("qmlproject")) {
        return QStringLiteral("qml");
    }
    return {};
}

std::vector<quickmirror::view::MarkDecoration> buildLexicalHighlightMarks(const QString &text,
                                                                          const QString &language,
                                                                          bool dark) {
    std::vector<quickmirror::view::MarkDecoration> marks;
    if (language.isEmpty() || language == QLatin1String("plaintext") ||
        language == QLatin1String("markdown")) {
        return marks;
    }
    if (language == QLatin1String("html")) {
        return scanHtml(text, dark);
    }
    const QSet<QString> keywords = keywordsFor(language);
    const QSet<QString> constants = constantsFor(language);
    const auto add = [&marks](int from, int to, const QString &kind, bool isDark) {
        if (to > from) {
            marks.push_back(quickmirror::view::MarkDecoration{
                from, to, colorFor(kind, isDark), quickmirror::view::MarkStyle::Foreground});
        }
    };
    const bool python = language == QLatin1String("python");
    const bool css = language == QLatin1String("css");
    const int size = static_cast<int>(text.size());
    int i = 0;
    while (i < size) {
        const QChar ch = text.at(i);
        if (ch.isSpace()) {
            ++i;
            continue;
        }
        if (ch == QLatin1Char('#') && python) {
            int end = i + 1;
            while (end < size && text.at(end) != QLatin1Char('\n')) {
                ++end;
            }
            add(i, end, QStringLiteral("comment"), dark);
            i = end;
            continue;
        }
        if (python &&
            (text.mid(i, 3) == QLatin1String("\"\"\"") || text.mid(i, 3) == QLatin1String("'''"))) {
            const QString delimiter = text.mid(i, 3);
            const int endPos = static_cast<int>(text.indexOf(delimiter, i + 3));
            const int end = endPos < 0 ? size : endPos + 3;
            add(i, end, QStringLiteral("string"), dark);
            i = end;
            continue;
        }
        if (text.mid(i, 2) == QLatin1String("//") &&
            (language == QLatin1String("cpp") || language == QLatin1String("go") ||
             language == QLatin1String("rust") || language == QLatin1String("ts") ||
             language == QLatin1String("js") || language == QLatin1String("qml") ||
             language == QLatin1String("css") || language == QLatin1String("scss"))) {
            int end = i + 2;
            while (end < size && text.at(end) != QLatin1Char('\n')) {
                ++end;
            }
            add(i, end, QStringLiteral("comment"), dark);
            i = end;
            continue;
        }
        if (text.mid(i, 2) == QLatin1String("/*")) {
            int end = static_cast<int>(text.indexOf(QStringLiteral("*/"), i + 2));
            end = end < 0 ? size : end + 2;
            add(i, end, QStringLiteral("comment"), dark);
            i = end;
            continue;
        }
        if (language == QLatin1String("cpp") && ch == QLatin1Char('#') &&
            (i == 0 || text.at(i - 1) == QLatin1Char('\n'))) {
            int end = i + 1;
            while (end < size && text.at(end) != QLatin1Char('\n')) {
                ++end;
            }
            add(i, end, QStringLiteral("macro"), dark);
            i = end;
            continue;
        }
        if (ch == QLatin1Char('"') || ch == QLatin1Char('\'') ||
            ((ch == QLatin1Char('`')) &&
             (language == QLatin1String("go") || language == QLatin1String("ts") ||
              language == QLatin1String("js") || language == QLatin1String("qml")))) {
            const QChar quote = ch;
            const bool multiline = quote == QLatin1Char('`');
            int end = i + 1;
            while (end < size) {
                if (text.at(end) == QLatin1Char('\\') && end + 1 < size) {
                    end += 2;
                    continue;
                }
                if (text.at(end) == quote) {
                    ++end;
                    break;
                }
                if (!multiline && text.at(end) == QLatin1Char('\n')) {
                    break;
                }
                ++end;
            }
            add(i, end, QStringLiteral("string"), dark);
            i = end;
            continue;
        }
        if (css && ch == QLatin1Char('#') && i + 1 < size && text.at(i + 1).isLetterOrNumber()) {
            int end = i + 1;
            while (end < size && text.at(end).isLetterOrNumber()) {
                ++end;
            }
            add(i, end, QStringLiteral("number"), dark);
            i = end;
            continue;
        }
        if (ch.isDigit()) {
            int end = i + 1;
            while (end < size &&
                   (text.at(end).isLetterOrNumber() || text.at(end) == QLatin1Char('.') ||
                    text.at(end) == QLatin1Char('_'))) {
                ++end;
            }
            add(i, end, QStringLiteral("number"), dark);
            i = end;
            continue;
        }
        if (isIdentStart(ch)) {
            int end = i + 1;
            while (end < size && isIdentPart(text.at(end))) {
                ++end;
            }
            const QString word = text.mid(i, end - i);
            if (keywords.contains(word)) {
                add(i, end, QStringLiteral("keyword"), dark);
            } else if (constants.contains(word)) {
                add(i, end, QStringLiteral("constant"), dark);
            } else if (css) {
                int look = end;
                while (look < size && text.at(look).isSpace()) {
                    ++look;
                }
                if (look < size && text.at(look) == QLatin1Char(':') &&
                    (look + 1 >= size || text.at(look + 1) != QLatin1Char(':'))) {
                    add(i, end, QStringLiteral("property"), dark);
                }
            } else if (language != QLatin1String("python") && language != QLatin1String("go")) {
                int look = end;
                while (look < size && text.at(look).isSpace()) {
                    ++look;
                }
                if (look < size && text.at(look) == QLatin1Char('(')) {
                    add(i, end, QStringLiteral("functionCall"), dark);
                } else if (!word.isEmpty() && word.at(0).isUpper()) {
                    add(i, end, QStringLiteral("type"), dark);
                }
            } else {
                int look = end;
                while (look < size && text.at(look).isSpace()) {
                    ++look;
                }
                if (look < size && text.at(look) == QLatin1Char('(')) {
                    add(i, end, QStringLiteral("functionCall"), dark);
                }
            }
            i = end;
            continue;
        }
        if (ch == QLatin1Char('@') && python) {
            int end = i + 1;
            while (end < size && isIdentPart(text.at(end))) {
                ++end;
            }
            add(i, end, QStringLiteral("macro"), dark);
            i = end;
            continue;
        }
        ++i;
    }
    return marks;
}

std::vector<std::pair<int, int>> findTextOccurrencesInCommentsAndStrings(const QString &text,
                                                                         const QString &language,
                                                                         const QString &name) {
    std::vector<std::pair<int, int>> result;
    if (text.isEmpty() || name.isEmpty()) {
        return result;
    }
    const auto wordChar = [](QChar c) {
        return c.isLetterOrNumber() || c == QLatin1Char('_') || c == QLatin1Char('$');
    };
    const auto addInRange = [&](int rangeFrom, int rangeTo) {
        const int start = std::max(0, rangeFrom);
        const int end = std::min(rangeTo, static_cast<int>(text.size()));
        if (start >= end) {
            return;
        }
        const QStringView slice = QStringView(text).mid(start, end - start);
        const QStringView needle(name);
        qsizetype searchPos = 0;
        while (searchPos < slice.size()) {
            const qsizetype relative = slice.mid(searchPos).indexOf(needle);
            if (relative < 0) {
                break;
            }
            const int found = start + static_cast<int>(searchPos + relative);
            const int foundEnd = found + static_cast<int>(name.size());
            const bool beforeOk = found == 0 || !wordChar(text.at(found - 1));
            const bool afterOk =
                foundEnd >= static_cast<int>(text.size()) || !wordChar(text.at(foundEnd));
            if (beforeOk && afterOk) {
                result.emplace_back(found, foundEnd);
            }
            searchPos += relative + 1;
        }
    };
    if (language.isEmpty() || language == QLatin1String("plaintext") ||
        language == QLatin1String("markdown")) {
        addInRange(0, static_cast<int>(text.size()));
        return result;
    }
    const int size = static_cast<int>(text.size());
    const bool python = language == QLatin1String("python");
    int i = 0;
    while (i < size) {
        const QChar ch = text.at(i);
        if (python && ch == QLatin1Char('#')) {
            int end = i + 1;
            while (end < size && text.at(end) != QLatin1Char('\n')) {
                ++end;
            }
            addInRange(i, end);
            i = end;
            continue;
        }
        if (!python && ch == QLatin1Char('/') && i + 1 < size &&
            text.at(i + 1) == QLatin1Char('/')) {
            int end = i + 2;
            while (end < size && text.at(end) != QLatin1Char('\n')) {
                ++end;
            }
            addInRange(i, end);
            i = end;
            continue;
        }
        if (ch == QLatin1Char('/') && i + 1 < size && text.at(i + 1) == QLatin1Char('*')) {
            int end = static_cast<int>(text.indexOf(QStringLiteral("*/"), i + 2));
            end = end < 0 ? size : end + 2;
            addInRange(i, end);
            i = end;
            continue;
        }
        if (language == QLatin1String("html") && text.mid(i, 4) == QLatin1String("<!--")) {
            int end = static_cast<int>(text.indexOf(QStringLiteral("-->"), i + 4));
            end = end < 0 ? size : end + 3;
            addInRange(i, end);
            i = end;
            continue;
        }
        const bool triple =
            python && i + 2 < size &&
            ((text.at(i) == QLatin1Char('"') && text.at(i + 1) == QLatin1Char('"') &&
              text.at(i + 2) == QLatin1Char('"')) ||
             (text.at(i) == QLatin1Char('\'') && text.at(i + 1) == QLatin1Char('\'') &&
              text.at(i + 2) == QLatin1Char('\'')));
        if (triple) {
            const QString delimiter = text.mid(i, 3);
            const int endPos = static_cast<int>(text.indexOf(delimiter, i + 3));
            const int end = endPos < 0 ? size : endPos + 3;
            addInRange(i, end);
            i = end;
            continue;
        }
        if (ch == QLatin1Char('"') || ch == QLatin1Char('\'')) {
            const QChar quote = ch;
            int end = i + 1;
            while (end < size) {
                if (text.at(end) == QLatin1Char('\\') && end + 1 < size) {
                    end += 2;
                    continue;
                }
                if (text.at(end) == quote) {
                    ++end;
                    break;
                }
                if (language != QLatin1String("html") && text.at(end) == QLatin1Char('\n')) {
                    break;
                }
                ++end;
            }
            addInRange(i, end);
            i = end;
            continue;
        }
        ++i;
    }
    std::sort(result.begin(), result.end());
    result.erase(std::unique(result.begin(), result.end()), result.end());
    return result;
}

}  // namespace quickidea
