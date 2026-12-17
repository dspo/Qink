#include "MockAgent.h"

#include <QDateTime>
#include <QVariantMap>
#include <utility>

#include "boundary/qt_ownership.h"

namespace {

struct TimelineBuilder {
    double t = 0.0;
    QVariantList out;

    void push(QVariantMap ev, double gap = 24.0) {
        t += gap;
        ev.insert(QStringLiteral("at"), t);
        out.append(QVariantMap{
            {QStringLiteral("at"), t},
            {QStringLiteral("ev"), ev},
        });
    }

    void drip(const QString &text, qsizetype chunk, double gap = 24.0) {
        for (qsizetype i = 0; i < text.size(); i += chunk) {
            push(
                QVariantMap{
                    {QStringLiteral("type"), QStringLiteral("message_update")},
                    {QStringLiteral("assistantMessageEvent"),
                     QVariantMap{
                         {QStringLiteral("type"), QStringLiteral("text_delta")},
                         {QStringLiteral("delta"), text.mid(i, chunk)},
                     }},
                },
                gap);
        }
    }

    void think(const QString &text) {
        for (qsizetype i = 0; i < text.size(); i += 5) {
            push(
                QVariantMap{
                    {QStringLiteral("type"), QStringLiteral("message_update")},
                    {QStringLiteral("assistantMessageEvent"),
                     QVariantMap{
                         {QStringLiteral("type"), QStringLiteral("thinking_delta")},
                         {QStringLiteral("delta"), text.mid(i, 5)},
                     }},
                },
                18.0);
        }
    }
};

QVariantMap toolStart(const QString &id, const QString &name, const QString &title) {
    return QVariantMap{
        {QStringLiteral("type"), QStringLiteral("tool_execution_start")},
        {QStringLiteral("toolCallId"), id},
        {QStringLiteral("name"), name},
        {QStringLiteral("title"), title},
    };
}

QVariantMap textUpdate(const QString &delta, bool thinking) {
    return QVariantMap{
        {QStringLiteral("type"), QStringLiteral("message_update")},
        {QStringLiteral("assistantMessageEvent"),
         QVariantMap{
             {QStringLiteral("type"),
              thinking ? QStringLiteral("thinking_delta") : QStringLiteral("text_delta")},
             {QStringLiteral("delta"), delta},
         }},
    };
}

void appendTour(TimelineBuilder &b) {
    b.push(QVariantMap{{QStringLiteral("type"), QStringLiteral("turn_start")},
                       {QStringLiteral("id"), QStringLiteral("T1")},
                       {QStringLiteral("label"), QStringLiteral("渲染管线审查")}},
           0.0);
    b.push(QVariantMap{{QStringLiteral("type"), QStringLiteral("user")},
                       {QStringLiteral("id"), QStringLiteral("u1")},
                       {QStringLiteral("text"),
                        QStringLiteral("帮我审查这段渲染管线，顺便画个流程图和求根公式")},
                       {QStringLiteral("quotesJson"),
                        QStringLiteral(
                            "[{\"text\":\"flush() 与 measure() 的调用顺序决定了滚动是否抖动\","
                            "\"comment\":\"出处？\","
                            "\"source\":{\"rowId\":\"a0\",\"blockId\":\"a0:3\",\"start\":0,"
                            "\"end\":24}}]")}},
           0.0);
    b.push(QVariantMap{{QStringLiteral("type"), QStringLiteral("message_start")},
                       {QStringLiteral("id"), QStringLiteral("a1")}},
           300.0);
    b.think(QStringLiteral(
        "用户要代码审查 + 流程图 + 数学公式。先读渲染管线源码，注意流式重排与缓存策略……"));
    b.push(textUpdate(QString(), false), 200.0);
    b.drip(QStringLiteral(R"(## 渲染管线审查

整体结构**清晰**，但流式路径上有两处值得注意：`flush()` 与 `measure()` 的调用顺序决定了滚动是否抖动。下面按优先级列出：

1. 增量合帧窗口过短，重排频率偏高
2. 高度缓存缺少 LRU 上限
3. 代码块高亮与原文 fallback 之间存在状态抖动

| 位置 | 现状 | 建议 |
| --- | --- | --- |
| flush 窗口 | 16ms | 40ms 合帧 |
| 高度缓存 | 无上限 | LRU 4000 |
| 高亮切换 | 双态抖动 | 单态 + 占位 |

> 滚动权只能被真实用户输入夺走——程序化贴底与测高补偿都不算。

)"),
           7, 24.0);
    b.drip(QStringLiteral(R"(```js
// 流式合帧：只更新 tail 行，解析结果按行缓存
const FLUSH_MS = 40;
function createFlusher(apply) {
  let pending = "";
  let timer = null;
  return function push(delta) {
    pending += delta;
    if (timer !== null) return;
    timer = setTimeout(() => {
      const batch = pending;
      pending = "";
      timer = null;
      apply(batch); // 单帧增量 > 600 字符判定非 live，整条不动画
    }, FLUSH_MS);
  };
}
```

流程如下：

)"),
           7, 24.0);
    b.drip(QStringLiteral(R"(```mermaid
flowchart TD
  A[事件到达] --> B{合帧窗口内?}
  B -->|是| C[累积 delta]
  C --> B
  B -->|否| D[解析 markdown 块]
  D --> E[只更新 tail 行]
  E --> F{跟随权在手?}
  F -->|是| G[程序化贴底]
  F -->|否| H[保持阅读位置]
```

求根公式：

)"),
           7, 24.0);
    b.drip(QStringLiteral(R"($$
x = \frac{-b \pm \sqrt{b^2 - 4ac}}{2a}
$$

结论：合帧窗口与滚动权状态机是流式体验的两个承重墙。
)"),
           7, 24.0);
    b.push(QVariantMap{{QStringLiteral("type"), QStringLiteral("message_end")}}, 100.0);
    b.push(toolStart(QStringLiteral("t1"), QStringLiteral("bash"),
                     QStringLiteral("bun test src/render")),
           200.0);
    b.push(
        QVariantMap{
            {QStringLiteral("type"), QStringLiteral("tool_execution_update")},
            {QStringLiteral("toolCallId"), QStringLiteral("t1")},
            {QStringLiteral("delta"), QStringLiteral("\x1b[32m✓\x1b[0m flush 合帧 (3 ms)\n"
                                                     "\x1b[32m✓\x1b[0m 滚动权状态机 (1 ms)\n"
                                                     "\x1b[33m!\x1b[0m 高度缓存 LRU 缺失\n"
                                                     "\x1b[31m✗\x1b[0m 高亮双态抖动\n")},
        },
        400.0);
    b.push(
        QVariantMap{
            {QStringLiteral("type"), QStringLiteral("tool_execution_end")},
            {QStringLiteral("toolCallId"), QStringLiteral("t1")},
            {QStringLiteral("status"), QStringLiteral("failed")},
            {QStringLiteral("meta"),
             QVariantMap{{QStringLiteral("exitCode"), 1}, {QStringLiteral("totalLines"), 4}}},
        },
        300.0);
    b.push(toolStart(QStringLiteral("t2"), QStringLiteral("edit"),
                     QStringLiteral("src/render/flush.ts")),
           200.0);
    b.push(
        QVariantMap{
            {QStringLiteral("type"), QStringLiteral("tool_execution_end")},
            {QStringLiteral("toolCallId"), QStringLiteral("t2")},
            {QStringLiteral("status"), QStringLiteral("completed")},
            {QStringLiteral("diffText"), QStringLiteral(R"(--- a/src/render/flush.ts
+++ b/src/render/flush.ts
@@ -12,7 +12,7 @@
 const WINDOW = 16;
-const cache = new Map();
+const cache = new LruCache(4000);
 function flush(batch) {
-  highlight(batch).then(render);
+  render(highlightSync(batch));
}
)")},
        },
        500.0);
    b.push(toolStart(QStringLiteral("t3"), QStringLiteral("read"),
                     QStringLiteral("src/render/anchor.ts")),
           200.0);
    b.push(
        QVariantMap{
            {QStringLiteral("type"), QStringLiteral("tool_execution_end")},
            {QStringLiteral("toolCallId"), QStringLiteral("t3")},
            {QStringLiteral("status"), QStringLiteral("completed")},
            {QStringLiteral("output"),
             QStringLiteral("export const EPSILON_PX = 48;\n"
                            "export function canFollow(userIntent, distance) {\n"
                            "  return userIntent ? distance <= EPSILON_PX : true;\n"
                            "}\n")},
        },
        400.0);
    b.push(
        QVariantMap{
            {QStringLiteral("type"), QStringLiteral("subagent")},
            {QStringLiteral("id"), QStringLiteral("s1")},
            {QStringLiteral("name"), QStringLiteral("Explore：高度缓存方案调研")},
            {QStringLiteral("status"), QStringLiteral("completed")},
            {QStringLiteral("children"),
             QVariantList{
                 QVariantMap{
                     {QStringLiteral("kind"), QStringLiteral("tool")},
                     {QStringLiteral("text"), QStringLiteral("grep -r \"heightCache\" src/")}},
                 QVariantMap{
                     {QStringLiteral("kind"), QStringLiteral("assistant")},
                     {QStringLiteral("text"),
                      QStringLiteral("找到 3 处引用，均无上限约束；建议以 turnId 为键做 LRU。")}},
                 QVariantMap{{QStringLiteral("kind"), QStringLiteral("tool")},
                             {QStringLiteral("text"),
                              QStringLiteral("read src/render/timeline.tsx:80-140")}},
             }},
        },
        300.0);
    b.push(
        QVariantMap{
            {QStringLiteral("type"), QStringLiteral("workflow")},
            {QStringLiteral("id"), QStringLiteral("w1")},
            {QStringLiteral("name"), QStringLiteral("渲染修复流水线")},
            {QStringLiteral("nodes"),
             QVariantList{
                 QVariantMap{{QStringLiteral("label"), QStringLiteral("解析")},
                             {QStringLiteral("status"), QStringLiteral("completed")}},
                 QVariantMap{{QStringLiteral("label"), QStringLiteral("合帧")},
                             {QStringLiteral("status"), QStringLiteral("completed")}},
                 QVariantMap{{QStringLiteral("label"), QStringLiteral("高亮")},
                             {QStringLiteral("status"), QStringLiteral("running")}},
                 QVariantMap{{QStringLiteral("label"), QStringLiteral("贴底")},
                             {QStringLiteral("status"), QStringLiteral("pending")}},
                 QVariantMap{{QStringLiteral("label"), QStringLiteral("验收")},
                             {QStringLiteral("status"), QStringLiteral("pending")}},
             }},
        },
        300.0);
    b.push(QVariantMap{{QStringLiteral("type"), QStringLiteral("note")},
                       {QStringLiteral("id"), QStringLiteral("n1")},
                       {QStringLiteral("severity"), QStringLiteral("info")},
                       {QStringLiteral("text"),
                        QStringLiteral("上下文已压缩：保留最近 60 行窗口，历史冻结可回捞。")}},
           200.0);
    b.push(QVariantMap{{QStringLiteral("type"), QStringLiteral("turn_end")},
                       {QStringLiteral("id"), QStringLiteral("T1")}},
           0.0);
}

void appendStream(TimelineBuilder &b) {
    b.push(QVariantMap{{QStringLiteral("type"), QStringLiteral("turn_start")},
                       {QStringLiteral("id"), QStringLiteral("T1")},
                       {QStringLiteral("label"), QStringLiteral("流式长文")}},
           0.0);
    b.push(QVariantMap{{QStringLiteral("type"), QStringLiteral("user")},
                       {QStringLiteral("id"), QStringLiteral("u1")},
                       {QStringLiteral("text"),
                        QStringLiteral("慢慢写一篇流式长文，我要观察滚动与重排")}},
           0.0);
    b.push(QVariantMap{{QStringLiteral("type"), QStringLiteral("message_start")},
                       {QStringLiteral("id"), QStringLiteral("a1")}},
           200.0);
    const QString para = QStringLiteral(
        "流式渲染的本质是**增量布局**：每一次 delta 都只应触碰 tail "
        "行的文本与高度，其余行的几何必须保持不变。Qt Quick 的 ListView 以 implicitHeight "
        "驱动滚动范围，因此高度变化天然会推动 "
        "contentHeight；跟随权状态机要做的，是在内容生长时决定「贴底」还是「原地」。所谓贴底，不是"
        "每帧调用 positionViewAtEnd，而是在确认跟随权在手时，把新增高度换算成 contentY "
        "的补偿。用户的一次真实滚轮、一次拖拽，才是夺走跟随权的唯一合法来源；程序化贴底、测高补偿、"
        "delegate 复用回收，都不具备这个资格。离底超过 48 "
        "像素，「回到底部」按钮浮现；点它，跟随权归还，视图平滑吸底。这段文字会持续生长，用来观察合"
        "帧窗口、重排频率与滚动补偿三者是否协调。中日韩混排 English words "
        "与标点，检验断行与字距。");
    for (int round = 0; round < 4; ++round) {
        b.drip(para + QStringLiteral("\n\n"), 3, 24.0);
        if (round == 1) {
            b.drip(QStringLiteral(R"(```python
def anchor(following, distance, user_intent):
    if user_intent:
        return distance <= 48
    return following  # 程序化移动不夺权
```

)"),
                   5, 24.0);
        }
    }
    b.push(QVariantMap{{QStringLiteral("type"), QStringLiteral("message_end")}}, 100.0);
    b.push(QVariantMap{{QStringLiteral("type"), QStringLiteral("turn_end")},
                       {QStringLiteral("id"), QStringLiteral("T1")}},
           0.0);
}

void appendStress(TimelineBuilder &b) {
    for (int i = 0; i < 60; ++i) {
        const QString num = QString::number(i);
        b.push(QVariantMap{{QStringLiteral("type"), QStringLiteral("turn_start")},
                           {QStringLiteral("id"), QStringLiteral("T") + num},
                           {QStringLiteral("label"),
                            QStringLiteral("第 ") + num + QStringLiteral(" 轮")}},
               0.0);
        b.push(QVariantMap{{QStringLiteral("type"), QStringLiteral("user")},
                           {QStringLiteral("id"), QStringLiteral("u") + num},
                           {QStringLiteral("text"), QStringLiteral("第 ") + num +
                                                        QStringLiteral(" 轮：检查模块 ") + num +
                                                        QStringLiteral(" 的边界条件")}},
               0.0);
        b.push(QVariantMap{{QStringLiteral("type"), QStringLiteral("message_start")},
                           {QStringLiteral("id"), QStringLiteral("a") + num}},
               0.0);
        b.push(textUpdate(QStringLiteral("模块 ") + num +
                              QStringLiteral(" 的边界条件已检查：空输入、单元素、满缓存三种路径"
                                             "均覆盖。\n\n```js\nconst edge") +
                              num +
                              QStringLiteral(" = (n) => n <= 1 ? base(n) : recurse(n - 1);\n```\n"),
                          false),
               0.0);
        b.push(QVariantMap{{QStringLiteral("type"), QStringLiteral("message_end")}}, 0.0);
        b.push(toolStart(QStringLiteral("t") + num, QStringLiteral("bash"),
                         QStringLiteral("test module ") + num),
               0.0);
        b.push(
            QVariantMap{
                {QStringLiteral("type"), QStringLiteral("tool_execution_end")},
                {QStringLiteral("toolCallId"), QStringLiteral("t") + num},
                {QStringLiteral("status"),
                 i % 7 == 0 ? QStringLiteral("failed") : QStringLiteral("completed")},
                {QStringLiteral("output"),
                 QStringLiteral("pass ") + QString::number(i * 3) + QStringLiteral(" / fail ") +
                     (i % 7 == 0 ? QStringLiteral("1") : QStringLiteral("0")) +
                     QStringLiteral("\n")},
            },
            0.0);
        b.push(QVariantMap{{QStringLiteral("type"), QStringLiteral("turn_end")},
                           {QStringLiteral("id"), QStringLiteral("T") + num}},
               0.0);
    }
}

