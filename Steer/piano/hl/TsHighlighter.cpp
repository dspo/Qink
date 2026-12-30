#include "TsHighlighter.h"

#include <tree_sitter/api.h>

#include <QByteArray>
#include <QElapsedTimer>
#include <QFile>
#include <QHash>
#include <QRegularExpression>
#include <QStringList>
#include <QVariantMap>
#include <algorithm>
#include <array>
#include <vector>

extern "C" {
const TSLanguage *tree_sitter_javascript(void);
const TSLanguage *tree_sitter_python(void);
const TSLanguage *tree_sitter_cpp(void);
const TSLanguage *tree_sitter_bash(void);
const TSLanguage *tree_sitter_json(void);
const TSLanguage *tree_sitter_rust(void);
const TSLanguage *tree_sitter_go(void);
const TSLanguage *tree_sitter_markdown(void);
const TSLanguage *tree_sitter_typescript(void);
const TSLanguage *tree_sitter_tsx(void);
}

namespace {

constexpr int kCacheLimit = 256;
constexpr int kDefaultSegmentLines = 120;

// ---- 高亮槽位与排版语义 ----------------------------------------------------
// capture 名映射到槽位（styleForCaptureName）；槽位色相由 QML 侧 Theme.code* token
// 注入（tokens[slot]）；缺槽回退 GitHub Light/Dark 兜底色板；当前主题无粗斜体
// 语义（全部 regular），排版语义不属于主题轴。
enum class Style : int {
    Default = 0,
    Keyword,
    String,
    Comment,
    Function,
    Number,
    Type,
    Operator,
    Property,
    Constant,
    Variable,
    Punctuation,
    Escape,
    Preproc,
    Key,
    Builtin,
    Regex,
    Label,
    Count
};

constexpr Style StyleIgnore = static_cast<Style>(255);
constexpr int kStyleCount = static_cast<int>(Style::Count);

struct StyleDef {
    const char *slot;
    bool bold;
    bool italic;
    const char *fallbackDark;
    const char *fallbackLight;
};

// GitHub Light / GitHub Dark 语法色兜底（Shiki MIT，见 theme/src/tokens.ts
// Domain: code highlight）；槽位色由 QML Theme.code* 注入，这里只兜底缺槽；
// GitHub 主题无粗斜体语义，全部 regular。
constexpr std::array<StyleDef, kStyleCount> kStyleDefs = {{
    {"default", false, false, "e1e4e8", "24292e"},
    {"keyword", false, false, "f97583", "d73a49"},
    {"string", false, false, "9ecbff", "032f62"},
    {"comment", false, false, "8b949e", "6a737d"},
    {"function", false, false, "b392f0", "6f42c1"},
    {"number", false, false, "79b8ff", "005cc5"},
    {"type", false, false, "b392f0", "6f42c1"},
    {"operator", false, false, "f97583", "d73a49"},
    {"property", false, false, "e1e4e8", "24292e"},
    {"constant", false, false, "79b8ff", "005cc5"},
    {"variable", false, false, "e1e4e8", "24292e"},
    {"punctuation", false, false, "e1e4e8", "24292e"},
    {"escape", false, false, "79b8ff", "005cc5"},
    {"preproc", false, false, "f97583", "d73a49"},
    {"key", false, false, "79b8ff", "005cc5"},
    {"builtin", false, false, "79b8ff", "005cc5"},
    {"regex", false, false, "dbedff", "032f62"},
    {"label", false, false, "b392f0", "6f42c1"},
}};

// token 缺槽时的回退色（GitHub 深浅两套兜底）
std::array<QString, kStyleCount> makeStyles(bool dark, const QVariantMap &tokens) {
    std::array<QString, kStyleCount> styles;
    for (int i = 0; i < kStyleCount; ++i) {
        const StyleDef &def = kStyleDefs[static_cast<size_t>(i)];
        QString color = tokens.value(QLatin1String(def.slot)).toString();
        if (!color.startsWith(QLatin1Char('#')))
            color = QLatin1Char('#') + QLatin1String(dark ? def.fallbackDark : def.fallbackLight);
        QString css = QStringLiteral("color:") + color;
        if (def.bold) css += QLatin1String(";font-weight:700");
        if (def.italic) css += QLatin1String(";font-style:italic");
        styles[static_cast<size_t>(i)] = css;
    }
    return styles;
}

// 捕获名 → 主题槽位。未知/非着色语义捕获（@spell、@embedded 等）返回可忽略值。
Style styleForCaptureName(const QString &name) {
    if (name == QLatin1String("string.special.key")) return Style::Key;
    if (name.startsWith(QLatin1String("comment"))) return Style::Comment;
    if (name.startsWith(QLatin1String("keyword"))) return Style::Keyword;
    if (name.startsWith(QLatin1String("string.escape")) || name == QLatin1String("escape"))
        return Style::Escape;
    if (name.startsWith(QLatin1String("string.regexp"))) return Style::Regex;
    if (name.startsWith(QLatin1String("string"))) return Style::String;
    if (name.startsWith(QLatin1String("number")) || name == QLatin1String("float") ||
        name == QLatin1String("integer")) {
        return Style::Number;
    }
    if (name.startsWith(QLatin1String("constant")) || name == QLatin1String("boolean") ||
        name == QLatin1String("builtin")) {
        return Style::Constant;
    }
    if (name.startsWith(QLatin1String("function")) || name == QLatin1String("method") ||
        name == QLatin1String("constructor")) {
        return Style::Function;
    }
    if (name == QLatin1String("type.builtin")) return Style::Builtin;
    if (name.startsWith(QLatin1String("type")) || name == QLatin1String("class") ||
        name == QLatin1String("struct") || name == QLatin1String("enum") ||
        name == QLatin1String("interface") || name.startsWith(QLatin1String("namespace")) ||
        name.startsWith(QLatin1String("module"))) {
        return Style::Type;
    }
    if (name.startsWith(QLatin1String("operator"))) return Style::Operator;
    if (name.startsWith(QLatin1String("property")) || name == QLatin1String("field"))
        return Style::Property;
    if (name == QLatin1String("variable.builtin")) return Style::Builtin;
    if (name.startsWith(QLatin1String("variable")) || name == QLatin1String("parameter"))
        return Style::Variable;
    if (name.startsWith(QLatin1String("punctuation")) || name == QLatin1String("delimiter") ||
        name == QLatin1String("bracket")) {
        return Style::Punctuation;
    }
    if (name.startsWith(QLatin1String("preproc")) || name == QLatin1String("include") ||
        name == QLatin1String("define") || name == QLatin1String("macro")) {
        return Style::Preproc;
    }
    if (name.startsWith(QLatin1String("label"))) return Style::Label;
    if (name.startsWith(QLatin1String("tag"))) return Style::Keyword;
    if (name.startsWith(QLatin1String("attribute"))) return Style::Property;
    if (name == QLatin1String("spell") || name == QLatin1String("nospell") ||
        name == QLatin1String("conceal") || name == QLatin1String("embedded") ||
        name == QLatin1String("text") || name == QLatin1String("none") ||
        name.startsWith(QLatin1String("injection"))) {
        return StyleIgnore;
    }
    return Style::Default;
}

// 捕获重叠时的涂色优先级：高者后涂、覆盖低者。语义越具体优先级越高。
int priorityForStyle(Style style) {
    switch (style) {
        case Style::Punctuation:
            return 10;
        case Style::Variable:
            return 20;
        case Style::Operator:
            return 40;
        case Style::Property:
            return 50;
        case Style::Type:
            return 55;
        case Style::Function:
            return 60;
        case Style::Number:
        case Style::Constant:
        case Style::Builtin:
            return 65;
        case Style::String:
            return 70;
        case Style::Label:
            return 72;
        case Style::Key:
            return 75;
        case Style::Keyword:
            return 80;
        case Style::Regex:
            return 88;
        case Style::Escape:
            return 90;
        case Style::Preproc:
            return 96;
        case Style::Comment:
            return 100;
        default:
            return 0;
    }
}

struct CaptureSpan {
    uint32_t start;
    uint32_t end;
    int priority;
    Style style;
};

// tree-sitter 的 C API 只存储 predicate steps，不代求值（query.c 无求值路径）。
// highlights.scm 大量依赖 #match?，不实现会把所有 identifier 误涂成 @constant。
QString captureText(const TSQueryMatch &match, uint16_t captureId, const QByteArray &source) {
    for (uint16_t i = 0; i < match.capture_count; ++i) {
        const TSQueryCapture &capture = match.captures[i];
        if (capture.index != captureId) continue;
        const uint32_t start = ts_node_start_byte(capture.node);
        uint32_t end = ts_node_end_byte(capture.node);
        end = std::min(end, static_cast<uint32_t>(source.size()));
        if (end <= start) return {};
        return QString::fromUtf8(source.constData() + start, static_cast<int>(end - start));
    }
    return {};
}

bool predicateSatisfied(const QString &name, const QStringList &args,
                        QHash<QString, QRegularExpression> &regexCache) {
    if (name == QLatin1String("eq?")) return args.size() >= 2 && args.at(0) == args.at(1);
    if (name == QLatin1String("not-eq?")) return args.size() >= 2 && args.at(0) != args.at(1);
    if (name == QLatin1String("any-of?")) {
        if (args.size() < 2) return true;
        return args.mid(1).contains(args.at(0));
    }
    if (name == QLatin1String("not-any-of?")) {
        if (args.size() < 2) return true;
        return !args.mid(1).contains(args.at(0));
    }
    if (name == QLatin1String("match?") || name == QLatin1String("not-match?")) {
        if (args.size() < 2) return true;
        // 语义：#match? @capture "regex" → args[0] 是被测文本，args[1] 是正则。
        const QString &subject = args.at(0);
        const QString &pattern = args.at(1);
        auto it = regexCache.find(pattern);
        if (it == regexCache.end()) it = regexCache.insert(pattern, QRegularExpression(pattern));
        const bool matched = it.value().isValid() && it.value().match(subject).hasMatch();
        return name == QLatin1String("match?") ? matched : !matched;
    }
    // #set! / #is? / #is-not? 及自定义谓词依赖编辑器上下文；渲染场景无上下文，放行。
    return true;
}

bool predicatesSatisfied(TSQuery *query, const TSQueryMatch &match, const QByteArray &source,
                         QHash<QString, QRegularExpression> &regexCache) {
    uint32_t stepCount = 0;
    const TSQueryPredicateStep *steps =
        ts_query_predicates_for_pattern(query, match.pattern_index, &stepCount);
    if (!steps || stepCount == 0) return true;

    uint32_t i = 0;
    while (i < stepCount) {
        if (steps[i].type != TSQueryPredicateStepTypeString) {
            ++i;
            continue;
        }
        uint32_t nameLength = 0;
        const char *nameBytes = ts_query_string_value_for_id(query, steps[i].value_id, &nameLength);
        const QString name = QString::fromUtf8(nameBytes, static_cast<int>(nameLength));
        ++i;

        QStringList args;
        while (i < stepCount && steps[i].type != TSQueryPredicateStepTypeDone) {
            if (steps[i].type == TSQueryPredicateStepTypeCapture) {
                args.append(captureText(match, static_cast<uint16_t>(steps[i].value_id), source));
            } else {
                uint32_t length = 0;
                const char *value = ts_query_string_value_for_id(query, steps[i].value_id, &length);
                args.append(QString::fromUtf8(value, static_cast<int>(length)));
            }
            ++i;
        }
        if (i < stepCount) ++i;  // Done
        if (!predicateSatisfied(name, args, regexCache)) return false;
    }
    return true;
}

struct LanguageSpec {
    const char *key;
    const char *query;
    const char *extraQuery;
    const TSLanguage *(*language)();
    const char *label;
    const char *note;
};

// 白名单全量 10 语言（P2 扩 4 语言已逐仓 tag LICENSE 实证 MIT；markdown 只纳
// block 语法，inline 组合走 injections 本期不做——CodeCard 词法器回退观感兜底）
const LanguageSpec kSpecs[] = {
    {"javascript", "javascript.scm", nullptr, tree_sitter_javascript,
     "JavaScript · tree-sitter-javascript v0.25.0", ""},
    {"typescript", "typescript.scm", nullptr, tree_sitter_typescript,
     "TypeScript · tree-sitter-typescript v0.23.2", ""},
    {"tsx", "typescript.scm", nullptr, tree_sitter_tsx, "TSX · tree-sitter-typescript v0.23.2", ""},
    {"python", "python.scm", nullptr, tree_sitter_python, "Python · tree-sitter-python v0.25.0",
     ""},
    {"cpp", "cpp.scm", "c.scm", tree_sitter_cpp, "C++ · tree-sitter-cpp v0.23.4",
     "query = 上游 c.scm + cpp.scm 叠加（cpp 上游仅 70 行增量规则）"},
    {"c", "c.scm", nullptr, tree_sitter_cpp, "C ≈ tree-sitter-cpp v0.23.4",
     "以 C++ 语法库近似解析 C"},
    {"bash", "bash.scm", nullptr, tree_sitter_bash, "Bash · tree-sitter-bash v0.25.1", ""},
    {"json", "json.scm", nullptr, tree_sitter_json, "JSON · tree-sitter-json v0.24.8", ""},
    {"rust", "rust.scm", nullptr, tree_sitter_rust, "Rust · tree-sitter-rust v0.24.2", ""},
    {"go", "go.scm", nullptr, tree_sitter_go, "Go · tree-sitter-go v0.25.0", ""},
    {"markdown", "markdown.scm", nullptr, tree_sitter_markdown,
     "Markdown(block) · tree-sitter-markdown v0.5.4",
     "只纳 block 语法；行内强调/行内代码以词法器回退观感兜底"},
};

const LanguageSpec *findSpec(const QString &key) {
    for (const LanguageSpec &spec : kSpecs) {
        if (key == QLatin1String(spec.key)) return &spec;
    }
    return nullptr;
}

// 富文本 HTML 空白实体化（emitRange 内联）：Text.RichText 会折叠空白，
// 代码缩进与换行必须显式转义
// 按逐字符样式表输出 [from, to) 的彩色 span HTML（span 配对不跨段泄漏）
QString emitRange(const QString &code, const std::vector<uint8_t> &styleAt,
                  const std::array<QString, kStyleCount> &styles, qsizetype from, qsizetype to) {
    QString html;
    html.reserve((to - from) * 3);
    int current = static_cast<int>(Style::Default);
    for (qsizetype i = from; i < to; ++i) {
        const int style = static_cast<int>(styleAt[static_cast<size_t>(i)]);
        if (style != current) {
            if (current != static_cast<int>(Style::Default)) html += QLatin1String("</span>");
            if (style != static_cast<int>(Style::Default)) {
                html += QLatin1String("<span style=\"");
                html += styles[static_cast<size_t>(style)];
                html += QLatin1String("\">");
            }
            current = style;
        }
        const QChar ch = code.at(i);
        switch (ch.unicode()) {
            case '\n':
                html += QLatin1String("<br/>");
                break;
            case '\r':
                break;
            case '\t':
                html += QLatin1String("&nbsp;&nbsp;&nbsp;&nbsp;");
                break;
            case ' ':
                html += QLatin1String("&nbsp;");
                break;
            case '&':
                html += QLatin1String("&amp;");
                break;
            case '<':
                html += QLatin1String("&lt;");
                break;
            case '>':
                html += QLatin1String("&gt;");
                break;
            default:
                html += ch;
                break;
        }
    }
    if (current != static_cast<int>(Style::Default)) html += QLatin1String("</span>");
    return html;
}

QString tokensKey(const QVariantMap &tokens) {
    QStringList parts;
    parts.reserve(tokens.size());
    for (auto it = tokens.cbegin(); it != tokens.cend(); ++it)
        parts.append(it.key() + QLatin1Char('=') + it.value().toString());
    parts.sort();
    return parts.join(QLatin1Char(';'));
}

}  // namespace

