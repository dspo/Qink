// 自检 PIANO 组合（STEER_SELFTEST_PIANO=1）：Piano 子应用端到端——真实
// piano-harness sidecar（bun compile 产物，piano-harness/dist/piano-harness）+
// 真 PianoSheet QML + 真实菜单入口。覆盖：临时项目夹具 → 侧栏「+」菜单的真实
// 「Piano」项（newSheetMenu.sidebar.piano，anchorPath 预置为夹具项目，
// StyledMenuItem.trigger 是评审定的 qmltest 程序化触发缝）→ sheet 实例化
//（id 形如 piano:<containerId>-<n>，workspaceRoot = 项目 cwd）→ body 就位
//（objectName pianoBody）→ PianoLink ready / statusError 空 / hello 契约 →
// 会话附着（conversation.attached，key = 宿主 sheet id）→ 目录两模型
//（conversations 有该键行、models 刷新无错误）→ 关闭 sheet 走 immediate 终止
//（drain 不进确认相、页签摘除；会话对象由 PianoLink 按键持有，关闭只是脱离
// 视图）。
// 夹具：临时项目目录作 workspaceRoot（attach 建会话的 cwd 是真实目录）；piano
// 会话库经宿主注入的 STEER_STATE_DIR 落临时状态根，不碰真实 ~/.steer。sidecar
// 二进制缺失时如实 SKIP（镜像 REAL 组对 pi-harness/dist/zu 的门槛）。
#include <QCoreApplication>
#include <QDebug>
#include <QDir>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QMetaObject>
#include <QQuickItem>
#include <QQuickWindow>
#include <QSet>

#include "PianoCatalogModels.h"
#include "selftest_util.h"

