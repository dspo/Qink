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

QVariantMap argSpec(bool required, const QString &candidates) {
    return QVariantMap{{QStringLiteral("required"), required},
                       {QStringLiteral("candidates"), candidates}};
}

QVariantMap commandRow(const QString &label, const QString &usage, const QString &detail,
                       const QString &icon, bool local, const QVariantList &args = {}) {
    return QVariantMap{
        {QStringLiteral("label"), label},   {QStringLiteral("usage"), usage},
        {QStringLiteral("detail"), detail}, {QStringLiteral("icon"), icon},
        {QStringLiteral("local"), local},   {QStringLiteral("args"), args},
    };
}

const QVariantList &commandTable() {
    static const QVariantList table = [] {
        const QString icon(QChar(0x25C6));
        QVariantList rows;
        rows.append(commandRow(QStringLiteral("model"),
                               QStringLiteral("/model <provider/id> [effort]"),
                               QStringLiteral("切换会话模型"), icon, true,
                               QVariantList{argSpec(true, QStringLiteral("models")),
                                            argSpec(false, QStringLiteral("thinking"))}));
        rows.append(commandRow(
            QStringLiteral("thinking"), QStringLiteral("/thinking <\u7ea7\u522b>"),
            QStringLiteral(
                "\u601d\u8003\u6863\u4f4d\uff08off/minimal/low/medium/high/xhigh/max\uff09"),
            icon, true, QVariantList{argSpec(true, QStringLiteral("thinking"))}));
        rows.append(commandRow(
            QStringLiteral("compact"), QStringLiteral("/compact [\u8bf4\u660e]"),
            QStringLiteral("\u538b\u7f29\u5f53\u524d\u4f1a\u8bdd\u4e0a\u4e0b\u6587"), icon, true));
        rows.append(commandRow(QStringLiteral("rename"), QStringLiteral("/rename <\u6807\u9898>"),
                               QStringLiteral("\u91cd\u547d\u540d\u5f53\u524d\u4f1a\u8bdd"), icon,
                               true));
        rows.append(commandRow(QStringLiteral("reset"), QStringLiteral("/reset [\u4ea4\u63a5]"),
                               QStringLiteral("\u91cd\u7f6e\u4e0a\u4e0b\u6587\uff08\u540c\u4f1a"
                                              "\u8bdd\u6e05\u7a7a\u5386\u53f2\uff09"),
                               icon, true));
        rows.append(commandRow(QStringLiteral("new"), QStringLiteral("/new"),
                               QStringLiteral("\u65b0\u5efa\u4f1a\u8bdd"), icon, true));
        rows.append(commandRow(QStringLiteral("history"), QStringLiteral("/history"),
                               QStringLiteral("\u91cd\u5f00\u5386\u53f2\u4f1a\u8bdd"), icon, true));
        rows.append(commandRow(QStringLiteral("graph"), QStringLiteral("/graph"),
                               QStringLiteral("\u67e5\u770b\u4f1a\u8bdd\u5206\u53c9\u56fe"), icon,
                               true));
        rows.append(
            commandRow(QStringLiteral("export"), QStringLiteral("/export [\u8def\u5f84|clipboard]"),
                       QStringLiteral("\u5bfc\u51fa\u4f1a\u8bdd\u4e3a Markdown"), icon, true));
        rows.append(commandRow(QStringLiteral("help"), QStringLiteral("/help"),
                               QStringLiteral("\u672c\u5e2e\u52a9"), icon, true));
        rows.append(commandRow(
            QStringLiteral("quit"), QStringLiteral("/quit"),
            QStringLiteral("\u505c\u6b62\u5168\u90e8\u5de5\u4f5c\u5e76\u5173\u95ed\u9875\u7b7e"),
            icon, true));
        return rows;
    }();
    return table;
}

QVariantMap commandRowFor(const QString &name) {
    for (const QVariant &entry : commandTable()) {
        const QVariantMap row = entry.toMap();
        if (row.value(QStringLiteral("label")).toString() == name) return row;
    }
    return {};
}

bool isSlashSep(QChar ch) { return ch == QLatin1Char(' ') || ch == QLatin1Char('\t'); }

bool validSlashCommandName(const QString &name) {
    return std::ranges::all_of(name, [](QChar ch) {
        return ch.isLetterOrNumber() || ch == QLatin1Char('_') || ch == QLatin1Char('-');
    });
}

// 扫描一行以 '/' 起首的斜杠命令：命令段 / 当前参数段与完整 token 区间
// （相对行首；参数段 replaceFrom/replaceTo 是当前 token 整段，行尾空白为空 token）。
struct SlashLineScan {
    QString command;
    QString query;  // '/' 之后的完整文本（驱动 commandSource.query）
    int replaceFrom = 0;
    int replaceTo = 0;
    int segmentIndex = -1;  // -1 = 命令词；>=0 = 参数段序号
    QString segmentQuery;
};

