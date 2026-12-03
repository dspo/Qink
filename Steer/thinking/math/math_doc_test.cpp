// 行内数学机制 B headless 回归（P2 wave2 泳道 Q）。
// 覆盖：字号 0.5px 量化、data-tex span → ORC 对象嵌入、选区重建
// $tex$/$$tex$$（copy/cut 内核）、黑图回退等比缩放、cut 删除选区。
// 走 MathDoc 的 QTextDocument 直接面，不依赖 Quick item 树。
// 跑法（不弹窗）：
//   QT_QPA_PLATFORM=offscreen ./build/math_doc_test
// 也注册进 ctest（ctest -R math_doc）。
#include <QClipboard>
#include <QEventLoop>
#include <QGuiApplication>
#include <QImage>
#include <QTemporaryDir>
#include <QTextBlock>
#include <QTextCursor>
#include <QTextDocument>
#include <QTimer>
#include <QVariant>

#include "MathDoc.h"

namespace {

int g_failures = 0;

void check(bool ok, const QString &what)
{
    if (ok) {
        std::printf("PASS %s\n", qPrintable(what));
    } else {
        ++g_failures;
        std::printf("FAIL %s\n", qPrintable(what));
    }
}

// 读文档里第一个数学对象的属性
QTextCharFormat firstObjectFormat(QTextDocument *doc)
{
    for (QTextBlock block = doc->begin(); block.isValid(); block = block.next()) {
        for (auto it = block.begin(); !it.atEnd(); ++it) {
            const QTextFragment fragment = it.fragment();
            if (fragment.isValid()
                && fragment.charFormat().objectType() == MathObjectHandler::ObjectType)
                return fragment.charFormat();
        }
    }
    return {};
}

int firstObjectPos(QTextDocument *doc)
{
    for (QTextBlock block = doc->begin(); block.isValid(); block = block.next()) {
        for (auto it = block.begin(); !it.atEnd(); ++it) {
            const QTextFragment fragment = it.fragment();
            if (fragment.isValid()
                && fragment.charFormat().objectType() == MathObjectHandler::ObjectType)
                return fragment.position();
        }
    }
    return -1;
}

QString writePng(const QTemporaryDir &dir, const QString &name, const QColor &fill)
{
    QImage image(90, 40, QImage::Format_ARGB32_Premultiplied);
    image.fill(fill);
    const QString path = dir.filePath(name);
    image.save(path);
    return path;
}

} // namespace