void appendLong(TimelineBuilder &b) {
    b.push(QVariantMap{{QStringLiteral("type"), QStringLiteral("turn_start")},
                       {QStringLiteral("id"), QStringLiteral("T1")},
                       {QStringLiteral("label"), QStringLiteral("超长压测")}},
           0.0);
    b.push(QVariantMap{{QStringLiteral("type"), QStringLiteral("user")},
                       {QStringLiteral("id"), QStringLiteral("u1")},
                       {QStringLiteral("text"),
                        QStringLiteral("给我一份超长代码与长文，压测单行高度")}},
           0.0);
    b.push(QVariantMap{{QStringLiteral("type"), QStringLiteral("message_start")},
                       {QStringLiteral("id"), QStringLiteral("a1")}},
           100.0);
    QString code = QStringLiteral("```cpp\n");
    for (int i = 0; i < 250; ++i) {
        code += QStringLiteral("auto line") + QString::number(i) +
                QStringLiteral(
                    "(int n) -> std::expected<int, Error> { if (n < 0) return "
                    "std::unexpected(Error::range); return n * ") +
                QString::number(i) + QStringLiteral(" }\n");
    }
    code += QStringLiteral("```\n\n");
    QString prose;
    for (int i = 0; i < 30; ++i) {
        prose += QStringLiteral("第 ") + QString::number(i) +
                 QStringLiteral(
                     " 段：长文档用于检验单条消息内部的块拆分与高度测量。每一段都足够长，"
                     "能够触发换行与多行布局，从而让 delegate 复用池在快速滚动时会回收"
                     "这些重型 delegate，重新挂载时必须依靠缓存的解析结果避免重复解析 "
                     "markdown 与重复着色代码块。中日韩混排与 English prose 交替出现，"
                     "检验字体回退与断行策略在不同书写系统下的一致性。\n\n");
    }
    b.push(textUpdate(prose + code, false), 0.0);
    b.push(QVariantMap{{QStringLiteral("type"), QStringLiteral("message_end")}}, 0.0);
    b.push(QVariantMap{{QStringLiteral("type"), QStringLiteral("turn_end")},
                       {QStringLiteral("id"), QStringLiteral("T1")}},
           0.0);
}

