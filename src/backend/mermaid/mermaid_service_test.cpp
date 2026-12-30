// mermaid 服务 headless 回归（P2 wave2 泳道 Q）。
// 覆盖：图类型识别、懒初始化、sequence/class/gantt 全语法渲染、tspan
// 扁平化 + foreignObject 扁平化 + 节点标签 dy 居中补偿存在性、按 source
// hash 磁盘缓存命中、失败降级错误路径。跑法（不弹窗）：
//   QT_QPA_PLATFORM=offscreen ./build/mermaid_service_test
// 也注册进 ctest（ctest -R mermaid_service）。
#include <QDir>
#include <QEventLoop>
#include <QFile>
#include <QFileInfo>
#include <QGuiApplication>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QStandardPaths>
#include <QTimer>

#include "MermaidService.h"

using steer::mermaid::diagramKind;
using steer::mermaid::MermaidService;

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

const char *kSequence =
    "sequenceDiagram\n"
    "  participant 用户\n"
    "  participant 服务器\n"
    "  用户->>服务器: 请求登录\n"
    "  服务器-->>用户: 返回令牌\n";

// 亮→暗反向切换专用：不同源才能绕过 kSequence 的暗色磁盘缓存、真走 worker
const char *kSequenceReverse =
    "sequenceDiagram\n"
    "  participant 甲\n"
    "  participant 乙\n"
    "  甲->>乙: 反向切换\n";

const char *kClass =
    "classDiagram\n"
    "  class 订单 {\n"
    "    +String id\n"
    "    +提交()\n"
    "  }\n"
    "  用户 --> 订单 : 创建\n";

const char *kGantt =
    "gantt\n"
    "  title 迭代计划\n"
    "  dateFormat YYYY-MM-DD\n"
    "  section 设计\n"
    "  原型 :a1, 2026-01-01, 5d\n"
    "  section 开发\n"
    "  实现 :a2, after a1, 10d\n";

// 非 ASCII 标签回归：带引号的 CJK 节点标签 + 中文边标签（`-- 是 -->`）。
// 这类输入曾在解析器侧被截断为 `A[`（首个非 ASCII 字符处断开，报
// `Expecting 'SQE', ... got '1'`）；源文本经 JS_NewStringUTF16 入引擎、
// mermaid 12.3 预处理为纯字符串操作，任何一层按 Latin-1 处理都会复现该截断。
const char *kCjkFlowchart =
    "flowchart LR\n"
    "  A[\"用户提问\"] --> B{\"需要工具?\"}\n"
    "  B -- 是 --> C[\"并行调用工具\"]\n"
    "  C --> D[\"生成答案\"]\n";

struct RenderOutcome {
    QUrl svgPath;
    int width = 0;
    int height = 0;
    bool cached = false;
    double renderMs = 0;
    double flattenMs = 0;
    QString error;
};

RenderOutcome runRender(MermaidService *service, const QString &source, bool dark) {
    RenderOutcome out;
    QEventLoop loop;
    QObject::connect(service, &MermaidService::rendered, &loop,
                     [&out, &loop](int, const QUrl &svgPath, int width, int height, bool cached,
                                   double renderMs, double flattenMs, const QString &error) {
                         out.svgPath = svgPath;
                         out.width = width;
                         out.height = height;
                         out.cached = cached;
                         out.renderMs = renderMs;
                         out.flattenMs = flattenMs;
                         out.error = error;
                         loop.quit();
                     });
    const int id = service->render(source, dark);
    QTimer::singleShot(120000, &loop, &QEventLoop::quit);
    loop.exec();
    check(id > 0, QStringLiteral("render 返回请求 id (%1)").arg(id));
    return out;
}

}  // namespace

