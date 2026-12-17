#include "SuggestSources.h"

#include <QHash>
#include <QPair>
#include <QRegularExpression>
#include <QStringList>
#include <QVariantMap>
#include <algorithm>
#include <optional>

#include "boundary/qt_ownership.h"

namespace {

struct FuzzyMatch {
    int score = 0;
    QList<QPair<int, int>> ranges;
};

QString escapeHtml(const QString &s) {
    QString out;
    out.reserve(s.size());
    for (QChar ch : s) {
        if (ch == QLatin1Char('&'))
            out += QStringLiteral("&amp;");
        else if (ch == QLatin1Char('<'))
            out += QStringLiteral("&lt;");
        else if (ch == QLatin1Char('>'))
            out += QStringLiteral("&gt;");
        else
            out += ch;
    }
    return out;
}

QString richLabel(const QString &label, const QList<QPair<int, int>> &ranges, const QString &hlOpen,
                  const QString &hlClose) {
    if (ranges.isEmpty()) return escapeHtml(label);
    QString out;
    qsizetype pos = 0;
    for (const auto &range : ranges) {
        const qsizetype s = range.first;
        const qsizetype e = range.second;
        out += escapeHtml(label.mid(pos, s - pos)) + hlOpen + escapeHtml(label.mid(s, e - s)) +
               hlClose;
        pos = e;
    }
    return out + escapeHtml(label.mid(pos));
}

QVariantList rangesToVariant(const QList<QPair<int, int>> &ranges) {
    QVariantList out;
    out.reserve(ranges.size());
    for (const auto &range : ranges) {
        out.append(QVariantList{range.first, range.second});
    }
    return out;
}

// 子序列模糊 + 前缀加权（对齐原 SuggestSources.js fuzzy 内核）。
std::optional<FuzzyMatch> fuzzy(const QString &text, const QString &query) {
    if (query.isEmpty()) return FuzzyMatch{};
    const QString t = text.toLower();
    const QString q = query.toLower();
    qsizetype ti = 0;
    qsizetype prev = -2;
    int score = 0;
    QList<qsizetype> idx;
    for (qsizetype qi = 0; qi < q.size(); ++qi) {
        const QChar qc = q.at(qi);
        qsizetype found = -1;
        if (ti < t.size() && qc == t.at(ti))
            found = ti;
        else
            found = t.indexOf(qc, ti);
        if (found < 0) return std::nullopt;
        idx.append(found);
        score += 8;
        if (found == prev + 1) score += 5;
        bool wordStart = found == 0;
        if (!wordStart) {
            const QChar before = t.at(found - 1);
            wordStart = !((before >= QLatin1Char('a') && before <= QLatin1Char('z')) ||
                          (before >= QLatin1Char('0') && before <= QLatin1Char('9')));
        }
        if (wordStart) score += 6;
        prev = found;
        ti = found + 1;
    }
    if (t.startsWith(q)) score += 42;
    score -= static_cast<int>(text.size() / 8);
    FuzzyMatch out;
    out.score = score;
    qsizetype s = idx.at(0);
    qsizetype e = idx.at(0) + 1;
    for (qsizetype i = 1; i < idx.size(); ++i) {
        if (idx.at(i) == e) {
            ++e;
        } else {
            out.ranges.append({static_cast<int>(s), static_cast<int>(e)});
            s = idx.at(i);
            e = idx.at(i) + 1;
        }
    }
    out.ranges.append({static_cast<int>(s), static_cast<int>(e)});
    return out;
}

QVariantMap commandRow(const QString &label, const QString &detail, const QString &icon,
                       bool local) {
    return QVariantMap{
        {QStringLiteral("label"), label},
        {QStringLiteral("detail"), detail},
        {QStringLiteral("icon"), icon},
        {QStringLiteral("local"), local},
    };
}

const QVariantList &commandTable() {
    static const QVariantList table = {
        commandRow(QStringLiteral("model"), QStringLiteral("切换会话模型（provider/id）"),
                   QString(QChar(0x25C6)), true),
        commandRow(QStringLiteral("thinking"), QStringLiteral("循环 thinking 档位（off…max）"),
                   QString(QChar(0x25C6)), true),
        commandRow(QStringLiteral("compact"), QStringLiteral("压缩当前会话上下文"),
                   QString(QChar(0x25C6)), true),
        commandRow(QStringLiteral("quit"), QStringLiteral("关闭本 sheet"), QString(QChar(0x25C6)),
                   true),
        commandRow(QStringLiteral("rename"), QStringLiteral("重命名当前会话"),
                   QString(QChar(0x25C6)), true),
        commandRow(QStringLiteral("review"), QStringLiteral("对当前 diff 做一次代码评审"),
                   QString(QChar(0x25C7)), false),
        commandRow(QStringLiteral("explain"), QStringLiteral("解释选中的报错或概念"),
                   QString(QChar(0x25C7)), false),
        commandRow(QStringLiteral("todos"), QStringLiteral("列出并勾画本会话的任务"),
                   QString(QChar(0x25C7)), false),
        commandRow(QStringLiteral("export"), QStringLiteral("导出会话为 Markdown 文件"),
                   QString(QChar(0x25C7)), false),
        commandRow(QStringLiteral("vim"), QStringLiteral("切换 vim 键位模式"),
                   QString(QChar(0x25C7)), false),
    };
    return table;
}

QVariantList providerRows() {
    const auto row = [](const QString &label, const QString &detail) {
        return QVariantMap{{QStringLiteral("label"), label}, {QStringLiteral("detail"), detail}};
    };
    return {
        row(QStringLiteral("anthropic/claude-opus-4-6"), QStringLiteral("Anthropic · 旗舰推理")),
        row(QStringLiteral("anthropic/claude-sonnet-4-6"), QStringLiteral("Anthropic · 均衡")),
        row(QStringLiteral("openai/gpt-5.3"), QStringLiteral("OpenAI · 旗舰")),
        row(QStringLiteral("zhipu/glm-5.3"), QStringLiteral("Zhipu · 旗舰")),
        row(QStringLiteral("zhipu/glm-5.3-air"), QStringLiteral("Zhipu · 轻量")),
        row(QStringLiteral("deepseek/deepseek-v4"), QStringLiteral("DeepSeek · 推理")),
        row(QStringLiteral("moonshot/kimi-k3"), QStringLiteral("Moonshot · 长上下文")),
    };
}

QStringList thinkingLadder() {
    return {QStringLiteral("off"),    QStringLiteral("minimal"), QStringLiteral("low"),
            QStringLiteral("medium"), QStringLiteral("high"),    QStringLiteral("xhigh"),
            QStringLiteral("max")};
}

QVariantList simpleItems(const QVariantList &table, const QString &query, const QString &icon,
                         const QString &hlOpen, const QString &hlClose) {
    QVariantList list;
    for (int i = 0; i < table.size(); ++i) {
        const QVariantMap row = table.at(i).toMap();
        const QString label = row.value(QStringLiteral("label")).toString();
        const auto match = fuzzy(label, query);
        if (!match) continue;
        list.append(QVariantMap{
            {QStringLiteral("label"), label},
            {QStringLiteral("detail"), row.value(QStringLiteral("detail")).toString()},
            {QStringLiteral("icon"), icon},
            {QStringLiteral("kind"), QStringLiteral("argument")},
            {QStringLiteral("seq"), i},
            {QStringLiteral("ranges"), rangesToVariant(match->ranges)},
            {QStringLiteral("rich"), richLabel(label, match->ranges, hlOpen, hlClose)},
            {QStringLiteral("score"), match->score},
        });
    }
    std::sort(list.begin(), list.end(), [](const QVariant &a, const QVariant &b) {
        const QVariantMap ma = a.toMap();
        const QVariantMap mb = b.toMap();
        const int sa = ma.value(QStringLiteral("score")).toInt();
        const int sb = mb.value(QStringLiteral("score")).toInt();
        if (sa != sb) return sa > sb;
        return ma.value(QStringLiteral("seq")).toInt() < mb.value(QStringLiteral("seq")).toInt();
    });
    return list;
}

const QStringList &mockFiles() {
    static const QStringList files = [] {
        QStringList out = {
            QStringLiteral("src/session/composer-editor.ts"),
            QStringLiteral("src/session/slash.ts"),
            QStringLiteral("src/session/thinking-port.ts"),
            QStringLiteral("src/ui/app.tsx"),
            QStringLiteral("src/ui/composer.tsx"),
            QStringLiteral("src/store/sessions.ts"),
            QStringLiteral("src/store/settings.ts"),
            QStringLiteral("lab/suggest/SuggestWidget.qml"),
            QStringLiteral("lab/suggest/SuggestLab.qml"),
            QStringLiteral("lab/suggest/SuggestSources.js"),
            QStringLiteral("lab/Theme.qml"),
            QStringLiteral("lab/Composer.qml"),
            QStringLiteral("docs/pi-harness-frontend.md"),
            QStringLiteral("docs/suggest-widget.md"),
            QStringLiteral("docs/thinking-sheet-ui.md"),
            QStringLiteral("package.json"),
            QStringLiteral("AGENTS.md"),
            QStringLiteral("README.md"),
        };
        static const QStringList dirs = {
            QStringLiteral("src/core"),        QStringLiteral("src/bridge"),
            QStringLiteral("src/render"),      QStringLiteral("src/tools"),
            QStringLiteral("src/i18n"),        QStringLiteral("src/icons"),
            QStringLiteral("lab/math"),        QStringLiteral("lab/annotate"),
            QStringLiteral("lab/hl"),          QStringLiteral("lab/mermaid"),
            QStringLiteral("tests/session"),   QStringLiteral("tests/ui"),
            QStringLiteral("script"),          QStringLiteral("contracts"),
            QStringLiteral("resources/theme"),
        };
        static const QStringList leaves = {
            QStringLiteral("index.ts"),  QStringLiteral("store.ts"), QStringLiteral("types.ts"),
            QStringLiteral("render.ts"), QStringLiteral("state.ts"), QStringLiteral("util.ts"),
            QStringLiteral("main.ts"),   QStringLiteral("test.ts"),  QStringLiteral("view.ts"),
            QStringLiteral("model.ts"),  QStringLiteral("port.ts"),  QStringLiteral("link.ts"),
            QStringLiteral("cache.ts"),  QStringLiteral("theme.ts"), QStringLiteral("panel.ts"),
            QStringLiteral("card.ts"),
        };
        for (const QString &dir : dirs) {
            for (const QString &leaf : leaves) {
                out.append(dir + QLatin1Char('/') + leaf);
            }
        }
        out.sort();
        return out;
    }();
    return files;
}

}  // namespace