void appendWave3h(TimelineBuilder &b) {
    b.push(QVariantMap{{QStringLiteral("type"), QStringLiteral("turn_start")},
                       {QStringLiteral("id"), QStringLiteral("T1")},
                       {QStringLiteral("label"), QStringLiteral("P3-H 验收")}},
           0.0);
    b.push(QVariantMap{{QStringLiteral("type"), QStringLiteral("user")},
                       {QStringLiteral("id"), QStringLiteral("u1")},
                       {QStringLiteral("text"),
                        QStringLiteral("调研高度缓存方案，把计划列成清单，并派子代理核对引用点")}},
           0.0);
    b.push(QVariantMap{{QStringLiteral("type"), QStringLiteral("message_start")},
                       {QStringLiteral("id"), QStringLiteral("a1")}},
           200.0);
    b.drip(QStringLiteral("先建清单，再派子代理核对 `heightCache` 的引用点，最后汇总结论。\n\n"), 6,
           20.0);
    b.push(QVariantMap{{QStringLiteral("type"), QStringLiteral("message_end")}}, 100.0);
    b.push(toolStart(QStringLiteral("tw1"), QStringLiteral("todo_write"),
                     QStringLiteral("更新任务清单")),
           200.0);
    b.push(
        QVariantMap{
            {QStringLiteral("type"), QStringLiteral("tool_execution_end")},
            {QStringLiteral("toolCallId"), QStringLiteral("tw1")},
            {QStringLiteral("status"), QStringLiteral("completed")},
            {QStringLiteral("meta"),
             QVariantMap{
                 {QStringLiteral("todos"),
                  QVariantList{
                      QVariantMap{
                          {QStringLiteral("content"), QStringLiteral("列出渲染管线审查要点")},
                          {QStringLiteral("status"), QStringLiteral("completed")}},
                      QVariantMap{{QStringLiteral("content"),
                                   QStringLiteral("核对 heightCache 引用点（子代理）")},
                                  {QStringLiteral("status"), QStringLiteral("in_progress")},
                                  {QStringLiteral("activeForm"),
                                   QStringLiteral("正在核对 heightCache 引用点")}},
                      QVariantMap{{QStringLiteral("content"), QStringLiteral("汇总缓存策略建议")},
                                  {QStringLiteral("status"), QStringLiteral("pending")}},
                  }},
             }},
        },
        300.0);
    b.push(toolStart(QStringLiteral("tk1"), QStringLiteral("task"),
                     QStringLiteral("委派：核对 heightCache 引用点")),
           200.0);
    b.push(
        QVariantMap{
            {QStringLiteral("type"), QStringLiteral("subagent_start")},
            {QStringLiteral("childSessionId"), QStringLiteral("child-1")},
            {QStringLiteral("subagentType"), QStringLiteral("explore")},
            {QStringLiteral("promptChars"), 96},
            {QStringLiteral("promptExcerpt"),
             QStringLiteral(
                 "在 src/render 下核对 heightCache 的全部引用点，评估无上限 Map 的风险")},
        },
        200.0);
    b.push(
        QVariantMap{
            {QStringLiteral("type"), QStringLiteral("subagent_progress")},
            {QStringLiteral("childSessionId"), QStringLiteral("child-1")},
            {QStringLiteral("turn"), 1},
            {QStringLiteral("tools"), QVariantList{QStringLiteral("grep")}},
            {QStringLiteral("textChars"), 0},
            {QStringLiteral("textExcerpt"), QString()},
        },
        300.0);
    b.push(
        QVariantMap{
            {QStringLiteral("type"), QStringLiteral("subagent_progress")},
            {QStringLiteral("childSessionId"), QStringLiteral("child-1")},
            {QStringLiteral("turn"), 2},
            {QStringLiteral("tools"), QVariantList{QStringLiteral("read")}},
            {QStringLiteral("textChars"), 84},
            {QStringLiteral("textExcerpt"),
             QStringLiteral("找到 3 处引用，均无上限约束；flush 路径每次插入不淘汰，"
                            "长会话内存线性增长。")},
        },
        300.0);
    b.push(
        QVariantMap{
            {QStringLiteral("type"), QStringLiteral("subagent_end")},
            {QStringLiteral("childSessionId"), QStringLiteral("child-1")},
            {QStringLiteral("subagentType"), QStringLiteral("explore")},
            {QStringLiteral("turns"), 2},
            {QStringLiteral("isError"), false},
            {QStringLiteral("usage"), QVariantMap{{QStringLiteral("inputTokens"), 1200},
                                                  {QStringLiteral("outputTokens"), 210}}},
            {QStringLiteral("summary"),
             QStringLiteral("3 处引用均无上限；建议以 turnId 为键做 LRU（4000 上限），"
                            "flush 路径插入时惰性淘汰。")},
        },
        400.0);
    b.push(
        QVariantMap{
            {QStringLiteral("type"), QStringLiteral("tool_execution_end")},
            {QStringLiteral("toolCallId"), QStringLiteral("tk1")},
            {QStringLiteral("status"), QStringLiteral("completed")},
            {QStringLiteral("output"),
             QStringLiteral("3 处引用均无上限；建议以 turnId 为键做 LRU（4000 上限）。")},
        },
        200.0);
    b.push(QVariantMap{{QStringLiteral("type"), QStringLiteral("turn_end")},
                       {QStringLiteral("id"), QStringLiteral("T1")}},
           0.0);
}

}  // namespace