namespace SteerSelfTest {

namespace {

QSet<QString> openSheetIds(QQuickItem *selfTest) {
    const QJsonArray arr =
        QJsonDocument::fromJson(call(selfTest, "openSheetIdsJson").toString().toUtf8()).array();
    QSet<QString> out;
    for (const auto &v : arr) out.insert(v.toString());
    return out;
}

}  // namespace

int runPiano(QQuickWindow *window, QQuickItem *selfTest) {
    const QString harness =
        QStringLiteral(STEER_SOURCE_DIR) + QStringLiteral("/piano-harness/dist/piano-harness");
    if (!QFileInfo::exists(harness)) {
        qDebug().noquote() << "SKIP  PIANO 组：找不到" << harness
                           << "（先 bun run build:piano-harness）";
        return 0;
    }
    // 登录环境探针快路径（sidecar 经 SidecarRuntime 拉起；本组断言不在环境面）
    qputenv("STEER_PI_NO_LOGIN_ENV", "1");

    // ---- 夹具：临时项目（attach 的 workspaceRoot 用真实目录）----
    const QString projectDir =
        QDir::tempPath() +
        QStringLiteral("/steer-piano-selftest-%1").arg(QCoreApplication::applicationPid());
    QDir(projectDir).removeRecursively();
    check(QDir().mkpath(projectDir), "PIANO 夹具：临时项目目录就位");
    const QJsonObject project =
        QJsonDocument::fromJson(
            call(selfTest, "createProject", QStringLiteral("Piano 自检"), projectDir, 2)
                .toString()
                .toUtf8())
            .object();
    const QString projectId = project.value(QStringLiteral("id")).toString();
    check(!projectId.isEmpty() && !project.contains(QStringLiteral("error")),
          "PIANO 夹具：项目登记（createContainerWithPage 取其 path 作容器 cwd）");
    if (projectId.isEmpty()) return 1;

    // ---- 入口：侧栏「+」菜单的真实「Piano」项（程序化触发缝 = trigger()）----
    QQuickItem *sidebar = findItem(window->contentItem(), QStringLiteral("sidebar"));
    check(sidebar != nullptr, "入口：侧栏就位（objectName sidebar）");
    if (!sidebar) return 1;
    // 真实点击序：项目行「+」先把 anchorPath 置成项目 id（Sidebar onMenuRequested
    // 同款写点），菜单项 onTriggered 再用该路径 createContainerWithPage
    sidebar->setProperty("headerPlusAnchorPath", projectId);
    QObject *entry = findNamedObject(window, QStringLiteral("newSheetMenu.sidebar.piano"));
    check(entry != nullptr, "入口：侧栏「+」菜单有「Piano」项（newSheetMenu.sidebar.piano）");
    if (!entry) return 1;
    const QSet<QString> before = openSheetIds(selfTest);
    if (!QMetaObject::invokeMethod(entry, "trigger")) {
        check(false, "入口：StyledMenuItem.trigger() 触发失败");
        return 1;
    }
    QString sheetId;
    const bool got = waitUntil(
        [&] {
            for (const QString &id : openSheetIds(selfTest)) {
                if (!before.contains(id)) {
                    sheetId = id;
                    return true;
                }
            }
            return false;
        },
        5000);
    check(got && sheetId.startsWith(QLatin1String("piano:")) &&
              call(selfTest, "sheetKind", sheetId, {}, 1).toString() == QLatin1String("piano"),
          "实例化：菜单入口创建 piano sheet（id 形如 piano:<containerId>-<n>）");
    if (!got) return 1;

    // ---- body 就位 + PianoLink 握手 ----
    QPointer<QQuickItem> body;
    waitUntil([&] {
        body = findSheetBody(window, QStringLiteral("pianoBody"), sheetId);
        return body != nullptr;
    });
    check(body != nullptr, "body：PianoSheet 就位（objectName pianoBody）");

    QObject *link = call(selfTest, "pianoLink").value<QObject *>();
    check(link != nullptr, "探针：拿到 PianoLink 单例");
    if (!link) return 1;
    const bool ready = waitUntil(
        [&] { return link->property("status").toString() == QLatin1String("ready"); }, 20000);
    check(ready, "PianoLink：hello 握手 ok（status=ready）");
    check(link->property("statusError").toString().isEmpty(),
          "PianoLink：statusError 为空（进程健康）");
    const QVariantMap hello = link->property("helloReply").toMap();
    check(hello.value(QStringLiteral("protocolVersion")).toInt() == 3,
          "PianoLink：hello 契约（protocolVersion 3，频道化信封）");

    // ---- attach：会话附着，键 = 宿主 sheet id ----
    QObject *conversation = nullptr;
    const bool attached = waitUntil(
        [&] {
            if (!body) return false;
            conversation = body->property("conversation").value<QObject *>();
            return conversation != nullptr && conversation->property("attached").toBool();
        },
        20000);
    check(attached, "会话：attach 应答就位（conversation.attached）");
    check(conversation != nullptr && conversation->property("key").toString() == sheetId,
          "会话键：piano.meta.key = 宿主 sheet id（恢复身份同一性）");
    check(conversation != nullptr && conversation->property("cwd").toString() == projectDir,
          "会话 cwd：workspaceRoot 随 attach 建会话（服务端派生）");
    check(conversation != nullptr && conversation->property("lastError").toString().isEmpty(),
          "会话：频道级无错误（commandFailed 未发生）");

    // ---- 目录两模型：conversations 行（键命中）+ models 刷新 ----
    auto *conversations = qobject_cast<steer::piano::PianoConversationListModel *>(
        link->property("conversations").value<QObject *>());
    bool hasKeyRow = false;
    if (conversations) {
        QMetaObject::invokeMethod(link, "refreshConversations");
        waitUntil(
            [&] {
                for (int i = 0; i < conversations->count(); ++i) {
                    if (conversations
                            ->data(conversations->index(i, 0),
                                   static_cast<int>(steer::piano::PianoConversationListModel::Role::
                                                        ConversationKeyRole))
                            .toString() == sheetId) {
                        return true;
                    }
                }
                return false;
            },
            10000);
        for (int i = 0; i < conversations->count(); ++i) {
            if (conversations
                    ->data(conversations->index(i, 0),
                           static_cast<int>(
                               steer::piano::PianoConversationListModel::Role::ConversationKeyRole))
                    .toString() == sheetId) {
                hasKeyRow = true;
            }
        }
    }
    check(hasKeyRow, "目录：conversations 有 conversationKey == sheet id 的行");

    auto *models =
        qobject_cast<steer::piano::PianoModelModel *>(link->property("models").value<QObject *>());
    check(models != nullptr && models->count() >= 0 &&
              link->property("statusError").toString().isEmpty(),
          QStringLiteral("目录：models 已刷新（count=%1，无错误）")
              .arg(models ? models->count() : -1));

    // ---- 模型来源不空转（前代 Thinking 的死因：来源静默读空、UI 却怪用户没配置）----
    // auth.json 存在且有 provider 凭据 → 目录必须非空，auth.json 里凡在注册表内的
    // provider 都带凭据类型出现；诊断报告带真实 agentDir 路径（可读、可核对）。
    const QVariantMap report = link->property("modelsReport").toMap();
    check(!report.isEmpty() && !report.value(QStringLiteral("agentDir")).toString().isEmpty(),
          "目录：models.list 带诊断报告（agentDir 真路径）");
    const QVariantMap auth = report.value(QStringLiteral("auth")).toMap();
    const QStringList credentialed = auth.value(QStringLiteral("providers")).toStringList();
    const auto roleText = [models](int row, steer::piano::PianoModelModel::Role role) {
        return models->data(models->index(row, 0), static_cast<int>(role)).toString();
    };
    const auto rowsForProvider = [models, &roleText](const QString &providerId) {
        QList<int> rows;
        for (int i = 0; i < models->count(); ++i) {
            if (roleText(i, steer::piano::PianoModelModel::Role::ProviderRole) == providerId)
                rows.append(i);
        }
        return rows;
    };
    if (auth.value(QStringLiteral("exists")).toBool() && !credentialed.isEmpty()) {
        check(models != nullptr && models->count() > 0, "目录：auth.json 有凭据 → 目录非空");
        for (const QString &providerId : credentialed) {
            const QList<int> rows = rowsForProvider(providerId);
            if (rows.isEmpty()) continue;  // 注册表里没有的 provider（如仅凭据无定义）不计
            check(!roleText(rows.first(), steer::piano::PianoModelModel::Role::CredentialTypeRole)
                       .isEmpty(),
                  QStringLiteral("目录：有凭据的 provider %1 带凭据类型").arg(providerId));
        }
    }
    // pi settings.json 的默认模型在目录里 → 新建的会话就带它（不会落到 no_model）
    const QVariantMap settings = report.value(QStringLiteral("settings")).toMap();
    const QString defaultProvider = settings.value(QStringLiteral("defaultProvider")).toString();
    const QString defaultModel = settings.value(QStringLiteral("defaultModel")).toString();
    QString resolvedProvider;
    if (!defaultProvider.isEmpty() && !rowsForProvider(defaultProvider).isEmpty()) {
        resolvedProvider = defaultProvider;
    } else if (!defaultModel.isEmpty()) {
        for (int i = 0; i < models->count() && resolvedProvider.isEmpty(); ++i) {
            if (roleText(i, steer::piano::PianoModelModel::Role::ModelIdRole) == defaultModel)
                resolvedProvider = roleText(i, steer::piano::PianoModelModel::Role::ProviderRole);
        }
    }
    if (!resolvedProvider.isEmpty()) {
        const bool hasModel = [models, &roleText, &resolvedProvider, &defaultModel]() {
            for (int i = 0; i < models->count(); ++i) {
                if (roleText(i, steer::piano::PianoModelModel::Role::ProviderRole) ==
                        resolvedProvider &&
                    roleText(i, steer::piano::PianoModelModel::Role::ModelIdRole) == defaultModel)
                    return true;
            }
            return false;
        }();
        check(hasModel && conversation != nullptr &&
                  conversation->property("modelProvider").toString() == resolvedProvider &&
                  conversation->property("modelId").toString() == defaultModel,
              QStringLiteral("会话：新建即带 pi settings 默认模型 %1/%2")
                  .arg(resolvedProvider, defaultModel));
    }

    // ---- 子代理只读页签（Piano 二期 #2）：focus-or-create + 只读附着不绑键 ----
    // 以当前会话充当「子会话」目标（只读附着面向既有会话；子会话标记只影响写入
    // 面，不改变附着语义）。它的键 = 父 sheet id：附着前后都不得被改写——旧实现
    // 把子页签 id 当宿主键 attach，重复直开会向同一会话绑第二个键而 Conflict
    {
        const QString childConversationId = conversation->property("conversationId").toString();
        const QString cid = call(selfTest, "sheetContainerId", sheetId, {}, 1).toString();
        const QString expectedId =
            QStringLiteral("piano:") + cid + QStringLiteral("-child-") + childConversationId;
        const QVariantMap seed{{QStringLiteral("workspaceRoot"), projectDir},
                               {QStringLiteral("conversationId"), childConversationId},
                               {QStringLiteral("readOnly"), true}};
        const auto openChild = [&] {
            return call4(selfTest, "openPianoChildSheet", sheetId, childConversationId,
                         QStringLiteral("子会话"), QVariant(seed))
                .toString();
        };
        // 布局树里按 sheetId 找所在 tabs 组；组内活页签下标
        const auto groupOf = [&](const QString &sid) {
            QJsonObject found;
            std::function<void(const QJsonObject &)> walk = [&](const QJsonObject &node) {
                if (!found.isEmpty()) return;
                if (node.value(QStringLiteral("type")).toString() == QLatin1String("tabs")) {
                    for (const auto &v : node.value(QStringLiteral("sheets")).toArray())
                        if (v.toString() == sid) {
                            found = node;
                            return;
                        }
                }
                for (const auto &k : node.value(QStringLiteral("children")).toArray())
                    walk(k.toObject());
            };
            walk(layout(selfTest));
            return found;
        };
        const auto activeIndexIn = [&](const QString &nid) {
            return QJsonDocument::fromJson(call(selfTest, "activeMapJson").toString().toUtf8())
                .object()
                .value(nid)
                .toInt(-1);
        };
        const auto closeChild = [&](const QString &id) {
            call(selfTest, "closeSheet", id, {}, 1);
            waitUntil(
                [&] {
                    return !openSheetIds(selfTest).contains(id) &&
                           call(selfTest, "drainPhase").toString() == QLatin1String("idle");
                },
                10000);
        };
        // 只读页签的会话：附着就位、无频道级错误
        const auto observedOk = [&](const QString &id, QObject **out) {
            QPointer<QQuickItem> childBody;
            const bool found = waitUntil(
                [&] {
                    childBody = findSheetBody(window, QStringLiteral("pianoBody"), id);
                    return childBody != nullptr;
                },
                5000);
            if (!found) return false;
            return waitUntil(
                [&] {
                    *out = childBody->property("conversation").value<QObject *>();
                    return *out != nullptr && (*out)->property("attached").toBool();
                },
                20000);
        };

        const int countBefore = static_cast<int>(openSheetIds(selfTest).size());
        const QString childId = openChild();
        check(childId == expectedId,
              "子页签：id 确定 = piano:<容器>-child-<conversationId>（同子会话恒一个页签）");
        check(call(selfTest, "sheetKind", childId, {}, 1).toString() == QLatin1String("piano") &&
                  call(selfTest, "sheetContainerId", childId, {}, 1).toString() == cid,
              "子页签：kind piano、落在父页签所属容器");
        const QVariantMap stored = call(selfTest, "sheetSeed", childId, {}, 1).toMap();
        check(stored.value(QStringLiteral("conversationId")).toString() == childConversationId &&
                  stored.value(QStringLiteral("readOnly")).toBool() &&
                  stored.value(QStringLiteral("workspaceRoot")).toString() == projectDir,
              "子页签：描述符 params = seed（conversationId / readOnly / workspaceRoot）");
        const QJsonObject parentGroup = groupOf(sheetId);
        const QJsonArray groupSheets = parentGroup.value(QStringLiteral("sheets")).toArray();
        const QString groupNid = parentGroup.value(QStringLiteral("nid")).toString();
        int childIdx = -1;
        for (int i = 0; i < groupSheets.size(); i++)
            if (groupSheets.at(i).toString() == childId) childIdx = i;
        check(childIdx == groupSheets.size() - 1 && childIdx >= 0 && !groupNid.isEmpty() &&
                  activeIndexIn(groupNid) == childIdx,
              "子页签：追加在父页签那一组并激活它");

        QObject *observed = nullptr;
        const bool childAttached = observedOk(childId, &observed);
        check(childAttached, "子页签：只读附着应答就位（conversation.attached）");
        check(observed != nullptr && observed->property("lastError").toString().isEmpty(),
              "子页签：附着无 Conflict（lastError 空）");
        check(observed != nullptr &&
                  observed->property("conversationId").toString() == childConversationId,
              "子页签：附着的是目标会话");
        // 不绑键：目标会话的键仍是父 sheet id，子页签 id 没有占任何键位
        bool childKeyRow = false;
        bool parentKeyRow = false;
        if (conversations) {
            QMetaObject::invokeMethod(link, "refreshConversations");
            waitUntil(
                [&] {
                    parentKeyRow = childKeyRow = false;
                    for (int i = 0; i < conversations->count(); ++i) {
                        const QString key =
                            conversations
                                ->data(conversations->index(i, 0),
                                       static_cast<int>(steer::piano::PianoConversationListModel::
                                                            Role::ConversationKeyRole))
                                .toString();
                        if (key == sheetId) parentKeyRow = true;
                        if (key == childId) childKeyRow = true;
                    }
                    return parentKeyRow;
                },
                10000);
        }
        check(parentKeyRow && !childKeyRow,
              "子页签：不绑键——目标会话键仍是父 sheet id，子页签 id 未占键位");

        // focus-or-create：切回父页签再直开 → 同 id、不新建、激活回去；标题是
        // mirrorTitle 同步来的真实标题，不被占位 caption「子会话」覆盖
        const QString realTitle = QStringLiteral("子会话真实标题");
        call(selfTest, "setSheetTitle", childId, realTitle, 2);
        check(call(selfTest, "sheetTitle", childId, {}, 1).toString() == realTitle,
              "子页签：夹具写入真实标题");
        call(selfTest, "activateTab", groupNid, 0, 2);
        const QString again = openChild();
        check(again == childId &&
                  static_cast<int>(openSheetIds(selfTest).size()) == countBefore + 1 &&
                  activeIndexIn(groupNid) == childIdx,
              "子页签：重复直开聚焦回已有页签，不新建");
        check(call(selfTest, "sheetTitle", childId, {}, 1).toString() == realTitle,
              "子页签：重复直开不把真实标题覆盖回通用 caption");
        // 关闭后重开：同 id、再附着仍 ok（旧实现：新页签 id 绑到已有键的会话 → Conflict）
        closeChild(childId);
        const QString reopened = openChild();
        check(reopened == childId, "子页签：关闭重开沿用同一 id");
        QObject *reobserved = nullptr;
        const bool reattached = observedOk(reopened, &reobserved);
        check(reattached && reobserved != nullptr &&
                  reobserved->property("lastError").toString().isEmpty(),
              "子页签：重开后只读再附着成功（无「会话已有异键」Conflict）");
        check(conversation != nullptr && conversation->property("key").toString() == sheetId &&
                  conversation->property("attached").toBool(),
              "子页签：父会话键与附着态不受子页签开关影响");
        closeChild(reopened);
    }

    // ---- 重启恢复（Piano 四期 C4）：sidecar 进程停再起 → 同键重附着、身份不变 ----
    // 关闭 = 脱离（协议 §9）：shutdown 让 sidecar 退出，宿主槽位保留；下一次 attach
    // 按键命中活槽 → 懒启动 sidecar → onReady 逐频道重发 open → 视图从存储重放
    {
        const QString cidBefore = conversation->property("conversationId").toString();
        QMetaObject::invokeMethod(link, "shutdown");
        const bool stopped = waitUntil(
            [&] {
                return link->property("status").toString() == QLatin1String("idle") &&
                       !conversation->property("attached").toBool();
            },
            15000);
        check(stopped, "重启环：shutdown 后 sidecar 停止（status 回 idle）、会话标记脱离");
        const bool reattached = waitUntil(
            [&] {
                QMetaObject::invokeMethod(link, "attach", Q_ARG(QString, sheetId),
                                          Q_ARG(QString, projectDir), Q_ARG(QString, QString()));
                return link->property("status").toString() == QLatin1String("ready") &&
                       conversation->property("attached").toBool();
            },
            30000);
        check(reattached, "重启环：懒启动后握手 ok、同键会话重新附着（视图重放）");
        check(conversation->property("conversationId").toString() == cidBefore &&
                  conversation->property("key").toString() == sheetId,
              "重启环：会话身份不变（conversationId / key 与重启前一致）");
    }

    // 让容器在父页签关闭后保持活动（历史重开要在活动容器里实例化）；同时验证
    // 只读子会话页签在父 /quit 后仍可保留（下块）。
    const QString childConversationId = conversation->property("conversationId").toString();
    const QVariantMap holdSeed{{QStringLiteral("workspaceRoot"), projectDir},
                               {QStringLiteral("conversationId"), childConversationId},
                               {QStringLiteral("readOnly"), true}};
    const QString holdSheetId = call4(selfTest, "openPianoChildSheet", sheetId, childConversationId,
                                      QStringLiteral("占位"), QVariant(holdSeed))
                                    .toString();
    check(holdSheetId.startsWith(QLatin1String("piano:")) && holdSheetId != sheetId,
          "历史重开夹具：占位只读页签就位（保持容器活动）");

    // ---- 关闭：immediate 终止（termination immediate，graceMs 0）----
    QStringList drainPhases;
    call(selfTest, "closeSheet", sheetId, {}, 1);
    waitUntil(
        [&] {
            const QString phase = call(selfTest, "drainPhase").toString();
            drainPhases.append(phase);
            return !openSheetIds(selfTest).contains(sheetId) && phase == QLatin1String("idle");
        },
        10000);
    check(!drainPhases.contains(QLatin1String("confirming")),
          QStringLiteral("终止：immediate 不进确认相（无弹窗，drain 相观测 %1）")
              .arg(drainPhases.join(QLatin1Char('/'))));
    check(!openSheetIds(selfTest).contains(sheetId) &&
              call(selfTest, "drainPhase").toString() == QLatin1String("idle"),
          "终止：sheet 摘除且 drain 收尾（idle）");
    check(conversation != nullptr && conversation->property("attached").toBool(),
          "终止：会话对象仍由 PianoLink 持有且保持附着（关闭 = 脱离视图，运行继续）");

    // ---- /quit：立即关闭页签、停止会话、保留历史，并从同键重开 ----
    // 先以同一 key 重开（普通关闭后旧槽仍在 → attach 复用同一会话对象）；
    // 再执行 /quit（abort {background:true} + 立即摘页签），等 slot 收尾后确认
    // 历史仍在，最后按 sheetId == piano.meta.key 重开新槽并附着。
    {
        const QString conversationId = conversation->property("conversationId").toString();
        const bool oldBodyGone = waitUntil([&] { return body.isNull(); }, 5000);
        check(oldBodyGone, "/quit 前置：普通关闭后旧 body 已销毁");
        const QString reopenedId =
            call3(selfTest, "openPianoWithId", sheetId, conversationId, projectDir).toString();
        check(reopenedId == sheetId && openSheetIds(selfTest).contains(sheetId),
              "/quit 前置：普通关闭后按同键重开（页签 id 仍为原 sheetId）");
        QPointer<QQuickItem> reopenedBody;
        const bool reopenedOk = waitUntil(
            [&] {
                reopenedBody = findSheetBody(window, QStringLiteral("pianoBody"), sheetId);
                if (!reopenedBody) return false;
                QObject *reopened = reopenedBody->property("conversation").value<QObject *>();
                return reopened != nullptr && reopened->property("attached").toBool();
            },
            20000);
        check(reopenedOk, "/quit 前置：同键重开附着就位");

        // 本地 /quit 命令：发 abort {background:true}，页签立即关闭（不吃 drain busy）
        if (reopenedBody) {
            call(reopenedBody, QStringLiteral("runCommand"), QStringLiteral("quit"), QString(), 2);
        }
        const bool closedImmediately = waitUntil(
            [&] {
                return !openSheetIds(selfTest).contains(sheetId) &&
                       call(selfTest, "drainPhase").toString() == QLatin1String("idle");
            },
            3000);
        check(closedImmediately, "/quit：页签立即消失且 drain 保持 idle（无残留）");
        check(waitUntil([&] { return reopenedBody.isNull(); }, 5000),
              "/quit：旧 sheet body 随页签销毁");
        // 等 PianoLink 完成 abort ack / 关频道 / 摘槽（历史 durable 记录保留）
        steer::piano::PianoConversation *linked = nullptr;
        const auto slotGone = waitUntil(
            [&] {
                linked = nullptr;
                QMetaObject::invokeMethod(link, "conversationForKey", Qt::DirectConnection,
                                          Q_RETURN_ARG(steer::piano::PianoConversation *, linked),
                                          Q_ARG(QString, sheetId));
                return linked == nullptr;
            },
            15000);
        check(slotGone, "/quit：PianoLink 终止槽收尾（conversationForKey 已移除）");

        // 历史保留：conversations.list 仍有该键行；按同键重开新槽并附着成功
        bool historyRow = false;
        if (conversations) {
            QMetaObject::invokeMethod(link, "refreshConversations");
            waitUntil(
                [&] {
                    historyRow = false;
                    for (int i = 0; i < conversations->count(); ++i) {
                        if (conversations
                                ->data(conversations->index(i, 0),
                                       static_cast<int>(steer::piano::PianoConversationListModel::
                                                            Role::ConversationKeyRole))
                                .toString() == sheetId) {
                            historyRow = true;
                            return true;
                        }
                    }
                    return false;
                },
                10000);
        }
        check(historyRow, "/quit：历史保留（conversations.list 仍有原 sheetId 键行）");
        const QString rehistoryId =
            call3(selfTest, "openPianoWithId", sheetId, conversationId, projectDir).toString();
        check(rehistoryId == sheetId, "/quit 后重开：沿用 sheetId == piano.meta.key 作新页签 id");
        QPointer<QQuickItem> historyBody;
        QObject *rehistory = nullptr;
        const bool reattached = waitUntil(
            [&] {
                historyBody = findSheetBody(window, QStringLiteral("pianoBody"), sheetId);
                if (!historyBody) return false;
                rehistory = historyBody->property("conversation").value<QObject *>();
                return rehistory != nullptr && rehistory->property("attached").toBool();
            },
            20000);
        check(reattached && rehistory != nullptr &&
                  rehistory->property("key").toString() == sheetId &&
                  rehistory->property("conversationId").toString() == conversationId &&
                  rehistory->property("lastError").toString().isEmpty(),
              "/quit 后重开：新槽附着成功（无 Conflict、身份不变）");
        // 收尾：走普通 immediate 关闭该页签，不留页签给后续 shutdown
        call(selfTest, "closeSheet", sheetId, {}, 1);
        check(waitUntil(
                  [&] {
                      return !openSheetIds(selfTest).contains(sheetId) &&
                             call(selfTest, "drainPhase").toString() == QLatin1String("idle");
                  },
                  5000),
              "/quit 后重开：普通关闭收尾正常");
        // 占位只读页签（同一子会话）在父 /quit 后仍保留；此处收尾关闭。
        check(openSheetIds(selfTest).contains(holdSheetId),
              "/quit：已打开的只读子会话页签保持打开");
        call(selfTest, "closeSheet", holdSheetId, {}, 1);
        check(waitUntil(
                  [&] {
                      return !openSheetIds(selfTest).contains(holdSheetId) &&
                             call(selfTest, "drainPhase").toString() == QLatin1String("idle");
                  },
                  5000),
              "/quit：只读子页签收尾关闭正常");
    }

    // ---- 收尾：停 sidecar（干净退出回 idle），清理临时项目 ----
    QMetaObject::invokeMethod(link, "shutdown");
    check(waitUntil([&] { return link->property("status").toString() == QLatin1String("idle"); },
                    10000),
          "收尾：shutdown 干净退出（status 回 idle）");
    QDir(projectDir).removeRecursively();

    qDebug().noquote() << (s_failures == 0 ? "PIANO 组 OK" : "PIANO 组 FAILED");
    return s_failures == 0 ? 0 : 1;
}

}  // namespace SteerSelfTest
