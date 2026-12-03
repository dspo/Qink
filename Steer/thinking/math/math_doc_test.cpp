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
    const int placed = doc->setHtmlDoc(&td, html);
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

    // ---- registerRendered + 黑图回退 ----
    const QString goodPng = writePng(dir, QStringLiteral("good.png"), QColor(0, 0, 0, 0));
    doc->registerRendered(QStringLiteral("E=mc^2"), 16.0, false, goodPng, 42, 14, 11, 4);
    // 20.5px 档产出全不透明黑图 → 应回退 16px 档等比缩放
    const QString blackPng = writePng(dir, QStringLiteral("black.png"), QColor(0, 0, 0, 255));
    doc->registerRendered(QStringLiteral("E=mc^2"), 20.5, false, blackPng, 54, 18, 14, 5);

    doc->setFontPixels(20.5);
    const QString html2 = QStringLiteral("<p>X <span data-tex=\"E=mc^2\">p</span></p>");
    doc->setHtmlDoc(&td, html2);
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
    doc->registerRendered(QStringLiteral("E=mc^2"), 20.5, false, goodPng2, 54, 18, 14, 5);
    doc->setHtmlDoc(&td, html2);
    const QTextCharFormat fmt3 = firstObjectFormat(&td);
    check(fmt3.property(MathObjectHandler::PropPng).toString()
              == QFileInfo(goodPng2).absoluteFilePath(),
          "同档正常图覆盖回退");

    // ---- cut 内核（重建 + 删除）----
    doc->setFontPixels(16.0);
    const QString html3 = QStringLiteral(
        "<p>保留我 <span data-tex=\"E=mc^2\">p</span> 尾巴</p>");
    doc->setHtmlDoc(&td, html3);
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
