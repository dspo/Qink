// 行内数学机制 B headless 回归（P2 wave2 泳道 Q）。
// 覆盖：字号 0.5px 量化、data-tex span → ORC 对象嵌入、选区重建
// $tex$/$$tex$$（copy/cut 内核）、黑图回退等比缩放、cut 删除选区。
// 走 MathDoc 的 QTextDocument 直接面，不依赖 Quick item 树。
// 跑法（不弹窗）：
//   QT_QPA_PLATFORM=offscreen ./build/math_doc_test
// 也注册进 ctest（ctest -R math_doc）。
#include <QClipboard>
#include <QDir>
#include <QEventLoop>
#include <QFile>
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

void check(bool ok, const QString &what) {
    if (ok) {
        std::printf("PASS %s\n", qPrintable(what));
    } else {
        ++g_failures;
        std::printf("FAIL %s\n", qPrintable(what));
    }
}

// 读文档里第一个数学对象的属性
QTextCharFormat firstObjectFormat(QTextDocument *doc) {
    for (QTextBlock block = doc->begin(); block.isValid(); block = block.next()) {
        for (auto it = block.begin(); !it.atEnd(); ++it) {
            const QTextFragment fragment = it.fragment();
            if (fragment.isValid() &&
                fragment.charFormat().objectType() == MathObjectHandler::ObjectType)
                return fragment.charFormat();
        }
    }
    return {};
}

int firstObjectPos(QTextDocument *doc) {
    for (QTextBlock block = doc->begin(); block.isValid(); block = block.next()) {
        for (auto it = block.begin(); !it.atEnd(); ++it) {
            const QTextFragment fragment = it.fragment();
            if (fragment.isValid() &&
                fragment.charFormat().objectType() == MathObjectHandler::ObjectType)
                return fragment.position();
        }
    }
    return -1;
}

QString writePng(const QTemporaryDir &dir, const QString &name, const QColor &fill) {
    QImage image(90, 40, QImage::Format_ARGB32_Premultiplied);
    image.fill(fill);
    const QString path = dir.filePath(name);
    image.save(path);
    return path;
}

}  // namespace

