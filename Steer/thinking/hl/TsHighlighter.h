#pragma once

#include <QObject>
#include <QString>
#include <QStringList>
#include <QVariantMap>
#include <QtQml/qqmlregistration.h>

#include <map>
#include <memory>

struct TSLanguage;
struct TSParser;
struct TSQuery;

// QML 可消费的 tree-sitter 语法高亮门面（P2 主路线，thinking sheet UI 方案 §3.2）：
// parse → highlights.scm 捕获 → 彩色 span HTML（Text.RichText 直接消费）。
// 谓词 #eq?/#not-eq?/#any-of?/#match? 等在本类自实现求值——tree-sitter 的 C API
// 只存储谓词不求值，不实现会把 identifier 误涂常量色（实验已证）。
//
// 着色 HTML 按 (code hash, lang, theme) 缓存，键语义与 U1 词法器（Highlight.js）
// 同构：流式尾块反复 set 文本只重着色内容真变的块，其余命中缓存直接返回。
// 深浅色值不内嵌任何第三方主题（KS 数据面已按红线排除）：槽位色由 QML 侧
// Theme token 注入（tokens[slot]），C++ 只固定「槽位 + 粗斜体」的排版语义，
// 色相单一事实源在 Theme.qml。
//
// 语法库白名单（10 语言，逐仓 tag LICENSE 实证 MIT）：
// javascript / typescript / tsx / python / cpp / c / bash / json / rust / go /
// markdown(block)。白名单外返回空串，QML 侧回退词法器。
class TsHighlighter : public QObject
{
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    explicit TsHighlighter(QObject *parent = nullptr);
    ~TsHighlighter() override;

    // 整块高亮。lang 不在白名单或 query 失败返回空串（QML 侧回退词法器）。
    Q_INVOKABLE QString highlight(const QString &code, const QString &lang,
                                  bool dark,
                                  const QVariantMap &tokens = QVariantMap());

    // 分段高亮：整块一次 parse（跨段上下文着色正确），按 segmentLines 行切段，
    // 返回每段 HTML（各段独立 span 配对，顺序拼接与整块结果逐字符一致）。
    // QML 侧 Column+Repeater 按段堆叠 delegate，消 >120 行单块 RichText 的
    // 排版尖峰（实验微基准 250 行 112ms/块）。
    Q_INVOKABLE QStringList highlightSegments(const QString &code, const QString &lang,
                                              bool dark, const QVariantMap &tokens,
                                              int segmentLines = 120);

    Q_INVOKABLE bool supports(const QString &lang);
    Q_INVOKABLE QString languageLabel(const QString &lang);
    // 诊断：lang 的 query 编译错误（空串 = 无错误）；白名单外返回 "unsupported"
    Q_INVOKABLE QString queryError(const QString &lang);
    // 1000 行级性能数字（uncached 直跑；hl_test / ts_shots 用）
    Q_INVOKABLE double benchmarkMs(const QString &code, const QString &lang, bool dark,
                                   int iterations = 5);
    // 诊断：缓存命中计数（hl_test 断言缓存语义）
    Q_INVOKABLE qint64 cacheHits() const { return m_cacheHits; }

private:
    struct LanguageEntry;
    QStringList highlightSegmentsUncached(const QString &code, LanguageEntry *entry,
                                          bool dark, const QVariantMap &tokens,
                                          int segmentLines);
    LanguageEntry *entryFor(const QString &lang);
    static QString canonicalKey(const QString &lang);
    static QString readQueryResource(const QString &name);

    std::map<QString, std::unique_ptr<LanguageEntry>> m_languages;
    // U1 同构缓存：键 = hash(code)|lang|theme 轴，256 条上限、超限整体清空
    QHash<QString, QStringList> m_cache;
    QList<QString> m_cacheOrder;
    qint64 m_cacheHits = 0;
};