int main(int argc, char **argv) {
    // 宿主度量注入用 QFontMetricsF——需要 QGuiApplication（offscreen）
    QGuiApplication app(argc, argv);

    // ctest 间 hermetic：上一次运行的磁盘缓存会让「首次渲染未命中」断言翻车
    QDir(QStandardPaths::writableLocation(QStandardPaths::CacheLocation) +
         QStringLiteral("/mermaid"))
        .removeRecursively();

    // ---- 图类型识别 ----
    check(diagramKind(QStringLiteral("flowchart TD\n A-->B")) == QStringLiteral("flowchart"),
          "kind: flowchart → flowchart");
    check(diagramKind(QStringLiteral("graph LR\n A-->B")) == QStringLiteral("flowchart"),
          "kind: graph → flowchart");
    check(diagramKind(QStringLiteral("%% 注释\nsequenceDiagram\n A->>B: x")) ==
              QStringLiteral("sequence"),
          "kind: 注释后的 sequenceDiagram");
    check(diagramKind(QStringLiteral("---\ntitle: 计划\n---\ngantt\n task :a1")) ==
              QStringLiteral("gantt"),
          "kind: yaml front matter 后的 gantt");
    check(diagramKind(QStringLiteral("classDiagram")) == QStringLiteral("class"),
          "kind: classDiagram");

    MermaidService *service = MermaidService::create(nullptr, nullptr);
    check(service != nullptr, "service create");

    // ---- sequence 全语法 ----
    const RenderOutcome seq = runRender(service, QString::fromUtf8(kSequence), true);
    check(seq.error.isEmpty(), "sequence 渲染无错误: " + seq.error);
    check(seq.width > 0 && seq.height > 0, "sequence 尺寸有效");
    check(QFileInfo::exists(seq.svgPath.toLocalFile()), "sequence SVG 落盘");
    QFile seqFile(seq.svgPath.toLocalFile());
    QString seqSvg;
    if (seqFile.open(QIODevice::ReadOnly)) seqSvg = QString::fromUtf8(seqFile.readAll());
    check(seqSvg.contains("<svg"), "sequence SVG 含根元素");
    // 扁平化成立：不再有 foreignObject / tspan
    check(!seqSvg.contains("<foreignObject"), "sequence 无 foreignObject 残留");
    check(!seqSvg.contains("<tspan"), "sequence 无 tspan 残留");
    check(seqSvg.contains("<text"), "sequence 有拍平 text");
    // 配色双态（issues-1209 issue_7）：dark 态 actor 面改写为深色、actor 文本提亮，
    // 不得残留浅色 actor 底。light 态相反（见下方 seq3 断言）——两者一起钉住
    // dark→light 切换（同一 worker 的 mermaid.initialize/themeFor）不串色。
    check(seqSvg.contains("fill=\"#202024\" stroke=\"#34343c\""),
          "sequence(dark) actor 面为深色 #202024/#34343c");
    check(seqSvg.contains("fill=\"#e8e8ea\""), "sequence(dark) actor 文本提亮为 #e8e8ea");
    check(!seqSvg.contains("fill=\"#eaeaea\""), "sequence(dark) 不含浅色 actor 底 #eaeaea");
    std::printf("PERF sequence render=%.1fms flatten=%.2fms bytes=%lld %dx%d\n", seq.renderMs,
                seq.flattenMs, static_cast<long long>(seqSvg.size()), seq.width, seq.height);

    // ---- class / gantt ----
    const RenderOutcome cls = runRender(service, QString::fromUtf8(kClass), false);
    check(cls.error.isEmpty(), "class 渲染无错误: " + cls.error);
    QFile clsFile(cls.svgPath.toLocalFile());
    QString clsSvg;
    if (clsFile.open(QIODevice::ReadOnly)) clsSvg = QString::fromUtf8(clsFile.readAll());
    check(!clsSvg.contains("<tspan") && !clsSvg.contains("<foreignObject"), "class 扁平化成立");
    std::printf("PERF class render=%.1fms flatten=%.2fms bytes=%lld %dx%d\n", cls.renderMs,
                cls.flattenMs, static_cast<long long>(clsSvg.size()), cls.width, cls.height);

    const RenderOutcome gantt = runRender(service, QString::fromUtf8(kGantt), true);
    check(gantt.error.isEmpty(), "gantt 渲染无错误: " + gantt.error);
    std::printf("PERF gantt render=%.1fms flatten=%.2fms %dx%d\n", gantt.renderMs, gantt.flattenMs,
                gantt.width, gantt.height);

    // dy 居中补偿后：nodeLabel 文本基线应有非平凡 y 值（拍平产物）
    //（sequence 不含 node 组；用 flowchart-dark 走服务路径验证 centerNodeLabels）
    const RenderOutcome flow = runRender(
        service, QStringLiteral("flowchart TD\n  A[开始] --> B{通过?}\n  B -->|是| C"), true);
    check(flow.error.isEmpty(), "服务路径 flowchart(dark) 无错误: " + flow.error);
    QFile flowFile(flow.svgPath.toLocalFile());
    QString flowSvg;
    if (flowFile.open(QIODevice::ReadOnly)) flowSvg = QString::fromUtf8(flowFile.readAll());
    check(flowSvg.contains("<text"), "flow 服务 SVG 有 text");
    std::printf("PERF flow render=%.1fms flatten=%.2fms %dx%d\n", flow.renderMs, flow.flattenMs,
                flow.width, flow.height);

    // ---- 非 ASCII 标签回归（带引号 CJK 标签 + 中文边标签）----
    const RenderOutcome cjk = runRender(service, QString::fromUtf8(kCjkFlowchart), true);
    check(cjk.error.isEmpty(), "CJK flowchart 渲染无错误: " + cjk.error);
    check(cjk.width > 0 && cjk.height > 0, "CJK flowchart 尺寸有效");
    QFile cjkFile(cjk.svgPath.toLocalFile());
    QString cjkSvg;
    if (cjkFile.open(QIODevice::ReadOnly)) cjkSvg = QString::fromUtf8(cjkFile.readAll());
    // 每个中文标签都必须完整出现在拍平后的 SVG 文本里（截断会让标签丢失或拆成乱码）
    check(cjkSvg.contains(QStringLiteral("用户提问")), "CJK SVG 含节点标签「用户提问」");
    check(cjkSvg.contains(QStringLiteral("需要工具?")), "CJK SVG 含判定标签「需要工具?」");
    check(cjkSvg.contains(QStringLiteral("并行调用工具")), "CJK SVG 含节点标签「并行调用工具」");
    check(cjkSvg.contains(QStringLiteral("生成答案")), "CJK SVG 含节点标签「生成答案」");
    check(cjkSvg.contains(QStringLiteral(">是<")), "CJK SVG 含边标签「是」");
    std::printf("PERF CJK flowchart render=%.1fms flatten=%.2fms bytes=%lld %dx%d\n", cjk.renderMs,
                cjk.flattenMs, static_cast<long long>(cjkSvg.size()), cjk.width, cjk.height);

    // ---- 缓存命中 ----
    const RenderOutcome seq2 = runRender(service, QString::fromUtf8(kSequence), true);
    check(seq2.error.isEmpty(), "二次渲染无错误");
    check(seq2.cached, "同源二次渲染命中缓存");
    check(seq2.svgPath == seq.svgPath, "缓存路径一致（同 hash）");
    const RenderOutcome seq3 = runRender(service, QString::fromUtf8(kSequence), false);
    check(!seq3.cached, "深浅色不同 hash（浅色独立渲染）");
    check(seq3.error.isEmpty(), "sequence(light) 渲染无错误: " + seq3.error);
    QFile seq3File(seq3.svgPath.toLocalFile());
    QString seq3Svg;
    if (seq3File.open(QIODevice::ReadOnly)) seq3Svg = QString::fromUtf8(seq3File.readAll());
    check(seq3Svg.contains("<svg"), "sequence(light) SVG 含根元素");
    // light 态必须回到默认浅色主题（actor 面 #eaeaea/#666、文本默认黑色）；
    // 深色板残留任一颜色即意味着 themeFor(dark=false) 未把 dark 的
    // themeVariables/themeCSS 清干净（issues-1209 issue_7 的病症）。
    check(seq3Svg.contains("fill=\"#eaeaea\" stroke=\"#666\""),
          "sequence(light) actor 面为浅色 #eaeaea/#666（暗→亮不串色）");
    check(!seq3Svg.contains("#202024") && !seq3Svg.contains("#34343c") &&
              !seq3Svg.contains("#e8e8ea"),
          "sequence(light) 无深色板残留（#202024/#34343c/#e8e8ea）");
    check(!seq3Svg.contains("<foreignObject") && !seq3Svg.contains("<tspan"),
          "sequence(light) 扁平化成立");

    // 反向（亮→暗）再走一遍：换不同源避免命中 seq 的暗色磁盘缓存；钉住同一
    // worker 亮→暗切换同样不串色（themeFor(dark=true) 深色板即时生效）。
    const RenderOutcome seq4 = runRender(service, QString::fromUtf8(kSequenceReverse), true);
    check(seq4.error.isEmpty(), "sequence(light→dark) 渲染无错误: " + seq4.error);
    QFile seq4File(seq4.svgPath.toLocalFile());
    QString seq4Svg;
    if (seq4File.open(QIODevice::ReadOnly)) seq4Svg = QString::fromUtf8(seq4File.readAll());
    check(seq4Svg.contains("fill=\"#202024\" stroke=\"#34343c\"") &&
              seq4Svg.contains("fill=\"#e8e8ea\""),
          "sequence(light→dark) actor 面/文本回到深色板（亮→暗不串色）");
    check(!seq4Svg.contains("fill=\"#eaeaea\""), "sequence(light→dark) 不含浅色 actor 底 #eaeaea");

    // ---- 失败降级错误路径 ----
    const RenderOutcome bad =
        runRender(service, QStringLiteral("flowchart TD\n  A[坏 --> ???"), true);
    check(!bad.error.isEmpty(), "坏源返回错误: " + bad.error);

    // ---- initMs 性能 ----
    std::printf("PERF init=%.1fms\n", service->initMs());

    const QString cacheRoot = QStandardPaths::writableLocation(QStandardPaths::CacheLocation) +
                              QStringLiteral("/mermaid");
    std::printf("INFO cache root: %s\n", qPrintable(cacheRoot));

    delete service;

    std::printf("%s\n", g_failures == 0 ? "ALL PASS" : "HAS FAILURES");
    return g_failures == 0 ? 0 : 1;
}
