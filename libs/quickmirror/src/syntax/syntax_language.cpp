// M2 语法层：语言定义实现（tree-sitter grammar + 高亮查询 + 折叠节点集）。
#include <quickmirror/syntax/syntax_language.h>

#include <QByteArray>
#include <QFile>
#include <QString>

#include <tree_sitter/api.h>

#include <algorithm>
#include <cstring>
#include <memory>
#include <utility>

// tree-sitter-cpp 生成的入口（grammar 的 src/parser.c 里定义；没有安装头）。
extern "C" const TSLanguage* tree_sitter_cpp(void);

// rcc 生成的资源注册函数在全局命名空间；静态库里的注册变量可能被链接器丢弃，
// 所以首次使用前显式注册（Qt 资源文档的静态库要求）。Q_INIT_RESOURCE 必须在
// 任何命名空间之外展开。
static void quickmirrorInitSyntaxResources()
{
    Q_INIT_RESOURCE(quickmirror_syntax_cpp_queries);
    Q_INIT_RESOURCE(quickmirror_syntax_grammar_queries);
}

namespace quickmirror {

namespace {

constexpr auto ownHighlightsPath = ":/quickmirror/syntax/queries/cpp/highlights.scm";
constexpr auto grammarHighlightsPath = ":/quickmirror/syntax/grammar/highlights.scm";

QByteArray readResource(const char* path)
{
    QFile file(QString::fromLatin1(path));
    if (!file.open(QIODevice::ReadOnly)) {
        return {};
    }
    return file.readAll();
}

QString queryErrorName(TSQueryError error)
{
    switch (error) {
    case TSQueryErrorNone:
        return QStringLiteral("无错误");
    case TSQueryErrorSyntax:
        return QStringLiteral("语法错误");
    case TSQueryErrorNodeType:
        return QStringLiteral("未知节点类型");
    case TSQueryErrorField:
        return QStringLiteral("未知字段名");
    case TSQueryErrorCapture:
        return QStringLiteral("未知捕获名");
    case TSQueryErrorStructure:
        return QStringLiteral("结构/嵌套错误");
    case TSQueryErrorLanguage:
        return QStringLiteral("语言不兼容");
    }
    return QStringLiteral("未知错误");
}

// 取错误偏移附近的一行，便于定位 .scm 里的问题。
QString queryErrorContext(const QByteArray& source, uint32_t offset)
{
    const qsizetype position = std::min<qsizetype>(static_cast<qsizetype>(offset), source.size());
    qsizetype begin = source.lastIndexOf('\n', position - 1);
    begin = begin < 0 ? 0 : begin + 1;
    qsizetype end = source.indexOf('\n', position);
    end = end < 0 ? source.size() : end;
    QString line = QString::fromUtf8(source.mid(begin, end - begin)).trimmed();
    if (line.size() > 120) {
        line = line.left(117) + QStringLiteral("...");
    }
    return line;
}

// 我们实现的谓词（不含前导 '#'）。
bool isSupportedPredicate(const QString& name)
{
    static const QStringList supported = {
        QStringLiteral("eq?"),        QStringLiteral("not-eq?"), QStringLiteral("match?"),
        QStringLiteral("not-match?"), QStringLiteral("any-of?"), QStringLiteral("not-any-of?"),
    };
    return supported.contains(name);
}

QString predicateName(QString name)
{
    if (name.startsWith(QLatin1Char('#'))) {
        name.remove(0, 1);
    }
    return name;
}

// 扫描查询的模式谓词：不支持谓词的模式整条跳过并记一条诊断。
std::vector<bool> analyzePredicates(const TSQuery* query, QStringList& warnings)
{
    const uint32_t patternCount = ts_query_pattern_count(query);
    std::vector<bool> supported(patternCount, true);
    for (uint32_t pattern = 0; pattern < patternCount; ++pattern) {
        uint32_t stepCount = 0;
        const TSQueryPredicateStep* steps =
            ts_query_predicates_for_pattern(query, pattern, &stepCount);
        bool atPredicateStart = true;
        for (uint32_t i = 0; i < stepCount; ++i) {
            const TSQueryPredicateStep& step = steps[i];
            if (step.type == TSQueryPredicateStepTypeDone) {
                atPredicateStart = true;
                continue;
            }
            if (!atPredicateStart) {
                continue;
            }
            atPredicateStart = false;
            if (step.type != TSQueryPredicateStepTypeString) {
                continue;
            }
            uint32_t length = 0;
            const char* value = ts_query_string_value_for_id(query, step.value_id, &length);
            const QString raw = QString::fromUtf8(value, static_cast<qsizetype>(length));
            const QString name = predicateName(raw);
            if (!isSupportedPredicate(name)) {
                supported[pattern] = false;
                const QString warning =
                    QStringLiteral("高亮模式 %1 使用不支持的谓词 #%2，整条模式跳过")
                        .arg(pattern)
                        .arg(name);
                if (!warnings.contains(warning)) {
                    warnings.append(warning);
                }
            }
        }
    }
    return supported;
}

} // namespace

struct SyntaxLanguage::Data
{
    ~Data()
    {
        if (query != nullptr) {
            ts_query_delete(query);
        }
    }

