#include "SuggestSources.h"

#include <QHash>
#include <QPair>
#include <QRegularExpression>
#include <QStringList>
#include <QVariantMap>
#include <algorithm>
#include <optional>

#include "../ModelRowLabel.h"
#include "FuzzyMatch.h"
#include "boundary/qt_ownership.h"

namespace {

using steer::suggest::fuzzy;
using steer::suggest::FuzzyMatch;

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

// mock 清单：与会话真清单同形状（{provider, providerName, id, name}），mock 模式的
// 参数领地与 real 模式走同一 modelItemsFrom，只是 rows 换成这张表
QVariantList providerRows() {
    const auto row = [](const QString &provider, const QString &providerName, const QString &id,
                        const QString &name) {
        return QVariantMap{
            {QStringLiteral("provider"), provider},
            {QStringLiteral("providerName"), providerName},
            {QStringLiteral("id"), id},
            {QStringLiteral("name"), name},
        };
    };
    return {
        row(QStringLiteral("anthropic"), QStringLiteral("Anthropic"),
            QStringLiteral("claude-opus-4-6"), QStringLiteral("Claude Opus 4.6")),
        row(QStringLiteral("anthropic"), QStringLiteral("Anthropic"),
            QStringLiteral("claude-sonnet-4-6"), QStringLiteral("Claude Sonnet 4.6")),
        row(QStringLiteral("openai"), QStringLiteral("OpenAI"), QStringLiteral("gpt-5.3"),
            QStringLiteral("GPT-5.3")),
        row(QStringLiteral("zhipu"), QStringLiteral("Zhipu"), QStringLiteral("glm-5.3"),
            QStringLiteral("GLM-5.3")),
        row(QStringLiteral("zhipu"), QStringLiteral("Zhipu"), QStringLiteral("glm-5.3-air"),
            QStringLiteral("GLM-5.3 Air")),
        row(QStringLiteral("deepseek"), QStringLiteral("DeepSeek"), QStringLiteral("deepseek-v4"),
            QStringLiteral("DeepSeek V4")),
        row(QStringLiteral("moonshot"), QStringLiteral("Moonshot"), QStringLiteral("kimi-k3"),
            QStringLiteral("Kimi K3")),
    };
}

QStringList thinkingLadder() {
    return {QStringLiteral("off"),    QStringLiteral("minimal"), QStringLiteral("low"),
            QStringLiteral("medium"), QStringLiteral("high"),    QStringLiteral("xhigh"),
            QStringLiteral("max")};
}

// thinking 档位表（label = 档位字面量，/thinking 真正消费的参数）
const QVariantList &thinkingTable() {
    static const QVariantList table = [] {
        QVariantList out;
        for (const QString &level : thinkingLadder()) {
            out.append(QVariantMap{
                {QStringLiteral("label"), level},
                {QStringLiteral("detail"), QStringLiteral("thinking \u6863\u4f4d")},
            });
        }
        return out;
    }();
    return table;
}

// 参数项图标：随其命令条目同款（model / thinking 在命令表均为 ◆）
QString argumentIcon() { return QString(QChar(0x25C6)); }

// 参数项公共形状：按 label 模糊筛选，score 降序、同分 seq 升序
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
    // 与 SuggestTriggers 同口径：首个空格/tab 切命令段，参数段只去前导空白（尾空白保留）
    const qsizetype space = query.indexOf(QRegularExpression(QStringLiteral("[ \\t]")));
    if (space < 0) return QVariant();
    const QString cmd = query.left(space);
    const QString argq = query.mid(space).remove(QRegularExpression(QStringLiteral("^[ \\t]+")));
    if (cmd == QLatin1String("model"))
        return QVariant::fromValue(modelItemsFrom(providerRows(), argq));
    if (cmd == QLatin1String("thinking")) return QVariant::fromValue(thinkingItems(argq));
    return QVariant::fromValue(QVariantList{});
}

QVariantList SuggestSources::modelItemsFrom(const QVariantList &rows, const QString &query) const {
    // 只对路由键 provider/id 模糊（label 即接受时回填的文本，所见即所得）；picker 的
    // groups() 对 providerName/provider/id/name 四字段并集匹配——两处是内核同源而非
    // 命中集同源：含空格/点或仅 name 才有的词（如 4.6、Claude Opus）在弹层能命中、
    // 这里不命中，属设计取舍。
    QVariantList table;
    table.reserve(rows.size());
    for (const QVariant &entry : rows) {
        const QVariantMap row = entry.toMap();
        table.append(QVariantMap{
            {QStringLiteral("label"), steer::models::routeKey(row)},
            {QStringLiteral("detail"), steer::models::displayLabel(row)},
        });
    }
    return simpleItems(table, query, argumentIcon(), m_hlOpen, m_hlClose);
}

QVariantList SuggestSources::thinkingItems(const QString &query) const {
    return simpleItems(thinkingTable(), query, argumentIcon(), m_hlOpen, m_hlClose);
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