QObject *SuggestSources::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<SuggestSources>();
}

SuggestSources::SuggestSources(QObject *parent)
    : QObject(parent),
      m_hlOpen(QStringLiteral("<font color=\"#7ea8ff\"><b>")),
      m_hlClose(QStringLiteral("</b></font>")) {}

void SuggestSources::init(const QString &highlightColor) {
    m_hlOpen = QStringLiteral("<font color=\"") + highlightColor + QStringLiteral("\"><b>");
    m_hlClose = QStringLiteral("</b></font>");
}

QVariantList SuggestSources::commands() const { return commandTable(); }

QVariantList SuggestSources::commandItemsFrom(const QVariantList &table,
                                              const QString &query) const {
    QVariantList list;
    for (int i = 0; i < table.size(); ++i) {
        const QVariantMap c = table.at(i).toMap();
        const QString label = c.value(QStringLiteral("label")).toString();
        const auto match = fuzzy(label, query);
        if (!match) continue;
        const bool local = c.value(QStringLiteral("local")).toBool();
        list.append(QVariantMap{
            {QStringLiteral("label"), label},
            {QStringLiteral("detail"), c.value(QStringLiteral("detail")).toString()},
            {QStringLiteral("icon"), c.value(QStringLiteral("icon")).toString()},
            {QStringLiteral("kind"), local ? QStringLiteral("local") : QStringLiteral("prompt")},
            {QStringLiteral("seq"), i},
            {QStringLiteral("ranges"), rangesToVariant(match->ranges)},
            {QStringLiteral("rich"), richLabel(label, match->ranges, m_hlOpen, m_hlClose)},
            {QStringLiteral("score"), match->score},
            {QStringLiteral("applyText"), QLatin1Char('/') + label + QLatin1Char(' ')},
        });
    }
    std::sort(list.begin(), list.end(), [](const QVariant &a, const QVariant &b) {
        const QVariantMap ma = a.toMap();
        const QVariantMap mb = b.toMap();
        const int sa = ma.value(QStringLiteral("score")).toInt();
        const int sb = mb.value(QStringLiteral("score")).toInt();
        if (sa != sb) return sa > sb;
        return ma.value(QStringLiteral("seq")).toInt() < mb.value(QStringLiteral("seq")).toInt();
    });
    return list;
}