struct TsHighlighter::LanguageEntry {
    ~LanguageEntry() {
        if (query) ts_query_delete(query);
        if (parser) ts_parser_delete(parser);
    }

    const TSLanguage *language = nullptr;
    TSParser *parser = nullptr;
    TSQuery *query = nullptr;
    QString label;
    QString note;
    QString error;
};

TsHighlighter::TsHighlighter(QObject *parent) : QObject(parent) {}

TsHighlighter::~TsHighlighter() = default;

QString TsHighlighter::canonicalKey(const QString &lang) {
    static const QHash<QString, QString> aliases = {
        {QStringLiteral("js"), QStringLiteral("javascript")},
        {QStringLiteral("javascript"), QStringLiteral("javascript")},
        {QStringLiteral("jsx"), QStringLiteral("javascript")},
        {QStringLiteral("ts"), QStringLiteral("typescript")},
        {QStringLiteral("typescript"), QStringLiteral("typescript")},
        {QStringLiteral("tsx"), QStringLiteral("tsx")},
        {QStringLiteral("py"), QStringLiteral("python")},
        {QStringLiteral("python"), QStringLiteral("python")},
        {QStringLiteral("cpp"), QStringLiteral("cpp")},
        {QStringLiteral("c++"), QStringLiteral("cpp")},
        {QStringLiteral("cxx"), QStringLiteral("cpp")},
        {QStringLiteral("cc"), QStringLiteral("cpp")},
        {QStringLiteral("h"), QStringLiteral("cpp")},
        {QStringLiteral("hpp"), QStringLiteral("cpp")},
        {QStringLiteral("c"), QStringLiteral("c")},
        {QStringLiteral("sh"), QStringLiteral("bash")},
        {QStringLiteral("bash"), QStringLiteral("bash")},
        {QStringLiteral("shell"), QStringLiteral("bash")},
        {QStringLiteral("zsh"), QStringLiteral("bash")},
        {QStringLiteral("json"), QStringLiteral("json")},
        {QStringLiteral("jsonc"), QStringLiteral("json")},
        {QStringLiteral("rust"), QStringLiteral("rust")},
        {QStringLiteral("rs"), QStringLiteral("rust")},
        {QStringLiteral("go"), QStringLiteral("go")},
        {QStringLiteral("golang"), QStringLiteral("go")},
        {QStringLiteral("md"), QStringLiteral("markdown")},
        {QStringLiteral("markdown"), QStringLiteral("markdown")},
        {QStringLiteral("mdx"), QStringLiteral("markdown")},
    };
    return aliases.value(lang.trimmed().toLower());
}