SlashLineScan scanSlashLine(const QString &line) {
    SlashLineScan out;
    const qsizetype len = line.size();
    qsizetype sep = -1;
    for (qsizetype i = 1; i < len; ++i) {
        if (isSlashSep(line.at(i))) {
            sep = i;
            break;
        }
    }
    if (sep < 0) {
        out.command = line.mid(1);
        out.query = out.command;
        out.replaceFrom = 0;
        out.replaceTo = static_cast<int>(len);
        out.segmentIndex = -1;
        out.segmentQuery = out.command;
        return out;
    }
    out.command = line.mid(1, sep - 1);
    out.query = line.mid(1);
    qsizetype i = sep;
    int argCount = 0;
    int lastStart = -1;
    int lastEnd = -1;
    while (i < len) {
        while (i < len && isSlashSep(line.at(i))) ++i;
        if (i >= len) {
            out.segmentIndex = argCount;
            out.segmentQuery.clear();
            out.replaceFrom = static_cast<int>(len);
            out.replaceTo = static_cast<int>(len);
            return out;
        }
        const qsizetype start = i;
        while (i < len && !isSlashSep(line.at(i))) ++i;
        const qsizetype end = i;
        lastStart = static_cast<int>(start);
        lastEnd = static_cast<int>(end);
        out.segmentQuery = line.mid(start, end - start);
        ++argCount;
        if (i >= len) break;
    }
    out.segmentIndex = argCount - 1;
    out.replaceFrom = lastStart;
    out.replaceTo = lastEnd;
    return out;
}

QStringList splitSlashArgs(const QString &args) {
    const QString trimmed = args.trimmed();
    if (trimmed.isEmpty()) return {};
    return trimmed.split(QRegularExpression(QStringLiteral("[ \\t]+")), Qt::SkipEmptyParts);
}