int main(int argc, char **argv) {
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
    check(fmt.property(static_cast<int>(MathObjectHandler::Property::PropTex)).toString() ==
              QStringLiteral("E=mc^2"),
          "PropTex 元数据在位");
    check(!fmt.property(static_cast<int>(MathObjectHandler::Property::PropDisplay)).toBool(),
          "行内态 display=false");
    check(fmt.property(static_cast<int>(MathObjectHandler::Property::PropFontSize)).toDouble() ==
              16.0,
          "对象记录量化字号");
    check(
        static_cast<int>(
            fmt.property(static_cast<int>(MathObjectHandler::Property::PropWidth)).toDouble()) > 0,
        "占位宽度>0");
    check(fmt.verticalAlignment() == QTextCharFormat::AlignBaseline, "竖排对齐 AlignBaseline");

    // ---- StreamDown 空块占位符：setHtml 后剥离，保留空块/列表编号 ----
    {
        MathDoc placeholderDoc;
        QTextDocument placeholderTd;
        const QString placeholderHtml = QStringLiteral(
            "<ol class=\"sd-l1\"><li class=\"sd-oli\"><pre>\u200B</pre></li>"
            "<li class=\"sd-oli\"><span class=\"sd-li-text\">B</span></li></ol>"
            "<h1>\u200B</h1><p>\u200B</p>");
        placeholderDoc.setHtmlDoc(&placeholderTd, placeholderHtml, false);
        check(!placeholderTd.toPlainText().contains(QChar(0x200B)),
              "StreamDown 占位符已从 QTextDocument 文本剥离");
        check(placeholderTd.blockCount() == 4, "占位符剥离保留空块与列表项");
        int listItems = 0;
        for (QTextBlock block = placeholderTd.begin(); block.isValid(); block = block.next()) {
            if (block.textList() != nullptr) ++listItems;
        }
        check(listItems == 2, "列表项编号块保留");

        QTextDocument rawPlaceholder;
        QTextCursor rawCursor(&rawPlaceholder);
        rawCursor.insertText(QStringLiteral("a\u200Bb"));
        check(placeholderDoc.selectionMarkdownDoc(
                  &rawPlaceholder, 0, rawPlaceholder.characterCount() - 1) == QStringLiteral("ab"),
              "selectionMarkdownDoc 过滤 U+200B");
    }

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
        "## 行内标题\n\n动能 \uE000"
        "0\uE001 与 display 态 \uE000"
        "1\uE001 混排。\n\n**粗体**保真。");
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
    check(fmt2.property(static_cast<int>(MathObjectHandler::Property::PropPng)).toString() ==
              QFileInfo(goodPng).absoluteFilePath(),
          "黑图回退引用小档 PNG");
    check(qAbs(fmt2.property(static_cast<int>(MathObjectHandler::Property::PropWidth)).toDouble() -
               42 * scale) < 0.01,
          "回退宽度等比缩放");
    check(qAbs(fmt2.property(static_cast<int>(MathObjectHandler::Property::PropHeight)).toDouble() -
               14 * scale) < 0.01,
          "回退高度等比缩放");

    // 正常登记（透明图）@20.5：第三次 setHtml 用真档
    const QString goodPng2 = writePng(dir, QStringLiteral("good2.png"), QColor(0, 0, 0, 0));
    doc->registerRendered(QStringLiteral("E=mc^2"), 20.5, false, false, goodPng2, 54, 18, 14, 5);
    doc->setHtmlDoc(&td, html2, false);
    const QTextCharFormat fmt3 = firstObjectFormat(&td);
    check(fmt3.property(static_cast<int>(MathObjectHandler::Property::PropPng)).toString() ==
              QFileInfo(goodPng2).absoluteFilePath(),
          "同档正常图覆盖回退");

    // ---- cut 内核（重建 + 删除）----
    doc->setFontPixels(16.0);
    const QString html3 = QStringLiteral("<p>保留我 <span data-tex=\"E=mc^2\">p</span> 尾巴</p>");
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
    check(fmtDark.property(static_cast<int>(MathObjectHandler::Property::PropDark)).toBool(),
          "dark 片段 PropDark 在位");
    check(fmtDark.property(static_cast<int>(MathObjectHandler::Property::PropPng)).toString() ==
              QFileInfo(lightPng).absoluteFilePath(),
          "dark 片段引用 dark 档 PNG（与 light 档同 tex 不串键）");

    // 跨色借用：dark 请求一个仅 light 档已渲染的键（@20.5#lt goodPng2 在
    // 位、@20.5#dk 未渲染）→ 暂用反色条目顶上，新键进 pending 待渲染
    // （relayout 到达后换图）
    doc->setFontPixels(20.5);
    QTextDocument borrowTd;
    doc->setHtmlDoc(&borrowTd, html2, true);
    const QTextCharFormat fmtBorrow = firstObjectFormat(&borrowTd);
    check(fmtBorrow.property(static_cast<int>(MathObjectHandler::Property::PropDark)).toBool(),
          "借用片段 PropDark 记录请求档");
    check(fmtBorrow.property(static_cast<int>(MathObjectHandler::Property::PropPng)).toString() ==
              QFileInfo(goodPng2).absoluteFilePath(),
          "未渲染新色档先跨色借用已渲染反色条目");
    check(qAbs(fmtBorrow.property(static_cast<int>(MathObjectHandler::Property::PropWidth))
                   .toDouble() -
               54.0) < 0.01,
          "借用条目几何与反色档一致");
    check(doc->pendingCount() > 0, "跨色借用的目标新键已进渲染队列");

    // ---- 条目 LRU（残差②收口）：容量 256，超限最久未用出驻 ----
    // 独立实例隔离前面用例的登记；264 个不同 tex（256 + 8）注册后最老 8 键
    // 应被淘汰——老键 setHtml 回占位并重发渲染请求，新键在驻直接命中
    MathDoc lruDocObj;
    MathDoc *lruDoc = &lruDocObj;
    lruDoc->setFontPixels(16.0);
    const QString lruPng = writePng(dir, QStringLiteral("lru.png"), QColor(0, 0, 0, 0));
    for (int i = 0; i < 264; ++i) {
        lruDoc->registerRendered(QStringLiteral("lrutex%1").arg(i), 16.0, false, false, lruPng, 42,
                                 14, 11, 4);
    }
    QTextDocument lruTdOld;
    const QString htmlLruOld = QStringLiteral("<p><span data-tex=\"lrutex0\">p</span></p>");
    lruDoc->setHtmlDoc(&lruTdOld, htmlLruOld, false);
    const QTextCharFormat fmtLruOld = firstObjectFormat(&lruTdOld);
    check(fmtLruOld.property(static_cast<int>(MathObjectHandler::Property::PropPng))
              .toString()
              .isEmpty(),
          "被淘汰最老键回占位（无 png 路径）");
    check(lruDoc->pendingCount() > 0, "被淘汰键重发渲染请求（可回注重建）");
    const int pendingAfterOld = lruDoc->pendingCount();
    QTextDocument lruTdNew;
    const QString htmlLruNew = QStringLiteral("<p><span data-tex=\"lrutex263\">p</span></p>");
    lruDoc->setHtmlDoc(&lruTdNew, htmlLruNew, false);
    const QTextCharFormat fmtLruNew = firstObjectFormat(&lruTdNew);
    check(fmtLruNew.property(static_cast<int>(MathObjectHandler::Property::PropPng)).toString() ==
              QFileInfo(lruPng).absoluteFilePath(),
          "最新键在驻直接命中（真图路径）");
    check(lruDoc->pendingCount() == pendingAfterOld, "命中键不再进渲染队列");
    check(lruDoc->entryCount() == 256, "渲染条目 LRU 收敛到容量上限");

    // ---- 条目 LRU 覆盖占位路径（M-3 收口）：黑图重试耗尽降级的占位条目
    // 同样 touch+evict——反复失败的不同 tex 无界增长不再可能，且全占位
    // 场景淘汰路径不撞空 touch 表（对 end() 解引用 UB）
    // 独立实例隔离；每键黑图重试 3 次耗尽后第 4 次登记降级占位
    MathDoc phDocObj;
    MathDoc *phDoc = &phDocObj;
    phDoc->setFontPixels(16.0);
    const QString phBlack = writePng(dir, QStringLiteral("ph_black.png"), QColor(0, 0, 0, 255));
    constexpr int kPhTexCount = 300;  // 256 上限 + 44 个溢出键
    for (int i = 0; i < kPhTexCount; ++i) {
        const QString tex = QStringLiteral("phtex%1").arg(i);
        for (int attempt = 0; attempt < 4; ++attempt)
            phDoc->registerRendered(tex, 16.0, false, false, phBlack, 42, 14, 11, 4);
        check(phDoc->pendingCount() == 0, QStringLiteral("占位键 %1 登记后不滞留渲染队列").arg(i));
    }
    check(phDoc->entryCount() == 256, "占位路径同入 LRU：条目数收敛到容量上限");
    QTextDocument phTdEvicted;
    const QString htmlPhEvicted = QStringLiteral("<p><span data-tex=\"phtex0\">p</span></p>");
    phDoc->setHtmlDoc(&phTdEvicted, htmlPhEvicted, false);
    check(phDoc->pendingCount() == 1, "被淘汰占位键回占位并重发渲染请求");
    QTextDocument phTdResident;
    const QString htmlPhResident =
        QStringLiteral("<p><span data-tex=\"phtex%1\">p</span></p>").arg(kPhTexCount - 1);
    phDoc->setHtmlDoc(&phTdResident, htmlPhResident, false);
    check(phDoc->pendingCount() == 1, "在驻占位键直接命中（不再进渲染队列）");

    // ---- 注册表防悬垂（I-1 收口）：delegate 销毁后 relayout 不解引用悬垂
    // 文档（复用池回收/页面卸载场景）；QPointer 自动置空 + 压实后注册面可复用
    MathDoc ghostDocObj;
    MathDoc *ghostDoc = &ghostDocObj;
    ghostDoc->setFontPixels(16.0);
    auto *ghostTd = new QTextDocument();
    const QString ghostHtml = QStringLiteral("<p><span data-tex=\"E=mc^2\">p</span></p>");
    ghostDoc->setHtmlDoc(ghostTd, ghostHtml, false);
    check(ghostDoc->objectCountDoc(ghostTd) == 1, "销毁前对象已在文档");
    const QString ghostPng = writePng(dir, QStringLiteral("ghost.png"), QColor(0, 0, 0, 0));
    delete ghostTd;  // delegate 销毁：注册表只剩 QPointer 空引用
    ghostDoc->registerRendered(QStringLiteral("E=mc^2"), 16.0, false, false, ghostPng, 42, 14, 11,
                               4);  // 回注触发 relayoutPlaceholders 扫描注册表
    check(true, "delegate 销毁后 relayout 不崩（空引用跳过不解引用）");
    QTextDocument ghostFreshTd;
    check(ghostDoc->setHtmlDoc(&ghostFreshTd, ghostHtml, false) == 1,
          "压实后注册面可复用（新文档正常接线）");
    check(ghostDoc->objectCountDoc(&ghostFreshTd) == 1, "新文档对象计数 1");

    // ---- renderer 选举/让位广播（测试缺口 1，C2-D-001）----
    {
        MathDoc rdoc;
        int rendererSignals = 0;
        QObject::connect(&rdoc, &MathDoc::rendererChanged,
                         [&rendererSignals]() { ++rendererSignals; });
        QObject a;
        QObject b;
        check(rdoc.renderer() == nullptr, "renderer 初始为空");
        check(!rdoc.acquireRenderer(nullptr), "acquireRenderer(null) 拒绝");
        check(rdoc.acquireRenderer(&a), "首个注册获胜");
        check(rdoc.renderer() == &a, "renderer 真源 = 首个注册者");
        check(rendererSignals == 1, "注册广播 rendererChanged 恰一次");
        check(!rdoc.acquireRenderer(&b), "重复注册拒绝（唯一 renderer 已在位）");
        check(rdoc.renderer() == &a, "拒绝后 renderer 不变");
        check(rdoc.acquireRenderer(&a), "同对象重复 acquire 幂等返真");
        check(rendererSignals == 1, "幂等 acquire 不重发广播");
        rdoc.releaseRenderer(&b);  // 非注册者 release 无效
        check(rdoc.renderer() == &a, "非注册者 release 不动真源");
        rdoc.releaseRenderer(&a);
        check(rdoc.renderer() == nullptr, "注册者 release 让位");
        check(rendererSignals == 2, "让位广播 rendererChanged");
        check(rdoc.acquireRenderer(&b), "让位后闲置实例接管");
        check(rdoc.renderer() == &b, "接管真源 = b");
        // 注册者析构自动让位并广播（QPointer 置空 + destroyed 钩子）
        auto *c = new QObject();
        rdoc.releaseRenderer(&b);
        check(rdoc.acquireRenderer(c), "b 让位后 c 注册");
        const int sigBefore = rendererSignals;
        delete c;
        check(rdoc.renderer() == nullptr, "注册者析构自动让位（QPointer 置空）");
        check(rendererSignals == sigBefore + 1, "析构让位广播 rendererChanged");
    }

    // ---- rejectPending 拒后可重请求（测试缺口 1，I-603）----
    {
        MathDoc jdoc;
        jdoc.setFontPixels(16.0);
        int requests = 0;
        QObject::connect(&jdoc, &MathDoc::renderRequested,
                         [&](const QString &, double, bool, bool) { ++requests; });
        const QString alphaHtml = QStringLiteral("<p><span data-tex=\"\\alpha\">p</span></p>");
        QTextDocument jtd;
        jdoc.setHtmlDoc(&jtd, alphaHtml, false);
        check(jdoc.pendingCount() == 1, "cache miss 进 pending");
        check(requests == 1, "miss 发 renderRequested");
        jdoc.rejectPending(QStringLiteral("\\alpha"), 16.0, false, false);
        check(jdoc.pendingCount() == 0, "rejectPending 清键");
        QTextDocument jtd2;
        jdoc.setHtmlDoc(&jtd2, alphaHtml, false);
        check(jdoc.pendingCount() == 1, "拒后同键可重请求（pending 不永久堵死）");
        check(requests == 2, "重请求再发 renderRequested");
    }

    // ---- cacheFileKey 键级确定性（测试缺口 1，I-605）----
    {
        MathDoc kdoc;
        const QString k1 = kdoc.cacheFileKey(QStringLiteral("E=mc^2"), 16.0, false, false);
        check(k1 == kdoc.cacheFileKey(QStringLiteral("E=mc^2"), 16.0, false, false),
              "同键 cacheFileKey 确定（同参恒同值）");
        check(k1.size() == 16, "cacheFileKey 取 sha256 前 16 位");
        check(k1 != kdoc.cacheFileKey(QStringLiteral("E=mc^2"), 16.5, false, false),
              "字号档区分键");
        check(k1 != kdoc.cacheFileKey(QStringLiteral("E=mc^2"), 16.0, true, false),
              "display 区分键");
        check(k1 != kdoc.cacheFileKey(QStringLiteral("E=mc^2"), 16.0, false, true), "dark 区分键");
        check(k1 != kdoc.cacheFileKey(QStringLiteral("E=mc^3"), 16.0, false, false), "tex 区分键");
        MathDoc kdoc2;
        check(k1 == kdoc2.cacheFileKey(QStringLiteral("E=mc^2"), 16.0, false, false),
              "cacheFileKey 跨实例确定（落盘文件名进程间稳定）");
    }

    // ---- I-2：PNG 原子收尾（tmp→rename）+ 残缺拒绝 ----
    {
        MathDoc adoc;
        adoc.setFontPixels(16.0);
        // 完整 PNG 登记：QSaveFile 重编码 commit 后最终路径仍完整可解码
        const QString okPng = writePng(dir, QStringLiteral("atomic_ok.png"), QColor(0, 0, 0, 0));
        adoc.registerRendered(QStringLiteral("\\beta"), 16.0, false, false, okPng, 42, 14, 11, 4);
        check(adoc.entryCount() == 1, "完整 PNG 正常登记");
        check(!QImage(okPng).isNull(), "原子收尾后最终路径 PNG 完整可解码");
        check(
            QDir(dir.path()).entryList({QStringLiteral("atomic_ok.png.*")}, QDir::Files).isEmpty(),
            "原子收尾无残留临时文件（commit 已 rename）");
        // 残缺 PNG（截断头）：拒绝登记 + 重发渲染请求（坏文件永不进缓存灰框）
        const QString badPng = dir.filePath(QStringLiteral("atomic_bad.png"));
        {
            QFile f(badPng);
            check(f.open(QIODevice::WriteOnly), "残缺 PNG 夹具可写");
            f.write("\x89PNG\r\n\x1a\n truncated garbage");
            f.close();
        }
        int req = 0;
        QObject::connect(&adoc, &MathDoc::renderRequested,
                         [&](const QString &, double, bool, bool) { ++req; });
        adoc.registerRendered(QStringLiteral("\\gamma"), 16.0, false, false, badPng, 42, 14, 11, 4);
        check(adoc.entryCount() == 1, "残缺 PNG 拒绝登记（条目数不增）");
        check(adoc.pendingCount() == 1 && req == 1, "残缺 PNG 重发渲染请求（可重渲覆写）");
        // 重试耗尽降级占位（坏产物永不登记，pending 清键不堵死）
        for (int i = 0; i < 3; ++i)
            adoc.registerRendered(QStringLiteral("\\gamma"), 16.0, false, false, badPng, 42, 14, 11,
                                  4);
        check(adoc.pendingCount() == 0, "残缺重试耗尽 pending 清键");
        QTextDocument atd;
        adoc.setHtmlDoc(&atd, QStringLiteral("<p><span data-tex=\"\\gamma\">p</span></p>"), false);
        const QTextCharFormat afmt = firstObjectFormat(&atd);
        check(afmt.property(static_cast<int>(MathObjectHandler::Property::PropPng))
                  .toString()
                  .isEmpty(),
              "残缺耗尽降级占位（无 png 路径，不引用坏文件）");
    }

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