QString TsHighlighter::readQueryResource(const QString &name) {
    QFile file(QStringLiteral(":/ts-queries/") + name);
    if (!file.open(QIODevice::ReadOnly | QIODevice::Text)) return {};
    return QString::fromUtf8(file.readAll());
}

TsHighlighter::LanguageEntry *TsHighlighter::entryFor(const QString &lang) {
    const QString key = canonicalKey(lang);
    if (key.isEmpty()) return nullptr;

    const auto existing = m_languages.find(key);
    if (existing != m_languages.end()) return existing->second.get();

    const LanguageSpec *spec = findSpec(key);
    if (!spec) return nullptr;

    auto entry = std::make_unique<LanguageEntry>();
    entry->label = QString::fromUtf8(spec->label);
    entry->note = QString::fromUtf8(spec->note);

    entry->parser = ts_parser_new();
    if (!entry->parser) {
        entry->error = QStringLiteral("ts_parser_new failed");
    } else {
        entry->language = spec->language();
        if (!ts_parser_set_language(entry->parser, entry->language))
            entry->error = QStringLiteral("ABI incompatible");
    }

    if (entry->error.isEmpty()) {
        QString source = readQueryResource(QString::fromLatin1(spec->query));
        if (spec->extraQuery)
            source = readQueryResource(QString::fromLatin1(spec->extraQuery)) + QLatin1Char('\n') +
                     source;
        if (source.isEmpty()) {
            entry->error = QStringLiteral("query resource missing");
        } else {
            const QByteArray bytes = source.toUtf8();
            uint32_t offset = 0;
            TSQueryError type = TSQueryErrorNone;
            entry->query = ts_query_new(entry->language, bytes.constData(),
                                        static_cast<uint32_t>(bytes.size()), &offset, &type);
            if (!entry->query) {
                entry->error = QStringLiteral("query error type=%1 offset=%2")
                                   .arg(static_cast<int>(type))
                                   .arg(offset);
            }
        }
    }

    auto *raw = entry.get();
    m_languages.emplace(key, std::move(entry));
    return raw;
}