QVariantList SuggestSources::commandItems(const QString &query) const {
    return commandItemsFrom(commandTable(), query);
}

QVariant SuggestSources::argumentItems(const QString &query) const {
    const qsizetype space = query.indexOf(QLatin1Char(' '));
    if (space < 0) return QVariant();
    const QString cmd = query.left(space);
    const QString argq = query.mid(space + 1);
    const QString icon(QChar(0x25C8));
    if (cmd == QLatin1String("model"))
        return QVariant::fromValue(simpleItems(providerRows(), argq, icon, m_hlOpen, m_hlClose));
    if (cmd == QLatin1String("thinking")) {
        QVariantList rows;
        const QStringList ladder = thinkingLadder();
        for (const QString &level : ladder) {
            rows.append(QVariantMap{
                {QStringLiteral("label"), level},
                {QStringLiteral("detail"), QStringLiteral("thinking 档位")},
            });
        }
        return QVariant::fromValue(simpleItems(rows, argq, icon, m_hlOpen, m_hlClose));
    }
    return QVariant::fromValue(QVariantList{});
}

QVariantList SuggestSources::fileItemsFrom(const QVariantList &rows, const QString &query,
                                           int cap) const {
    const int limit = cap > 0 ? cap : 200;
    QVariantList list;
    for (int i = 0; i < rows.size() && list.size() < limit; ++i) {
        const QVariantMap f = rows.at(i).toMap();
        const QString label = f.value(QStringLiteral("label")).toString();
        const auto match = fuzzy(label, query);
        if (!match) continue;
        list.append(QVariantMap{
            {QStringLiteral("label"), label},
            {QStringLiteral("detail"), f.value(QStringLiteral("detail")).toString()},
            {QStringLiteral("icon"), QString(QChar(0x25AA))},
            {QStringLiteral("kind"), QStringLiteral("file")},
            {QStringLiteral("ranges"), rangesToVariant(match->ranges)},
            {QStringLiteral("rich"), richLabel(label, match->ranges, m_hlOpen, m_hlClose)},
            {QStringLiteral("score"), match->score},
        });
    }
    std::sort(list.begin(), list.end(), [](const QVariant &a, const QVariant &b) {
        const QVariantMap ma = a.toMap();
        const QVariantMap mb = b.toMap();
        const int sa = ma.value(QStringLiteral("score")).toInt();
        const int sb = mb.value(QStringLiteral("score")).toInt();
        if (sa != sb) return sa > sb;
        const QString la = ma.value(QStringLiteral("label")).toString();
        const QString lb = mb.value(QStringLiteral("label")).toString();
        return la < lb;
    });
    return list;
}