QVariantMap findModelRow(const QVariantList &rows, const QString &route) {
    for (const QVariant &entry : rows) {
        const QVariantMap row = entry.toMap();
        if (steer::models::routeKey(row) == route) return row;
    }
    return {};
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

const QStringList &thinkingLadder() {
    static const QStringList ladder = {QStringLiteral("off"),  QStringLiteral("minimal"),
                                       QStringLiteral("low"),  QStringLiteral("medium"),
                                       QStringLiteral("high"), QStringLiteral("xhigh"),
                                       QStringLiteral("max")};
    return ladder;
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
            QStringLiteral("src/session/trace/thinking.tsx"),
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
            QStringLiteral("docs/piano-host.md"),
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

QStringList SuggestSources::thinkingLevels() const { return thinkingLadder(); }

QStringList SuggestSources::helpLines() const {
    QStringList lines;
    for (const QVariant &entry : commandTable()) {
        const QVariantMap row = entry.toMap();
        lines.append(row.value(QStringLiteral("usage")).toString() + QStringLiteral("  ") +
                     row.value(QStringLiteral("detail")).toString());
    }
    return lines;
}

QVariantList SuggestSources::slashItems(const QString &query, const QVariantList &modelRows) const {
    const SlashLineScan scan = scanSlashLine(QStringLiteral("/") + query);
    if (scan.segmentIndex < 0) {
        // 命令词补全（query 中尚无空白）：原有 11 条命令模糊列表
        return commandItemsFrom(commandTable(), scan.query);
    }
    const QVariantMap command = commandRowFor(scan.command);
    if (command.isEmpty()) return {};
    const QVariantList specs = command.value(QStringLiteral("args")).toList();
    if (scan.segmentIndex >= specs.size()) return {};
    const QVariantMap spec = specs.at(scan.segmentIndex).toMap();
    const bool required = spec.value(QStringLiteral("required")).toBool();
    const QString candidates = spec.value(QStringLiteral("candidates")).toString();
    const QString segment = scan.segmentQuery;
    if (candidates == QLatin1String("models")) {
        // 必填 route 空段 → 全目录；可选/精确匹配 → settled-empty
        if (segment.isEmpty() && !required) return {};
        if (!segment.isEmpty() && !findModelRow(modelRows, segment).isEmpty()) return {};
        QVariantList items = modelItemsFrom(modelRows, segment);
        for (QVariant &value : items) {
            QVariantMap item = value.toMap();
            const QString label = item.value(QStringLiteral("label")).toString();
            item.insert(QStringLiteral("applyText"), label + QLatin1Char(' '));
            value = item;
        }
        return items;
    }
    if (candidates == QLatin1String("thinking")) {
        if (segment.isEmpty() && !required) return {};
        const QString lower = segment.toLower();
        if (!segment.isEmpty() && thinkingLadder().contains(lower)) return {};  // 精确匹配 settle
        QVariantList items = thinkingItems(segment);
        for (QVariant &value : items) {
            QVariantMap item = value.toMap();
            item.insert(QStringLiteral("applyText"),
                        item.value(QStringLiteral("label")).toString());
            value = item;
        }
        return items;
    }
    return {};
}

QVariantMap SuggestSources::validateSlashCommand(const QString &name, const QString &args,
                                                 const QVariantList &modelRows) const {
    const auto fail = [](const QString &message) {
        return QVariantMap{{QStringLiteral("ok"), false}, {QStringLiteral("error"), message}};
    };
    const QVariantMap command = commandRowFor(name);
    if (command.isEmpty()) return fail(QStringLiteral("未知命令：/%1").arg(name));
    const QStringList tokens = splitSlashArgs(args);
    if (name == QLatin1String("model")) {
        if (tokens.isEmpty()) {
            return QVariantMap{{QStringLiteral("ok"), true},
                               {QStringLiteral("normalizedArgs"), QString()},
                               {QStringLiteral("openPicker"), true}};
        }
        if (tokens.size() > 2) return fail(QStringLiteral("用法：/model <provider/id> [effort]"));
        if (modelRows.isEmpty()) return fail(QStringLiteral("模型目录未就绪，请先刷新或登录"));
        const QString &route = tokens.at(0);
        const QVariantMap row = findModelRow(modelRows, route);
        if (row.isEmpty()) return fail(QStringLiteral("未知模型：%1").arg(route));
        QString effort;
        if (tokens.size() == 2) {
            effort = tokens.at(1).toLower();
            if (!thinkingLadder().contains(effort))
                return fail(
                    QStringLiteral(
                        "无效的 thinking 档位：%1（可选：off/minimal/low/medium/high/xhigh/max）")
                        .arg(tokens.at(1)));
        }
        QString normalized = route;
        if (!effort.isEmpty()) normalized += QLatin1Char(' ') + effort;
        return QVariantMap{
            {QStringLiteral("ok"), true},
            {QStringLiteral("normalizedArgs"), normalized},
            {QStringLiteral("provider"), row.value(QStringLiteral("provider")).toString()},
            {QStringLiteral("modelId"), row.value(QStringLiteral("id")).toString()},
            {QStringLiteral("route"), route},
            {QStringLiteral("thinkingLevel"), effort}};
    }
    if (name == QLatin1String("thinking")) {
        if (tokens.isEmpty()) {
            return QVariantMap{{QStringLiteral("ok"), true},
                               {QStringLiteral("normalizedArgs"), QString()},
                               {QStringLiteral("openPicker"), true}};
        }
        if (tokens.size() > 1) return fail(QStringLiteral("用法：/thinking <级别>"));
        const QString level = tokens.at(0).toLower();
        if (!thinkingLadder().contains(level))
            return fail(
                QStringLiteral(
                    "无效的 thinking 档位：%1（可选：off/minimal/low/medium/high/xhigh/max）")
                    .arg(tokens.at(0)));
        return QVariantMap{{QStringLiteral("ok"), true},
                           {QStringLiteral("normalizedArgs"), level},
                           {QStringLiteral("level"), level}};
    }
    if (name == QLatin1String("rename")) {
        const QString title = args.trimmed();
        if (title.isEmpty()) return fail(QStringLiteral("用法：/rename <标题>"));
        return QVariantMap{{QStringLiteral("ok"), true}, {QStringLiteral("normalizedArgs"), title}};
    }
    if (name == QLatin1String("compact") || name == QLatin1String("reset") ||
        name == QLatin1String("export")) {
        return QVariantMap{{QStringLiteral("ok"), true},
                           {QStringLiteral("normalizedArgs"), args.trimmed()}};
    }
    if (!tokens.isEmpty()) return fail(QStringLiteral("命令 /%1 不接受参数").arg(name));
    return QVariantMap{{QStringLiteral("ok"), true}, {QStringLiteral("normalizedArgs"), QString()}};
}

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
    const qsizetype lineStart = before.lastIndexOf(QLatin1Char('\n')) + 1;
    const QString line = before.mid(lineStart);
    if (!line.startsWith(QLatin1Char('/'))) return {};
    const SlashLineScan scan = scanSlashLine(line);
    if (!validSlashCommandName(scan.command)) return {};
    QVariantMap out;
    out.insert(QStringLiteral("tokenStart"), static_cast<int>(lineStart));
    out.insert(QStringLiteral("query"), scan.query);
    out.insert(QStringLiteral("replaceFrom"), static_cast<int>(lineStart) + scan.replaceFrom);
    out.insert(QStringLiteral("replaceTo"), static_cast<int>(lineStart) + scan.replaceTo);
    out.insert(QStringLiteral("command"), scan.command);
    out.insert(QStringLiteral("segmentIndex"), scan.segmentIndex);
    out.insert(QStringLiteral("segmentQuery"), scan.segmentQuery);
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