QStringList TsHighlighter::highlightSegmentsUncached(const QString &code, LanguageEntry *entry,
                                                     bool dark, const QVariantMap &tokens,
                                                     int segmentLines) {
    const QByteArray utf8 = code.toUtf8();
    TSTree *tree = ts_parser_parse_string(entry->parser, nullptr, utf8.constData(),
                                          static_cast<uint32_t>(utf8.size()));
    if (!tree) return {};

    // UTF-16 下标 → UTF-8 字节偏移。QML 字符串含中文注释时必须精确映射。
    const qsizetype length = code.size();
    std::vector<uint32_t> unitToByte(static_cast<size_t>(length) + 1);
    uint32_t byte = 0;
    for (qsizetype i = 0; i < length; ++i) {
        unitToByte[static_cast<size_t>(i)] = byte;
        const QChar ch = code.at(i);
        if (ch.isHighSurrogate() && i + 1 < length && code.at(i + 1).isLowSurrogate()) {
            unitToByte[static_cast<size_t>(++i)] = byte + 2;
            byte += 4;
        } else if (ch.unicode() < 0x80) {
            byte += 1;
        } else if (ch.unicode() < 0x800) {
            byte += 2;
        } else {
            byte += 3;
        }
    }
    unitToByte[static_cast<size_t>(length)] = byte;

    std::vector<CaptureSpan> spans;
    TSQueryCursor *cursor = ts_query_cursor_new();
    ts_query_cursor_exec(cursor, entry->query, ts_tree_root_node(tree));

    TSQueryMatch match;
    QHash<QString, QRegularExpression> regexCache;
    while (ts_query_cursor_next_match(cursor, &match)) {
        if (!predicatesSatisfied(entry->query, match, utf8, regexCache)) continue;
        for (uint16_t c = 0; c < match.capture_count; ++c) {
            const TSQueryCapture &capture = match.captures[c];
            uint32_t nameLength = 0;
            const char *name =
                ts_query_capture_name_for_id(entry->query, capture.index, &nameLength);
            const Style style =
                styleForCaptureName(QString::fromLatin1(name, static_cast<int>(nameLength)));
            if (style == StyleIgnore || style == Style::Default) continue;

            const uint32_t startByte = ts_node_start_byte(capture.node);
            const uint32_t endByte = ts_node_end_byte(capture.node);
            if (endByte <= startByte || std::cmp_greater(endByte, utf8.size())) continue;

            const auto begin = std::lower_bound(unitToByte.begin(), unitToByte.end(), startByte);
            const auto end = std::lower_bound(unitToByte.begin(), unitToByte.end(), endByte);
            const uint32_t start = static_cast<uint32_t>(begin - unitToByte.begin());
            const uint32_t stop = static_cast<uint32_t>(end - unitToByte.begin());
            if (stop <= start || std::cmp_greater(stop, length)) continue;
            spans.push_back({start, stop, priorityForStyle(style), style});
        }
    }
    ts_query_cursor_delete(cursor);
    ts_tree_delete(tree);

    std::vector<uint8_t> styleAt(static_cast<size_t>(length), static_cast<uint8_t>(Style::Default));
    std::stable_sort(spans.begin(), spans.end(), [](const CaptureSpan &a, const CaptureSpan &b) {
        return a.priority < b.priority;
    });
    for (const CaptureSpan &span : spans) {
        std::fill(styleAt.begin() + span.start, styleAt.begin() + span.end,
                  static_cast<uint8_t>(span.style));
    }

    const auto styles = makeStyles(dark, tokens);

    // 行边界切段：'\n' 连同其所在行归本段（段尾以 <br/> 收），跨段上下文
    // 着色由整块一次 parse 保证，顺序拼接与整块结果逐字符一致。
    const int segLines = segmentLines <= 0 ? kDefaultSegmentLines : segmentLines;
    QStringList segments;
    qsizetype segStart = 0;
    int lineInSeg = 0;
    for (qsizetype i = 0; i < length; ++i) {
        if (code.at(i) != QLatin1Char('\n')) continue;
        ++lineInSeg;
        if (lineInSeg < segLines && i + 1 < length) continue;
        segments.append(emitRange(code, styleAt, styles, segStart, i + 1));
        segStart = i + 1;
        lineInSeg = 0;
    }
    if (segStart < length || segments.isEmpty())
        segments.append(emitRange(code, styleAt, styles, segStart, length));
    return segments;
}

