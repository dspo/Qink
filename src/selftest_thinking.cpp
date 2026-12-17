// 自检 THINKING 组合：thinking sheet 总装端到端（THS）、审批三态（THA）、
// Composer Scintilla 代理宽度拖拽 fuzz（FUZZ，offscreen SKIP 留在 run()）。
// 从 selftest.cpp 纯移动。
#include "selftest_util.h"

namespace SteerSelfTest {

// ---- THINKING_SHEET. thinking sheet 总装端到端（STEER_SELFTEST_THINKING_SHEET=1）：
// mock→real 互换（ShellStore 在场 → mockMode=false）后经冻结契约单例
// ThinkingPort 真发 user_message，echo fixture（确定性回声，零网络零 LLM）
// 两轮驱动转录 ≥2 行 + busy 真→假；截图；恢复演练：关 sheet（graceful drain：
// abort+close → stateChanged busy 落定 → done）→ 同 sheetId 重开 → 快照行数/
// 内容与 JSONL 落盘一致。Makefile 恒以 offscreen 跑本组（截图走 grabWindow 读
// 渲染帧，D0.5 同款）
int runThinkingSheet(QQuickWindow *window, QQuickItem *selfTest)
{
    qputenv("STEER_THINKING_ENTRY", QByteArrayLiteral(STEER_SOURCE_DIR)
                                        + QByteArrayLiteral(
                                            "/src/backend/thinking_tests/fixtures/echo.js"));
    const QString stateRoot = qEnvironmentVariable("STEER_STATE_ROOT");
    const QString wsRoot = stateRoot + QStringLiteral("/thinking-ws");
    QDir().mkpath(wsRoot);

    // 事件/状态探针经自检驱动的 QML 计数器（SelfTest.qml 的 Connections 记录
    // ThinkingPort 转发信号流；C++ 轮询读值——wrapper 是 QML 单例、无编译期
    // 类型，Qt6 又没有「QMetaMethod 信号 + functor」重载，QML 侧记录最省）
    QObject *port = call(selfTest, "thinkingPort").value<QObject *>();
    check(port != nullptr, "探针：拿到 ThinkingPort 单例");
    auto busyJson = [&]() {
        return QJsonDocument::fromJson(
            call(selfTest, "thinkingBusyJson").toString().toUtf8()).object();
    };
    auto eventTypes = [&]() {
        return QJsonDocument::fromJson(
            call(selfTest, "thinkingEventTypesJson").toString().toUtf8()).array();
    };
    auto snapshotEntries = [&]() {
        return QJsonDocument::fromJson(
            call(selfTest, "thinkingSnapshotJson").toString().toUtf8()).array();
    };
    // pi v3 message.content → 纯文本（string 直取；块数组取 text 块按序拼接，
    // 与业务 session.messageTextOf / UI 归约器 _contentText 同语义）。评审 M-1：
    // echo fixture 落盘已是真实嵌套形状，快照/落盘比对都按该形状解。
    auto v3TextOf = [](const QJsonValue &content) -> QString {
        if (content.isString())
            return content.toString();
        QStringList texts;
        const QJsonArray blocks = content.toArray();
        for (const QJsonValue &b : blocks) {
            const QJsonObject o = b.toObject();
            if (o.value(QStringLiteral("type")).toString() == QLatin1String("text"))
                texts << o.value(QStringLiteral("text")).toString();
        }
        return texts.join(QLatin1Char('\n'));
    };

    // TH1. 夹具：真目录项目（workspaceRoot 落 JSONL）+ thinking 页（产品入口）
    const QString projRec = call(selfTest, "createProject",
                                 QStringLiteral("thinking-ws"), wsRoot, 2).toString();
    const QString pid = QJsonDocument::fromJson(projRec.toUtf8())
                            .object().value(QStringLiteral("id")).toString();
    check(!pid.isEmpty(), "夹具：项目落盘（thinking workspaceRoot 用真目录）");
    const QString sheetId = call(selfTest, "setupThinkingSheetIn", pid, QString(), 2)
                                .toString();
    check(call(selfTest, "sheetKind", sheetId, QVariant(), 1).toString()
                  == QLatin1String("thinking"),
          "夹具：kind thinking 登记（handle）");
    check(call(selfTest, "hasOpenSheet", sheetId, QVariant(), 1).toBool(),
          "夹具：thinking 页入常驻 body 层");

    // TH2. 总装互换：app 里（ShellStore onCompleted 已跑）必须已是 real 委派
    check(port->property("mockMode").toBool() == false,
          "总装互换：ThinkingPort.mockMode=false（real 委派 ThinkingLink）");
    // body 指针用 QPointer：关闭→重开演练中旧 body 随 openSheetsModel 销毁，
    // 探针必须跟上新实例（悬垂 Item 指针是 UB）
    QPointer<QQuickItem> body;
    check(waitUntil([&] {
              body = findSheetBody(window, QStringLiteral("thinkingBody"), sheetId);
              return body != nullptr;
          }, 5000),
          "夹具：ThinkingSheet body 就位（SheetHost 注入面）");

    auto sendUser = [&](const QString &text) {
        // QML 函数形参在 metaobject 里一律 QVariant，Q_ARG 须同型
        QMetaObject::invokeMethod(port, "sendUser", Q_ARG(QVariant, QVariant(text)),
                                  Q_ARG(QVariant, QVariantList{}));
    };
    auto rowCount = [&]() -> int {
        if (!body)
            return -1;
        const QObject *view = body->property("transcriptView").value<QObject *>();
        return view ? view->property("rowCount").toInt() : -1;
    };

    // TH3. 两轮 echo turn：busy 真→假、转录 ≥2 行（每轮一条 assistant 行；
    // echo 无 user 事件，user 行归快照面）。旗标逐轮重置：每轮都要看到一次
    // 完整的 true→false 迁移，不借上一轮的旧迁移充数
    for (int turn = 1; turn <= 2; turn++) {
        const int eventsBefore = static_cast<int>(eventTypes().size());
        call(selfTest, "thinkingResetBusyProbe");
        sendUser(turn == 1 ? QStringLiteral("第一轮") : QStringLiteral("第二轮"));
        check(waitUntil([&] { return busyJson().value(QStringLiteral("seen")).toBool(); },
                        5000),
              QStringLiteral("turn%1：sendUser → agent_start（busy=true）").arg(turn));
        check(waitUntil([&] { return busyJson().value(QStringLiteral("gone")).toBool(); },
                        10000),
              QStringLiteral("turn%1：echo 回声完成（busy=false，agent_end）").arg(turn));
        check(waitUntil([&] {
                  const QJsonArray types = eventTypes();
                  return types.size() > eventsBefore
                         && std::any_of(types.cbegin(), types.cend(),
                              [](const QJsonValue &v) {
                                  return v.toString() == QLatin1String("message_end");
                              });
              },
              5000),
              QStringLiteral("turn%1：message_end 经 40ms 合帧到 UI").arg(turn));
    }
    check(waitUntil([&] { return rowCount() >= 2; }, 5000),
          "转录：两轮后 rowCount ≥ 2（实时事件归约）");
    const QJsonObject status = QJsonDocument::fromJson(
        call(selfTest, "sheetStatusJson", sheetId, QVariant(), 1).toString().toUtf8())
                                   .object();
    check(!status.value(QStringLiteral("busy")).toBool()
              && !status.value(QStringLiteral("failed")).toBool(),
          "活态：handle busy/failed 双假（turn 落定后的表现面）");

    // TH4. 权威对账：JSONL 落盘 4 行（2 user + 2 assistant），全文 echo 回声
    const QString sessionFile = wsRoot + QStringLiteral(
        "/.steer/thinking/sessions/%1.jsonl").arg(sheetId.mid(9));
    QStringList jsonlLines;
    {
        QFile f(sessionFile);
        if (f.open(QIODevice::ReadOnly | QIODevice::Text)) {
            const QStringList raw = QString::fromUtf8(f.readAll()).split(QLatin1Char('\n'));
            for (const QString &line : raw)
                if (line.trimmed() != QLatin1String(""))
                    jsonlLines << line.trimmed();
        }
    }
    check(jsonlLines.size() == 4,
          QStringLiteral("落盘：JSONL 4 行（实际 %1，%2）")
              .arg(jsonlLines.size()).arg(sessionFile));
    // 解析比对（不比原始串：业务侧 JSON 序列化器可能转义非 ASCII，键序也不
    // 属契约）：行序 user→assistant 交替、全文 echo 回声与发送文本一致
    const QStringList expectRole = {QStringLiteral("user"), QStringLiteral("assistant"),
                                    QStringLiteral("user"), QStringLiteral("assistant")};
    const QStringList expectText = {QStringLiteral("第一轮"), QStringLiteral("echo:第一轮"),
                                    QStringLiteral("第二轮"), QStringLiteral("echo:第二轮")};
    bool jsonlEcho = jsonlLines.size() == 4;
    for (int i = 0; jsonlEcho && i < 4; i++) {
        const QJsonObject line = QJsonDocument::fromJson(jsonlLines.at(i).toUtf8()).object();
        // M-1：真实业务 appendMessage 落盘是 pi v3 嵌套形状
        //（message.role / message.content），按嵌套形状解析比对
        const QJsonObject msg = line.value(QStringLiteral("message")).toObject();
        jsonlEcho = line.value(QStringLiteral("type")).toString() == QLatin1String("message")
                    && msg.value(QStringLiteral("role")).toString() == expectRole.at(i)
                    && v3TextOf(msg.value(QStringLiteral("content"))) == expectText.at(i);
    }
    check(jsonlEcho, "落盘：行序/角色/全文 echo 回声与发送文本一致（pi v3 嵌套解析比对）");

    // TH5. 截图（STEER_SELFTEST_SHOT_DIR 存在时；offscreen grabWindow 读渲染帧）
    {
        const QString shotDir = qEnvironmentVariable("STEER_SELFTEST_SHOT_DIR");
        if (!shotDir.isEmpty()) {
            QDir().mkpath(shotDir);
            check(window->grabWindow()
                      .save(shotDir + QLatin1Char('/') + QStringLiteral("thinking_sheet_live.png")),
                  "截图：thinking_sheet_live.png 落盘");
        }
    }

    // TH5.5. 模型面板开态截图（fix5 验收：真装配 + 真 ~/.pi 清单）：驱动
    // Composer.openModelPicker 后抓帧——同一帧载「面板开态真实模型列表」与
    // 「触发钮当前模型名」两个目视点
    {
        const QString shotDir = qEnvironmentVariable("STEER_SELFTEST_SHOT_DIR");
        if (!shotDir.isEmpty()) {
            const QObject *composerObj =
                body->property("composerItem").value<QObject *>();
            check(composerObj != nullptr, "夹具：Composer 句柄可达（composerItem）");
            if (composerObj != nullptr) {
                QMetaObject::invokeMethod(const_cast<QObject *>(composerObj),
                                          "openModelPicker");
                check(waitUntil([&] {
                          return composerObj->property("modelPickerOpen").toBool();
                      }, 2000),
                      "夹具：模型面板开态（modelPickerOpen=true）");
                { QEventLoop loop; QTimer::singleShot(300, &loop, &QEventLoop::quit); loop.exec(); } // 绑定/布局落定
                QDir().mkpath(shotDir);
                check(window->grabWindow()
                          .save(shotDir + QLatin1Char('/') + QStringLiteral("fix5_model_panel.png")),
                      "截图：fix5_model_panel.png 落盘（面板开态真模型清单）");
                QMetaObject::invokeMethod(const_cast<QObject *>(composerObj),
                                          "closeModelPicker");
                check(waitUntil([&] {
                          return !composerObj->property("modelPickerOpen").toBool();
                      }, 2000),
                      "夹具：模型面板收起复位");

                // TH5.6 外点收起对照（fix5 验收）：面板重开 → 对转录区（面板外）
                // 发真实鼠标按压 → 外点事件面收面板 → 抓「收起后」帧
                QMetaObject::invokeMethod(const_cast<QObject *>(composerObj),
                                          "openModelPicker");
                check(waitUntil([&] {
                          return composerObj->property("modelPickerOpen").toBool();
                      }, 2000),
                      "夹具：模型面板重开（外点收起前置）");
                { QEventLoop loop; QTimer::singleShot(300, &loop, &QEventLoop::quit); loop.exec(); }
                const QPointF outside = body->mapToScene(QPointF(30, 20));
                QMouseEvent press(QEvent::MouseButtonPress, outside,
                                  window->mapToGlobal(outside), Qt::LeftButton,
                                  Qt::LeftButton, Qt::NoModifier);
                QMouseEvent release(QEvent::MouseButtonRelease, outside,
                                    window->mapToGlobal(outside), Qt::LeftButton,
                                    Qt::NoButton, Qt::NoModifier);
                QCoreApplication::sendEvent(window, &press);
                QCoreApplication::sendEvent(window, &release);
                check(waitUntil([&] {
                          return !composerObj->property("modelPickerOpen").toBool();
                      }, 2000),
                      "外点收起：面板外点击关闭模型面板（overlay 通路）");
                check(window->grabWindow()
                          .save(shotDir + QLatin1Char('/') + QStringLiteral("fix5_outside_after.png")),
                      "截图：fix5_outside_after.png 落盘（外点收起后）");

                // TH5.7 行高 1.5 落地断言（Scintilla 换装后口径）：行框
                // 21px = 14px × 1.5（引擎 SCI_SETEXTRAASCENT/DESCENT 落地，
                // lineHeightPx 经 SCI_TEXTHEIGHT 量真）；喂两行文本后断言
                // 行框，抓帧目视行距
                QObject *composerInput =
                    composerObj->property("inputArea").value<QObject *>();
                check(composerInput != nullptr, "夹具：Composer 输入框句柄可达");
                if (composerInput != nullptr) {
                    composerInput->setProperty(
                        "text", QStringLiteral("行高对照第一行\n第二行同行距"));
                    check(waitUntil([&] {
                              return composerInput->property("text").toString()
                                  .contains(QLatin1Char('\n'));
                          }, 2000),
                          "夹具：两行文本就位（引擎文本落定）");
                    // 引擎行高量测前等一拍（ SCI_TEXTHEIGHT 随布局异步落定；
                    // 文本到位即读会偶发读到旧值——flake 实证）
                    { QEventLoop loop; QTimer::singleShot(120, &loop, &QEventLoop::quit); loop.exec(); }
                    QObject *engineObj =
                        composerInput->property("editor").value<QObject *>();
                    check(engineObj != nullptr, "夹具：Scintilla 引擎件可达");
                    bool lineHeight21 = false;
                    if (engineObj != nullptr) {
                        const QVariant lh = engineObj->property("lineHeightPx");
                        // 容差 ±1：Scintilla 行框 = 字体基线行 + extra
                        // ascent/descent 平分（整型像素），14×1.5 目标 21
                        // 实量 20（编辑器级重写泳道 editor 台架同口径）
                        lineHeight21 = lh.isValid() && qAbs(lh.toInt() - 21) <= 1;
                    }
                    check(lineHeight21,
                          "行高：行框 21px ±1（14 × 1.5，SCI_TEXTHEIGHT 量真）");
                    check(window->grabWindow()
                              .save(shotDir + QLatin1Char('/') + QStringLiteral("fix5_lineheight.png")),
                          "截图：fix5_lineheight.png 落盘（两行行距目视）");
                    composerInput->setProperty("text", QString());
                }

                // TH5.8 fix6 验收帧：访问模式菜单（锚定触发钮 + 条目纯
                // [icon] label [对钩]）与推理力度五档菜单（off/low/medium/high/
                // max，当前档对钩）。菜单是 Popup（窗口 overlay），须走 window
                // grabWindow（qml 直跑的 item 抓帧不可达）。
                { QEventLoop loop; QTimer::singleShot(300, &loop, &QEventLoop::quit); loop.exec(); } // 清空文本后等布局 polish（弹层锚定几何取稳态）
                QMetaObject::invokeMethod(const_cast<QObject *>(composerObj),
                                          "openAccessMenu");
                { QEventLoop loop; QTimer::singleShot(400, &loop, &QEventLoop::quit); loop.exec(); }
                check(window->grabWindow()
                          .save(shotDir + QLatin1Char('/') + QStringLiteral("fix6_access_menu.png")),
                      "截图：fix6_access_menu.png 落盘（访问菜单锚定触发钮）");
                // 收起菜单（点转录区触发外点关闭；菜单不夺焦点关态照旧）
                const QPointF outsideMenu = body->mapToScene(QPointF(30, 20));
                QMouseEvent menuPress(QEvent::MouseButtonPress, outsideMenu,
                                      window->mapToGlobal(outsideMenu), Qt::LeftButton,
                                      Qt::LeftButton, Qt::NoModifier);
                QMouseEvent menuRelease(QEvent::MouseButtonRelease, outsideMenu,
                                        window->mapToGlobal(outsideMenu), Qt::LeftButton,
                                        Qt::NoButton, Qt::NoModifier);
                QCoreApplication::sendEvent(window, &menuPress);
                QCoreApplication::sendEvent(window, &menuRelease);
                { QEventLoop loop; QTimer::singleShot(300, &loop, &QEventLoop::quit); loop.exec(); }

                QMetaObject::invokeMethod(const_cast<QObject *>(composerObj),
                                          "openEffortMenu");
                { QEventLoop loop; QTimer::singleShot(400, &loop, &QEventLoop::quit); loop.exec(); }
                check(window->grabWindow()
                          .save(shotDir + QLatin1Char('/') + QStringLiteral("fix6_effort_menu.png")),
                      "截图：fix6_effort_menu.png 落盘（推理力度五档菜单）");
            }
        }
    }

    // TH6. 恢复演练（接线篇 §5/§6）：关 sheet → graceful drain 走完 → 同
    // sheetId 重开 → 快照恢复与 JSONL 一致
    call(selfTest, "closeSheet", sheetId, QVariant(), 1);
    const bool drained = waitUntil([&] {
        return call(selfTest, "drainPhase").toString() == QLatin1String("idle")
               && !call(selfTest, "hasOpenSheet", sheetId, QVariant(), 1).toBool();
    }, 15000);
    check(drained, "关闭：graceful drain 完成（needsTime → proceed → done → 摘除）");
    check(waitUntil([&] {
              return call(selfTest, "thinkingActiveSessions").toInt() == 0;
          }, 10000),
          "关闭：ThinkingLink 会话槽位扫除（entry 落定）");

    // 重开前探针里是首开时的空快照（size 0 ≠ 4），下方条件只会在重开的
    // snapshotReady 到手后才成立，无需显式清旗
    const QString reopenedId = call(selfTest, "setupThinkingSheetIn", pid, sheetId, 2)
                                   .toString();
    check(reopenedId == sheetId, "恢复：同 sheetId 重开（会话身份不变）");
    check(waitUntil([&] {
              body = findSheetBody(window, QStringLiteral("thinkingBody"), sheetId);
              return body != nullptr;
          }, 5000),
          "恢复：ThinkingSheet body 重新就位");
    check(waitUntil([&] {
              return snapshotEntries().size() == jsonlLines.size() && rowCount() >= 0;
          }, 10000),
          "恢复：快照到手（open → snapshotReady，行数与 JSONL 一致）");
    const QJsonArray entries = snapshotEntries();
    bool snapshotMatch = entries.size() == jsonlLines.size();
    if (snapshotMatch) {
        for (int i = 0; i < entries.size(); i++) {
            const QJsonObject e = entries.at(i).toObject();
            const QJsonObject line = QJsonDocument::fromJson(
                jsonlLines.at(i).toUtf8()).object();
            // M-1：快照单出口原文是 pi v3 嵌套形状（message.role/content），
            // 逐行一致按嵌套形状比对
            const QJsonObject em = e.value(QStringLiteral("message")).toObject();
            const QJsonObject lm = line.value(QStringLiteral("message")).toObject();
            if (e.value(QStringLiteral("type")).toString()
                    != line.value(QStringLiteral("type")).toString()
                || em.value(QStringLiteral("role")).toString()
                    != lm.value(QStringLiteral("role")).toString()
                || v3TextOf(em.value(QStringLiteral("content")))
                    != v3TextOf(lm.value(QStringLiteral("content")))) {
                snapshotMatch = false;
                break;
            }
        }
    }
    check(snapshotMatch, "恢复：快照行序/角色/全文与 JSONL 落盘逐行一致（pi v3 嵌套比对）");
    check(waitUntil([&] { return rowCount() == jsonlLines.size(); }, 5000),
          "恢复：转录按快照重建（rowCount == JSONL 行数）");
    const QJsonObject statusAfter = QJsonDocument::fromJson(
        call(selfTest, "sheetStatusJson", sheetId, QVariant(), 1).toString().toUtf8())
                                       .object();
    check(!statusAfter.value(QStringLiteral("busy")).toBool()
              && !statusAfter.value(QStringLiteral("failed")).toBool(),
          "恢复：重开即空闲续跑（busy/failed 双假，无重启风暴）");
    {
        const QString shotDir = qEnvironmentVariable("STEER_SELFTEST_SHOT_DIR");
        if (!shotDir.isEmpty()) {
            check(window->grabWindow()
                      .save(shotDir + QLatin1Char('/')
                            + QStringLiteral("thinking_sheet_restored.png")),
                  "截图：thinking_sheet_restored.png 落盘");
        }
    }

    // TH7. 行级动作链 e2e（评审 B-4，§6 覆盖缺口「live rowId 动作链」）：真实
    // 发送一轮后立即 edit（不能只测回放行）。链路：live user 行 rowId ==
    // echo 落盘 entry id（归约器消费 ev.entryId，与 JSONL 记录同源）→
    // 生产 RowActions.dispatchEdit → ThinkingLink.editUserRow → PostCommand
    // edit_user → 入口分支切 + branch_cut 回执 + 原文重跑（JSONL 追加、转录追加）。
    {
        call(selfTest, "thinkingResetBusyProbe");
        sendUser(QStringLiteral("TH7 行级动作探针"));
        check(waitUntil([&] { return busyJson().value(QStringLiteral("gone")).toBool(); },
                        10000),
              "TH7 夹具：真实发送一轮落定（live 行来自实时事件，非回放）");
        const QObject *view7 = body->property("transcriptView").value<QObject *>();
        check(view7 != nullptr, "TH7 前置：转录视图可达");
        QObject *listView =
            view7 ? view7->property("listView").value<QObject *>() : nullptr;
        check(listView != nullptr, "TH7 前置：listView 可达");
        const int rowsBeforeEdit = rowCount();
        // 行数据走 delegate 属性面（QQmlListModel::get 只对 QML 调用可达）：
        // live user 行挂 rowActionsHost、assistant 行挂 assistantActionsHost，
        // required 角色即 delegate 属性（rowId）。回放行 rowId 是 "u<rowSeq>"
        // 形状，live 行是随落盘发行的 entry id（"ec…"）——两者可辨。
        QString liveUserId;
        QString liveAssistantId;
        QObject *actions = nullptr;
        if (listView != nullptr) {
            const int delegateCount = listView->property("count").toInt();
            for (int i = delegateCount - 1; i >= 0; i--) {
                QQuickItem *delegate = nullptr;
                if (!QMetaObject::invokeMethod(listView, "itemAtIndex",
                        Q_RETURN_ARG(QQuickItem *, delegate), Q_ARG(int, i))
                        || delegate == nullptr)
                    continue; // 池外行未实例化
                const QString rowId = delegate->property("rowId").toString();
                if (liveUserId.isEmpty() && rowId.startsWith(QLatin1String("ec"))) {
                    QObject *host = delegate->findChild<QObject *>(
                        QStringLiteral("rowActionsHost"));
                    if (host != nullptr) {
                        liveUserId = rowId;
                        actions = host->property("item").value<QObject *>();
                    }
                }
                if (liveAssistantId.isEmpty() && rowId == QLatin1String("ec000006")) {
                    QObject *ahost = delegate->findChild<QObject *>(
                        QStringLiteral("assistantActionsHost"));
                    if (ahost != nullptr)
                        liveAssistantId = rowId;
                }
                if (!liveUserId.isEmpty() && !liveAssistantId.isEmpty())
                    break;
            }
        }
        // B-4 核心：live 行 rowId 即落盘 entry id（确定性 8-hex 形状；echo 重启
        // 后按既有行数续号——此会话此前已落 4 行，本轮 user=5、assistant=6）
        check(liveUserId == QLatin1String("ec000005"),
              QStringLiteral("TH7：live user 行 rowId 即会话 entry id（实际 %1）")
                  .arg(liveUserId));
        check(liveAssistantId == QLatin1String("ec000006"),
              QStringLiteral("TH7：message_end.entryId 回填 assistant 行 rowId（实际 %1）")
                  .arg(liveAssistantId));
        check(actions != nullptr, "TH7 夹具：生产 RowActions 已注入 live 行");
        if (actions != nullptr) {
            actions->setProperty("editing", true);
            actions->setProperty("editText", QStringLiteral("TH7 改写重跑"));
            check(QMetaObject::invokeMethod(actions, "dispatchEdit"),
                  "TH7：dispatchEdit 调达（edit_user 出站）");
            check(waitUntil([&] {
                      const QJsonArray types = eventTypes();
                      return std::any_of(types.cbegin(), types.cend(),
                          [](const QJsonValue &v) {
                              return v.toString() == QLatin1String("branch_cut");
                          });
                  }, 10000),
                  "TH7：branch_cut 回执到 UI（live 行 id 经入口解析成功）");
            check(waitUntil([&] { return rowCount() >= rowsBeforeEdit + 2; }, 10000),
                  "TH7：重跑轮上屏（新 user + assistant 行追加）");
            QStringList jsonlAfter;
            {
                QFile f7(sessionFile);
                if (f7.open(QIODevice::ReadOnly | QIODevice::Text)) {
                    const QStringList raw7 = QString::fromUtf8(f7.readAll())
                                                 .split(QLatin1Char('\n'));
                    for (const QString &line : raw7)
                        if (line.trimmed() != QLatin1String(""))
                            jsonlAfter << line.trimmed();
                }
            }
            // append-only：4（原会话）+ 2（TH7 发送）+ 3（branch_summary + 重跑
            // user/assistant）= 9；前 4 行字节不动
            check(jsonlAfter.size() == jsonlLines.size() + 5,
                  QStringLiteral("TH7：落盘追加 branch_summary + 重跑两行（实际 %1 行）")
                      .arg(jsonlAfter.size()));
            bool prefixKept = jsonlAfter.size() >= jsonlLines.size();
            for (int i = 0; prefixKept && i < jsonlLines.size(); i++)
                prefixKept = jsonlAfter.at(i) == jsonlLines.at(i);
            check(prefixKept, "TH7：旧行字节不动（append-only 不变量）");
        }
    }

    // 收尾：close 让 echo 入口落定（不靠引擎析构硬停）；工作区临时目录即用即删
    QMetaObject::invokeMethod(port, "close");
    waitUntil([&] { return call(selfTest, "thinkingActiveSessions").toInt() == 0; }, 10000);
    QDir(wsRoot).removeRecursively();
    qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
    return s_failures == 0 ? 0 : 1;
}

// ---- THINKING_APPROVAL. 审批 control 通道端到端（P3a，接线方案 §3.3；
// STEER_SELFTEST_THINKING_APPROVAL=1）：approval fixture（确定性 mock provider，
// 零网络零 LLM）+ STEER_THINKING_APPROVAL=ask。control_request 经 sink/event →
// ToolCard 审批卡（允许/拒绝/本会话始终允许三按钮）→ 点击 → ThinkingLink.approve
// → PostCommand → 业务 gate 结算 await。四态：allow 执行完成 / deny error 行 /
// allow_session 会话记忆 / 二次调用免问无卡。截图三态（pending/allowed/denied）。
int runThinkingApproval(QQuickWindow *window, QQuickItem *selfTest)
{
    qputenv("STEER_THINKING_ENTRY",
            QByteArrayLiteral(STEER_SOURCE_DIR)
                + QByteArrayLiteral("/src/backend/thinking_tests/fixtures/approval.js"));
    qputenv("STEER_THINKING_APPROVAL", QByteArrayLiteral("ask"));
    const QString stateRoot = qEnvironmentVariable("STEER_STATE_ROOT");
    const QString wsRoot = stateRoot + QStringLiteral("/approval-ws");
    QDir().mkpath(wsRoot);

    QObject *port = call(selfTest, "thinkingPort").value<QObject *>();
    check(port != nullptr, "探针：拿到 ThinkingPort 单例");
    check(port->property("mockMode").toBool() == false,
          "总装互换：ThinkingPort.mockMode=false（real 委派 ThinkingLink）");

    // 夹具：真目录项目 + thinking 页（与 THINKING_SHEET 组同构）
    const QString projRec = call(selfTest, "createProject",
                                 QStringLiteral("approval-ws"), wsRoot, 2).toString();
    const QString pid = QJsonDocument::fromJson(projRec.toUtf8())
                            .object().value(QStringLiteral("id")).toString();
    check(!pid.isEmpty(), "夹具：项目落盘（approval workspaceRoot 用真目录）");
    const QString sheetId = call(selfTest, "setupThinkingSheetIn", pid, QString(), 2)
                                .toString();
    check(call(selfTest, "sheetKind", sheetId, QVariant(), 1).toString()
              == QLatin1String("thinking"),
          "夹具：kind thinking 登记（handle）");
    QPointer<QQuickItem> body;
    check(waitUntil([&] {
              body = findSheetBody(window, QStringLiteral("thinkingBody"), sheetId);
              return body != nullptr;
          }, 5000),
          "夹具：ThinkingSheet body 就位（SheetHost 注入面）");

    auto sendUser = [&](const QString &text) {
        QMetaObject::invokeMethod(port, "sendUser", Q_ARG(QVariant, QVariant(text)),
                                  Q_ARG(QVariant, QVariantList{}));
    };
    // 待决审批面定位：转录里可能并存多张工具卡（已收起的历史审批面仍在委托树
    // 中），findItem 首个命中会拿旧卡——必须扫描全部 approvalFace 取当前可见者。
    auto visibleFace = [&]() -> QQuickItem * {
        if (!body)
            return nullptr;
        QList<QQuickItem *> faces;
        collectItems(body.data(), QStringLiteral("approvalFace"), faces);
        for (QQuickItem *face : faces)
            if (face->isVisible())
                return face;
        return nullptr;
    };
    auto faceVisible = [&]() -> bool { return visibleFace() != nullptr; };
    auto clickButton = [&](const QString &name) -> bool {
        // 当前可见审批面所属卡内的按钮；ActionButton.activated 信号直发
        //（MouseArea.onClicked 的等价通路，offscreen 无须合成鼠标事件，确定性）
        QQuickItem *face = visibleFace();
        if (face == nullptr || face->parentItem() == nullptr)
            return false;
        QQuickItem *btn = findItem(face->parentItem(), name);
        return btn != nullptr && QMetaObject::invokeMethod(btn, "activated");
    };
    auto jsonlLines = [&](const QString &file) {
        QStringList lines;
        QFile f(file);
        if (f.open(QIODevice::ReadOnly | QIODevice::Text)) {
            const QStringList raw = QString::fromUtf8(f.readAll()).split(QLatin1Char('\n'));
            for (const QString &line : raw)
                if (!line.trimmed().isEmpty())
                    lines << line.trimmed();
        }
        return lines;
    };
    auto lastAssistantText = [&]() -> QString {
        const QStringList lines = jsonlLines(wsRoot + QStringLiteral(
            "/.steer/thinking/sessions/%1.jsonl").arg(sheetId.mid(9)));
        for (qsizetype i = lines.size() - 1; i >= 0; i--) {
            const QJsonObject line = QJsonDocument::fromJson(lines.at(i).toUtf8()).object();
            if (line.value(QStringLiteral("role")).toString() == QLatin1String("assistant"))
                return line.value(QStringLiteral("text")).toString();
        }
        return QString();
    };
    auto shot = [&](const QString &name) {
        const QString shotDir = qEnvironmentVariable("STEER_SELFTEST_SHOT_DIR");
        if (shotDir.isEmpty())
            return true;
        QDir().mkpath(shotDir);
        return window->grabWindow().save(shotDir + QLatin1Char('/') + name);
    };

    // PA1. allow：卡出现（control_request → ToolCard 审批面）→ 点允许 → 工具执行完成
    sendUser(QStringLiteral("approval-allow"));
    check(waitUntil(faceVisible, 8000),
          "allow：审批卡出现（control_request 经 sink/event 到卡，三按钮在座）");
    {
        QQuickItem *face = visibleFace();
        const bool threeButtons = face != nullptr && face->parentItem() != nullptr
                                  && findItem(face->parentItem(), QStringLiteral("approvalAllow")) != nullptr
                                  && findItem(face->parentItem(), QStringLiteral("approvalDeny")) != nullptr
                                  && findItem(face->parentItem(), QStringLiteral("approvalSession")) != nullptr;
        check(threeButtons, "allow：允许/拒绝/本会话始终允许三按钮齐备");
    }
    check(shot(QStringLiteral("approval_pending.png")), "截图：approval_pending.png 落盘");
    check(clickButton(QStringLiteral("approvalAllow")),
          "allow：点击「允许」（activated → ThinkingPort.approve）");
    check(waitUntil([&] { return !faceVisible(); }, 8000),
          "allow：决策回流（approve → PostCommand → gate 结算），审批面收起");
    check(waitUntil([&] { return lastAssistantText().contains(QLatin1String("write_file")); },
                    8000),
          "allow：工具执行完成（JSONL assistant 行落「完成:write_file」）");
    check(shot(QStringLiteral("approval_allowed.png")), "截图：approval_allowed.png 落盘");

    // PA2. deny：卡出现 → 点拒绝 → 工具行 error 分类（status failed + isError）
    sendUser(QStringLiteral("approval-deny"));
    check(waitUntil(faceVisible, 8000), "deny：审批卡出现");
    check(clickButton(QStringLiteral("approvalDeny")), "deny：点击「拒绝」");
    check(waitUntil([&] { return !faceVisible(); }, 8000), "deny：审批面收起（error 结算）");
    check(waitUntil([&] {
              return lastAssistantText().contains(QLatin1String("bash"));
          }, 8000),
          "deny：错误分类落盘（assistant 行回执，工具结果 isError）");
    check(shot(QStringLiteral("approval_denied.png")), "截图：approval_denied.png 落盘");

    // PA3. allow_session：记忆放行 + 同工具二次调用免问（无卡）
    sendUser(QStringLiteral("approval-session-1"));
    check(waitUntil(faceVisible, 8000), "session：审批卡出现（edit_file 首次询问）");
    check(clickButton(QStringLiteral("approvalSession")),
          "session：点击「本会话始终允许」");
    check(waitUntil([&] { return !faceVisible(); }, 8000),
          "session：决策回流（allow_session → 会话记忆 + 执行）");
    check(waitUntil([&] {
              return lastAssistantText().contains(QLatin1String("edit_file"));
          }, 8000),
          "session：工具执行完成（JSONL assistant 行落回执）");

    const int rowsBeforeFree = static_cast<int>(jsonlLines(wsRoot + QStringLiteral(
        "/.steer/thinking/sessions/%1.jsonl").arg(sheetId.mid(9))).size());
    sendUser(QStringLiteral("approval-session-2"));
    check(waitUntil([&] {
              // 二次免问判据：turn 完成（JSONL +2 行）且全程无审批卡
              const QStringList lines = jsonlLines(wsRoot + QStringLiteral(
                  "/.steer/thinking/sessions/%1.jsonl").arg(sheetId.mid(9)));
              return lines.size() == rowsBeforeFree + 2 && !faceVisible();
          }, 8000),
          "session：二次调用免问（无 control_request，不弹卡，直接执行完成）");

    // 收尾：close 让 fixture 入口落定；工作区临时目录即用即删
    QMetaObject::invokeMethod(port, "close");
    waitUntil([&] { return call(selfTest, "thinkingActiveSessions").toInt() == 0; }, 10000);
    QDir(wsRoot).removeRecursively();
    qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
    return s_failures == 0 ? 0 : 1;
}

// ---- SCINTILLA_SPLIT_FUZZ. Composer Scintilla 代理 sheet 宽度拖拽 fuzz 回归
//（STEER_SELFTEST_SCINTILLA_SPLIT_FUZZ=1）：用户真机报告「拖分隔柄调 sheet
// 宽度直接 segfault」（进程日志先见 QObject::killTimer / ~QObject 跨线程告
// 警）。根因面：光栅代理 paint() 在 QSGRenderThread 上直调 QWidget::render
// ——Scintilla 全管线（paint 事件分发、caret/widen 内建 timer 启停）跨线程。
// 环境守卫：被测面只在真实屏渲染（threaded render loop）下存在——offscreen
// 的 paint 恒在 GUI 线程，跑不出意义，直接 SKIP；真实屏下窗口短暂可见属必
// 然代价。驱动：thinking 页 + 同组第二 thinking 页 → 拖页签分屏 → 分隔柄合
// 成鼠标连续多轮拖拽（sepDragging 节流跟随 + 松手全宽落定，代理
// geometryChange 高频打入）+ 窗口宽度振荡轮（画布重投影路径）。断言：全程
// 不崩（跑到收尾即活）、thinking body 仍在、引擎探针应答。
int runScintillaFuzz(QQuickWindow *window, QQuickItem *selfTest, QQuickItem *canvas)
{
    qputenv("STEER_THINKING_ENTRY", QByteArrayLiteral(STEER_SOURCE_DIR)
                                        + QByteArrayLiteral(
                                            "/src/backend/thinking_tests/fixtures/echo.js"));
    const QString fuzzWs = qEnvironmentVariable("STEER_STATE_ROOT")
        + QStringLiteral("/scintilla-fuzz-ws");
    QDir().mkpath(fuzzWs);
    const QString projRec = call(selfTest, "createProject",
                                 QStringLiteral("scintilla-fuzz"), fuzzWs, 2).toString();
    const QString pidF = QJsonDocument::fromJson(projRec.toUtf8())
                             .object().value(QStringLiteral("id")).toString();
    check(!pidF.isEmpty(), "FUZZ 夹具：项目落盘");
    const QString fuzzSheet = call(selfTest, "setupThinkingSheetIn", pidF, QString(), 2)
                                  .toString();
    check(call(selfTest, "hasOpenSheet", fuzzSheet, QVariant(), 1).toBool(),
          "FUZZ 夹具：thinking 页在场");
    check(waitUntil([&] {
              return findSheetBody(window, QStringLiteral("thinkingBody"), fuzzSheet)
                     != nullptr;
          }, 5000),
          "FUZZ 夹具：thinking body 就位");

    // 预置多行文本 + 点选编辑器持焦（caret tick 活跃，代理面全负荷）
    QObject *composer0 = findSheetBody(window, QStringLiteral("thinkingBody"),
                                       fuzzSheet)
                             ->property("composerItem").value<QObject *>();
    QObject *input0 = composer0 ? composer0->property("inputArea").value<QObject *>()
                                : nullptr;
    check(input0 != nullptr, "FUZZ 夹具：ScintillaInput 句柄可达");
    if (input0 != nullptr) {
        input0->setProperty("text", QStringLiteral("拖拽宽度压力行一\n行二\n行三\n行四"));
        pump(100);
        const QPointF editorSpot =
            qobject_cast<QQuickItem *>(input0)->mapToScene(QPointF(40, 20));
        mousePress(window, editorSpot);
        pump(20);
        mouseRelease(window, editorSpot);
        pump(60);
    }

    // 同组第二 thinking 页 → 拖页签去左缘分屏（两侧都是代理）
    const qreal canvasH = canvas->property("height").toReal();
    call(selfTest, "addThinkingTo", call(selfTest, "activeNid"), {}, 1);
    pump(200);
    dragTo(canvas, selfTest, 1, QPointF(10, canvasH * 0.6));
    pump(300);
    const QJsonArray fuzzKids = layout(selfTest)["children"].toArray();
    check(fuzzKids.size() == 2, "FUZZ 夹具：分屏成组（左右两组）");

    // 分隔柄连续拖拽（用户手势原样）：press → 高频 move → release，
    // 往返多轮。缝位每轮重算（拖完布局已变，旧缝不在柄上）
    const int kDragRounds = 24;
    for (int round = 0; round < kDragRounds; round++) {
        const QVariantMap gL = call(canvas, "nodeGeom",
            fuzzKids.at(0).toObject()["nid"].toString(), 0, 1).toMap();
        const QPointF seam = canvas->mapToScene(QPointF(
            gL["x"].toReal() + gL["w"].toReal(), canvasH * 0.5));
        const qreal dir = (round % 2 == 0) ? 1.0 : -1.0;
        mousePress(window, seam);
        pump(10);
        for (int step = 1; step <= 30; step++) {
            mouseMove(window, seam + QPointF(dir * step * 6.0, 0));
            pump(8);
        }
        mouseRelease(window, seam + QPointF(dir * 180.0, 0));
        pump(60);
    }

    // 窗口宽度振荡轮：画布重投影 → sheet 宽度逐帧变化（非拖柄的宽度面）
    const QSize fuzzOldSize = window->size();
    for (int round = 0; round < 20; round++) {
        window->resize(QSize(fuzzOldSize.width() + (round % 2 == 0 ? 220 : -220),
                             fuzzOldSize.height()));
        pump(16);
    }
    window->resize(fuzzOldSize);
    pump(200);

    // 活体断言：全程不崩（跑到此处即活）+ body/引擎探针应答
    QPointer<QQuickItem> fuzzBody;
    check(waitUntil([&] {
              fuzzBody = findSheetBody(window, QStringLiteral("thinkingBody"), fuzzSheet);
              return fuzzBody != nullptr;
          }, 5000),
          "FUZZ：拖拽全程不崩，thinking body 仍在场");
    QObject *composerF = fuzzBody ? fuzzBody->property("composerItem").value<QObject *>()
                                  : nullptr;
    QObject *inputF = composerF ? composerF->property("inputArea").value<QObject *>()
                                : nullptr;
    QObject *engineF = inputF ? inputF->property("editor").value<QObject *>() : nullptr;
    int lineHeightPx = 0;
    const bool engineAlive = engineF != nullptr
        && QMetaObject::invokeMethod(engineF, "lineHeightPx",
            Q_RETURN_ARG(int, lineHeightPx));
    check(engineAlive, "FUZZ：Scintilla 引擎探针应答（代理活体）");

    QDir(fuzzWs).removeRecursively();
    qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
    return s_failures == 0 ? 0 : 1;
}


} // namespace SteerSelfTest