    QString name;
    const TSLanguage* language = nullptr;
    TSQuery* query = nullptr;
    bool valid = false;
    bool ownHighlights = false;
    QString error;
    QStringList warnings;
    std::vector<std::string> foldNodes;
    std::vector<bool> patternSupported;
};

SyntaxLanguage::SyntaxLanguage(std::unique_ptr<Data> data)
    : m_data(std::move(data))
{
}

SyntaxLanguage::~SyntaxLanguage() = default;

SyntaxLanguage::SyntaxLanguage(SyntaxLanguage&& other) noexcept = default;

SyntaxLanguage& SyntaxLanguage::operator=(SyntaxLanguage&& other) noexcept = default;

const SyntaxLanguage& SyntaxLanguage::cpp()
{
    static const SyntaxLanguage language(buildCpp());
    return language;
}

std::unique_ptr<SyntaxLanguage::Data> SyntaxLanguage::buildCpp()
{
    auto data = std::make_unique<Data>();
    data->name = QStringLiteral("cpp");
    data->foldNodes = {
        "function_definition", "class_specifier",    "struct_specifier",     "union_specifier",
        "enum_specifier",      "compound_statement", "if_statement",         "for_statement",
        "for_range_loop",      "while_statement",    "do_statement",         "switch_statement",
        "try_statement",       "catch_clause",       "namespace_definition", "preproc_if",
        "preproc_ifdef",       "preproc_else",       "preproc_elif",
    };

    quickmirrorInitSyntaxResources();

    const TSLanguage* language = tree_sitter_cpp();
    if (language == nullptr) {
        data->error = QStringLiteral("C++ grammar 未链接：tree_sitter_cpp() 返回 null");
        return data;
    }
    const uint32_t abi = ts_language_abi_version(language);
    if (abi < TREE_SITTER_MIN_COMPATIBLE_LANGUAGE_VERSION || abi > TREE_SITTER_LANGUAGE_VERSION) {
        data->error = QStringLiteral("tree-sitter-cpp ABI %1 不在运行时支持区间 [%2, %3]")
                          .arg(abi)
                          .arg(TREE_SITTER_MIN_COMPATIBLE_LANGUAGE_VERSION)
                          .arg(TREE_SITTER_LANGUAGE_VERSION);
        return data;
    }
    data->language = language;
    data->valid = true;

    const auto compile = [&data](const QByteArray& source, const QString& sourceName,
                                 QString* failure) -> bool {
        if (source.isEmpty()) {
            *failure = QStringLiteral("%1 读取失败（资源缺失）").arg(sourceName);
            return false;
        }
        uint32_t errorOffset = 0;
        TSQueryError errorType = TSQueryErrorNone;
        TSQuery* query =
            ts_query_new(data->language, source.constData(), static_cast<uint32_t>(source.size()),
                         &errorOffset, &errorType);
        if (query == nullptr) {
            *failure = QStringLiteral("%1 编译失败：%2（偏移 %3）：%4")
                           .arg(sourceName, queryErrorName(errorType))
                           .arg(errorOffset)
                           .arg(queryErrorContext(source, errorOffset));
            return false;
        }
        data->query = query;
        data->patternSupported = analyzePredicates(query, data->warnings);
        return true;
    };

    QString failure;
    if (compile(readResource(ownHighlightsPath), QStringLiteral("自研 C++ 高亮查询"), &failure)) {
        data->ownHighlights = true;
        return data;
    }

    // 自研查询坏了也不能让语法树功能陪葬：退回 grammar 自带查询并报告。
    data->error = failure;
    QString fallbackFailure;
    if (compile(readResource(grammarHighlightsPath), QStringLiteral("grammar 自带高亮查询"),
                &fallbackFailure)) {
        data->ownHighlights = false;
        data->error += QStringLiteral("；已回退到 grammar 自带查询");
    } else {
        data->error += QStringLiteral("；%1；高亮不可用").arg(fallbackFailure);
    }
    return data;
}

QString SyntaxLanguage::name() const { return m_data->name; }

const TSLanguage* SyntaxLanguage::treeSitterLanguage() const { return m_data->language; }

const TSQuery* SyntaxLanguage::highlightsQuery() const { return m_data->query; }

uint32_t SyntaxLanguage::abiVersion() const
{
    return m_data->language != nullptr ? ts_language_abi_version(m_data->language) : 0;
}

bool SyntaxLanguage::isValid() const { return m_data->valid; }

QString SyntaxLanguage::errorString() const { return m_data->error; }

const QStringList& SyntaxLanguage::queryWarnings() const { return m_data->warnings; }

const std::vector<std::string>& SyntaxLanguage::foldNodeTypes() const { return m_data->foldNodes; }

bool SyntaxLanguage::usesOwnHighlights() const { return m_data->ownHighlights; }

const std::vector<bool>& SyntaxLanguage::patternSupported() const
{
    return m_data->patternSupported;
}

} // namespace quickmirror