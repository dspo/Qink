#include "MermaidParse.h"

#include <qqml.h>

#include <QJSEngine>
#include <QQmlEngine>
#include <QRegularExpression>
#include <QStringList>
#include <QVector>

#include "boundary/qt_ownership.h"

namespace {

struct Node {
    QString id;
    QString label;
    QString shape;
    bool hasLabel = false;
    bool shapeDeclared = false;
};

struct Edge {
    QString from;
    QString to;
    QString label;
    QString style;
    bool arrowEnd = false;
};

struct Ignored {
    QString kind;
    QString detail;
};

struct Graph {
    bool ok = false;
    QString reason;
    QString detail;
    QString type = QStringLiteral("flowchart");
    QString direction = QStringLiteral("TD");
    QVector<Node> nodes;
    QVector<Edge> edges;
    QVector<Ignored> ignored;
};

struct Opener {
    int openLen = 0;
    QString closeFirst;
    QString closeSecond;
    QString nesting;
    QString shape;
    QString warning;
};

struct ReadNodeResult {
    bool ok = false;
    QString error;
    Node node;
    qsizetype next = 0;
    QStringList warnings;
};

struct ReadEdgeResult {
    bool ok = false;
    qsizetype next = 0;
    QString style;
    bool arrowEnd = false;
    QString label;
};

QChar charAt(const QString &text, qsizetype index) {
    return index >= 0 && index < text.size() ? text.at(index) : QChar();
}

qsizetype skipSpace(const QString &text, qsizetype index) {
    qsizetype i = index;
    while (i < text.size() && text.at(i).isSpace()) ++i;
    return i;
}

QString decodeText(const QString &raw) {
    QString out = raw.trimmed();
    out.replace(QStringLiteral("#quot;"), QStringLiteral("\""));
    out.replace(QStringLiteral("#amp;"), QStringLiteral("&"));
    out.replace(QStringLiteral("#lt;"), QStringLiteral("<"));
    out.replace(QStringLiteral("#gt;"), QStringLiteral(">"));
    out.replace(QStringLiteral("#nbsp;"), QStringLiteral(" "));
    static const QRegularExpression br(QStringLiteral("<br\\s*/?>"),
                                       QRegularExpression::CaseInsensitiveOption);
    out.replace(br, QStringLiteral(" "));
    return out;
}

QVariantList splitStatements(const QString &line) {
    QVariantList parts;
    QString current;
    QChar quote;
    int depth = 0;
    for (qsizetype i = 0; i < line.size(); ++i) {
        const QChar c = line.at(i);
        if (!quote.isNull()) {
            current += c;
            if (c == QLatin1Char('\\') && i + 1 < line.size()) {
                current += line.at(i + 1);
                ++i;
                continue;
            }
            if (c == quote) {
                if (i + 1 < line.size() && line.at(i + 1) == quote) {
                    current += line.at(i + 1);
                    ++i;
                    continue;
                }
                quote = QChar();
            }
            continue;
        }
        if (c == QLatin1Char('"')) {
            quote = c;
            current += c;
            continue;
        }
        if (c == QLatin1Char('[') || c == QLatin1Char('(') || c == QLatin1Char('{'))
            ++depth;
        else if (c == QLatin1Char(']') || c == QLatin1Char(')') || c == QLatin1Char('}'))
            depth = std::max(0, depth - 1);
        if (c == QLatin1Char(';') && depth == 0) {
            if (!current.trimmed().isEmpty()) parts.append(current.trimmed());
            current.clear();
            continue;
        }
        current += c;
    }
    if (!current.trimmed().isEmpty()) parts.append(current.trimmed());
    return parts;
}

bool parseHeader(const QString &statement, QString &direction) {
    static const QRegularExpression re(
        QStringLiteral("^(flowchart|graph)(?:\\s+(TD|TB|BT|LR|RL))?(?:\\s|$)"),
        QRegularExpression::CaseInsensitiveOption);
    const QRegularExpressionMatch match = re.match(statement);
    if (!match.hasMatch()) return false;
    const QString dir = match.captured(2);
    direction = dir.isEmpty() ? QStringLiteral("TD") : dir.toUpper();
    return true;
}

QString detectUnsupportedType(const QString &statement) {
    static const QStringList kUnsupported = {
        QStringLiteral("sequenceDiagram"),
        QStringLiteral("classDiagram"),
        QStringLiteral("classDiagram-v2"),
        QStringLiteral("stateDiagram"),
        QStringLiteral("stateDiagram-v2"),
        QStringLiteral("erDiagram"),
        QStringLiteral("journey"),
        QStringLiteral("gantt"),
        QStringLiteral("pie"),
        QStringLiteral("quadrantChart"),
        QStringLiteral("requirementDiagram"),
        QStringLiteral("gitGraph"),
        QStringLiteral("C4Context"),
        QStringLiteral("C4Container"),
        QStringLiteral("C4Component"),
        QStringLiteral("C4Dynamic"),
        QStringLiteral("C4Deployment"),
        QStringLiteral("mindmap"),
        QStringLiteral("timeline"),
        QStringLiteral("zenuml"),
        QStringLiteral("sankey-beta"),
        QStringLiteral("xychart-beta"),
        QStringLiteral("block-beta"),
        QStringLiteral("packet-beta"),
        QStringLiteral("architecture-beta"),
        QStringLiteral("kanban"),
        QStringLiteral("radar-beta"),
        QStringLiteral("treemap-beta"),
    };
    QString token =
        statement.split(QRegularExpression(QStringLiteral("\\s")), Qt::SkipEmptyParts).value(0);
    if (kUnsupported.contains(token)) return token;
    if (token.startsWith(QLatin1String("flowchart-"))) return token;
    return {};
}

bool isMetadata(const QString &statement) {
    static const QRegularExpression re(QStringLiteral(
        "^(classDef|class|style|linkStyle|click|direction|accTitle|accDescr|title)\\b"));
    return re.match(statement).hasMatch();
}

bool isSubgraph(const QString &statement) {
    static const QRegularExpression re(QStringLiteral("^subgraph\\b"));
    return statement == QLatin1String("end") || re.match(statement).hasMatch();
}

Opener readOpener(const QString &rest) {
    Opener o;
    if (rest.startsWith(QLatin1String("(("))) {
        o = {2,
             QStringLiteral(")"),
             QStringLiteral(")"),
             QStringLiteral("("),
             QStringLiteral("circle"),
             QString()};
    } else if (rest.startsWith(QLatin1String("(["))) {
        o = {2,
             QStringLiteral("]"),
             QStringLiteral(")"),
             QStringLiteral("["),
             QStringLiteral("stadium"),
             QString()};
    } else if (rest.startsWith(QLatin1String("[["))) {
        o = {2,
             QStringLiteral("]"),
             QStringLiteral("]"),
             QStringLiteral("["),
             QStringLiteral("rect"),
             QStringLiteral("[[...]] 形状不支持，已按矩形渲染")};
    } else if (rest.startsWith(QLatin1String("[("))) {
        o = {2,
             QStringLiteral(")"),
             QStringLiteral("]"),
             QStringLiteral("("),
             QStringLiteral("rect"),
             QStringLiteral("[(...)] 形状不支持，已按矩形渲染")};
    } else if (rest.startsWith(QLatin1String("{{"))) {
        o = {2,
             QStringLiteral("}"),
             QStringLiteral("}"),
             QStringLiteral("{"),
             QStringLiteral("rect"),
             QStringLiteral("{{...}} 形状不支持，已按矩形渲染")};
    } else if (rest.startsWith(QLatin1Char('['))) {
        o = {1,        QStringLiteral("]"), QString(), QStringLiteral("["), QStringLiteral("rect"),
             QString()};
    } else if (rest.startsWith(QLatin1Char('('))) {
        o = {1,        QStringLiteral(")"), QString(), QStringLiteral("("), QStringLiteral("round"),
             QString()};
    } else if (rest.startsWith(QLatin1Char('{'))) {
        o = {1,
             QStringLiteral("}"),
             QString(),
             QStringLiteral("{"),
             QStringLiteral("diamond"),
             QString()};
    } else if (rest.startsWith(QLatin1Char('>'))) {
        o = {1,         QStringLiteral("]"),    QString(),
             QString(), QStringLiteral("rect"), QStringLiteral(">...] 形状不支持，已按矩形渲染")};
    }
    return o;
}

qsizetype skipQuoted(const QString &text, qsizetype start) {
    qsizetype i = start + 1;
    while (i < text.size()) {
        const QChar c = text.at(i);
        if (c == QLatin1Char('\\')) {
            i += 2;
            continue;
        }
        if (c == QLatin1Char('"')) {
            if (i + 1 < text.size() && text.at(i + 1) == QLatin1Char('"')) {
                i += 2;
                continue;
            }
            return i + 1;
        }
        ++i;
    }
    return -1;
}

bool matchesClose(const QString &text, qsizetype index, const Opener &opener) {
    if (charAt(text, index) != opener.closeFirst.at(0)) return false;
    if (!opener.closeSecond.isEmpty() && charAt(text, index + 1) != opener.closeSecond.at(0))
        return false;
    return true;
}

qsizetype closeLength(const Opener &opener) { return opener.closeSecond.isEmpty() ? 1 : 2; }

qsizetype findUnquotedClose(const QString &text, qsizetype start, const Opener &opener) {
    int depth = 0;
    qsizetype i = start;
    while (i < text.size()) {
        const QChar c = text.at(i);
        if (c == QLatin1Char('"')) {
            i = skipQuoted(text, i);
            if (i < 0) return -1;
            continue;
        }
        if (!opener.nesting.isEmpty() && c == opener.nesting.at(0)) {
            ++depth;
            ++i;
            continue;
        }
        if (c == opener.closeFirst.at(0)) {
            if (depth > 0) {
                --depth;
                ++i;
                continue;
            }
            return i;
        }
        ++i;
    }
    return -1;
}

ReadNodeResult readNode(const QString &text, qsizetype start);

struct LabelBody {
    bool ok = false;
    QString label;
    qsizetype next = 0;
};

LabelBody readLabelBody(const QString &text, qsizetype start, const Opener &opener) {
    qsizetype offset = skipSpace(text, start);
    const QChar first = charAt(text, offset);
    if (first == QLatin1Char('"') || first == QLatin1Char('\'')) {
        const QChar quote = first;
        QString value;
        qsizetype i = offset + 1;
        bool closed = false;
        while (i < text.size()) {
            const QChar c = text.at(i);
            if (c == QLatin1Char('\\') && i + 1 < text.size()) {
                value += text.at(i + 1);
                i += 2;
                continue;
            }
            if (c == quote) {
                if (i + 1 < text.size() && text.at(i + 1) == quote) {
                    value += quote;
                    i += 2;
                    continue;
                }
                ++i;
                closed = true;
                break;
            }
            value += c;
            ++i;
        }
        if (!closed) return {};
        i = skipSpace(text, i);
        if (!matchesClose(text, i, opener)) return {};
        return {true, decodeText(value), i + closeLength(opener)};
    }
    const qsizetype closeIndex = findUnquotedClose(text, offset, opener);
    if (closeIndex < 0 || !matchesClose(text, closeIndex, opener)) return {};
    return {true, decodeText(text.mid(offset, closeIndex - offset)),
            closeIndex + closeLength(opener)};
}

ReadNodeResult readNode(const QString &text, qsizetype start) {
    ReadNodeResult result;
    qsizetype offset = skipSpace(text, start);
    qsizetype idEnd = offset;
    while (idEnd < text.size()) {
        const QChar c = text.at(idEnd);
        const bool allowed = (c >= QLatin1Char('A') && c <= QLatin1Char('Z')) ||
                             (c >= QLatin1Char('a') && c <= QLatin1Char('z')) ||
                             (c >= QLatin1Char('0') && c <= QLatin1Char('9')) ||
                             c == QLatin1Char('_') || c.unicode() >= 0x00A1;
        if (!allowed) break;
        ++idEnd;
    }
    if (idEnd == offset) {
        result.error = QStringLiteral("缺少节点标识");
        return result;
    }
    const QString id = text.mid(offset, idEnd - offset);
    offset = idEnd;
    const qsizetype shapeStart = skipSpace(text, offset);
    const Opener opener = readOpener(text.mid(shapeStart));
    QString label = id;
    bool hasLabel = false;
    QString shape = QStringLiteral("rect");
    bool shapeDeclared = false;
    QStringList warnings;
    if (opener.openLen > 0) {
        shape = opener.shape;
        shapeDeclared = true;
        if (!opener.warning.isEmpty()) warnings.append(opener.warning);
        const LabelBody body = readLabelBody(text, shapeStart + opener.openLen, opener);
        if (!body.ok) {
            result.error = QStringLiteral("节点 ") + id + QStringLiteral(" 的括号未闭合或格式错误");
            return result;
        }
        label = body.label.isEmpty() ? id : body.label;
        hasLabel = true;
        offset = body.next;
    }
    static const QRegularExpression classRe(QStringLiteral("^\\s*:::[A-Za-z0-9_-]+"));
    const QRegularExpressionMatch classMatch = classRe.match(text.mid(offset));
    if (classMatch.hasMatch()) {
        offset += classMatch.captured(0).size();
        warnings.append(QStringLiteral(":::class 样式标注不支持，已忽略"));
    }
    result.ok = true;
    result.node = Node{id, label, shape, hasLabel, shapeDeclared};
    result.next = offset;
    result.warnings = warnings;
    return result;
}

ReadEdgeResult edgeResult(qsizetype start, const QRegularExpressionMatch &match,
                          const QString &style, bool arrowEnd) {
    ReadEdgeResult r;
    r.ok = true;
    r.next = start + match.captured(0).size();
    r.style = style;
    r.arrowEnd = arrowEnd;
    r.label = decodeText(match.captured(1));
    return r;
}

ReadEdgeResult readEdge(const QString &text, qsizetype start) {
    const QString rest = text.mid(start);
    struct Pattern {
        const char *re;
        const char *style;
        bool arrow;
    };
    static const Pattern kPatterns[] = {
        {"^-->\\|([^|]*)\\|", "solid", true},     {"^---\\|([^|]*)\\|", "solid", false},
        {"^-\\.->\\|([^|]*)\\|", "dotted", true}, {"^==>\\|([^|]*)\\|", "thick", true},
        {"^--\\s+(.+?)\\s+-->", "solid", true},   {"^-\\.\\s+(.+?)\\s+\\.->", "dotted", true},
        {"^==\\s+(.+?)\\s+==>", "thick", true},
    };
    for (const Pattern &pattern : kPatterns) {
        const QRegularExpression re(QString::fromLatin1(pattern.re));
        const QRegularExpressionMatch match = re.match(rest);
        if (match.hasMatch())
            return edgeResult(start, match, QString::fromLatin1(pattern.style), pattern.arrow);
    }
    if (rest.startsWith(QLatin1String("-->")))
        return {true, start + 3, QStringLiteral("solid"), true, QString()};
    if (rest.startsWith(QLatin1String("---")))
        return {true, start + 3, QStringLiteral("solid"), false, QString()};
    if (rest.startsWith(QLatin1String("-.->")))
        return {true, start + 4, QStringLiteral("dotted"), true, QString()};
    if (rest.startsWith(QLatin1String("==>")))
        return {true, start + 3, QStringLiteral("thick"), true, QString()};
    return {};
}

void upsertNode(Graph &result, const Node &node) {
    for (Node &existing : result.nodes) {
        if (existing.id != node.id) continue;
        if (node.hasLabel) existing.label = node.label;
        if (node.shapeDeclared) existing.shape = node.shape;
        return;
    }
    result.nodes.append(Node{node.id, node.label, node.shape, false, false});
}

void addWarnings(Graph &result, const QStringList &warnings) {
    for (const QString &warning : warnings)
        result.ignored.append(Ignored{QStringLiteral("syntax"), warning});
}

bool parseStatement(const QString &text, Graph &result) {
    const ReadNodeResult first = readNode(text, 0);
    if (!first.ok) {
        result.detail = first.error;
        return false;
    }
    Node previous = first.node;
    addWarnings(result, first.warnings);
    upsertNode(result, previous);
    qsizetype offset = first.next;
    while (true) {
        offset = skipSpace(text, offset);
        if (offset >= text.size()) break;
        const ReadEdgeResult edge = readEdge(text, offset);
        if (!edge.ok) {
            result.detail = QStringLiteral("无法解析的边语法：") + text.mid(offset);
            return false;
        }
        offset = skipSpace(text, edge.next);
        const ReadNodeResult target = readNode(text, offset);
        if (!target.ok) {
            result.detail = QStringLiteral("边缺少目标节点：") + text;
            return false;
        }
        addWarnings(result, target.warnings);
        upsertNode(result, target.node);
        result.edges.append(
            Edge{previous.id, target.node.id, edge.label, edge.style, edge.arrowEnd});
        previous = target.node;
        offset = target.next;
    }
    return true;
}

QVariantMap graphToMap(const Graph &graph) {
    QVariantList nodes;
    nodes.reserve(graph.nodes.size());
    for (const Node &node : graph.nodes)
        nodes.append(QVariantMap{{QStringLiteral("id"), node.id},
                                 {QStringLiteral("label"), node.label},
                                 {QStringLiteral("shape"), node.shape}});
    QVariantList edges;
    edges.reserve(graph.edges.size());
    for (const Edge &edge : graph.edges)
        edges.append(QVariantMap{{QStringLiteral("from"), edge.from},
                                 {QStringLiteral("to"), edge.to},
                                 {QStringLiteral("label"), edge.label},
                                 {QStringLiteral("style"), edge.style},
                                 {QStringLiteral("arrowEnd"), edge.arrowEnd}});
    QVariantList ignored;
    ignored.reserve(graph.ignored.size());
    for (const Ignored &item : graph.ignored)
        ignored.append(QVariantMap{{QStringLiteral("kind"), item.kind},
                                   {QStringLiteral("detail"), item.detail}});
    return QVariantMap{{QStringLiteral("ok"), graph.ok},
                       {QStringLiteral("reason"), graph.reason},
                       {QStringLiteral("detail"), graph.detail},
                       {QStringLiteral("type"), graph.type},
                       {QStringLiteral("direction"), graph.direction},
                       {QStringLiteral("nodes"), nodes},
                       {QStringLiteral("edges"), edges},
                       {QStringLiteral("ignored"), ignored}};
}

}  // namespace