QStringList TsHighlighter::highlightSegments(const QString &code, const QString &lang, bool dark,
                                             const QVariantMap &tokens, int segmentLines) {
    if (code.isEmpty()) return {};
    LanguageEntry *entry = entryFor(lang);
    if (!entry || !entry->parser || !entry->query) return {};

    const int segLines = segmentLines <= 0 ? kDefaultSegmentLines : segmentLines;
    // (hash, lang, theme) 缓存，U1 词法器键语义同构；theme 轴取全部槽位色，
    // 深浅切换/局部调色板变化都不串缓存。上限 256 条、超限整体清空。
    const QString key = QStringLiteral("%1|%2|%3|%4|%5")
                            .arg(qHash(code))
                            .arg(canonicalKey(lang))
                            .arg(dark ? 1 : 0)
                            .arg(segLines)
                            .arg(tokensKey(tokens));

    const auto hit = m_cache.constFind(key);
    if (hit != m_cache.constEnd()) {
        ++m_cacheHits;
        return hit.value();
    }

    QStringList segments = highlightSegmentsUncached(code, entry, dark, tokens, segLines);
    if (segments.isEmpty()) return {};
    if (m_cache.size() >= kCacheLimit) {
        m_cache.clear();
        m_cacheOrder.clear();
    }
    m_cache.insert(key, segments);
    m_cacheOrder.append(key);
    return segments;
}