QObject *MockAgent::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<MockAgent>();
}

MockAgent::MockAgent(QObject *parent) : QObject(parent) {}

QVariantList MockAgent::timeline(const QString &scenario) const {
    TimelineBuilder b;
    if (scenario == QLatin1String("tour")) {
        appendTour(b);
    } else if (scenario == QLatin1String("stream")) {
        appendStream(b);
    } else if (scenario == QLatin1String("stress")) {
        appendStress(b);
    } else if (scenario == QLatin1String("long")) {
        appendLong(b);
    } else if (scenario == QLatin1String("wave3h")) {
        appendWave3h(b);
    }
    return b.out;
}

QVariantList MockAgent::entries(const QString &scenario) const {
    if (scenario == QLatin1String("todo-restore")) {
        return {
            QVariantMap{{QStringLiteral("type"), QStringLiteral("turn_start")},
                        {QStringLiteral("id"), QStringLiteral("T1")},
                        {QStringLiteral("label"), QStringLiteral("恢复的会话")},
                        {QStringLiteral("at"), 0.0}},
            QVariantMap{
                {QStringLiteral("type"), QStringLiteral("user")},
                {QStringLiteral("id"), QStringLiteral("u1")},
                {QStringLiteral("text"), QStringLiteral("调研高度缓存方案，把计划列成清单")},
                {QStringLiteral("at"), 0.0}},
            QVariantMap{{QStringLiteral("type"), QStringLiteral("message")},
                        {QStringLiteral("role"), QStringLiteral("assistant")},
                        {QStringLiteral("rowSeq"), 3},
                        {QStringLiteral("text"), QStringLiteral("已把调研计划整理为任务清单。")},
                        {QStringLiteral("at"), 0.0}},
            QVariantMap{
                {QStringLiteral("type"), QStringLiteral("custom")},
                {QStringLiteral("customType"), QStringLiteral("todo")},
                {QStringLiteral("rowSeq"), 4},
                {QStringLiteral("data"),
                 QVariantMap{
                     {QStringLiteral("items"),
                      QVariantList{
                          QVariantMap{
                              {QStringLiteral("content"), QStringLiteral("列出渲染管线审查要点")},
                              {QStringLiteral("status"), QStringLiteral("completed")}},
                          QVariantMap{{QStringLiteral("content"),
                                       QStringLiteral("核对 heightCache 引用点（子代理）")},
                                      {QStringLiteral("status"), QStringLiteral("in_progress")},
                                      {QStringLiteral("activeForm"),
                                       QStringLiteral("正在核对 heightCache 引用点")}},
                          QVariantMap{
                              {QStringLiteral("content"), QStringLiteral("汇总缓存策略建议")},
                              {QStringLiteral("status"), QStringLiteral("pending")}},
                      }},
                 }},
                {QStringLiteral("at"), 0.0},
            },
        };
    }
    QVariantList out;
    const QVariantList tl = timeline(scenario);
    out.reserve(tl.size());
    for (const QVariant &item : tl) out.append(item.toMap().value(QStringLiteral("ev")).toMap());
    return out;
}

QVariantList MockAgent::replyTurn(const QString &text) const {
    TimelineBuilder b;
    const auto push = [&b](QVariantMap ev, double gap = 24.0) { b.push(std::move(ev), gap); };
    const QString msgId =
        QStringLiteral("r") + QString::number(QDateTime::currentMSecsSinceEpoch());
    push(QVariantMap{{QStringLiteral("type"), QStringLiteral("message_start")},
                     {QStringLiteral("id"), msgId}},
         120.0);
    const QString thinking = QStringLiteral("收到「") + text + QStringLiteral("」，组织要点…");
    for (int i = 0; i < 6; ++i) push(textUpdate(thinking, true), 18.0);
    b.drip(QStringLiteral("已收到你的消息（mock 应答）：") + text +
               QStringLiteral("\n\nP1 阶段这是 mock 后端的固定回声；总装后由真后端接手。"),
           6, 24.0);
    push(QVariantMap{{QStringLiteral("type"), QStringLiteral("message_end")}}, 100.0);
    return b.out;
}
