#include "Highlight.h"

#include <QHash>
#include <QSet>
#include <QStringList>

#include "boundary/qt_ownership.h"

namespace {

struct LangConfig {
    QString line;
    QString blockOpen;
    QString blockClose;
    QSet<QString> keywords;
};

LangConfig makeConfig(const QString &line, const QStringList &block, const QStringList &keywords) {
    LangConfig cfg;
    cfg.line = line;
    if (block.size() == 2) {
        cfg.blockOpen = block.at(0);
        cfg.blockClose = block.at(1);
    }
    for (const QString &keyword : keywords) cfg.keywords.insert(keyword);
    return cfg;
}

const QHash<QString, LangConfig> &langConfigs() {
    static const QHash<QString, LangConfig> configs = [] {
        QHash<QString, LangConfig> out;
        const LangConfig js = makeConfig(
            QStringLiteral("//"), {QStringLiteral("/*"), QStringLiteral("*/")},
            {QStringLiteral("const"),      QStringLiteral("let"),    QStringLiteral("var"),
             QStringLiteral("function"),   QStringLiteral("return"), QStringLiteral("if"),
             QStringLiteral("else"),       QStringLiteral("for"),    QStringLiteral("while"),
             QStringLiteral("class"),      QStringLiteral("new"),    QStringLiteral("import"),
             QStringLiteral("export"),     QStringLiteral("from"),   QStringLiteral("default"),
             QStringLiteral("async"),      QStringLiteral("await"),  QStringLiteral("try"),
             QStringLiteral("catch"),      QStringLiteral("throw"),  QStringLiteral("typeof"),
             QStringLiteral("instanceof"), QStringLiteral("this"),   QStringLiteral("null"),
             QStringLiteral("undefined"),  QStringLiteral("true"),   QStringLiteral("false"),
             QStringLiteral("of"),         QStringLiteral("in"),     QStringLiteral("switch"),
             QStringLiteral("case"),       QStringLiteral("break"),  QStringLiteral("continue"),
             QStringLiteral("extends"),    QStringLiteral("super"),  QStringLiteral("yield"),
             QStringLiteral("delete"),     QStringLiteral("void"),   QStringLiteral("static"),
             QStringLiteral("get"),        QStringLiteral("set")});
        out.insert(QStringLiteral("js"), js);
        const LangConfig python = makeConfig(
            QStringLiteral("#"), {},
            {QStringLiteral("def"),      QStringLiteral("return"), QStringLiteral("if"),
             QStringLiteral("elif"),     QStringLiteral("else"),   QStringLiteral("for"),
             QStringLiteral("while"),    QStringLiteral("class"),  QStringLiteral("import"),
             QStringLiteral("from"),     QStringLiteral("as"),     QStringLiteral("with"),
             QStringLiteral("try"),      QStringLiteral("except"), QStringLiteral("finally"),
             QStringLiteral("raise"),    QStringLiteral("lambda"), QStringLiteral("yield"),
             QStringLiteral("pass"),     QStringLiteral("break"),  QStringLiteral("continue"),
             QStringLiteral("and"),      QStringLiteral("or"),     QStringLiteral("not"),
             QStringLiteral("in"),       QStringLiteral("is"),     QStringLiteral("None"),
             QStringLiteral("True"),     QStringLiteral("False"),  QStringLiteral("self"),
             QStringLiteral("async"),    QStringLiteral("await"),  QStringLiteral("global"),
             QStringLiteral("nonlocal"), QStringLiteral("assert"), QStringLiteral("del"),
             QStringLiteral("print")});
        out.insert(QStringLiteral("python"), python);
        const LangConfig cpp = makeConfig(
            QStringLiteral("//"), {QStringLiteral("/*"), QStringLiteral("*/")},
            {QStringLiteral("auto"),     QStringLiteral("const"),     QStringLiteral("constexpr"),
             QStringLiteral("static"),   QStringLiteral("struct"),    QStringLiteral("class"),
             QStringLiteral("template"), QStringLiteral("typename"),  QStringLiteral("namespace"),
             QStringLiteral("using"),    QStringLiteral("return"),    QStringLiteral("if"),
             QStringLiteral("else"),     QStringLiteral("for"),       QStringLiteral("while"),
             QStringLiteral("switch"),   QStringLiteral("case"),      QStringLiteral("break"),
             QStringLiteral("continue"), QStringLiteral("new"),       QStringLiteral("delete"),
             QStringLiteral("nullptr"),  QStringLiteral("true"),      QStringLiteral("false"),
             QStringLiteral("public"),   QStringLiteral("private"),   QStringLiteral("protected"),
             QStringLiteral("virtual"),  QStringLiteral("override"),  QStringLiteral("final"),
             QStringLiteral("include"),  QStringLiteral("define"),    QStringLiteral("pragma"),
             QStringLiteral("int"),      QStringLiteral("float"),     QStringLiteral("double"),
             QStringLiteral("char"),     QStringLiteral("bool"),      QStringLiteral("void"),
             QStringLiteral("unsigned"), QStringLiteral("signed"),    QStringLiteral("long"),
             QStringLiteral("short"),    QStringLiteral("std"),       QStringLiteral("string"),
             QStringLiteral("vector"),   QStringLiteral("map"),       QStringLiteral("expected"),
             QStringLiteral("optional"), QStringLiteral("concept"),   QStringLiteral("requires"),
             QStringLiteral("co_await"), QStringLiteral("co_return"), QStringLiteral("noexcept"),
             QStringLiteral("explicit"), QStringLiteral("inline"),    QStringLiteral("enum"),
             QStringLiteral("union"),    QStringLiteral("typedef"),   QStringLiteral("sizeof"),
             QStringLiteral("throw"),    QStringLiteral("try"),       QStringLiteral("catch")});
        out.insert(QStringLiteral("cpp"), cpp);
        const LangConfig bash = makeConfig(
            QStringLiteral("#"), {},
            {QStringLiteral("if"),     QStringLiteral("then"),     QStringLiteral("else"),
             QStringLiteral("elif"),   QStringLiteral("fi"),       QStringLiteral("for"),
             QStringLiteral("while"),  QStringLiteral("do"),       QStringLiteral("done"),
             QStringLiteral("case"),   QStringLiteral("esac"),     QStringLiteral("function"),
             QStringLiteral("return"), QStringLiteral("exit"),     QStringLiteral("echo"),
             QStringLiteral("cd"),     QStringLiteral("ls"),       QStringLiteral("grep"),
             QStringLiteral("find"),   QStringLiteral("cat"),      QStringLiteral("sed"),
             QStringLiteral("awk"),    QStringLiteral("export"),   QStringLiteral("source"),
             QStringLiteral("local"),  QStringLiteral("readonly"), QStringLiteral("set"),
             QStringLiteral("unset"),  QStringLiteral("shift"),    QStringLiteral("in"),
             QStringLiteral("select"), QStringLiteral("until"),    QStringLiteral("time"),
             QStringLiteral("eval"),   QStringLiteral("exec"),     QStringLiteral("trap"),
             QStringLiteral("wait")});
        out.insert(QStringLiteral("bash"), bash);
        out.insert(
            QStringLiteral("json"),
            makeConfig(QString(), {},
                       {QStringLiteral("true"), QStringLiteral("false"), QStringLiteral("null")}));
        out.insert(QStringLiteral("ts"), js);
        out.insert(QStringLiteral("sh"), bash);
        out.insert(QStringLiteral("zsh"), bash);
        out.insert(QStringLiteral("c"), cpp);
        out.insert(QStringLiteral("h"), cpp);
        return out;
    }();
    return configs;
}

QString hashOf(const QString &s) {
    quint32 h = 0x811c9dc5u;
    for (QChar ch : s) {
        h ^= ch.unicode();
        h *= 0x01000193u;
    }
    return QString::number(h, 16);
}

QString esc(const QString &s) {
    QString out;
    out.reserve(s.size() * 2);
    for (QChar ch : s) {
        if (ch == QLatin1Char('&'))
            out += QStringLiteral("&amp;");
        else if (ch == QLatin1Char('<'))
            out += QStringLiteral("&lt;");
        else if (ch == QLatin1Char('>'))
            out += QStringLiteral("&gt;");
        else if (ch == QLatin1Char('\t'))
            out += QStringLiteral("    ");
        else if (ch == QLatin1Char(' '))
            out += QStringLiteral("&nbsp;");
        else if (ch == QLatin1Char('\n'))
            out += QStringLiteral("<br/>");
        else
            out += ch;
    }
    return out;
}

bool isWordChar(QChar c) {
    return (c >= QLatin1Char('a') && c <= QLatin1Char('z')) ||
           (c >= QLatin1Char('A') && c <= QLatin1Char('Z')) ||
           (c >= QLatin1Char('0') && c <= QLatin1Char('9')) || c == QLatin1Char('_') ||
           c == QLatin1Char('$');
}

bool isNumberTail(QChar c) {
    return (c >= QLatin1Char('0') && c <= QLatin1Char('9')) ||
           (c >= QLatin1Char('a') && c <= QLatin1Char('f')) ||
           (c >= QLatin1Char('A') && c <= QLatin1Char('F')) || c == QLatin1Char('x') ||
           c == QLatin1Char('X') || c == QLatin1Char('.') || c == QLatin1Char('_');
}

QString lex(const QString &code, const LangConfig &cfg, const QVariantMap &palette) {
    const QSet<QString> &kw = cfg.keywords;
    const qsizetype n = code.size();
    QString out;
    qsizetype i = 0;
    const auto push = [&out, &palette](const QString &cls, const QString &text) {
        const QString color =
            palette.contains(cls) ? palette.value(cls).toString() : QStringLiteral("undefined");
        out += QStringLiteral("<span style=\"color:") + color + QStringLiteral("\">") + esc(text) +
               QStringLiteral("</span>");
    };
    while (i < n) {
        const QChar ch = code.at(i);
        if (!cfg.line.isEmpty() && code.mid(i, cfg.line.size()) == cfg.line) {
            qsizetype end = code.indexOf(QLatin1Char('\n'), i);
            if (end < 0) end = n;
            push(QStringLiteral("comment"), code.mid(i, end - i));
            i = end;
            continue;
        }
        if (!cfg.blockOpen.isEmpty() && code.mid(i, cfg.blockOpen.size()) == cfg.blockOpen) {
            qsizetype end = code.indexOf(cfg.blockClose, i + cfg.blockOpen.size());
            end = end < 0 ? n : end + cfg.blockClose.size();
            push(QStringLiteral("comment"), code.mid(i, end - i));
            i = end;
            continue;
        }
        if (ch == QLatin1Char('"') || ch == QLatin1Char('\'') || ch == QLatin1Char('`')) {
            qsizetype j = i + 1;
            while (j < n && code.at(j) != ch) {
                if (code.at(j) == QLatin1Char('\\')) ++j;
                ++j;
            }
            j = qMin(j + 1, n);
            push(QStringLiteral("string"), code.mid(i, j - i));
            i = j;
            continue;
        }
        if (ch >= QLatin1Char('0') && ch <= QLatin1Char('9') &&
            (i == 0 || !isWordChar(code.at(i - 1)))) {
            qsizetype j = i + 1;
            while (j < n && isNumberTail(code.at(j))) ++j;
            push(QStringLiteral("number"), code.mid(i, j - i));
            i = j;
            continue;
        }
        if ((ch >= QLatin1Char('a') && ch <= QLatin1Char('z')) ||
            (ch >= QLatin1Char('A') && ch <= QLatin1Char('Z')) || ch == QLatin1Char('_') ||
            ch == QLatin1Char('$')) {
            qsizetype j = i + 1;
            while (j < n && isWordChar(code.at(j))) ++j;
            const QString word = code.mid(i, j - i);
            qsizetype k = j;
            while (k < n && (code.at(k) == QLatin1Char(' ') || code.at(k) == QLatin1Char('\t')))
                ++k;
            if (kw.contains(word))
                push(QStringLiteral("keyword"), word);
            else if (k < n && code.at(k) == QLatin1Char('('))
                push(QStringLiteral("func"), word);
            else
                out += esc(word);
            i = j;
            continue;
        }
        out += esc(QString(ch));
        ++i;
    }
    return out;
}

QString paletteKey(const QVariantMap &palette) {
    QStringList parts;
    parts.reserve(palette.size());
    for (auto it = palette.cbegin(); it != palette.cend(); ++it)
        parts.append(it.key() + QLatin1Char('=') + it.value().toString());
    parts.sort();
    return parts.join(QLatin1Char(';'));
}

}  // namespace

QObject *Highlight::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<Highlight>();
}

Highlight::Highlight(QObject *parent) : QObject(parent) {}

QString Highlight::highlight(const QString &code, const QString &lang, const QVariantMap &palette,
                             const QString &themeKey) {
    const QString key = hashOf(code) + QLatin1Char('|') + lang + QLatin1Char('|') + themeKey +
                        QLatin1Char('|') + paletteKey(palette);
    const auto it = m_cache.constFind(key);
    if (it != m_cache.constEnd()) return it.value();
    const QHash<QString, LangConfig> &configs = langConfigs();
    const auto cfg = configs.constFind(lang);
    const QString html = cfg != configs.constEnd() ? lex(code, cfg.value(), palette) : esc(code);
    if (m_cache.size() >= 256) m_cache.clear();
    m_cache.insert(key, html);
    return html;
}