int main(int argc, char **argv)
{
    QGuiApplication app(argc, argv);

    MathDoc docObj;
    MathDoc *doc = &docObj;

    // ---- 字号量化（整数档 + 0.5px 浮点档）----
    doc->setFontPixels(16.4);
    check(doc->fontPixels() == 16.5, "16.4 量化到 0.5px 档 16.5");
    doc->setFontPixels(20.0);
    check(doc->fontPixels() == 20.0, "整数档 20.0 原样");
    doc->setFontPixels(-2);
    check(doc->fontPixels() == 20.0, "非法字号被忽略");

    QTemporaryDir dir;
    check(dir.isValid(), "临时目录可用");

    QTextDocument td;

    // ---- span → 对象嵌入 ----
    doc->setFontPixels(16.0);
    const QString html = QStringLiteral(
        "<p>前文 <span data-tex=\"E=mc^2\">占位</span> 后文，"
        "分式 <span data-tex=\"\\frac{a}{b}\">x</span> 与 "
        "<span data-tex=\"\\frac{a}{b}\" data-display=\"true\">y</span>。</p>");
    const int placed = doc->setHtmlDoc(&td, html, false);
    check(placed == 3, "3 个 span 全部换为对象");
    check(doc->objectCountDoc(&td) == 3, "文档对象计数 3");
    const QString plain = td.toPlainText();
    check(!plain.contains(QChar(0xE000)), "私有区令牌已消化");
    check(plain.contains(QChar::ObjectReplacementCharacter), "存在对象替换符");

    // 占位对象属性（tex/display 元数据在位）
    const QTextCharFormat fmt = firstObjectFormat(&td);
    check(fmt.objectType() == MathObjectHandler::ObjectType, "对象类型正确");
    check(fmt.property(MathObjectHandler::PropTex).toString() == QStringLiteral("E=mc^2"),
          "PropTex 元数据在位");
    check(fmt.property(MathObjectHandler::PropDisplay).toBool() == false,
          "行内态 display=false");
    check(fmt.property(MathObjectHandler::PropFontSize).toDouble() == 16.0,
          "对象记录量化字号");
    check(int(fmt.property(MathObjectHandler::PropWidth).toDouble()) > 0,
          "占位宽度>0");
    check(fmt.verticalAlignment() == QTextCharFormat::AlignBaseline,
          "竖排对齐 AlignBaseline");

    // ---- 选区重建 $tex$ / $$tex$$ ----
    const int total = td.characterCount() - 1;
    const QString rebuilt = doc->selectionMarkdownDoc(&td, 0, total);
    check(rebuilt.contains(QStringLiteral("$E=mc^2$")), "重建行内 $tex$");
    check(rebuilt.contains(QStringLiteral("$$\\frac{a}{b}$$")), "重建显示态 $$tex$$");
    check(rebuilt.contains(QStringLiteral("前文")), "纯文本段落保留");

    // 仅框选一个对象（单字符选区）
    const int objPos0 = firstObjectPos(&td);
    check(objPos0 >= 0, "找到首个对象位置");
    const QString one = doc->selectionMarkdownDoc(&td, objPos0, objPos0 + 1);
    check(one == QStringLiteral("$E=mc^2$"), "单字符选区重建");

    // ---- markdown 源路径（P3 wave3 泳道 G：md 块行内数学接线）----
    // QML 侧 inlineSegments 切分产物：令牌化 markdown + {tex, display} 段
    // 清单；令牌是普通文本字符，穿过 setMarkdown 解析不损伤
    QTextDocument mdTd;
    doc->setFontPixels(16.0);
    const QVariantList mdSpans = {
        QVariantMap{{QStringLiteral("tex"), QStringLiteral("E=mc^2")},
                    {QStringLiteral("display"), false}},
        QVariantMap{{QStringLiteral("tex"), QStringLiteral("\\sum_{i=1}^{n} i")},
                    {QStringLiteral("display"), true}},
    };
    const QString md = QStringLiteral(
        "## 行内标题\n\n动能 \uE000" "0\uE001 与 display 态 \uE000" "1\uE001 混排。\n\n**粗体**保真。");
    const int mdPlaced = doc->setMarkdownDoc(&mdTd, md, mdSpans, false);
    check(mdPlaced == 2, "markdown 路径 2 个令牌全部换为对象");
    check(doc->objectCountDoc(&mdTd) == 2, "markdown 文档对象计数 2");
    const QString mdPlain = mdTd.toPlainText();
    check(!mdPlain.contains(QChar(0xE000)), "markdown 私有区令牌已消化");
    check(mdPlain.contains(QStringLiteral("动能")), "markdown 正文保真");
    const QString mdRebuilt = doc->selectionMarkdownDoc(&mdTd, 0, mdTd.characterCount() - 1);
    check(mdRebuilt.contains(QStringLiteral("$E=mc^2$")), "markdown 路径重建行内 $tex$");
    check(mdRebuilt.contains(QStringLiteral("$$\\sum_{i=1}^{n} i$$")), "markdown 路径重建 $$tex$$");

    // ---- registerRendered + 黑图回退 ----
    const QString goodPng = writePng(dir, QStringLiteral("good.png"), QColor(0, 0, 0, 0));
    doc->registerRendered(QStringLiteral("E=mc^2"), 16.0, false, false, goodPng, 42, 14, 11, 4);
    // 20.5px 档产出全不透明黑图 → 应回退 16px 档等比缩放
    const QString blackPng = writePng(dir, QStringLiteral("black.png"), QColor(0, 0, 0, 255));
    doc->registerRendered(QStringLiteral("E=mc^2"), 20.5, false, false, blackPng, 54, 18, 14, 5);

    doc->setFontPixels(20.5);
    const QString html2 = QStringLiteral("<p>X <span data-tex=\"E=mc^2\">p</span></p>");
    doc->setHtmlDoc(&td, html2, false);
    const QTextCharFormat fmt2 = firstObjectFormat(&td);
    const double scale = 20.5 / 16.0;
    check(fmt2.property(MathObjectHandler::PropPng).toString()
              == QFileInfo(goodPng).absoluteFilePath(),
          "黑图回退引用小档 PNG");
    check(qAbs(fmt2.property(MathObjectHandler::PropWidth).toDouble() - 42 * scale) < 0.01,
          "回退宽度等比缩放");
    check(qAbs(fmt2.property(MathObjectHandler::PropHeight).toDouble() - 14 * scale) < 0.01,
          "回退高度等比缩放");

    // 正常登记（透明图）@20.5：第三次 setHtml 用真档
    const QString goodPng2 = writePng(dir, QStringLiteral("good2.png"), QColor(0, 0, 0, 0));
    doc->registerRendered(QStringLiteral("E=mc^2"), 20.5, false, false, goodPng2, 54, 18, 14, 5);
    doc->setHtmlDoc(&td, html2, false);
    const QTextCharFormat fmt3 = firstObjectFormat(&td);
    check(fmt3.property(MathObjectHandler::PropPng).toString()
              == QFileInfo(goodPng2).absoluteFilePath(),
          "同档正常图覆盖回退");

    // ---- cut 内核（重建 + 删除）----
    doc->setFontPixels(16.0);
    const QString html3 = QStringLiteral(
        "<p>保留我 <span data-tex=\"E=mc^2\">p</span> 尾巴</p>");
    doc->setHtmlDoc(&td, html3, false);
    const int beforeCut = td.characterCount();
    const int objPos = firstObjectPos(&td);
    check(objPos >= 0, "cut 前找到对象位置");
    doc->cutSelectionDoc(&td, objPos, objPos + 1);
    // cutSelectionDoc 是延迟覆盖语义（singleShot 0）：放一圈事件循环等它落地
    QEventLoop cutLoop;
    QTimer::singleShot(60, &cutLoop, &QEventLoop::quit);
    cutLoop.exec();
    const QString afterCut = td.toPlainText();
    check(!afterCut.contains(QChar::ObjectReplacementCharacter), "cut 后对象已删");
    check(afterCut.contains(QStringLiteral("保留我")) && afterCut.contains(QStringLiteral("尾巴")),
          "cut 只删对象区间");
    check(td.characterCount() == beforeCut - 1, "cut 后字符数 -1");

    // ---- 颜色维度（P3 泳道 G 续）：dark/light 双档独立键 + 跨色借用 ----
    doc->setFontPixels(16.0);
    const QString lightPng = writePng(dir, QStringLiteral("light.png"), QColor(0, 0, 0, 0));
    doc->registerRendered(QStringLiteral("E=mc^2"), 16.0, false, true, lightPng, 42, 14, 11, 4);
    const QString htmlDark = QStringLiteral("<p>暗 <span data-tex=\"E=mc^2\">p</span></p>");
    doc->setHtmlDoc(&td, htmlDark, true);
    const QTextCharFormat fmtDark = firstObjectFormat(&td);
    check(fmtDark.property(MathObjectHandler::PropDark).toBool() == true,
          "dark 片段 PropDark 在位");
    check(fmtDark.property(MathObjectHandler::PropPng).toString()
              == QFileInfo(lightPng).absoluteFilePath(),
          "dark 片段引用 dark 档 PNG（与 light 档同 tex 不串键）");

    // 跨色借用：dark 请求一个仅 light 档已渲染的键（@20.5#lt goodPng2 在
    // 位、@20.5#dk 未渲染）→ 暂用反色条目顶上，新键进 pending 待渲染
    // （relayout 到达后换图）
    doc->setFontPixels(20.5);
    QTextDocument borrowTd;
    doc->setHtmlDoc(&borrowTd, html2, true);
    const QTextCharFormat fmtBorrow = firstObjectFormat(&borrowTd);
    check(fmtBorrow.property(MathObjectHandler::PropDark).toBool() == true,
          "借用片段 PropDark 记录请求档");
    check(fmtBorrow.property(MathObjectHandler::PropPng).toString()
              == QFileInfo(goodPng2).absoluteFilePath(),
          "未渲染新色档先跨色借用已渲染反色条目");
    check(qAbs(fmtBorrow.property(MathObjectHandler::PropWidth).toDouble() - 54.0) < 0.01,
          "借用条目几何与反色档一致");
    check(doc->pendingCount() > 0, "跨色借用的目标新键已进渲染队列");

    // copySelectionDoc 延迟覆盖路径不崩即过；offscreen 平台剪贴板为空壳，
    // 内容断言已由 selectionMarkdownDoc 内核覆盖
    doc->copySelectionDoc(&td, 0, td.characterCount() - 1);
    QEventLoop copyLoop;
    QTimer::singleShot(60, &copyLoop, &QEventLoop::quit);
    copyLoop.exec();
    std::printf("INFO copySelectionDoc 已触发（offscreen 剪贴板为空壳，内容断言走内核）\n");

    std::printf("%s\n", g_failures == 0 ? "ALL PASS" : "HAS FAILURES");
    return g_failures == 0 ? 0 : 1;
}