QObject *MermaidParse::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    MermaidParse *parser = steer::boundary::qt::createQt<MermaidParse>();
    parser->m_engine = jsEngine;
    return parser;
}

MermaidParse::MermaidParse(QObject *parent) : QObject(parent) {}

QJSEngine *MermaidParse::engine() const { return m_engine ? m_engine : qmlEngine(this); }

QJSValue MermaidParse::parse(const QString &src) const {
    QJSEngine *eng = engine();
    if (!eng) return QJSValue(QJSValue::NullValue);
    Graph result;
    if (src.trimmed().isEmpty()) {
        result.reason = QStringLiteral("empty");
        result.detail = QStringLiteral("源码为空");
        return eng->toScriptValue(QVariant(graphToMap(result)));
    }
    QString normalized = src;
    normalized.replace(QStringLiteral("\r\n"), QStringLiteral("\n"));
    normalized.replace(QLatin1Char('\r'), QLatin1Char('\n'));
    const QStringList rawLines = normalized.split(QLatin1Char('\n'));
    bool headerSeen = false;
    for (const QString &rawLine : rawLines) {
        const QString line = rawLine.trimmed();
        if (line.isEmpty() || line.startsWith(QLatin1String("%%"))) continue;
        const QVariantList parts = splitStatements(line);
        for (const QVariant &partValue : parts) {
            const QString statement = partValue.toString();
            if (statement.isEmpty()) continue;
            if (!headerSeen) {
                QString direction;
                if (parseHeader(statement, direction)) {
                    result.direction = direction;
                    result.type = QStringLiteral("flowchart");
                    headerSeen = true;
                    continue;
                }
                const QString unsupported = detectUnsupportedType(statement);
                if (!unsupported.isEmpty()) {
                    result.reason = QStringLiteral("unsupported-type");
                    result.type = unsupported;
                    result.detail = statement;
                    return eng->toScriptValue(QVariant(graphToMap(result)));
                }
                result.reason = QStringLiteral("parse-error");
                result.detail = QStringLiteral("首行应以 flowchart 或 graph 开头：") + statement;
                return eng->toScriptValue(QVariant(graphToMap(result)));
            }
            if (isSubgraph(statement)) {
                result.ignored.append(Ignored{QStringLiteral("subgraph"), statement});
                continue;
            }
            if (isMetadata(statement)) {
                result.ignored.append(Ignored{QStringLiteral("metadata"), statement});
                continue;
            }
            if (!parseStatement(statement, result)) {
                result.reason = QStringLiteral("parse-error");
                result.detail =
                    result.detail + QStringLiteral("（语句：") + statement + QStringLiteral("）");
                return eng->toScriptValue(QVariant(graphToMap(result)));
            }
        }
    }
    if (!headerSeen) {
        result.reason = QStringLiteral("parse-error");
        result.detail = QStringLiteral("缺少 flowchart / graph 头");
    } else if (result.nodes.isEmpty()) {
        result.reason = QStringLiteral("parse-error");
        result.detail = QStringLiteral("图中没有节点");
    } else {
        result.ok = true;
    }
    return eng->toScriptValue(QVariant(graphToMap(result)));
}