QString TsHighlighter::highlight(const QString &code, const QString &lang, bool dark,
                                 const QVariantMap &tokens) {
    const QStringList segments = highlightSegments(code, lang, dark, tokens, 0);
    return segments.join(QLatin1String(""));
}

bool TsHighlighter::supports(const QString &lang) {
    LanguageEntry *entry = entryFor(lang);
    return entry && entry->query;
}

QString TsHighlighter::languageLabel(const QString &lang) {
    LanguageEntry *entry = entryFor(lang);
    return entry ? entry->label : QString();
}

QString TsHighlighter::queryError(const QString &lang) {
    LanguageEntry *entry = entryFor(lang);
    if (!entry) return QStringLiteral("unsupported");
    return entry->error;
}

double TsHighlighter::benchmarkMs(const QString &code, const QString &lang, bool dark,
                                  int iterations) {
    const int count = qBound(1, iterations, 200);
    LanguageEntry *entry = entryFor(lang);
    if (!entry || !entry->parser || !entry->query) return -1.0;

    QElapsedTimer timer;
    timer.start();
    for (int i = 0; i < count; ++i) {
        // uncached 直跑：计的是 parse+query+emit，不是缓存查询
        const QStringList segments = highlightSegmentsUncached(code, entry, dark, QVariantMap(), 0);
        if (segments.isEmpty()) return -1.0;
    }
    const qint64 ns = timer.nsecsElapsed();
    return static_cast<double>(ns) / 1'000'000.0 / count;
}