QVariantList SuggestSources::fileItems(const QString &query, int limit) const {
    const int cap = limit > 0 ? limit : 200;
    QVariantList rows;
    const QStringList &files = mockFiles();
    for (qsizetype i = 0; i < files.size() && rows.size() < cap; ++i) {
        const QString &f = files.at(i);
        rows.append(QVariantMap{
            {QStringLiteral("label"), f},
            {QStringLiteral("detail"),
             f.contains(QLatin1Char('.')) ? QStringLiteral("文件") : QStringLiteral("目录")},
        });
    }
    return fileItemsFrom(rows, query, cap);
}

QVariant SuggestSources::matchSlash(const QString &before) const {
    static const QRegularExpression re(
        QStringLiteral("(^|\\n)/([A-Za-z0-9_\\-]*)([ \\t]([^\\n]*))?\\z"));
    const QRegularExpressionMatch m = re.match(before);
    if (!m.hasMatch()) return QVariant();
    const qsizetype base = m.capturedStart(0) + m.capturedLength(1);
    QVariantMap out;
    out.insert(QStringLiteral("tokenStart"), static_cast<int>(base));
    if (m.capturedStart(3) >= 0) {
        out.insert(QStringLiteral("query"), m.captured(2) + m.captured(3));
        out.insert(QStringLiteral("replaceFrom"),
                   static_cast<int>(base + 1 + m.capturedLength(2) + 1));
    } else {
        out.insert(QStringLiteral("query"), m.captured(2));
        out.insert(QStringLiteral("replaceFrom"), static_cast<int>(base));
    }
    return out;
}

QVariant SuggestSources::matchFile(const QString &before) const {
    static const QRegularExpression re(QStringLiteral("(^|\\s)@([\\w.\\-/]*)\\z"));
    const QRegularExpressionMatch m = re.match(before);
    if (!m.hasMatch()) return QVariant();
    const qsizetype base = m.capturedStart(0) + m.capturedLength(1);
    return QVariantMap{
        {QStringLiteral("tokenStart"), static_cast<int>(base)},
        {QStringLiteral("query"), m.captured(2)},
    };
}
