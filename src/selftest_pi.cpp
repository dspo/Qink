// 自检 PI 组合：终止契约（TERMINATE）、子代理只读页签（SUBSESSION）、Pi 会话默认流
//（P/Y/WAITFOCUS）+ 脚本化后端（SC）+ 真实后端（R）。
// Pi 迁 qink-plugin-shell 后（PiSessionLink / PiSessionBridge 已删：页面经频道 +
// @steer/plugin-shell 说话，线协议 v3 的频道 op 走 /host），探针面整体换了：进程
// 句柄（SidecarPlugin::instance("pi")，SelfTest 探针 piLink()）给 running /
// helloReply / stderrTail / setMaxLineBytes / stop；频道（findChannel，只读查找不建
// 句柄）给 established / state / stateData / lastActiveAt 与 messageReceived（数据
// 面，纯 Pi JSON 行）/ stateReceived / opened / openFailed / closed / exited /
// startFailed / pendingDropped。控制面不再直发：开/关是 sheet 的频道行为（restore
// auto 的 body 创建即 establish），确需直发时用频道的 establish() / close()。
// 各组按上表重写、断言语义逐条保留（对照迁移前的本文件：git show d14e390d:src/selftest_pi.cpp）：
//   - TERMINATE：T1–T4/T6–T8 机械改写（桥登记 → 频道登记，断言逐字保留）；T5 换成
//     failure-safe 的新口径「崩溃仍问」——终止裁决读频道最近一次状态快照（不再问
//     后端），桩的 crash- 地址报 running 后以非 0 码退出，快照停在 running 仍进询问相
//   - SUBSESSION：只读旗标不再是桥属性——manifest 的 surface readOnly + SelfTest 的
//     sheetReadOnly 探针；页面的只读形态断言镜像 get_state 应答的 readOnly（桩补）；
//     名册剧本经 captain 频道 send()，活态来自镜像频道收到的 channel.state
//   - P/Y/WAITFOCUS/R：见 runPiGroups 内联注释
//   - SC：桥的 lineReceived 录制 → ChannelRecorder（papers / bootPhases / opened /
//     closed）；bootState 保留现值 → stateData["boot"]（夹具的活态报告随行 data.boot，
//     与真实 mux 同形）；link 的 controlReply（close 的发出与缺席）→ 频道的 closed() +
//     夹具 stderr 的 [mux] open/close 日志；页面的隐藏再切回 → opened 再发 + 夹具按
//     地址计的 open 次数加一；桥的 cwd → 容器 cwd（WebAppSheet 经 open 的 params 交给
//     夹具）；页面探针 piSessionSheet / piSessionWebView → webAppSheet / webAppWebView，
//     按 sheetId 定位 body 再找视图（本组中途有子代理只读页签、浏览器页同在）
// kComposerHelpersJs 仅 SC 组用，随迁本文件
#include <algorithm>

#include "selftest_util.h"

namespace SteerSelfTest {

// session-input 双轨注入/读值（CM6 迁移后是 contenteditable div，textarea 原型
// setter 对其 call 会 Illegal invocation）：textarea 走旧 setter + input 事件；
// contenteditable 走 Selection 全选/落尾 + execCommand insertText（CM6 的
// beforeinput 道接收）。读值 contenteditable 取 .cm-line 文本拼接（placeholder
// 装饰节点不算草稿）。定义幂等，随每次注入自带
static const char *kComposerHelpersJs = R"JS(
window.__steerType = (el, text, append) => {
  if (!el) return 'missing';
  if (el.isContentEditable) {
    el.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    if (append) range.collapse(false);
    sel.removeAllRanges(); sel.addRange(range);
    document.execCommand('insertText', false, text);
    return 'ok';
  }
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
  setter.call(el, text);
  el.dispatchEvent(new Event('input', { bubbles: true })); el.focus(); return 'ok';
};
window.__steerVal = (el) => {
  if (!el) return '';
  if (el.isContentEditable) {
    return Array.from(el.querySelectorAll('.cm-line')).map((n) => {
      const c = n.cloneNode(true);
      c.querySelectorAll('.cm-placeholder').forEach((p) => p.remove());
      return c.textContent;
    }).join('\n');
  }
  return el.value;
};
)JS";

// ---- TERMINATE. 终止契约（STEER_SELFTEST_TERMINATE=1）：drain 两相、询问继续/
// 取消、failure-safe、强制拆除、自动归档与 unarchive。桩探针由 sheet id 前缀驱动
// （busy- 在跑 / crash- 报在跑后崩溃 / neverclose- close 不应答）
int runTerminate(QQuickItem *selfTest) {
    steer::plugin::SidecarProcess *process =
        qobject_cast<steer::plugin::SidecarProcess *>(call(selfTest, "piLink").value<QObject *>());
    const QString stateRoot = qEnvironmentVariable("STEER_STATE_ROOT");
    // 等会话 body 就绪（频道登记）：lifecycle 的终止 Connections 随 body 实例化
    // 才接上，早于此时 archive 会让 requested 无人应答、被声明窗口强释
    auto waitSession = [&](const QString &id) {
        return process &&
               waitUntil([&] { return process->findChannel(id) != nullptr && process->running(); },
                         10000);
    };
    // 归档裁决读频道最近一次状态快照：会话刚建时页面还在加载、running=true 未到，
    // 此时请求归档会按「不忙」静默走 drain 而非进询问相。在跑夹具归档前一律等
    // busy 落地（macOS runner 上页面慢，T3/T8 没等而实证红）
    auto waitBusy = [&](const QString &sheetId) {
        return waitUntil(
            [&] {
                const QJsonObject st =
                    QJsonDocument::fromJson(
                        call(selfTest, "sheetStatusJson", sheetId, {}, 1).toString().toUtf8())
                        .object();
                return st.value("busy").toBool() && !st.value("failed").toBool();
            },
            8000);
    };
    auto phase = [&] { return call(selfTest, "drainPhase").toString(); };
    auto archived = [&](const QString &cid) {
        return call(selfTest, "isArchived", cid, {}, 1).toBool();
    };

    // T1. 空闲会话归档：无询问，drain 直接完成，registry 置位、运行时释放
    call(selfTest, "setupSessionId", QStringLiteral("session:idle-1"), {}, 1);
    waitSession(QStringLiteral("idle-1"));
    const QString t1cid = call(selfTest, "activeContainerId").toString();
    call(selfTest, "archiveContainer", t1cid, {}, 1);
    const bool t1done =
        waitUntil([&] { return phase() == QLatin1String("idle") && archived(t1cid); }, 8000);
    check(t1done, "TERMINATE：空闲会话归档——无询问、drain 完成、registry 置位");
    check(!process ||
              waitUntil([&] { return process->findChannel(QStringLiteral("idle-1")) == nullptr; },
                        5000),
          "TERMINATE：空闲会话归档释放运行时（频道注销）");

    // T2. 在跑会话归档：进入询问相，继续后优雅关闭并归档
    call(selfTest, "setupSessionId", QStringLiteral("session:busy-1"), {}, 1);
    waitSession(QStringLiteral("busy-1"));
    // activity 端到端（协议 §4.2）：桩对 busy- 前缀发 running=true，
    // 频道状态 → WebAppSheet 写 handle.busy（容器行 spinner 的数据源）
    const bool t2busy = waitBusy(QStringLiteral("session:busy-1"));
    check(t2busy, "TERMINATE/activity：后端 running=true 经频道状态写到 handle.busy");
    const QString t2cid = call(selfTest, "activeContainerId").toString();
    call(selfTest, "archiveContainer", t2cid, {}, 1);
    const bool t2ask = waitUntil([&] { return phase() == QLatin1String("adjudicate"); }, 8000);
    check(t2ask, "TERMINATE：在跑会话归档——进入询问相（adjudicate）");
    call(selfTest, "drainContinue");
    const bool t2done =
        waitUntil([&] { return phase() == QLatin1String("idle") && archived(t2cid); }, 8000);
    check(t2done, "TERMINATE：询问继续——优雅关闭后归档");

    // T3. 在跑会话归档取消：容器原样（不归档、仍是活动容器）
    call(selfTest, "setupSessionId", QStringLiteral("session:busy-2"), {}, 1);
    waitSession(QStringLiteral("busy-2"));
    waitBusy(QStringLiteral("session:busy-2"));
    const QString t3cid = call(selfTest, "activeContainerId").toString();
    call(selfTest, "archiveContainer", t3cid, {}, 1);
    waitUntil([&] { return phase() == QLatin1String("adjudicate"); }, 8000);
    call(selfTest, "drainCancel");
    pump(200);
    check(phase() == QLatin1String("idle") && !archived(t3cid) &&
              call(selfTest, "activeContainerId").toString() == t3cid,
          "TERMINATE：询问取消——容器原样不归档");

    // T4. unarchive：恢复 T1 容器，重新成为活动容器、摘已归档行
    call(selfTest, "unarchive", t1cid, {}, 1);
    pump(200);
    check(call(selfTest, "activeContainerId").toString() == t1cid && !archived(t1cid),
          "TERMINATE：unarchive 恢复容器（原布局回来）");

    // T5. 崩溃仍问（failure-safe 的新口径）：终止裁决读频道最近一次状态快照、不再
    // 问后端。crash- 桩 open 后报 running 随即以非 0 码退出——exited 把 transport
    // 标失败、handle.busy 收口，但频道里那份快照仍是 running（宿主不清）：归档
    // 仍进询问相，与旧「status 查不到按 busy」同结果，而不是静默归档
    //
    // 夹具先停后端：桩对 open 的回话与退出只隔 1–2ms，热进程上录制器赶不上
    //（频道在 body 创建时登记、open 同一刻发出，20ms 轮询挂上时早崩完了）；冷启
    // 要等 node 起来（几十毫秒），频道登记到 open 应答之间有确定的窗口
    stopBackendAndWait(process, "TERMINATE T5 夹具：后端已退出（crash- 要冷启才录得到）");
    call(selfTest, "setupSessionId", QStringLiteral("session:crash-1"), {}, 1);
    const QPointer<steer::plugin::SidecarChannel> crashChannel =
        waitChannel(process, QStringLiteral("crash-1"));
    ChannelRecorder crashRec(crashChannel, selfTest);
    // 在跑是录制器钉的事实（exited 会把 handle.busy 收口，轮询 handle 必错过那一瞬）
    const auto sawRunning = [&] {
        return std::ranges::any_of(crashRec.states(), [](const QJsonObject &st) {
            return st.value("state").toString() == QLatin1String("running");
        });
    };
    const bool t5ran = !crashChannel.isNull() && waitUntil(sawRunning, 10000);
    const bool t5crashed = waitUntil([&] { return crashRec.exitedCount() > 0; }, 8000);
    // 等频道安静下来再归档：真实页面加载后自己会 establish（SDK 页面每次加载
    // establish 一次），把刚崩掉的进程拉起、桩再崩一次，页面随后的启动命令第三次
    // 拉起进程（没有 open，频道快照不动）。归档若落在中间的 loading 窗口，裁决
    // 会按 needsTime 静默归档——判据是「尘埃落定后快照仍是 running」，不是进程
    // 死没死（running() 在这条链上本来就是瞬态）
    const auto settle = [&](int quietMs, int timeoutMs) {
        const auto fingerprint = [&] {
            return QStringLiteral("%1:%2:%3:%4:%5")
                .arg(crashRec.states().size())
                .arg(crashRec.opened())
                .arg(crashRec.exitedCount())
                .arg(crashRec.papers().size())
                .arg(process->pid());
        };
        QString last = fingerprint();
        for (int waited = 0, quiet = 0; waited < timeoutMs; waited += 20) {
            pump(20);
            const QString now = fingerprint();
            if (now != last) {
                last = now;
                quiet = 0;
            } else {
                quiet += 20;
            }
            if (quiet >= quietMs) return true;
        }
        return false;
    };
    const bool t5settled = settle(800, 10000);
    const QJsonObject t5status =
        QJsonDocument::fromJson(
            call(selfTest, "sheetStatusJson", QStringLiteral("session:crash-1"), {}, 1)
                .toString()
                .toUtf8())
            .object();
    const bool t5facts = crashRec.exitCode() == 3 && t5status.value("failed").toBool() &&
                         !t5status.value("busy").toBool() && crashChannel &&
                         crashChannel->state() == QLatin1String("running") &&
                         !crashChannel->established();
    if (!(t5ran && t5crashed && t5settled && t5facts)) {
        qDebug().noquote() << "    [T5 诊断] ran=" << t5ran << "crashed=" << t5crashed
                           << "settled=" << t5settled << "exitCode=" << crashRec.exitCode()
                           << "exitedCount=" << crashRec.exitedCount()
                           << "opened=" << crashRec.opened()
                           << "states=" << crashRec.states().size()
                           << "status=" << QJsonDocument(t5status).toJson(QJsonDocument::Compact)
                           << "channel=" << (crashChannel != nullptr) << "state="
                           << (crashChannel ? crashChannel->state() : QStringLiteral("<null>"))
                           << "established=" << (crashChannel && crashChannel->established());
    }
    check(t5ran && t5crashed && t5settled && t5facts,
          "TERMINATE/failure-safe：后端崩溃 exited(3)——红点亮、busy 收口，频道快照停在 running");
    const QString t5cid = call(selfTest, "activeContainerId").toString();
    call(selfTest, "archiveContainer", t5cid, {}, 1);
    const bool t5ask = waitUntil([&] { return phase() == QLatin1String("adjudicate"); }, 8000);
    check(t5ask, "TERMINATE：后端崩溃时快照停在 running——仍按在跑询问而非静默归档");
    call(selfTest, "drainCancel");
    pump(200);

    // T6. 强制拆除：neverclose- 桩 close 不应答 → 宽限到点 forceHook → 仍归档
    call(selfTest, "setupSessionId", QStringLiteral("session:neverclose-1"), {}, 1);
    waitSession(QStringLiteral("neverclose-1"));
    const QString t6cid = call(selfTest, "activeContainerId").toString();
    call(selfTest, "archiveContainer", t6cid, {}, 1);
    const bool t6done =
        waitUntil([&] { return phase() == QLatin1String("idle") && archived(t6cid); }, 15000);
    check(t6done, "TERMINATE：close 无应答——宽限到点强制拆除后归档");

    // T7. 二次确认归档（confirmed=true，容器行原地「确认」按钮的产品路径）：
    // 在跑会话跳过询问相直接归档——用户已在按钮上确认过，drain 不得再弹模态
    call(selfTest, "setupSessionId", QStringLiteral("session:busy-3"), {}, 1);
    waitSession(QStringLiteral("busy-3"));
    waitBusy(QStringLiteral("session:busy-3"));
    const QString t7cid = call(selfTest, "activeContainerId").toString();
    call(selfTest, "archiveContainerConfirmed", t7cid, {}, 1);
    bool t7sawAsk = false;
    const bool t7done = waitUntil(
        [&] {
            if (phase() == QLatin1String("adjudicate")) t7sawAsk = true;
            return phase() == QLatin1String("idle") && archived(t7cid);
        },
        8000);
    check(t7done && !t7sawAsk,
          "TERMINATE：confirmed 归档——在跑会话跳过询问相直接归档（无双重确认）");

    // T8. drain busy 忽略：询问相在跑时，对另一容器的 confirmed 归档请求
    // 被忽略（返回 false、不归档），既有语义不因 confirmed 改变
    call(selfTest, "setupSessionId", QStringLiteral("session:busy-5"), {}, 1);
    waitSession(QStringLiteral("busy-5"));
    waitBusy(QStringLiteral("session:busy-5"));
    const QString t8other = call(selfTest, "activeContainerId").toString();
    call(selfTest, "setupSessionId", QStringLiteral("session:busy-4"), {}, 1);
    waitSession(QStringLiteral("busy-4"));
    waitBusy(QStringLiteral("session:busy-4"));
    const QString t8cid = call(selfTest, "activeContainerId").toString();
    call(selfTest, "archiveContainer", t8cid, {}, 1);
    const bool t8ask = waitUntil([&] { return phase() == QLatin1String("adjudicate"); }, 8000);
    const QVariant t8ignored = call(selfTest, "archiveContainerConfirmed", t8other, {}, 1);
    check(t8ask && !t8ignored.toBool() && !archived(t8other),
          "TERMINATE：drain busy——另一容器的 confirmed 归档请求被忽略（返回 false）");
    call(selfTest, "drainCancel");
    pump(200);

    stopBackendAndWait(process, "TERMINATE 收尾：后端已退出");
    QDir(stateRoot).removeRecursively();
    qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
    return s_failures == 0 ? 0 : 1;
}

// ---- SUBSESSION. 子代理只读页签（STEER_SELFTEST_SUBSESSION=1）：kind 注册、
// 开页签路径（镜像地址 / focus-or-create 幂等 / 非法入参 / 落点容器）、只读面
//（manifest 的 surface readOnly 派生：WebChannel 登记形状、视图地址、镜像
// get_state 的 readOnly）与只读活态（busy / 红点 / unread 永不置位）、终止只释放
// 镜像表项而不 drain captain、restore never 的落盘滤除。后端走脚本化假后端
//（含最小镜像面），断言的是真线协议往返；文案与 pi-harness/src/subagent-mirror.ts
// 逐字对齐。探针面：镜像页的频道按地址 <captainId>/<runId> 登记（sheet id 去
// kind 前缀），活态来自频道收到的 channel.state（data.live），名册剧本经 captain
// 频道 send()。Makefile 恒以 offscreen 跑本组（不弹用户窗口：断言全在模型/频道层）
int runSubsession(QQuickWindow *window, QQuickItem *selfTest) {
    using steer::plugin::SidecarChannel;
    using steer::plugin::SidecarProcess;

    // 后端换成脚本化假后端（subagents: / subagent-fail: 剧本 + 最小镜像面）；进程
    // 尚未拉起，路径在首次冷启前定下即可
    qputenv("STEER_PI_HARNESS", QByteArrayLiteral(STEER_SOURCE_DIR) +
                                    QByteArrayLiteral("/script/scripted-pi-harness.mjs"));
    qputenv("STEER_SCRIPT_DELAY_MS", QByteArrayLiteral("10"));

    SidecarProcess *process =
        qobject_cast<SidecarProcess *>(call(selfTest, "piLink").value<QObject *>());
    const QString stateRoot = qEnvironmentVariable("STEER_STATE_ROOT");
    const QString captainId = QStringLiteral("cap-sub");
    const QString captainSheet = QStringLiteral("session:cap-sub");
    // 镜像页：sheet id 带 kind 前缀，频道地址就是去前缀的 <captainId>/<runId>
    const QString subAddr = QStringLiteral("cap-sub/run-x");
    const QString subId = QStringLiteral("subsession:cap-sub/run-x");

    // 直发探针的信纸 id 带前缀：页面的命令 id 是递增整数串，裸数字会撞
    auto paper = [](const QString &id, const QString &type, const QString &extra = QString()) {
        return QStringLiteral("{\"id\":\"selftest-%1\",\"type\":\"%2\"%3}").arg(id, type, extra);
    };

    // 在布局树里按 sheetId 找它所在的 tabs 组
    auto groupOf = [&](const QString &sid) {
        QJsonObject found;
        std::function<void(const QJsonObject &)> walk = [&](const QJsonObject &node) {
            if (!found.isEmpty()) return;
            if (node.value(QLatin1String("type")).toString() == QLatin1String("tabs")) {
                const QJsonArray sheets = node.value(QLatin1String("sheets")).toArray();
                for (const auto &v : sheets)
                    if (v.toString() == sid) {
                        found = node;
                        return;
                    }
            }
            for (const auto &k : node.value(QLatin1String("children")).toArray())
                walk(k.toObject());
        };
        walk(layout(selfTest));
        return found;
    };
    auto activeIndexIn = [&](const QString &nid) {
        return QJsonDocument::fromJson(call(selfTest, "activeMapJson").toString().toUtf8())
            .object()
            .value(nid)
            .toInt(-1);
    };
    auto openSheetCount = [&]() -> int {
        return static_cast<int>(
            QJsonDocument::fromJson(call(selfTest, "openSheetIdsJson").toString().toUtf8())
                .array()
                .size());
    };
    auto statusOf = [&](const QString &sid) {
        return QJsonDocument::fromJson(
                   call(selfTest, "sheetStatusJson", sid, {}, 1).toString().toUtf8())
            .object();
    };
    auto isReadOnly = [&](const QString &sid) {
        return call(selfTest, "sheetReadOnly", sid, {}, 1).toBool();
    };
    // 镜像频道的活态（channel.state 的 data.live，对宿主不透明、对自检是事实）
    auto liveOf = [&](const QPointer<SidecarChannel> &channel) {
        return channel ? channel->stateData().value("live").toMap() : QVariantMap();
    };

    // SUB0. 夹具：captain 会话页（id 写实，镜像地址据此拼）
    call(selfTest, "setupSessionId", captainSheet, {}, 1);
    const QPointer<SidecarChannel> captainChannel = waitChannel(process, captainId, 25000);
    const bool captainReady =
        captainChannel && waitChannelEstablished(captainChannel, 25000) && process->running();
    check(captainReady, "SUBSESSION 夹具：captain 会话页就位（频道登记、后端在跑）");
    const QString cid = call(selfTest, "activeContainerId").toString();
    check(!cid.isEmpty() && captainChannel && !isReadOnly(captainSheet),
          "SUBSESSION 夹具：容器已开；回归——session kind 的 surface readOnly=false");

    // SUB1. kind 注册逐字段
    const QJsonObject spec =
        QJsonDocument::fromJson(call(selfTest, "sheetSpecJson", QStringLiteral("subsession"), {}, 1)
                                    .toString()
                                    .toUtf8())
            .object();
    check(spec.value(QLatin1String("hosting")).toString() == QLatin1String("web-app") &&
              spec.value(QLatin1String("restore")).toString() == QLatin1String("never") &&
              spec.value(QLatin1String("termination")).toString() == QLatin1String("graceful") &&
              spec.value(QLatin1String("graceMs")).toInt() == 2000,
          "注册：web-app 承载 / restore never / graceful(2000)");
    // 只读旗标只有一个来源：manifest 的 surface readOnly（SheetRegistry.spec 就是
    // AppRegistry.surfaceSpec 的转发）——通用 sheet 的三条只读规则全由它派生
    check(spec.value(QLatin1String("readOnly")).toBool(),
          "注册：subsession 的 surface 声明 readOnly: true（只读三条规则的唯一来源）");

    // SUB1b. kindSpecs 裸直取守卫：web/subsession 恒有 base/glyph（评审 th_PVERGC——
    // manifest 驱动后声明可缺项，ShellStore.qml 直取点不得裸奔）
    const QJsonObject ks =
        QJsonDocument::fromJson(call(selfTest, "kindSpecsGuardJson").toString().toUtf8()).object();
    const QJsonObject ksWeb = ks.value(QLatin1String("web")).toObject();
    const QJsonObject ksSub = ks.value(QLatin1String("subsession")).toObject();
    check(!ksWeb.value(QLatin1String("base")).toString().isEmpty() &&
              !ksWeb.value(QLatin1String("glyph")).toString().isEmpty() &&
              !ksSub.value(QLatin1String("base")).toString().isEmpty() &&
              !ksSub.value(QLatin1String("glyph")).toString().isEmpty(),
          "kindSpecs 守卫：web/subsession 恒有 base/glyph（裸直取不裸奔）");

    // SUB2. 开页签：id 即镜像地址、kind、落点容器、频道按地址登记
    const QString openedId = call3(selfTest, "openSubsessionSheet", captainId,
                                   QStringLiteral("run-x"), QStringLiteral("探勘"))
                                 .toString();
    check(openedId == subId, "开页签：sheetId 就是镜像地址 subsession:<captainId>/<runId>");
    check(call(selfTest, "sheetKind", subId, {}, 1).toString() == QLatin1String("subsession"),
          "开页签：kind subsession 登记（handle）");
    check(call(selfTest, "sheetContainerId", subId, {}, 1).toString() == cid,
          "开页签：落在 captain 所属容器（不猜活动容器）");
    check(call(selfTest, "sheetTitle", subId, {}, 1).toString() == QStringLiteral("探勘"),
          "开页签：非空 title 直接作页签标题");
    // 频道登记：同 id 重复附着会被插件告警拒（地址 1:1），故同一条 run 必须
    // focus-or-create。body 异步创建，频道随地址写入登记
    const QPointer<SidecarChannel> subChannel = waitChannel(process, subAddr);
    check(!subChannel.isNull(),
          "开页签：频道按镜像地址 <captainId>/<runId> 登记（地址 = sheet id 去 kind 前缀）");
    check(isReadOnly(subId),
          "只读面：sheet 的 readOnly 旗标读的是 manifest 的 surface "
          "readOnly（页面从自己的后端读同一事实）");
    // 落点：captain 那个 tabs 组的尾位并被激活
    const QJsonObject captainGroup = groupOf(captainSheet);
    const QJsonArray groupSheets = captainGroup.value(QLatin1String("sheets")).toArray();
    const QString groupNid = captainGroup.value(QLatin1String("nid")).toString();
    int subIdx = -1;
    for (int i = 0; i < groupSheets.size(); i++)
        if (groupSheets.at(i).toString() == subId) subIdx = i;
    check(subIdx == groupSheets.size() - 1 && subIdx >= 1 && !groupNid.isEmpty() &&
              activeIndexIn(groupNid) == subIdx,
          "开页签：追加在 captain 那一组并激活它");
    check(call(selfTest, "hasOpenSheet", subId, {}, 1).toBool(),
          "开页签：常驻 body 层登记（openSheetsModel）");

    // SUB3. focus-or-create 幂等
    const int countBefore = openSheetCount();
    // 先切回 captain 页签，再请同一条 run：应聚焦回已有页签而不新建
    call(selfTest, "activateTab", groupNid, 0, 2);
    const QString again = call3(selfTest, "openSubsessionSheet", captainId, QStringLiteral("run-x"),
                                QStringLiteral("改名"))
                              .toString();
    const bool refocused =
        again == subId && openSheetCount() == countBefore && activeIndexIn(groupNid) == subIdx;
    check(refocused, "幂等：重复开同一条 run 不新建页签，激活回它");
    check(call(selfTest, "sheetTitle", subId, {}, 1).toString() == QStringLiteral("改名"),
          "幂等：最新非空 title 覆盖（写侧语义）");
    call3(selfTest, "openSubsessionSheet", captainId, QStringLiteral("run-x"), QString());
    check(call(selfTest, "sheetTitle", subId, {}, 1).toString() == QStringLiteral("改名"),
          "幂等：空 title 维持上一值");
    check(subChannel && process->findChannel(subAddr) == subChannel.data(),
          "幂等：频道未被重复附着（地址仍 1:1）");

    // SUB4. 非法入参：零登记、不切容器
    const int countBeforeBad = openSheetCount();
    struct BadCase {
        const char *captain;
        const char *run;
    };
    const QList<BadCase> badCases{
        {"", "run-bad"},        {"cap-sub", ""},        {"cap:sub", "run-bad"},
        {"cap-sub", "run/bad"}, {"cap sub", "run-bad"}, {".", "run-bad"},
    };
    bool allRejected = true;
    for (const BadCase &badCase : badCases) {
        const QString got =
            call3(selfTest, "openSubsessionSheet", QString::fromUtf8(badCase.captain),
                  QString::fromUtf8(badCase.run), QStringLiteral("非法"))
                .toString();
        if (!got.isEmpty()) {
            allRejected = false;
            qDebug().noquote() << "    [SUB4 诊断] 未拒的入参对：" << badCase.captain << badCase.run
                               << "→" << got;
        }
    }
    // 段合法但查不到 captain 归属容器：同样拒（不回退活动容器、不新建）
    const QString orphan = call3(selfTest, "openSubsessionSheet", QStringLiteral("ghost-captain"),
                                 QStringLiteral("run-y"), QStringLiteral("无主"))
                               .toString();
    pump(60);
    check(allRejected && orphan.isEmpty() && openSheetCount() == countBeforeBad &&
              call(selfTest, "activeContainerId").toString() == cid &&
              process->findChannel(QStringLiteral("cap:sub/run-bad")) == nullptr,
          "非法入参（空 / 含 : / 含 / / 含空白 / . 段 / 无主 captain）：返回 \"\" 且零登记");

    // SUB5. body 就位与只读面：WebChannel 登记形状（channel / sheet / shell——pi 声明
    // 了 shell.* 能力，与 session 页同形）、视图地址（manifest 的 webApp.entry，不带
    // hash：页面从频道的 address 知道自己是谁，桥才是地址）
    QPointer<QQuickItem> subBody;
    const bool subBodyReady = waitUntil(
        [&] {
            subBody = findSheetBody(window, QStringLiteral("webAppSheet"), subId);
            return subBody != nullptr;
        },
        10000);
    QStringList subChannels;
    if (subBodyReady) {
        const QJsonArray ids =
            QJsonDocument::fromJson(call(subBody, "registeredChannelIds").toString().toUtf8())
                .array();
        for (const auto &v : ids) subChannels << v.toString();
    }
    QQuickItem *subWebView = subBody ? findItem(subBody, QStringLiteral("webAppWebView")) : nullptr;
    const QString entry = subBody ? subBody->property("entry").toString() : QString();
    const QUrl wantUrl(entry);
    const bool urlOk = subWebView && !entry.isEmpty() &&
                       waitUntil([&] { return subWebView->property("url").toUrl() == wantUrl; });
    if (!urlOk)
        qDebug().noquote() << "    [SUB5 诊断] 实际地址："
                           << (subWebView ? subWebView->property("url").toUrl().toString()
                                          : QStringLiteral("<无视图>"))
                           << "期望：" << wantUrl.toString();
    check(
        subBodyReady && subChannels == QStringList{QLatin1String("channel"), QLatin1String("sheet"),
                                                   QLatin1String("shell")},
        "只读面：subsession 页的 WebChannel 登记 channel、sheet 与 shell（pi 声明了 shell.* "
        "能力）");
    check(urlOk && !wantUrl.hasFragment(),
          "只读面：视图地址是 manifest 的 webApp.entry，不带 hash（桥才是地址）");

    // SUB6. restore never 的落盘滤除（照 TS4：读磁盘文件，不信内存布局）
    pump(150);  // 开页签已 flushPersist，让写盘事件落定
    const QByteArray persistedRaw =
        call(selfTest, "persistedLayoutJson", cid, {}, 1).toString().toUtf8();
    const QJsonObject persisted = QJsonDocument::fromJson(persistedRaw).object();
    check(persisted.value(QLatin1String("v")).toInt() == 1 &&
              !persisted.value(QLatin1String("sheets")).toObject().contains(subId) &&
              persisted.value(QLatin1String("sheets")).toObject().contains(captainSheet) &&
              !persistedRaw.contains(subId.toUtf8()),
          "restore never：落盘投影不含 subsession 描述符（captain 描述符照在）");

    // SUB7. 名册事实与只读活态：经 captain 频道跑 subagents: 剧本（captain 自己的
    // 页面也在这个频道上说话，剧本经同一条频道送达；名册是 harness 内存里的事实，
    // 镜像页的 channel.state 从它现算）
    ChannelRecorder captainRec(captainChannel, selfTest);
    const QString runningRun = QStringLiteral("run-selftest-running");
    const QString busyAddr = QStringLiteral("cap-sub/%1").arg(runningRun);
    const QString busyId = QStringLiteral("subsession:cap-sub/%1").arg(runningRun);
    if (captainChannel)
        captainChannel->send(paper(QStringLiteral("7001"), QStringLiteral("prompt"),
                                   QStringLiteral(",\"message\":\"subagents:派个活\"")));
    const bool rosterSeeded = captainRec.waitPaper(
        [](const QJsonObject &o) {
            return o.value(QLatin1String("type")).toString() == QLatin1String("agent_settled");
        },
        0, 15000);
    const QString busyOpened =
        call3(selfTest, "openSubsessionSheet", captainId, runningRun, QStringLiteral("在飞"))
            .toString();
    const QPointer<SidecarChannel> busyChannel = waitChannel(process, busyAddr);
    ChannelRecorder busyRec(busyChannel, selfTest);
    const bool busyAttached =
        rosterSeeded && busyOpened == busyId && waitChannelEstablished(busyChannel, 10000);
    // 镜像 open 不带 loading、不发 Pi 事件行：活态只来自 channel.state（data.live）
    const bool runningSeen =
        busyAttached && waitUntil(
                            [&] {
                                const QVariantMap live = liveOf(busyChannel);
                                return busyChannel->state() == QLatin1String("running") &&
                                       live.value(QLatin1String("running")).toBool() &&
                                       live.value(QLatin1String("turnRunning")).toBool();
                            },
                            10000);
    const QJsonObject busyStatus = statusOf(busyId);
    check(busyAttached && runningSeen && busyStatus.value(QLatin1String("busy")).toBool() &&
              !busyStatus.value(QLatin1String("unread")).toBool() &&
              !busyStatus.value(QLatin1String("failed")).toBool(),
          "活态只读：镜像 running=true 亮 busy，未读与红点都不亮");
    const QVariantMap busyLive = liveOf(busyChannel);
    check(runningSeen && busyLive.value(QLatin1String("pendingAskCount")).toInt() == 0 &&
              !busyLive.value(QLatin1String("subagentRunning")).toBool() && busyChannel &&
              !busyChannel->stateData().contains(QLatin1String("boot")),
          "活态只读：pendingAskCount 恒 0、subagentRunning 恒 false、不发 progress");

    // 镜像面只读：get_entries 回原样 Pi 条目，get_state 回 readOnly: true（页面据此
    // 走只读形态；真后端同形），写命令统一拒（文案逐字同真后端）
    if (busyChannel)
        busyChannel->send(paper(QStringLiteral("7002"), QStringLiteral("get_entries")));
    const bool entriesOk = busyRec.waitPaper([](const QJsonObject &o) {
        return o.value(QLatin1String("id")).toString() == QLatin1String("selftest-7002") &&
               o.value(QLatin1String("command")).toString() == QLatin1String("get_entries") &&
               o.value(QLatin1String("success")).toBool();
    });
    QJsonObject entriesData;
    for (const QJsonObject &o : busyRec.papers())
        if (o.value(QLatin1String("id")).toString() == QLatin1String("selftest-7002"))
            entriesData = o.value(QLatin1String("data")).toObject();
    const QJsonArray entryRows = entriesData.value(QLatin1String("entries")).toArray();
    check(entriesOk && !entryRows.isEmpty() && entriesData.contains(QLatin1String("leafId")),
          "只读桥面：镜像的 get_entries 回原样 Pi 会话条目（转录可读）");
    if (busyChannel) busyChannel->send(paper(QStringLiteral("7009"), QStringLiteral("get_state")));
    const bool readOnlyStamped = busyRec.waitPaper([](const QJsonObject &o) {
        return o.value(QLatin1String("id")).toString() == QLatin1String("selftest-7009") &&
               o.value(QLatin1String("command")).toString() == QLatin1String("get_state") &&
               o.value(QLatin1String("success")).toBool() &&
               o.value(QLatin1String("data")).toObject().value(QLatin1String("readOnly")).toBool();
    });
    check(
        readOnlyStamped,
        "只读面：镜像的 get_state 回 readOnly: true（页面据此走只读形态，与 sheet 旗标同源事实）");
    if (busyChannel)
        busyChannel->send(paper(QStringLiteral("7003"), QStringLiteral("prompt"),
                                QStringLiteral(",\"message\":\"改一下\"")));
    const bool writeRejected = busyRec.waitPaper([](const QJsonObject &o) {
        return o.value(QLatin1String("id")).toString() == QLatin1String("selftest-7003") &&
               !o.value(QLatin1String("success")).toBool();
    });
    QString writeError;
    for (const QJsonObject &o : busyRec.papers())
        if (o.value(QLatin1String("id")).toString() == QLatin1String("selftest-7003"))
            writeError = o.value(QLatin1String("error")).toString();
    check(writeRejected && writeError == QLatin1String("read-only subagent session"),
          QStringLiteral("只读桥面：写命令回「read-only subagent session」（与真后端逐字同）"));

    // 只读页的 turn 沿：把镜像页签藏起来（切回 captain 页签）再让那条 run 落定。
    // 普通会话页在这一步会留下未读；只读页不置 unread（User 定案「纯只读」的连带面）
    QPointer<QQuickItem> busyBody;
    const bool busyBodyReady = waitUntil(
        [&] {
            busyBody = findSheetBody(window, QStringLiteral("webAppSheet"), busyId);
            return busyBody != nullptr;
        },
        10000);
    call(selfTest, "activateTab", groupNid, 0, 2);
    const bool hidden =
        busyBodyReady &&
        waitUntil([&] { return busyBody && !busyBody->property("visibleActive").toBool(); }, 5000);
    if (captainChannel) {
        captainChannel->send(paper(QStringLiteral("7004"), QStringLiteral("_zu/subagents/abort"),
                                   QStringLiteral(",\"runId\":\"%1\"").arg(runningRun)));
        // 假后端的「读取即结算」（Q45）：名册重读把在旗标里的中止落定（真后端由
        // runner 返回时 settle），镜像心跳随之转到空闲——这就是 turn 收尾沿
        captainChannel->send(paper(QStringLiteral("7005"), QStringLiteral("_zu/subagents/list")));
    }
    const bool settledSeen = waitUntil(
        [&] {
            const QVariantMap live = liveOf(busyChannel);
            return busyChannel && busyChannel->state() != QLatin1String("running") &&
                   !live.value(QLatin1String("running")).toBool() &&
                   !live.value(QLatin1String("turnRunning")).toBool();
        },
        10000);
    const QJsonObject settledStatus = statusOf(busyId);
    check(hidden && settledSeen && !settledStatus.value(QLatin1String("busy")).toBool() &&
              !settledStatus.value(QLatin1String("unread")).toBool() &&
              !settledStatus.value(QLatin1String("failed")).toBool(),
          "活态只读：隐藏态的 turn 收尾沿不置未读（普通会话页在此会留 unread）");

    // SUB7+. 失败行的红点（补 B2 §4 的断言缺口）：subagent-fail: 剧本往同一份名册
    // 再种一条 status "failed" 的终态运行（假后端与真后端同构：镜像的
    // lastTurnFailed 只从运行记录现算，不读会话文件），它的只读页签因此必须
    // 「红点亮、busy 不亮」。这条之前没有任何地方钉住——failed 是六态里唯一
    // 既不在飞又不算成功的形状，红点与终止谓词都靠它证伪。
    const QString failedRun = QStringLiteral("run-selftest-failed");
    const QString failedAddr = QStringLiteral("cap-sub/%1").arg(failedRun);
    const QString failedId = QStringLiteral("subsession:cap-sub/%1").arg(failedRun);
    auto countSettled = [&] {
        int n = 0;
        for (const QJsonObject &o : captainRec.papers())
            if (o.value(QLatin1String("type")).toString() == QLatin1String("agent_settled")) n++;
        return n;
    };
    const int settledBeforeFail = countSettled();
    if (captainChannel)
        captainChannel->send(paper(QStringLiteral("7006"), QStringLiteral("prompt"),
                                   QStringLiteral(",\"message\":\"subagent-fail:看看失败行\"")));
    const bool failSeeded = waitUntil([&] { return countSettled() > settledBeforeFail; }, 15000);
    const QString failOpened =
        call3(selfTest, "openSubsessionSheet", captainId, failedRun, QStringLiteral("失败"))
            .toString();
    const QPointer<SidecarChannel> failChannel = waitChannel(process, failedAddr);
    const bool failAttached =
        failSeeded && failOpened == failedId && waitChannelEstablished(failChannel, 10000);
    const bool failSeen =
        failAttached && waitUntil(
                            [&] {
                                const QVariantMap live = liveOf(failChannel);
                                return failChannel &&
                                       failChannel->state() == QLatin1String("error") &&
                                       live.value(QLatin1String("lastTurnFailed")).toBool() &&
                                       !live.value(QLatin1String("running")).toBool();
                            },
                            10000);
    const QJsonObject failStatus = statusOf(failedId);
    check(failSeen && failStatus.value(QLatin1String("failed")).toBool() &&
              !failStatus.value(QLatin1String("busy")).toBool() &&
              !failStatus.value(QLatin1String("unread")).toBool(),
          "活态只读：失败行的页签亮红点（lastTurnFailed），busy 与未读都不亮");
    // 收掉这条页签：SUB8 的断言只该看着 subId 那一条的终止链
    call(selfTest, "closeSheet", failedId, {}, 1);
    const bool failClosed = waitUntil(
        [&] {
            return !call(selfTest, "hasOpenSheet", failedId, {}, 1).toBool() &&
                   process->findChannel(failedAddr) == nullptr;
        },
        12000);
    pump(200);
    check(failClosed, "关闭失败行页签：终态行不在飞，同样只释镜像表项（不打扰用户）");

    // SUB8. 关闭只读页签：完整终止链，且绝不 drain captain。closeSheetById → 产品
    // 路径 closeTab → drain；只读页 requested 不读状态直接 needsTime → proceed →
    // channel.close → sidecar 应答 → closed() → done()；摘除发生在 done 之后，所以
    // 摘除那一刻 closed 必已发出。后端收到过哪些 close 看它的 stderr（[mux] close
    // <地址>）：captain 的地址是 cap-sub，镜像地址都以 cap-sub/ 开头，按前缀区分
    ChannelRecorder subRec(subChannel, selfTest);
    bool askedUser = false;
    call(selfTest, "closeSheet", subId, {}, 1);
    const bool subClosed = waitUntil(
        [&] {
            if (call(selfTest, "drainPhase").toString() == QLatin1String("adjudicate"))
                askedUser = true;
            return !call(selfTest, "hasOpenSheet", subId, {}, 1).toBool();
        },
        12000);
    const bool closedBeforeRemove = subRec.closed();
    pump(300);  // 收口后续应答落定，缺席断言才有意义
    const QString harnessLog = process->stderrTail();
    const bool closeReplyOk = harnessLog.contains(QStringLiteral("[mux] close cap-sub/run-x"));
    const bool captainClosed = harnessLog.contains(QStringLiteral("[mux] close cap-sub，"));
    check(subClosed && closedBeforeRemove && closeReplyOk && !askedUser,
          "终止：只读页签 needsTime→proceed→close 应答→closed→done（不问用户、不读状态）");
    check(!captainClosed && captainChannel &&
              process->findChannel(captainId) == captainChannel.data() &&
              captainChannel->established() && !isReadOnly(captainSheet),
          "终止：只释放镜像表项——后端从未收到 captain 的 close，captain 的频道仍在");
    check(waitUntil([&] { return process->findChannel(subAddr) == nullptr; }, 5000) &&
              !call(selfTest, "hasOpenSheet", subId, {}, 1).toBool(),
          "终止：页签摘除、镜像频道从进程句柄注销（订阅不挂到进程退出）");

    // SUB8b. 「不读状态」的钉子（sheet-termination-protocol.md §5.2）：在跑的只读
    // 页签关闭同样不问用户。subId 那条不在名册、频道没有状态，证明不了「不读」；
    // 经 captain 频道手动派发一条 queued 运行（假后端没有 runner，它永远在飞；
    // 镜像把 queued 折叠成 state running），开它的只读页签等 busy 亮起再关——裁决
    // 若读了状态就会进询问相
    const int dispatchMark = static_cast<int>(captainRec.papers().size());
    if (captainChannel) {
        captainChannel->send(
            paper(QStringLiteral("7010"), QStringLiteral("_zu/subagents/dispatch"),
                  QStringLiteral(",\"agent\":\"scout\",\"task\":\"在飞的 queued 行\"")));
    }
    const bool dispatched = captainRec.waitPaper(
        [&](const QJsonObject &o) {
            return o.value(QLatin1String("id")).toString() == QLatin1String("selftest-7010") &&
                   o.value(QLatin1String("success")).toBool() &&
                   o.value(QLatin1String("data"))
                       .toObject()
                       .value(QLatin1String("run"))
                       .toObject()
                       .value(QLatin1String("runId"))
                       .toString()
                       .startsWith(QLatin1String("run-selftest-"));
        },
        dispatchMark);
    QString queuedRun;
    for (int i = dispatchMark; i < captainRec.papers().size(); i++) {
        const QJsonObject o = captainRec.papers().at(i);
        if (o.value(QLatin1String("id")).toString() == QLatin1String("selftest-7010"))
            queuedRun = o.value(QLatin1String("data"))
                            .toObject()
                            .value(QLatin1String("run"))
                            .toObject()
                            .value(QLatin1String("runId"))
                            .toString();
    }
    const QString queuedAddr = QStringLiteral("cap-sub/%1").arg(queuedRun);
    const QString queuedId = QStringLiteral("subsession:%1").arg(queuedAddr);
    const QString queuedOpened = dispatched ? call3(selfTest, "openSubsessionSheet", captainId,
                                                    queuedRun, QStringLiteral("在飞"))
                                                  .toString()
                                            : QString();
    const QPointer<SidecarChannel> queuedChannel = waitChannel(process, queuedAddr);
    ChannelRecorder queuedRec(queuedChannel, selfTest);
    const bool queuedBusy =
        queuedOpened == queuedId && waitChannelEstablished(queuedChannel, 10000) &&
        waitUntil(
            [&] {
                return queuedChannel && queuedChannel->state() == QLatin1String("running") &&
                       statusOf(queuedId).value(QLatin1String("busy")).toBool();
            },
            10000);
    bool queuedAsked = false;
    call(selfTest, "closeSheet", queuedId, {}, 1);
    const bool queuedClosed = waitUntil(
        [&] {
            if (call(selfTest, "drainPhase").toString() == QLatin1String("adjudicate"))
                queuedAsked = true;
            return !call(selfTest, "hasOpenSheet", queuedId, {}, 1).toBool();
        },
        12000);
    check(queuedBusy && queuedClosed && !queuedAsked && queuedRec.closed(),
          "终止：在跑的只读页签关闭同样不问用户——裁决不读状态（needsTime 直达）");

    stopBackendAndWait(process, "SUBSESSION 收尾：后端已退出");
    QDir(stateRoot).removeRecursively();
    qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
    return s_failures == 0 ? 0 : 1;
}

// ---- P/Y/WAITFOCUS/SC/R：Pi 会话默认流 + 脚本化后端 + 真实后端 ----
// 桩探针仍由频道地址前缀驱动（boot- 在跑 / busy- 在跑 / fail- open 失败 /
// neverclose- close 不应答）。T 组（STEER_SELFTEST_QUIT_OPEN=1）在最后一组末尾不关
// 会话页，带着它走正常退出（quitWithSheetOpen）
int runPiGroups(QQuickWindow *window, QQuickItem *selfTest) {
    using steer::plugin::SidecarChannel;
    using steer::plugin::SidecarProcess;

    const bool runReal = qEnvironmentVariableIsSet("STEER_SELFTEST_REAL_HARNESS");
    const bool quitOpen = qEnvironmentVariableIsSet("STEER_SELFTEST_QUIT_OPEN");

    // 进程句柄以 QML 引擎创建的那份插件单例为准（SidecarPlugin 的 QML_SINGLETON
    // 纪律），经 SelfTest 的 piLink() 探针取
    SidecarProcess *process =
        qobject_cast<SidecarProcess *>(call(selfTest, "piLink").value<QObject *>());
    if (!process) {
        check(false, "P 组夹具：拿不到 Pi 的进程句柄（SidecarPlugin::instance）");
        return 1;
    }

    // 直发探针的信纸 id 带前缀：页面的命令 id 是递增整数串，裸数字会撞
    auto probe = [](const char *id, const char *type) {
        return QStringLiteral("{\"id\":\"selftest-%1\",\"type\":\"%2\"}")
            .arg(QLatin1String(id), QLatin1String(type));
    };

    // P 组把登录 shell 换成 zsh 做夹具，R 组之前还原
    const QByteArray shellBefore = qgetenv("SHELL");
    // 宿主自定键的断言要写得死：P 组临时摘掉 main 的隔离根（STEER_STATE_DIR 回落
    // ~/.steer），块末还原。Workspaces 启动时已取走根，宿主写盘不受影响
    const QByteArray stateRootBefore = qgetenv("STEER_STATE_ROOT");

    {
        // 桩进程懒启动，此刻指定未晚；路径用 CMake 注入的源码树路径拼出
        const QByteArray stubPath =
            QByteArrayLiteral(STEER_SOURCE_DIR) + QByteArrayLiteral("/script/stub-pi-harness.mjs");
        qputenv("STEER_PI_HARNESS", stubPath);

        // B1 夹具。登录 shell 固定用 zsh，ZDOTDIR 指向临时目录：登录 shell（-l）
        // 改读 $ZDOTDIR/.zprofile，交互探测（-i）找 $ZDOTDIR/.zshrc 不存在即跳过，
        // 用户真实配置不掺和（里面有真凭据）。登录环境每个进程只解析一次，
        // 必须在第一次拉起后端之前设好。目录键取缺省值，断言才写得死
        qunsetenv("STEER_PI_NO_LOGIN_ENV");
        qunsetenv("STEER_STATE_ROOT");
        qunsetenv("STEER_PI_AGENT_DIR");
        qputenv("SHELL", QByteArrayLiteral("/bin/zsh"));
        const QString zdir =
            QDir::tempPath() +
            QStringLiteral("/steer-selftest-zdotdir-%1").arg(QCoreApplication::applicationPid());
        QDir().mkpath(zdir);
        QDir().mkpath(zdir + QStringLiteral("/fixture-bin"));
        {
            QFile zprofile(zdir + QStringLiteral("/.zprofile"));
            if (zprofile.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
                zprofile.write(
                    QStringLiteral("export PATH=\"%1:$PATH\"\n"
                                   "export http_proxy=\"http://fixture-proxy:3128\"\n"
                                   "export ALL_PROXY=\"socks5://fixture-all-proxy:1080\"\n"
                                   // 代理名单之外的变量也要带过去：凭据就是这一类
                                   "export STEER_FIXTURE_TOKEN=\"fixture-token-7f3a\"\n"
                                   // 值里有等号、空格、换行，都不能解析错位
                                   "export STEER_FIXTURE_EQ=\"left=right\"\n"
                                   "export STEER_FIXTURE_SPACE=\"a b c\"\n"
                                   "export STEER_FIXTURE_LINES=$'line1\\nline2'\n"
                                   // 应用环境里也有这个变量：以登录 shell 为准
                                   "export STEER_FIXTURE_BOTH=\"from-login-shell\"\n"
                                   // 这两个不该被登录环境改写（宿主自定键 / 不采信）
                                   "export STEER_STATE_DIR=\"/fixture/state-must-not-apply\"\n"
                                   "export XDG_RUNTIME_DIR=\"/fixture/xdg-must-not-apply\"\n")
                        .arg(zdir + QStringLiteral("/fixture-bin"))
                        .toUtf8());
            }
        }
        qputenv("ZDOTDIR", zdir.toUtf8());
        // 应用环境里的预置值：登录 shell 没有另外设置的变量保持应用的值
        //（https_proxy），两边都有的以登录 shell 为准（STEER_FIXTURE_BOTH）。
        // 代理名先清空，免得启动自检的终端里带着真代理混进来
        for (const char *name : {"http_proxy", "https_proxy", "all_proxy", "no_proxy", "HTTP_PROXY",
                                 "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"})
            qputenv(name, "");
        qputenv("https_proxy", "http://app-preset:8888");
        qputenv("STEER_FIXTURE_BOTH", "from-app");

        // ---- Y. 不驱逐 × 快照回场：容器切换永不终止工作、永不卸载 body——
        // 7 个容器（1 auto 会话 + 6 web）全部常驻；往返回场 web 页签 kind 不落
        // 占位、会话频道持续登记（body 从未销毁，无需重新 open），未挂门的页签
        // 不因回场误挂门
        {
            QString sessCid, sessSheet, webCid, webSheet;
            for (int i = 0; i < 7; i++) {
                if (i == 0)
                    call(selfTest, "setupSession");  // 容器 1：auto 会话
                else
                    call(selfTest, "setupOneWeb");  // 容器 2~7：web
                if (i == 0) {
                    sessCid = call(selfTest, "activeContainerId").toString();
                    sessSheet = layout(selfTest)["sheets"].toArray().at(0).toString();
                } else if (i == 1) {
                    webCid = call(selfTest, "activeContainerId").toString();
                    webSheet = layout(selfTest)["sheets"].toArray().at(0).toString();
                }
            }
            // 第 7 个容器入列后，前两个容器的 body 仍常驻（无逐出）
            const bool kept = waitUntil([&] {
                const QJsonArray openArr =
                    QJsonDocument::fromJson(call(selfTest, "openSheetIdsJson").toString().toUtf8())
                        .array();
                return openArr.contains(sessSheet) && openArr.contains(webSheet);
            });
            check(kept, "Y 组夹具：7 容器，前两个容器 body 仍常驻（不驱逐）");
            // 会话频道基线：记下实例指针，回场后断言同一实例（body 从未销毁的强证据）
            const QString sessSid = sessSheet.mid(QStringLiteral("session:").size());
            const QPointer<SidecarChannel> channelBefore = waitChannel(process, sessSid);
            check(!channelBefore.isNull(), "Y 组夹具：会话频道已登记");
            // 回场 1：web 页签句柄持续登记——kind 不落兜底占位、未挂门的不误挂
            call(selfTest, "openContainerById", webCid, {}, 1);
            const bool webBack = waitUntil([&] {
                return call(selfTest, "sheetKind", webSheet, {}, 1).toString() ==
                       QLatin1String("web");
            });
            check(webBack && call(selfTest, "sheetGated", webSheet, {}, 1) == QVariant(false),
                  "不驱逐回场：web 句柄持续登记（kind 不落占位），未挂门的页签不误挂门");
            // 回场 2：会话频道同一实例持续登记——body 从未销毁，频道无需重新登记
            call(selfTest, "openContainerById", sessCid, {}, 1);
            const bool sessKept =
                !channelBefore.isNull() && process->findChannel(sessSid) == channelBefore.data();
            check(sessKept, "不驱逐回场：会话频道同一实例持续登记（body 从未销毁）");
            // 再往返一次：body 仍全部常驻
            call(selfTest, "openContainerById", webCid, {}, 1);
            call(selfTest, "openContainerById", sessCid, {}, 1);
            const bool stillKept = waitUntil([&] {
                const QJsonArray openArr =
                    QJsonDocument::fromJson(call(selfTest, "openSheetIdsJson").toString().toUtf8())
                        .array();
                return openArr.contains(sessSheet) && openArr.contains(webSheet);
            });
            check(stillKept, "不驱逐：往返切换，body 仍全部常驻");
        }

        // P0. auto 装载即建立会话：WebAppSheet 在 body 创建时直调 establish（幂等），
        // 不等视图加载。同组补一个 web 页签——新实例化页签自动激活，会话页随即
        // 退居后台（place=1、shown=false、视图卸载），但会话已在后端建立：
        // 「不在第一屏也真实 reload」（docs/canvas-persistence.md）。判据取频道的
        // established（桩只对真实收到的 channel.open 应答 ok）
        call(selfTest, "setupSession");
        const QString sid0 = layout(selfTest)["sheets"].toArray().at(0).toString();
        const QString piSid0 = sid0.startsWith(QLatin1String("session:"))
                                   ? sid0.mid(QStringLiteral("session:").size())
                                   : QString();
        const QPointer<SidecarChannel> channel0 = waitChannel(process, piSid0);
        call(selfTest, "addSheetTo", call(selfTest, "activeNid").toString(), QVariant(), 1);
        const bool bgEstablished = channel0 && waitChannelEstablished(channel0);
        check(bgEstablished && call(selfTest, "sheetGated", sid0, {}, 1) == QVariant(false),
              "auto 装载：会话页退居后台仍建立会话（open 应答 ok，且不挂恢复门）");

        // P1 夹具：再来一个会话 sheet（新容器成为活动容器），等频道登记
        call(selfTest, "setupSession");
        // 页面冒烟探针要在页面 JS 开始执行前挂上：SheetHost 的 body Loader 是
        // 异步的，视图随 body 一起出现——body 一就位就挂，此刻渲染进程刚拿到导航
        const QJsonObject sessRoot = layout(selfTest);
        const QString sheetId = sessRoot["sheets"].toArray().at(0).toString();
        const QString piSid = sheetId.startsWith(QLatin1String("session:"))
                                  ? sheetId.mid(QStringLiteral("session:").size())
                                  : QString();
        check(
            sheetId.startsWith(QLatin1String("session:")) && piSid.size() == 36 &&
                call(selfTest, "sheetKind", sheetId, {}, 1).toString() == QLatin1String("session"),
            "实例化 session：id 形如 session:<uuid> 且 kind 为 session");
        QQuickItem *sheetBody = nullptr;
        waitUntil([&] {
            sheetBody = findSheetBody(window, "webAppSheet", sheetId);
            return sheetBody != nullptr;
        });
        QQuickItem *webView = sheetBody ? findItem(sheetBody, "webAppWebView") : nullptr;
        if (webView)
            call(selfTest, "attachJsProbe", QVariant::fromValue<QObject *>(webView), {}, 1);

        // SheetHost 常驻层持有该 sheet，频道已向进程句柄登记（路由表非空）。
        // body 是异步创建的，等频道登记完
        const QPointer<SidecarChannel> channel = waitChannel(process, piSid);
        QStringList openIds;
        const QJsonArray openArr =
            QJsonDocument::fromJson(call(selfTest, "openSheetIdsJson").toString().toUtf8()).array();
        for (const auto &v : openArr) openIds << v.toString();
        check(!channel.isNull() && openIds.contains(sheetId),
              "SheetHost 常驻层出现会话 sheet，频道已登记进程句柄的路由表");

        // 外壳通道：同一个 WebChannel 里除 channel 外还要登记 sheet 与 shell（Q37）。
        // 探针在 WebAppSheet 里读 registeredObjects 的 WebChannel.id（附件属性只在
        // QML 侧合法）
        QStringList channelIds;
        if (sheetBody) {
            const QJsonArray ids =
                QJsonDocument::fromJson(call(sheetBody, "registeredChannelIds").toString().toUtf8())
                    .array();
            for (const auto &id : ids) channelIds << id.toString();
        }
        qDebug().noquote() << "  [V] channelReady=" << (sheetBody != nullptr)
                           << "ids=" << channelIds;
        check(sheetBody && channelIds.contains(QLatin1String("channel")) &&
                  channelIds.contains(QLatin1String("sheet")) &&
                  channelIds.contains(QLatin1String("shell")),
              "外壳通道：WebChannel 同时登记 channel、sheet 与 shell（WebChannel.id 探针）");

        // 入口：能新建页面的地方共三处——侧栏项目行的「+」、页签条的「+」、空容器页
        // ——每一处都要有「Pi harness」（品牌字面量，不翻译；manifest 的 surface
        // title「对话」是页签缺省标题，不是入口文案）。页签条的「+」要已有页签才显示，只靠它等于没有
        // 入口，第一版就漏在这里。菜单项声明在 QML 里，按名字查对象即可，不用模拟鼠标
        {
            const QString dialog = QStringLiteral("Pi harness");
            QSet<QObject *> menus;
            // 常规位置：从窗口的 QObject 树找
            for (QObject *object : window->findChildren<QObject *>()) {
                if (object->objectName().startsWith(QLatin1String("newSheetMenu.")))
                    menus.insert(object);
            }
            // 页签组是 Repeater 的委托，QObject 父链不在窗口之下，要沿视觉树找
            std::function<void(QQuickItem *)> walkVisualTree = [&](QQuickItem *item) {
                for (QObject *object : item->findChildren<QObject *>()) {
                    if (object->objectName().startsWith(QLatin1String("newSheetMenu.")))
                        menus.insert(object);
                }
                for (QQuickItem *child : item->childItems()) walkVisualTree(child);
            };
            walkVisualTree(window->contentItem());

            auto menusNamed = [&](const QString &suffix) {
                QList<QObject *> out;
                for (QObject *menu : std::as_const(menus)) {
                    if (menu->objectName().endsWith(suffix)) out.append(menu);
                }
                return out;
            };
            // 菜单里能按 label 找到一项（text 是 MenuItem、label 是 ActionButton）
            auto offersLabel = [&](QObject *menu, const QString &label) {
                return std::ranges::any_of(menu->children(), [&](QObject *item) {
                    return item->property("text").toString() == label ||
                           item->property("label").toString() == label;
                });
            };
            // 每处至少要有一个实例；页签条那处每个页签组各有一份，都要有。
            // 逐 kind 覆盖：Pi harness / Piano / QuickIdea 一样三处缺一不可
            bool missing = false;
            for (const QString &label :
                 {dialog, QStringLiteral("Piano"), QStringLiteral("QuickIdea")}) {
                for (const char *suffix : {".sidebar", ".tabGroup"}) {
                    const QList<QObject *> found = menusNamed(QLatin1String(suffix));
                    if (found.isEmpty()) {
                        missing = true;
                        qDebug().noquote() << "    [入口诊断] 界面上没有 newSheetMenu" << suffix;
                    }
                    for (QObject *menu : found) {
                        if (offersLabel(menu, label)) continue;
                        missing = true;
                        qDebug().noquote() << "    [入口诊断]" << menu->objectName() << "里没有「"
                                           << label << "」";
                    }
                }
            }
            const QList<QObject *> emptyState =
                window->findChildren<QObject *>(QLatin1String("newSheetMenu.emptyState.chat"));
            const bool emptyStateHasDialog =
                emptyState.size() == 1 && emptyState.first()->property("label").toString() ==
                                              QStringLiteral("新建 Pi harness");
            const QList<QObject *> emptyStatePiano =
                window->findChildren<QObject *>(QLatin1String("newSheetMenu.emptyState.piano"));
            const bool emptyStateHasPiano = emptyStatePiano.size() == 1 &&
                                            emptyStatePiano.first()->property("label").toString() ==
                                                QStringLiteral("新建 Piano");
            const QList<QObject *> emptyStateQuickIdea =
                window->findChildren<QObject *>(QLatin1String("newSheetMenu.emptyState.quickidea"));
            const bool emptyStateHasQuickIdea =
                emptyStateQuickIdea.size() == 1 &&
                emptyStateQuickIdea.first()->property("label").toString() ==
                    QStringLiteral("打开 QuickIdea");
            check(!missing && emptyStateHasDialog,
                  "入口：侧栏「+」、页签条「+」、空容器页都能新建「Pi harness」");
            check(!missing && emptyStateHasPiano,
                  "入口：侧栏「+」、页签条「+」、空容器页都能新建 Piano");
            check(!missing && emptyStateHasQuickIdea,
                  "入口：侧栏「+」、页签条「+」、空容器页都能打开 QuickIdea");
        }

        // 频道录制器：挂在本会话 sheet 的频道上（sheet 关闭即随频道销毁）
        ChannelRecorder rec(channel, selfTest);

        // 握手只在冷启时发生（首条出站帧拉起进程 + 自动 hello），应答落在进程句柄
        // 的 helloReply；插件不暴露重发 hello
        const bool helloOk = waitUntil([&] { return !process->helloReply().isEmpty(); }, 15000);
        const QVariantMap hello = process->helloReply();
        check(helloOk && hello.value("piVersion").toString() == QLatin1String("stub-0.0.1") &&
                  hello.value("protocolVersion").toInt() == 3,
              "握手应答由进程句柄处理：hello ok 且 piVersion 已暴露（protocolVersion 3）");

        // B1. 登录 shell 的环境整份盖到后端的环境上（对标 VS Code）。桩把它看到
        // 的环境按 [stub-env] 键=值 打到 stderr，这里逐条对规则
        const QStringList stubEnvLines = process->stderrTail().split(u'\n');
        const auto envLine = [&stubEnvLines](const QString &keyValue) {
            const QString want = QStringLiteral("[stub-env] ") + keyValue;
            return stubEnvLines.contains(want);
        };
        const bool loginEnvApplied =
            [&stubEnvLines, &zdir] {
                const QString prefix = QStringLiteral("[stub-env] PATH=%1/fixture-bin:").arg(zdir);
                return std::ranges::any_of(
                    stubEnvLines, [&](const QString &line) { return line.startsWith(prefix); });
            }() &&
            envLine(QStringLiteral("http_proxy=http://fixture-proxy:3128")) &&
            envLine(QStringLiteral("ALL_PROXY=socks5://fixture-all-proxy:1080")) &&
            envLine(QStringLiteral("https_proxy=http://app-preset:8888")) &&
            envLine(QStringLiteral("STEER_FIXTURE_TOKEN=fixture-token-7f3a")) &&
            envLine(QStringLiteral("STEER_FIXTURE_EQ=left=right")) &&
            envLine(QStringLiteral("STEER_FIXTURE_SPACE=a b c")) &&
            process->stderrTail().contains(
                QStringLiteral("[stub-env] STEER_FIXTURE_LINES=line1\nline2\n")) &&
            envLine(QStringLiteral("STEER_FIXTURE_BOTH=from-login-shell")) &&
            !envLine(QStringLiteral("STEER_FIXTURE_BOTH=from-app"));
        check(loginEnvApplied,
              "登录 shell 环境整份盖到后端：PATH、代理、名单外的变量都到达桩，"
              "值里的等号与换行不错位；两边都有的以登录 shell 为准，登录 shell 没有的保持应用的值");
        const QString home = QStandardPaths::writableLocation(QStandardPaths::HomeLocation);
        // 宿主自定键只剩 STEER_STATE_DIR（PI_CODING_AGENT_DIR 改由 harness 自配：
        // SDK 自己的变量，登录 shell 里显式设了就认，宿主不再替它定）
        const bool hostKeysWin =
            envLine(QStringLiteral("STEER_STATE_DIR=%1/.steer").arg(home)) &&
            !process->stderrTail().contains(QLatin1String("state-must-not-apply")) &&
            !process->stderrTail().contains(QLatin1String("xdg-must-not-apply"));
        check(hostKeysWin,
              "宿主自定的目录键 STEER_STATE_DIR 不被登录环境改写；XDG_RUNTIME_DIR 不从登录 shell "
              "采信");

        if (channel) {
            // 桩经真实管道回信：频道发出的行到达桩，回程按地址投回同一频道（纯 Pi JSON）
            const int sentBefore = static_cast<int>(rec.lines().size());
            channel->send(probe("7", "get_state"));
            bool noPrefix = true;
            const bool roundTrip = waitUntil([&] {
                for (int i = sentBefore; i < rec.lines().size(); i++) {
                    const QString line = rec.lines().at(i);
                    const QJsonObject o = QJsonDocument::fromJson(line.toUtf8()).object();
                    if (o.value("id").toString() == QLatin1String("selftest-7")) {
                        noPrefix = !line.contains("/sessions/");
                        return o.value("type").toString() == QLatin1String("response") &&
                               o.value("success").toBool();
                    }
                }
                return false;
            });
            check(roundTrip && noPrefix,
                  "桩回信：频道收到纯 Pi JSON 应答（无 /sessions/ 前缀，id 原样带回）");

            // 附着进度经频道转发（协议 §4.2）：用新鲜的探针频道（boot-xyz，SelfTest
            // 的 bootBridge 探针），与页面会话的信号互不串扰（桩对每次 open 都回
            // loading，幂等早退除外）。stateData 是通知里的 data（{boot, live}），其
            // boot 应依次经历 models 与 resources；open ok 后**保留现值**（运行态通知
            // 随行 data.boot，协议「跨休眠保留」），页面晚连也读得到，下一次真 attach 才覆盖
            if (auto *bootChannel = qobject_cast<SidecarChannel *>(
                    call(selfTest, "bootBridge").value<QObject *>())) {
                ChannelRecorder bootRec(bootChannel, selfTest);
                bootChannel->establish();
                const auto bootPhase = [bootChannel] {
                    return bootChannel->stateData().value("boot").toMap().value("phase").toString();
                };
                const bool bootOk = waitUntil(
                    [&] {
                        return bootRec.bootPhases().contains(QStringLiteral("models")) &&
                               bootRec.bootPhases().contains(QStringLiteral("resources")) &&
                               bootPhase() == QStringLiteral("resources");
                    },
                    8000);
                if (!bootOk) {
                    qDebug().noquote()
                        << "    [附着进度诊断] established =" << bootChannel->established()
                        << "state =" << bootChannel->state() << "phases =" << bootRec.bootPhases()
                        << "states =" << bootRec.states().size()
                        << "stderrTail:" << process->stderrTail().section(u'\n', -6);
                }
                check(bootOk,
                      "附着进度经频道转发：models 与 resources 依次到达 stateData.boot，open ok "
                      "后保留现值");

                // 容器行活态经频道转发（协议 §4.2）：state / stateData / lastActiveAt
                // 是属性，只留现值。桩对 boot- 前缀回 running=true，判据取字段齐全
                const bool activityOk = waitUntil(
                    [&] {
                        const QVariantMap live = bootChannel->stateData().value("live").toMap();
                        return bootChannel->state() == QLatin1String("running") &&
                               live.value("running").toBool() &&
                               live.value("turnRunning").toBool() &&
                               live.value("pendingAskCount").toInt() == 0 &&
                               bootChannel->lastActiveAt() > 0;
                    },
                    3000);
                check(activityOk,
                      "容器行活态经频道转发：channel.state 到达 state / stateData / "
                      "lastActiveAt（running/turnRunning）");
            }

            // 桩发来未知 id 的行（地址 nope）：不崩溃、被丢弃、管道不失步
            const int leakedBefore = static_cast<int>(rec.lines().size());
            channel->send(probe("9", "_stub_unknown_route"));
            pump(500);
            bool leaked = false;
            for (int i = leakedBefore; i < rec.lines().size(); i++)
                if (rec.lines().at(i).contains("_stub_probe")) leaked = true;
            channel->send(probe("11", "get_state"));
            const bool stillAlive = rec.waitPaper(
                [](const QJsonObject &o) {
                    return o.value("id").toString() == QLatin1String("selftest-11") &&
                           o.value("type").toString() == QLatin1String("response");
                },
                leakedBefore);
            check(!leaked && stillAlive, "未知 id 的行：不投给频道、管道不失步");

            // B1. 超长完整行：上限临时调小（512B——须大于「地址 + 正常小行」，
            // 只让桩故意回的大行越限），宿主只应丢大行，正常行必须照常到达频道
            process->setMaxLineBytes(512);
            const int beforeHuge = static_cast<int>(rec.lines().size());
            channel->send(probe("31", "_stub_huge_line"));
            const bool hugeOk = waitUntil(
                [&] {
                    for (int i = beforeHuge; i < rec.lines().size(); i++) {
                        const QString line = rec.lines().at(i);
                        if (line.contains("_stub_huge_payload")) return false;  // 超长行漏进了频道
                        if (line.contains("_stub_after_huge")) return true;
                    }
                    return false;
                },
                5000);
            if (!hugeOk) {
                for (int i = beforeHuge; i < rec.lines().size(); i++)
                    qDebug().noquote() << "    [B1 诊断]" << rec.lines().at(i).left(120);
                qDebug().noquote()
                    << "    [B1 诊断] stubTail:" << process->stderrTail().section(u'\n', -4);
            }
            check(hugeOk, "超长完整行被丢弃，紧随的正常行照常到达频道");
            process->setMaxLineBytes(32 * 1024 * 1024);

            // B8. open 失败经频道通知页面：桩对地址以 fail- 开头的 open 故意回 ok:false
            //（failBridge 探针频道定义在 SelfTest.qml 里，比这个块活得久）
            auto *failChannel =
                qobject_cast<SidecarChannel *>(call(selfTest, "failBridge").value<QObject *>());
            ChannelRecorder failRec(failChannel, selfTest);
            if (failChannel) failChannel->establish({{"cwd", "/tmp"}});
            const bool failNotified = waitUntil([&] { return failRec.openFailed() > 0; });
            check(failNotified && failRec.openFailReason().contains("stub") && failChannel &&
                      !failChannel->established(),
                  "open 失败（ok:false）经频道的 openFailed 通知页面");

            // 重试路径：open 失败后页面重新 establish（SDK 页面每次加载后 establish
            // 一次），频道要重新 open。桩对这个地址的 open 恒回失败，所以重发的
            // establish 应再换来一次 openFailed，established 保持 false——不重新 open
            // 的话命令会直接落到未打开的会话上
            const int failsBefore = failRec.openFailed();
            if (failChannel) failChannel->establish();
            const bool reopened = waitUntil([&] { return failRec.openFailed() > failsBefore; });
            check(reopened && failChannel && !failChannel->established(),
                  "open 失败后重新 establish：频道重新 open（再换一次 "
                  "openFailed），而不是落到未打开的会话");
        } else {
            check(false, "P 组夹具：频道未登记，后续用例跳过");
        }

        // 页面上线后自己会发 get_state 与 get_entries（bindBridge 的快照两连发，命令
        // 全走频道，桩的 stderr 尾部可见），应答回到同一频道的 messageReceived——
        // 覆盖「页面 → 频道 → 桩 → 频道」的入口
        const bool pageConnected = waitUntil(
            [&] {
                return process->stderrTail().contains(QLatin1String("get_entries")) &&
                       rec.hasPaper([&](const QJsonObject &o) {
                           return o.value("type").toString() == QLatin1String("response") &&
                                  o.value("command").toString() == QLatin1String("get_state") &&
                                  o.value("success").toBool() &&
                                  o.value("data").toObject().value("sessionId").toString() == piSid;
                       });
            },
            10000);
        check(pageConnected,
              "页面经 @steer/plugin-shell 连上频道，快照两连发经频道到达桩（应答回到 "
              "messageReceived）");

        // ---- 页面冒烟：真实前端产物（pi-app/dist）装载。界面任务未完成，
        // 只断言稳定的东西——data-testid 之类的界面钩子由界面任务就位后再加
        if (webView) {
            // (c) 视图地址 = manifest 的 webApp.entry（body 的 entry 属性），不带
            // hash 路由——页面从频道的 address 知道自己是谁（桥才是地址）
            const QString entry = sheetBody ? sheetBody->property("entry").toString() : QString();
            const QUrl wantUrl(entry);
            const bool urlOk = !entry.isEmpty() && waitUntil([&] {
                return webView->property("url").toUrl() == wantUrl;
            });
            if (!urlOk)
                qDebug().noquote() << "    [页面冒烟诊断] 实际地址："
                                   << webView->property("url").toUrl().toString() << "期望："
                                   << wantUrl.toString();
            check(urlOk && !wantUrl.hasFragment(),
                  "页面冒烟：视图地址是 manifest 的 webApp.entry，不带 hash（桥才是地址）");

            // (a) 页面根节点挂载：#root 有子元素（React 挂载完成后才成立）
            call(
                selfTest, "runJs", QVariant::fromValue<QObject *>(webView),
                QVariant(QStringLiteral("document.getElementById('root') !== null"
                                        " && document.getElementById('root').children.length > 0")),
                2);
            const bool rootMounted = waitUntil(
                [&] {
                    return selfTest->property("jsDone").toBool() &&
                           selfTest->property("jsResult").toString() == QLatin1String("true");
                },
                10000);
            if (!rootMounted)
                qDebug().noquote()
                    << "    [页面冒烟诊断] jsDone =" << selfTest->property("jsDone").toBool()
                    << "jsResult =" << selfTest->property("jsResult").toString();
            check(rootMounted, "页面冒烟：#root 已挂载（有子元素）");

            // (b) JS 控制台无错误（探针从视图创建起收集，装载期的错误不漏）
            const int jsErrors = selfTest->property("jsErrorCount").toInt();
            if (jsErrors > 0)
                qDebug().noquote()
                    << "    [页面冒烟诊断] 控制台错误" << jsErrors << "条，最近一条："
                    << selfTest->property("jsLastError").toString();
            check(jsErrors == 0, "页面冒烟：JS 控制台无错误");

            // 会话名上报链：页面 store → sheet 桥 title → WebAppSheet 转写 handle
            //（桩的 get_state 带 sessionName「桩会话名称」）
            const bool titleReported = waitUntil([&] {
                return call(selfTest, "sheetTitle", sheetId, {}, 1).toString() ==
                       QStringLiteral("桩会话名称");
            });
            if (!titleReported)
                qDebug().noquote() << "    [标题上报诊断] handle.title ="
                                   << call(selfTest, "sheetTitle", sheetId, {}, 1).toString();
            check(titleReported, "会话名上报：页面经 sheet 桥 title 写入 sheet 句柄");
        } else {
            check(false, "页面冒烟夹具：视图未创建，冒烟用例跳过");
        }

        if (quitOpen && !runReal) {
            // T 组：会话页留着，走退出路径（桩不会自己退，正合适）
            quitWithSheetOpen(selfTest, process);
        } else {
            // 关闭 sheet：宿主向后端发 channel.close（此时进程在跑），桩应答 ok →
            // 频道 closed（ack 的回执）并从进程句柄注销
            const QString &sidBeforeClose = piSid;
            call(selfTest, "closeOnlySheet");
            const bool closedOk = waitUntil(
                [&] { return rec.closed() && process->findChannel(sidBeforeClose) == nullptr; });
            check(closedOk, "关闭 sheet：桩收到 close 并应答 ok，频道已注销");

            // 桩不会自己退：主动停掉，给真实后端的 R 组让出「进程未运行」的起点
            stopBackendAndWait(process, "P 组让出冷启：桩已退出");

            // B3. 握手版本校验：STUB_PROTOCOL_VERSION 改写应答版本 → 不匹配时
            // 告警、关停、exited(-1) 通知频道，且本次运行不再自动重启
            qputenv("STUB_PROTOCOL_VERSION", QByteArrayLiteral("2"));
            auto *failChannel3 =
                qobject_cast<SidecarChannel *>(call(selfTest, "failBridge").value<QObject *>());
            ChannelRecorder hs(failChannel3, selfTest);
            if (failChannel3) failChannel3->establish();  // 触发冷启 + 自动 hello
            const bool mismatch =
                waitUntil([&] { return hs.exitCode() == -1 && !process->running(); }, 8000);
            check(mismatch, "握手协议版本不匹配：exited(-1) 通知频道，进程被关停");
            // 再发两条（channel.open + 数据帧）：拉黑路径逐条作废并经 startFailed
            // 通知频道，不拉起
            if (failChannel3) {
                failChannel3->establish();
                failChannel3->send(probe("61", "get_state"));
            }
            pump(600);
            // 拉黑路径的 startFailed 原因是人类可读的「握手失败（…）」（974d516 起，
            // 此前是 "handshake-blacklisted program path"）；中文串须用 QStringLiteral
            check(!process->running() && hs.exitCode() == -1 &&
                      hs.startFailedReason().contains(QStringLiteral("握手失败")) &&
                      hs.pendingDropped(),
                  "握手失败后不再自动重启（再发两条命令仍不拉起，经 startFailed 作废）");
            qunsetenv("STUB_PROTOCOL_VERSION");

            // B5. 找不到后端程序：排队的命令作废（pendingDropped 逐频道通知）
            // + exited(-1)。覆盖键的路径原样用、不做存在性检查——起不来走
            // FailedToStart 的统一收尾
            qputenv("STEER_PI_HARNESS",
                    QByteArrayLiteral("/nonexistent/steer-selftest/pi-harness"));
            ChannelRecorder nf(failChannel3, selfTest);
            if (failChannel3) {
                failChannel3->send(probe("62", "get_state"));
                failChannel3->establish();
            }
            const bool startupFail =
                waitUntil([&] { return nf.pendingDropped() && !process->running(); });
            check(startupFail && nf.exitCode() == -1,
                  "找不到后端程序：排队命令作废（pendingDropped）且 exited(-1)");
            // 复原桩路径（R 组会另行覆盖；无 R 组时保持一致起点）
            qputenv("STEER_PI_HARNESS", stubPath);
        }

        // 夹具用完即删：每跑一次留一个目录，临时目录里会越积越多
        QDir(zdir).removeRecursively();
        // 隔离根还原（main 的临时目录）
        qputenv("STEER_STATE_ROOT", stateRootBefore);
    }

    // ---- WAITFOCUS. 待答会话的聚焦与 ask 跳转投递（issue_14）：toast 点击的
    // 宿主半边——focusSessionSheet 开容器/活页签，跳转标记经 ShellStore 的待投
    // 表（handle.noticeRequested）投给活页面；另盖真实 pageOpen 生命周期分支
    //（review F1）：曾加载页签隐藏后视图卸载、频道常驻而 pageAttached 必须复位，
    // 聚焦时跳转走补投路而非被即时路吞掉；页面半边（滚动 + flash）由 pi-app 的
    // bun test 覆盖
    {
        // B5 夹具给桩路径留下了「握手失败不再自动重启」标记：主动停一次
        // （stop 清标记，RESTORE 组收尾同款纪律），让本组会话能真实拉起
        stopBackendAndWait(process, "WAITFOCUS 冷启：标记已清且后端已退出");
        // 两个会话容器：先开 A 再开 B，聚焦回 A 验证跨容器路径
        call(selfTest, "setupSessionId", QStringLiteral("session:focus-a"), {}, 1);
        const QString faCid = call(selfTest, "activeContainerId").toString();
        call(selfTest, "setupSessionId", QStringLiteral("session:focus-b"), {}, 1);
        const QString fbCid = call(selfTest, "activeContainerId").toString();
        check(!faCid.isEmpty() && !fbCid.isEmpty() && faCid != fbCid,
              "WAITFOCUS：两个会话容器就位");
        const auto pageAttached = [&](const QString &sid) {
            return call(selfTest, "sheetPageAttached", sid, {}, 1).toBool();
        };
        const auto askJumpPending = [&](const QString &sid) {
            return call(selfTest, "pendingAskJump", sid, {}, 1).toBool();
        };
        // 曾加载夹具：B 的真实页面接上频道并发出首条命令（快照两连发）——等它
        // 自然发生，不伪造状态。SheetHost 的 body Loader 是异步的，频道要轮询取
        const QPointer<SidecarChannel> bChannel = waitChannel(process, QStringLiteral("focus-b"));
        ChannelRecorder bRec(bChannel, selfTest);
        const bool bLoaded =
            bChannel &&
            waitUntil(
                [&] {
                    return pageAttached(QStringLiteral("session:focus-b")) &&
                           bRec.hasPaper([](const QJsonObject &o) {
                               return o.value("type").toString() == QLatin1String("response") &&
                                      o.value("command").toString() == QLatin1String("get_state") &&
                                      o.value("success").toBool();
                           });
                },
                15000);
        check(bLoaded,
              "WAITFOCUS：活动页签的页面接上频道后发出首条命令（曾加载夹具，pageAttached 置位）");
        const QString focused =
            call(selfTest, "focusSessionSheet", QStringLiteral("focus-a"), {}, 1).toString();
        // 聚焦同步落定：A 的页面正在重载、尚未附着，跳转标记此刻就入表
        const bool aPending = askJumpPending(QStringLiteral("session:focus-a"));
        pump(100);
        check(focused == QLatin1String("session:focus-a") &&
                  call(selfTest, "activeContainerId").toString() == faCid,
              "WAITFOCUS：聚焦待答会话——开其所属容器并活页签");
        // review F1：曾加载页签隐藏后视图卸载，pageAttached 必须随视图复位（stale
        // true 会让 flushNotices 把通知投给空桥、补投标记被当场清掉）
        check(!pageAttached(QStringLiteral("session:focus-b")),
              "WAITFOCUS：曾加载页签隐藏后 pageAttached 随视图卸载复位");
        check(aPending, "WAITFOCUS：聚焦后留下 ask 跳转待投递标记");
        // 一次性消费：A 的页面重载附着 → WebAppSheet 调 flushNotices 投出并清表；
        // 之后再 flush 无可重投
        const bool aDelivered = waitUntil(
            [&] {
                return pageAttached(QStringLiteral("session:focus-a")) &&
                       !askJumpPending(QStringLiteral("session:focus-a"));
            },
            15000);
        call(selfTest, "flushNotices", QStringLiteral("session:focus-a"), {}, 1);
        check(aDelivered && !askJumpPending(QStringLiteral("session:focus-a")),
              "WAITFOCUS：跳转标记一次性消费（页面附着补投即清表，再 flush 无可重投）");
        check(call(selfTest, "focusSessionSheet", QStringLiteral("no-such"), {}, 1)
                  .toString()
                  .isEmpty(),
              "WAITFOCUS：未知会话不猜不新建（返回空）");
        // review F1 回归：聚焦回曾加载、现隐藏的 B——focusSessionSheet 同步入表时
        // 页面正在重载（pageAttached false），标记必须存活（走补投路）而非被
        // 即时路当场消费；随后页面重载接上通道，附着时补投消费标记
        const QString refocused =
            call(selfTest, "focusSessionSheet", QStringLiteral("focus-b"), {}, 1).toString();
        const bool bPending = askJumpPending(QStringLiteral("session:focus-b"));
        check(refocused == QLatin1String("session:focus-b") && bPending,
              "WAITFOCUS：重载窗口聚焦——跳转标记存活（即时路不吞补投）");
        const bool bDelivered = waitUntil(
            [&] {
                return pageAttached(QStringLiteral("session:focus-b")) &&
                       !askJumpPending(QStringLiteral("session:focus-b"));
            },
            15000);
        check(bDelivered, "WAITFOCUS：页面附着后补投送达（标记消费）");
        pump(100);
        // 收尾：逐个归档夹具容器（drain 一次只跑一个），不带状态进入后续用例
        call(selfTest, "archiveContainer", faCid, {}, 1);
        waitUntil([&] { return call(selfTest, "isArchived", faCid, {}, 1).toBool(); }, 8000);
        call(selfTest, "archiveContainer", fbCid, {}, 1);
        waitUntil([&] { return call(selfTest, "isArchived", fbCid, {}, 1).toBool(); }, 8000);
    }

    // ---- SC. 脚本化后端端到端（STEER_SELFTEST_SCRIPTED_HARNESS=1）----
    // 真实页面（pi-app 产物）↔ 频道 ↔ 脚本化后端（script/scripted-pi-harness.mjs，
    // 按真实线协议时序说话）。频道层断言事件序列与应答（messageReceived 的数据面、
    // stateReceived 的装载与活态、opened 的重开计数、closed 的 close 回执）；DOM 层
    // 断言打字、点击、剪贴板与隐藏再切回的重放。合成鼠标走标准 item 交付（剪贴板
    // 权限要真实用户操作）；打字经原生 value setter + input 事件（React 受控输入认这个）。
    // 后端侧的事实看夹具的 stderr：[mux] open <地址> #<n>（按地址计的 open 次数，新建
    // 与幂等重开都计）与 [mux] close <地址>，与 SUBSESSION 组同款判据
    if (qEnvironmentVariableIsSet("STEER_SELFTEST_SCRIPTED_HARNESS")) {
        // 真窗用例的前提：窗口必须真实上屏（exposed）——Qt WebEngine 在未 expose 的
        // 窗口里按 0×0 排版（innerWidth/innerHeight 为 0），合成鼠标的坐标全落空，
        // 页面也拿不到焦点（剪贴板断言挂）。从后台启动/被其他窗口遮住时系统不一定
        // 把新窗口带到前台，这里显式请求激活并等它上屏（上屏不了后面的断言会自己报
        // 出，不静默跳过）
        if (!window->isExposed()) {
            window->raise();
            window->requestActivate();
            waitUntil([&] { return window->isExposed(); }, 5000);
            pump(120);
        }
        // 冷启前置：前序组留活进程时本组会静默跑在旧后端上——SC 落回 stub，
        // scripted 内容断言整片失败（issue_14 的新前序组把这条隐含假设暴露了）。
        // 先停再设环境，保证本组后端按本组程序冷启；装载通知的录制也靠这个窗口
        //（冷启要等 node 起来几十毫秒，频道登记到装载通知之间录得上）
        stopBackendAndWait(process, "SC 冷启：旧后端已退出");
        const QString scriptedPath =
            QStringLiteral(STEER_SOURCE_DIR) + QStringLiteral("/script/scripted-pi-harness.mjs");
        qputenv("STEER_PI_HARNESS", scriptedPath.toUtf8());
        qputenv("STEER_SCRIPT_DELAY_MS", QByteArrayLiteral("10"));
        call(selfTest, "setupSession");
        const QJsonArray sSheets = layout(selfTest)["sheets"].toArray();
        const QString sId = sSheets.last().toString();
        const QString sSid = sId.startsWith(QLatin1String("session:")) ? sId.mid(8) : QString();
        // 本会话页的视图：按 sheetId 精确定位 body（webAppSheet）再找它的视图
        //（webAppWebView）——本组中途有子代理只读页签、浏览器页同在，全局按名找
        // 第一个会命中谁取决于谁可见。隐藏即卸载：视图随时可能不在，空守卫
        QPointer<QQuickItem> sBody;
        auto sViewOf = [&]() -> QQuickItem * {
            if (sBody.isNull()) sBody = findSheetBody(window, QStringLiteral("webAppSheet"), sId);
            return sBody ? findItem(sBody, QStringLiteral("webAppWebView")) : nullptr;
        };
        // 频道按地址登记（body 创建即写地址；restore auto 的 establish 随后发出），
        // 录制器从登记起就挂着：数据面的行、装载/活态通知、opened 计数、closed 回执
        const QPointer<SidecarChannel> sChannel = waitChannel(process, sSid);
        ChannelRecorder rec(sChannel, selfTest);
        // 频道保留的装载载荷现值（data.boot；活态报告随行保留，照协议 §4.2）
        auto bootPhase = [&] {
            return sChannel ? sChannel->stateData().value("boot").toMap().value("phase").toString()
                            : QString();
        };
        QQuickItem *sView = nullptr;
        const bool sReady = !sChannel.isNull();
        const bool sViewReady = sReady && waitUntil([&] {
                                    sView = sViewOf();
                                    return sView != nullptr;
                                });
        if (!sReady || !sViewReady) {
            check(false, "SC 组夹具：会话 sheet / 视图未就位");
        } else {
            call(selfTest, "attachJsProbe", QVariant::fromValue<QObject *>(sView), {}, 1);
            // 页面里求值（runJs 异步落 jsResult）；表达式须返回字符串
            auto pageEval = [&](const QString &js) -> QString {
                // 视图可能已卸载（隐藏即卸载）：空守卫，不让轮询空转
                sView = sViewOf();
                if (!sView) return QString();
                // 清陈旧结果 + 超时返回空串：offscreen 负载下 runJavaScript 回调
                // 偶发超默认宽限，旧写法会把上一次求值结果当本次返回（假阳/假阴）
                selfTest->setProperty("jsResult", QVariant(QString()));
                call(selfTest, "runJs", QVariant::fromValue<QObject *>(sView), QVariant(js), 2);
                if (!waitUntil([&] { return selfTest->property("jsDone").toBool(); }, 15000))
                    return QString();
                return selfTest->property("jsResult").toString();
            };
            // 直发探针：页面的命令 id 是递增整数串，自检的信纸 id 用 s 前缀不撞
            auto sSend = [&](const QString &json) {
                if (sChannel) sChannel->send(json);
            };
            // 元素中心 → 窗口坐标 → 真实鼠标点击（诊断用：最近的 rect 与命中结果）
            QString lastRect;
            QString lastHit;
            // SC0. 附着进度走频道（协议 §4.2）：脚本化后端在 open ok 前发两阶段
            // channel.state（loading + data.boot），宿主写进频道的 stateData；会话
            // 就绪后**保留现值**（活态报告随行 data.boot，照真实 mux 的跨休眠保留；
            // warm 进程里页面晚连也读得到，下一次真 open 才换）。播报的 DOM 呈现
            // 是加载屏里的瞬态，组件测试（session.test.tsx）已覆盖，这里断言确定性
            // 的一半：频道确实依次收到两阶段（录制器从频道登记起就挂着——冷启要等
            // node 起来，登记到装载通知之间有确定的窗口）、终态停在 resources
            auto clickTestID = [&](const QString &testID) -> bool {
                QString rect = pageEval(
                    QStringLiteral("(() => { const el = document.querySelector('[data-testid=%1]');"
                                   " if (!el) return ''; const r = el.getBoundingClientRect();"
                                   " return JSON.stringify({ x: r.x + r.width / 2, y: r.y + "
                                   "r.height / 2 }); })()")
                        .arg(testID));
                lastRect = rect;
                if (rect.isEmpty()) return false;
                // 虚拟化列表的行高测量会沉降、行位置漂移：等两次查询一致再点
                for (int attempt = 0; attempt < 4; attempt++) {
                    pump(80);
                    const QString again = pageEval(
                        QStringLiteral(
                            "(() => { const el = document.querySelector('[data-testid=%1]');"
                            " if (!el) return ''; const r = el.getBoundingClientRect();"
                            " return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 "
                            "}); })()")
                            .arg(testID));
                    if (again == rect) break;
                    lastRect = rect = again;
                    if (rect.isEmpty()) return false;
                }
                // 命中校验：坐标处的元素必须在目标内（行漂移/遮罩会落空）
                for (int attempt = 0; attempt < 5; attempt++) {
                    const QString hit = pageEval(
                        QStringLiteral(
                            "(() => { const el = document.querySelector('[data-testid=%1]');"
                            " if (!el) return 'no-el'; const r = el.getBoundingClientRect();"
                            " const h = document.elementFromPoint(r.x + r.width / 2, r.y + "
                            "r.height / 2);"
                            " return h && (el === h || el.contains(h)) ? 'hit' : 'miss:' + (h ? "
                            "(h.getAttribute('data-testid') || h.tagName) : 'null'); })()")
                            .arg(testID));
                    if (hit == QLatin1String("hit")) break;
                    lastHit = hit;
                    pump(100);
                }
                const QJsonObject r = QJsonDocument::fromJson(rect.toUtf8()).object();
                const QPointF scene =
                    sView->mapToScene(QPointF(r.value("x").toDouble(), r.value("y").toDouble()));
                mousePress(window, scene);
                mouseRelease(window, scene);
                return true;
            };
            // 先把目标滚进视口再点。装载块在转录开头，而热重开后转录停在底部：
            // 页脚的装载钮已退役（回看装载状态是低频操作），自检自己滚回去。
            // 两处等待都省不得（macOS runner 一轮实证红）：① 热重开后转录先出
            // 容器、条目（含开头的装载块）稍后才落——元素不在时 scrollIntoView
            // 静默跳过、clickTestID 查不到就落空，之后整段点击都落在视口外；
            // ② 滚完后行高实测到位可能再触发一次钉底把它翻回去——滚完等它真的
            // 留在视口里，被翻回去就再滚
            auto revealAndClickTestID = [&](const QString &testID) -> bool {
                const bool mounted = waitUntil(
                    [&] {
                        return pageEval(
                                   QStringLiteral(
                                       "(!!document.querySelector('[data-testid=%1]') ? 'true' : "
                                       "'false')")
                                       .arg(testID)) == QLatin1String("true");
                    },
                    5000);
                if (!mounted) return false;
                const QString inView = QStringLiteral(
                    "(() => { const el = document.querySelector('[data-testid=%1]');"
                    " if (!el) return 'false'; const r = el.getBoundingClientRect();"
                    " return r.top >= 0 && r.bottom <= window.innerHeight ? 'true' : 'false'; "
                    "})()");
                bool shown = false;
                for (int attempt = 0; attempt < 6 && !shown; ++attempt) {
                    pageEval(
                        QStringLiteral(
                            "(() => { const el = document.querySelector('[data-testid=%1]');"
                            " if (el) el.scrollIntoView({ block: 'start' }); return 'ok'; })()")
                            .arg(testID));
                    pump(150);
                    shown = pageEval(inView.arg(testID)) == QLatin1String("true");
                }
                return shown && clickTestID(testID);
            };
            // 点到生效为止：真实点击受开合动画/行高沉降影响会落空（macOS runner 上
            // SC5b/SC16/SC20 轮换红），点完按 effect 验效，没生效就再滚再点。只用于
            // 幂等可验效的开关类目标（effect 用 aria-expanded / 聚焦态），生效即停
            // ——再点会关回去；确认/停止这类一次性行为不经此处
            auto clickUntil = [&](const QString &testID, const QString &effectJs) -> bool {
                for (int round = 0; round < 3; ++round) {
                    if (!revealAndClickTestID(testID)) continue;
                    if (waitUntil([&] { return pageEval(effectJs) == QLatin1String("true"); }, 800))
                        return true;
                }
                return false;
            };
            // 常用验效：目标按钮的 aria-expanded
            auto expandedIs = [](const QString &testID) {
                return QStringLiteral(
                           "(() => { const el = document.querySelector('[data-testid=%1]');"
                           " return el && el.getAttribute('aria-expanded') === 'true' ? 'true' : "
                           "'false'; })()")
                    .arg(testID);
            };

            // SC1. 页面走到对话态（快照落地，加载面撤下）
            const bool sConversation = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(!!document.querySelector('[data-testid=transcript]')"
                               " && !document.querySelector('[data-testid=session-loading]')) ? "
                               "'true' : 'false'")) == QLatin1String("true");
                },
                10000);
            check(sConversation, "SCRIPTED：页面经频道与脚本化后端走到对话态");
            // 运行环境探针（两种平台都打）：真窗下窗口是否上屏（exposed）决定这组
            // 是否成立——没 expose 的窗口 Qt WebEngine 既不给页面视口尺寸也不出
            // 帧：页面按 0×0 排版，ResizeObserver 与滚动事件不再派发，虚拟化列表的
            // 行高停在坏值上，真实点击的坐标落到窗口外，聚焦与剪贴板断言也挂
            // （【实测】2026-12-11：exposed=false 时页脚元素的 rect.y = −458434）。
            // `exposed = true` 才算有效的真窗跑法，否则按 CI 同款加 offscreen
            {
                const QString pageEnv = pageEval(
                    QStringLiteral("JSON.stringify({ focus: document.hasFocus(), visibility: "
                                   "document.visibilityState,"
                                   " inner: [innerWidth, innerHeight], dpr: devicePixelRatio })"));
                const QWindow *focusWindow = QGuiApplication::focusWindow();
                qDebug().noquote()
                    << "    [SC 环境] page =" << pageEnv << "windowActive =" << window->isActive()
                    << "exposed =" << window->isExposed() << "dpr =" << window->devicePixelRatio()
                    << "size =" << window->width() << "x" << window->height() << "appFocusWindow ="
                    << (focusWindow == window ? "self"
                        : focusWindow         ? "other"
                                              : "none");
            }
            check(
                rec.bootPhases().contains(QStringLiteral("models")) &&
                    rec.bootPhases().contains(QStringLiteral("resources")) &&
                    bootPhase() == QLatin1String("resources"),
                "SCRIPTED：附着进度经频道转发（models 与 resources 依次到达，会话就绪后保留现值）");
            // SC5b 的参照：此后每次热重开（幂等 open）都不得让 loading 阶段再涨
            const int bootPhasesAfterOpen = static_cast<int>(rec.bootPhases().size());

            // SC2. 完整一轮：频道发 prompt，事件序列照真实时序，增量拼出全文
            const int beforeText = static_cast<int>(rec.papers().size());
            sSend(QStringLiteral("{\"id\":\"s1\",\"type\":\"prompt\",\"message\":\"text:你好\"}"));
            const bool textSettled = rec.waitPaper([](const QJsonObject &o) {
                return o.value("type").toString() == QLatin1String("agent_settled");
            });
            QList<QJsonObject> run;
            for (int i = beforeText; i < rec.papers().size(); i++) {
                const QJsonObject o = rec.papers().at(i);
                if (!o.isEmpty()) run.append(o);
            }
            QStringList types;
            QString deltas;
            // Pi 1.5.0 的常规消息落盘不发 entry_appended（只对特殊条目发出）：
            // 一轮里不得出现任何 entry_appended
            bool noEntryAppended = true;
            for (const auto &i : run) {
                const QString t = i.value("type").toString();
                if (t == QLatin1String("response")) continue;
                types.append(t);
                if (t == QLatin1String("entry_appended")) noEntryAppended = false;
                if (t == QLatin1String("message_update")) {
                    const QJsonObject ev = i.value("assistantMessageEvent").toObject();
                    if (ev.value("type").toString() == QLatin1String("text_delta"))
                        deltas += ev.value("delta").toString();
                }
            }
            // 常规消息没有 entry_appended（Pi 1.5.0）：序列里只有 agent 事件
            const QStringList wantTypes = {
                QStringLiteral("agent_start"),   QStringLiteral("turn_start"),
                QStringLiteral("message_start"), QStringLiteral("message_end"),
                QStringLiteral("message_start"), QStringLiteral("message_end"),
                QStringLiteral("turn_end"),      QStringLiteral("agent_end"),
                QStringLiteral("agent_settled"),
            };
            // message_update 若干夹在助手 message_start/end 之间：滤掉再比骨架
            QStringList skeleton;
            for (const QString &t : std::as_const(types))
                if (t != QLatin1String("message_update")) skeleton.append(t);
            if (!textSettled || skeleton != wantTypes || !noEntryAppended)
                qDebug().noquote()
                    << "    [SC2 诊断] settled =" << textSettled << "noEntry =" << noEntryAppended
                    << "types =" << skeleton.join(",");
            check(textSettled && skeleton == wantTypes && noEntryAppended,
                  "SCRIPTED：一轮的事件序列照真实时序（常规消息没有 entry_appended）");
            check(deltas.contains(QStringLiteral("# 脚本化回复")) &&
                      deltas.contains(QStringLiteral("完毕。")),
                  "SCRIPTED：text_delta 拼出脚本化全文");
            const bool textDom = waitUntil([&] {
                return pageEval(QStringLiteral(
                           "(document.querySelector('[data-testid=assistant-markdown]') || "
                           "{}).textContent"
                           " ? "
                           "(document.querySelector('[data-testid=assistant-markdown]')."
                           "textContent.includes('脚本化回复') ? 'true' : 'false') : 'false'")) ==
                       QLatin1String("true");
            });
            check(textDom, "SCRIPTED：回复落进转录的 Markdown 行");

            // SC2b. 转录顺序：用户的消息在助手回复之前（文档序）。回归：乐观行等不到
            // entry_appended 认领时会被 appendAt 规则排到助手行之后——用户实测过
            const QString orderJs = QStringLiteral(
                "(() => { const u = document.querySelector('[data-testid=user-message]');"
                " const a = document.querySelector('[data-testid=assistant-markdown]');"
                " if (!u || !a) return 'missing';"
                " return (u.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING) ? "
                "'user-first' : 'assistant-first'; })()");
            const QString order = pageEval(orderJs);
            if (order != QLatin1String("user-first"))
                qDebug().noquote() << "    [SC2b 诊断] order =" << order;
            check(order == QLatin1String("user-first"),
                  "SCRIPTED：用户消息排在助手回复之前（转录顺序）");

            // SC3. 中止：long 剧本流式中发 abort，aborted 收场
            sSend(QStringLiteral("{\"id\":\"s2\",\"type\":\"prompt\",\"message\":\"long:停\"}"));
            const bool longStarted = rec.waitPaper([](const QJsonObject &o) {
                return o.value("type").toString() == QLatin1String("message_update") &&
                       o.value("assistantMessageEvent").toObject().value("type").toString() ==
                           QLatin1String("text_delta");
            });
            sSend(QStringLiteral("{\"id\":\"s3\",\"type\":\"abort\"}"));
            const bool aborted = rec.waitPaper([](const QJsonObject &o) {
                return o.value("type").toString() == QLatin1String("agent_settled") &&
                       o.value("aborted").toBool();
            });
            check(longStarted && aborted, "SCRIPTED：流式中 abort 以 aborted 收场");

            // SC3b. 忙时存活：容器切换永不终止在途 turn——long 剧本（20 秒确定性
            // 窗口）流式中切去新容器再切回，增量持续到达（runtime 活着：重放与
            // 实时增量都只能来自活 runtime），全程没有 close 控制帧；随后用户
            // abort 干净收场。回归：旧 LRU 逐出会在切走时 close(graceMs) 杀掉
            // 在途 turn。两点设计约束：不改 STEER_SCRIPT_DELAY_MS（后端是先启动
            // 的长寿子进程，环境在启动时快照，宿主 qputenv 到不了它）；不等长轮
            // 自然收场（delay 10ms 下 long 是 2000 段流，跑满会加载页面、拖垮
            // 下游检查），存活由「切回后增量仍到达」直接断言，收场路径由 abort 钉
            const QString busyCid = call(selfTest, "activeContainerId").toString();
            // close 的缺席看两处：频道没发过 closed()（close ack 的回执），夹具的
            // stderr 没有「[mux] close <地址>」（与 SUB8 同款判据）
            auto busyCloses = [&] {
                return rec.closed() ||
                       process->stderrTail().contains(QStringLiteral("[mux] close %1，").arg(sSid));
            };
            // busyBefore 起的新信纸：录制器的 hasPaper(match, from) 就是这个语义
            const int busyBefore = static_cast<int>(rec.papers().size());
            auto busyPaper = [&](const std::function<bool(const QJsonObject &)> &match) {
                return rec.hasPaper(match, busyBefore);
            };
            auto busyDeltas = [&]() {
                int n = 0;
                for (int i = busyBefore; i < rec.papers().size(); i++) {
                    const QJsonObject o = rec.papers().at(i);
                    if (o.value("type").toString() == QLatin1String("message_update") &&
                        o.value("assistantMessageEvent").toObject().value("type").toString() ==
                            QLatin1String("text_delta"))
                        n++;
                }
                return n;
            };
            sSend(QStringLiteral(
                "{\"id\":\"s3b\",\"type\":\"prompt\",\"message\":\"long:忙时切走再切回\"}"));
            const bool busyStarted = waitUntil([&] { return busyDeltas() > 0; });
            // 切去终端容器（native body，不新增渲染进程）：语义同款容器切换，
            // 避免 offscreen 下中途多 spawn 一个 WebEngine 渲染进程加剧争用
            const QString awayCid = call(selfTest, "setupTerminalContainer").toString();
            call(selfTest, "openContainerById", busyCid, {}, 1);
            // 切回后增量仍到达：被逐出杀掉的 runtime 既不能重放也不能续流，
            // 计数会冻结——这条断言不空转
            const int deltasAtBack = busyDeltas();
            const bool busySurvived = waitUntil([&] { return busyDeltas() > deltasAtBack; }, 10000);
            check(busyStarted && busySurvived,
                  "SCRIPTED：turn 中途切换容器不终止工作（切回后增量持续到达）");
            check(!busyCloses() && sChannel && sChannel->established(),
                  "SCRIPTED：容器切换不发 close 控制帧（视图管理永不终止工作）");
            // 用户 abort 仍干净收场（停止路径不被切换破坏），也收掉长轮负载
            sSend(QStringLiteral("{\"id\":\"s3c\",\"type\":\"abort\"}"));
            const bool busyAborted = waitUntil(
                [&] {
                    return busyPaper([](const QJsonObject &o) {
                        return o.value("type").toString() == QLatin1String("agent_settled") &&
                               o.value("aborted").toBool();
                    });
                },
                10000);
            check(busyAborted, "SCRIPTED：忙时存活后用户 abort 仍以 aborted 干净收场");

            // SC4（审批卡）已随审批门整体移除：脚本化后端不再有 tools 的 select 门，
            // 扩展界面请求的待答卡面（对话内应答）由 pi-app 的组件测试覆盖。工具卡折叠柄的点击面
            // （原先由 SC4 的 tools 一轮顺手留在转录里）改由这里自己起一轮。
            const int beforeTools = static_cast<int>(rec.papers().size());
            sSend(QStringLiteral("{\"id\":\"s4\",\"type\":\"prompt\",\"message\":\"tools:演示\"}"));
            const bool toolsSettled = waitUntil([&] {
                for (int i = beforeTools; i < rec.papers().size(); i++) {
                    const QJsonObject o = rec.papers().at(i);
                    if (o.value("type").toString() == QLatin1String("agent_settled") &&
                        !o.value("aborted").toBool())
                        return true;
                }
                return false;
            });
            // 工具卡真的进转录（SC7a 的 tool-toggle 点击依赖它，这里把依赖变显式）
            const bool toolCardInTranscript = waitUntil([&] {
                return pageEval(QStringLiteral("!!document.querySelector('[data-testid=tool-toggle]"
                                               "') ? 'true' : 'false'")) == QLatin1String("true");
            });
            check(toolsSettled && toolCardInTranscript,
                  "SCRIPTED：tools 剧本一轮收场，工具卡进转录");

            // SC5. 隐藏再切回：流式中切走（视图卸载）再切回，open 重放在途一轮
            const QString sNid = call(selfTest, "activeNid").toString();
            call(selfTest, "addSheetTo", sNid, QVariant(), 1);
            sSend(QStringLiteral("{\"id\":\"s5\",\"type\":\"prompt\",\"message\":\"long:重放\"}"));
            const bool replayStream = rec.waitPaper([](const QJsonObject &o) {
                return o.value("type").toString() == QLatin1String("message_update") &&
                       o.value("assistantMessageEvent").toObject().value("type").toString() ==
                           QLatin1String("text_delta");
            });
            call(selfTest, "activateTab", sNid, 1, 2);
            const bool unloaded = waitUntil([&] { return sViewOf() == nullptr; });
            call(selfTest, "activateTab", sNid, 0, 2);
            const bool reloaded = waitUntil([&] { return sViewOf() != nullptr; });
            // 重放从重载后算：隐藏期间频道仍收直播行（body 常驻、频道是路由的
            // 落点），那些不算重放。切回后页面 attach() → establish()：频道再收一条
            // channel.open 的应答（opened 再发），夹具按地址计的 open 次数跟着加一
            const int openedBeforeReplay = rec.opened();
            const int beforeReplay = static_cast<int>(rec.papers().size());
            sView = sViewOf();
            if (sView)
                call(selfTest, "attachJsProbe", QVariant::fromValue<QObject *>(sView), {}, 1);
            // SC5b（热重开不回放装载，本仓语义）：切回重载走幂等 open（活会话
            // 只重放不发装载通知）——频道的保留现值仍在（活态报告随行 data.boot，
            // 装载事实跨重连回放的参照），页面侧转录开头的装载块因此画得出上一轮
            // 装载（boot facts 订阅即得 data.boot 现值；v2 里装载清单是对话
            // 内容的一部分，摘要行即入口），而播报清单（phases 只收活阶段）不得
            // 出现在加载屏里。
            // 注：harness 的热重开加载屏窗口常在一次 runJs 往返内结束（实测
            // loadingSeen 常为 false），DOM 采样拿不到窗口就无法构成反证——故
            // 「清单不回放」的确定性断言归 pi-app 单测（store 三例 + 加载屏两
            // 态标题）；这里断言仍可观测的：转录取代加载屏、频道保留现值在、
            // 装载通知不重发（bootPhases 不涨）、横幅回放事实（且若真采到了
            // 加载屏窗口，则窗口里不得有清单）
            bool sLoadingSeen = false;
            bool sChecklistSeen = false;
            const bool sConversationBack = waitUntil(
                [&] {
                    const bool loading =
                        pageEval(QStringLiteral("(!!document.querySelector('[data-testid=session-"
                                                "loading]')) ? 'true' : 'false'")) ==
                        QLatin1String("true");
                    if (loading) sLoadingSeen = true;
                    if (loading && pageEval(QStringLiteral(
                                       "(!!document.querySelector('[data-testid=boot-checklist]')) "
                                       "? 'true' : 'false'")) == QLatin1String("true"))
                        sChecklistSeen = true;
                    return pageEval(QStringLiteral(
                               "(!!document.querySelector('[data-testid=transcript]')"
                               " && !document.querySelector('[data-testid=session-loading]')) ? "
                               "'true' : 'false'")) == QLatin1String("true");
                },
                20000);
            // 装载块回放事实：往返后转录停在底部，先滚回转录开头再真实点装载块
            // 的摘要行展开；块在视口里、摘要带技能面、警告合计来自 boot
            // facts 的保留现值（脚本后端 resources 带一条技能警告 → 1）。技能面
            // 定稿态默认折叠：点面头展开，面里读得到 alpha（脚本后端给自检的
            // 既有名单）；看完点摘要行收回，后续用例的 header 回到一行高。
            // 落点取证：页面侧记下真实点击到达的事件与目标——点落空时区分
            // 「事件没进页面」「落在别的元素上」「到了但没生效」
            pageEval(QStringLiteral(
                "(() => { window.__scEvents = [];"
                " for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click'])"
                "  document.addEventListener(type, (e) => { const el = e.target instanceof Element "
                "? e.target.closest('[data-testid]') : null;"
                "   window.__scEvents.push(type + ':' + (el ? el.getAttribute('data-testid') : "
                "(e.target instanceof Element ? e.target.tagName : '?'))); }, true);"
                " return 'ok'; })()"));
            const bool sBlockToggled =
                clickUntil(QStringLiteral("loadout-block-toggle"),
                           expandedIs(QStringLiteral("loadout-block-toggle")));
            const bool sBlockOpen = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const el = "
                               "document.querySelector('[data-testid=loadout-block]');"
                               " const toggle = "
                               "document.querySelector('[data-testid=loadout-block-toggle]');"
                               " if (!el || !toggle || toggle.getAttribute('aria-expanded') !== "
                               "'true') return 'false:closed';"
                               " const r = el.getBoundingClientRect();"
                               " return r.top >= 0 && r.top <= 120 ? 'true' : 'false:' + "
                               "Math.round(r.top); })()")) == QLatin1String("true");
                },
                10000);
            const bool sBlockFacts = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const summary = "
                               "document.querySelector('[data-testid=loadout-block-summary]');"
                               " const trouble = "
                               "document.querySelector('[data-testid=loadout-block-trouble]');"
                               // 摘要文案随页面 locale（navigator.language：zh 中文、其余英文），
                               // 不能找「技能」；脚本后端给的技能数 126 两边都在
                               " return summary && summary.textContent.includes('126') && trouble "
                               "&& trouble.textContent.trim() === '1'"
                               " ? 'true' : 'false'; })()")) == QLatin1String("true");
                },
                10000);
            const bool sFaceClicked = clickTestID(QStringLiteral("init-loadout-face-head-skills"));
            // 长清单缺省收起（后代叶子超过 12 条的分组行）：用户作用域那一组先收着，
            // 面里看得到作用域行、看不到它的条目；点行展开后条目才在
            const bool sLongGroupFolded = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const tree = "
                               "document.querySelector('[data-testid=init-loadout-tree-skills]');"
                               " if (!tree || "
                               "!tree.querySelector('[data-testid=\"init-loadout-row-skills-scope:"
                               "user\"]')) return 'no-group';"
                               " return tree.textContent.includes('alpha') ? 'unfolded' : "
                               "'folded'; })()")) == QLatin1String("folded");
                },
                5000);
            // 长清单的缺省收起是逐层的：作用域行下面可能还有收着的长提供方行——
            // 把途中最上面一个收着的分组行逐个点开，直到名单里的条目出现
            // 行 id 带冒号（scope:user）：选择器要加引号，clickTestID 那套不加引号的
            // 属性选择器在这里不合法
            const bool sGroupOpened =
                pageEval(QStringLiteral("(() => { const c = "
                                        "document.querySelector('[data-testid=\"init-loadout-caret-"
                                        "skills-scope:user\"]');"
                                        " if (!c) return 'missing'; c.scrollIntoView({ block: "
                                        "'center' }); c.click(); return 'ok'; })()")) ==
                QLatin1String("ok");
            bool sAlphaShown = false;
            for (int guard = 0; guard < 6 && !sAlphaShown; ++guard) {
                sAlphaShown = waitUntil(
                    [&] {
                        return pageEval(QStringLiteral(
                                   "(() => { const tree = "
                                   "document.querySelector('[data-testid=init-loadout-tree-skills]'"
                                   ");"
                                   " return tree && tree.textContent.includes('alpha') ? 'true' : "
                                   "'false'; })()")) == QLatin1String("true");
                    },
                    1500);
                if (!sAlphaShown) {
                    pageEval(QStringLiteral(
                        "(() => { const c = "
                        "Array.from(document.querySelectorAll('[data-testid^=init-loadout-caret-"
                        "skills-]'))"
                        ".find((el) => el.getAttribute('aria-expanded') === 'false');"
                        " if (c) c.click(); return !!c; })()"));
                }
            }
            const bool sBlockToggleClicked = clickTestID(QStringLiteral("loadout-block-toggle"));
            const bool sBlockClosed = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const t = "
                               "document.querySelector('[data-testid=loadout-block-toggle]');"
                               " return t && t.getAttribute('aria-expanded') === 'false' ? 'true' "
                               ": 'false'; })()")) == QLatin1String("true");
                },
                5000);
            // 不回放装载：录制器记下的 loading 阶段与 SC0 之后一样多（幂等 open 不发）
            const bool sBootKept =
                sChannel && !sChannel->stateData().value("boot").toMap().isEmpty();
            const bool sNoBootReplay = rec.bootPhases().size() == bootPhasesAfterOpen;
            if (!(sConversationBack && !(sLoadingSeen && sChecklistSeen) && sBlockFacts &&
                  sBootKept && sNoBootReplay && sBlockToggled && sBlockOpen && sFaceClicked &&
                  sLongGroupFolded && sGroupOpened && sAlphaShown && sBlockToggleClicked &&
                  sBlockClosed)) {
                qDebug().noquote()
                    << "    [SC5b 诊断] back =" << sConversationBack
                    << "loadingSeen =" << sLoadingSeen << "checklistSeen =" << sChecklistSeen
                    << "blockFacts =" << sBlockFacts << "toggled =" << sBlockToggled
                    << "open =" << sBlockOpen << "face =" << sFaceClicked
                    << "alpha =" << sAlphaShown << "closed =" << sBlockToggleClicked << sBlockClosed
                    << "bootPhase =" << bootPhase() << "bootPhases =" << rec.bootPhases();
                // 点落空时再看页面侧：块的开合、转录的滚动位与落点
                qDebug().noquote()
                    << "    [SC5b 页面]"
                    << pageEval(QStringLiteral(
                           "(() => { const t = "
                           "document.querySelector('[data-testid=loadout-block-toggle]');"
                           " const el = document.querySelector('[data-testid=session-transcript]');"
                           " const a = document.activeElement;"
                           " return JSON.stringify({ expanded: t ? t.getAttribute('aria-expanded') "
                           ": null,"
                           " scrollTop: el ? Math.round(el.scrollTop) : null, scrollHeight: el ? "
                           "el.scrollHeight : null,"
                           " blockTop: el ? Math.round(el.getBoundingClientRect().top) : null,"
                           " active: a ? (a.getAttribute('data-testid') || a.tagName) : null }); "
                           "})()"))
                    << "events ="
                    << pageEval(QStringLiteral("JSON.stringify(window.__scEvents || null)"))
                    << "lastRect =" << lastRect << "lastHit =" << lastHit;
            }
            check(sConversationBack && !(sLoadingSeen && sChecklistSeen) && sBlockFacts &&
                      sBootKept && sNoBootReplay,
                  "SCRIPTED：热重开（切回重载）转录取代加载屏、频道保留现值在且不回放装载、装载块回"
                  "放装载事实");
            check(
                sBlockToggled && sBlockOpen && sFaceClicked && sAlphaShown && sBlockToggleClicked &&
                    sBlockClosed,
                "SCRIPTED：滚回转录开头点摘要行展开装载块；定稿态点面头展开技能面，读得到装载名单");
            // 重放：重载后出现 agent_start（在途一轮从头重放；直播的中途行
            // 不会发 agent_start，通道就绪与首命令之间的缝隙可能先漏几条直播行）
            const bool replayed = waitUntil(
                [&] {
                    for (int i = beforeReplay; i < rec.papers().size(); i++) {
                        const QJsonObject o = rec.papers().at(i);
                        if (o.value("type").toString() == QLatin1String("agent_start")) return true;
                    }
                    return false;
                },
                10000);
            const bool replaySettled = waitUntil(
                [&] {
                    for (int i = beforeReplay; i < rec.papers().size(); i++) {
                        const QJsonObject o = rec.papers().at(i);
                        if (o.value("type").toString() == QLatin1String("agent_settled"))
                            return true;
                    }
                    return false;
                },
                30000);
            // 切回重载的 open 事实：opened 再发（频道面）+ 夹具的 open 计数加一（后端面）
            const bool reopenedOnBack =
                waitUntil([&] { return rec.opened() > openedBeforeReplay; }, 10000);
            const bool reopenLogged = process->stderrTail().contains(
                QStringLiteral("[mux] open %1 #%2").arg(sSid).arg(openedBeforeReplay + 1));
            if (!replayed)
                qDebug().noquote()
                    << "    [SC5 诊断] 重载后行数 =" << (rec.papers().size() - beforeReplay);
            if (!(replayStream && unloaded && reloaded && reopenedOnBack && reopenLogged &&
                  replayed && replaySettled))
                qDebug().noquote()
                    << "    [SC5 诊断] stream =" << replayStream << "unloaded =" << unloaded
                    << "reloaded =" << reloaded << "reopened =" << reopenedOnBack
                    << "reopenLogged =" << reopenLogged << "opened =" << rec.opened()
                    << "replayed =" << replayed << "settled =" << replaySettled
                    << "stderrTail:" << process->stderrTail().section(u'\n', -6);
            check(replayStream && unloaded && reloaded && reopenedOnBack && reopenLogged &&
                      replayed && replaySettled,
                  "SCRIPTED：隐藏卸载视图，切回重载（频道再收一次 open 应答）并重放在途一轮到收场");

            // SC6. DOM 打字 + 真实鼠标点发送：prompt 经频道发出，用户行落转录
            // 长轮还在跑时发送位是停止：等它收场（页面态回空闲）再测发送
            const bool idleAgain = waitUntil(
                [&] {
                    return pageEval(QStringLiteral("!!document.querySelector('[data-testid=session-"
                                                   "send]') ? 'true' : 'false'")) ==
                           QLatin1String("true");
                },
                30000);
            // 重载后的页面要等 composer 挂载（频道的收场不等页面装载）
            const bool composerBack = waitUntil(
                [&] {
                    return pageEval(QStringLiteral("!!document.querySelector('[data-testid=session-"
                                                   "input]') ? 'true' : 'false'")) ==
                           QLatin1String("true");
                },
                10000);
            // 视图先拿焦点（offscreen 下剪贴板与点击都要求文档聚焦）
            if (sView) sView->forceActiveFocus();
            const QString typedResult = pageEval(
                QLatin1String(kComposerHelpersJs) +
                QStringLiteral(
                    "(() => { const el = document.querySelector('[data-testid=session-input]');"
                    " return window.__steerType(el, 'text:打字', false); })()"));
            const bool typed = typedResult == QLatin1String("ok");
            const int beforeTyped = static_cast<int>(rec.papers().size());
            const bool clickedSend = clickTestID(QStringLiteral("session-send"));
            // prompt 是上行命令，不在下行记录里：断言它的下行应答
            const bool typedPrompt = waitUntil([&] {
                for (int i = beforeTyped; i < rec.papers().size(); i++) {
                    const QJsonObject o = rec.papers().at(i);
                    if (o.value("type").toString() == QLatin1String("response") &&
                        o.value("command").toString() == QLatin1String("prompt") &&
                        o.value("success").toBool())
                        return true;
                }
                return false;
            });
            const bool userRow = waitUntil([&] {
                return pageEval(QStringLiteral(
                           "(() => { const els = "
                           "document.querySelectorAll('[data-testid=user-message]');"
                           " for (const el of els) if (el.textContent.includes('打字')) return "
                           "'true'; return 'false'; })()")) == QLatin1String("true");
            });
            if (!(typed && clickedSend && typedPrompt && userRow))
                qDebug().noquote()
                    << "    [SC6 诊断] idle =" << idleAgain << "composerBack =" << composerBack
                    << "typedResult =" << typedResult << "rect =" << lastRect
                    << "clicked =" << clickedSend << "inputValue ="
                    << pageEval(QLatin1String(kComposerHelpersJs) +
                                QStringLiteral("window.__steerVal(document.querySelector('[data-"
                                               "testid=session-input]'))"))
                    << "sendExists ="
                    << pageEval(QStringLiteral("!!document.querySelector('[data-testid=session-"
                                               "send]') ? 'true' : 'false'"))
                    << "stopExists ="
                    << pageEval(QStringLiteral("!!document.querySelector('[data-testid=session-"
                                               "stop]') ? 'true' : 'false'"))
                    << "footerHtml ="
                    << pageEval(
                           QStringLiteral("(() => { const c = "
                                          "document.querySelector('[data-testid=session-composer]')"
                                          "; return c ? c.innerHTML.slice(-400) : 'none'; })()"))
                    << "prompt =" << typedPrompt << "userRow =" << userRow;
            check(typed && clickedSend && typedPrompt && userRow,
                  "SCRIPTED：composer 打字 + 真实点击发送，用户行落转录");

            // SC7. 剪贴板写入（产品实际用的路）：真实鼠标点复制按钮（用户操作），
            // 宿主侧读系统 clipboard 验证 writeText 落地。页面自己不用 readText。
            // 把元素滚进视口中央：rect 差值法（offsetTop 相对 absolute 行包装，不可用；
            // scrollIntoView 在虚拟化列表里实测不生效）
            auto scrollToCenter = [&](const QString &testID) {
                // 窗口外的行不挂载：找不到就逐屏向上找，找到再迭代收敛到中央
                for (int pass = 0; pass < 16; pass++) {
                    const QString state = pageEval(
                        QStringLiteral(
                            "(() => { const sc = "
                            "document.querySelector('[data-testid=session-transcript]');"
                            " if (!sc) return 'missing';"
                            " const el = document.querySelector('[data-testid=%1]');"
                            " if (!el) { sc.scrollTop = Math.max(0, sc.scrollTop - "
                            "sc.clientHeight); return 'search'; }"
                            " const r = el.getBoundingClientRect();"
                            " const want = sc.clientHeight / 2;"
                            " if (Math.abs(r.y + r.height / 2 - want) < sc.clientHeight / 4) "
                            "return 'centered';"
                            " sc.scrollTop += r.y + r.height / 2 - want; return 'moved'; })()")
                            .arg(testID));
                    if (state == QLatin1String("centered") || state == QLatin1String("missing"))
                        break;
                    pump(100);
                }
                pump(120);
            };
            // 真实点击能命中虚拟化列表里的控件（工具卡折叠柄）
            scrollToCenter(QStringLiteral("tool-toggle"));
            const bool clickedToggle = clickTestID(QStringLiteral("tool-toggle"));
            const bool toggleWorked = waitUntil(
                [&] {
                    return pageEval(QStringLiteral("!!document.querySelector('[data-testid=tool-"
                                                   "body]') ? 'true' : 'false'")) ==
                           QLatin1String("true");
                },
                1500);
            if (!(clickedToggle && toggleWorked))
                qDebug().noquote()
                    << "    [SC7a 诊断] "
                    << pageEval(QStringLiteral(
                           "(() => { const sc = "
                           "document.querySelector('[data-testid=session-transcript]');"
                           " const el = document.querySelector('[data-testid=tool-toggle]');"
                           " if (!sc || !el) return 'missing el'; const r = "
                           "el.getBoundingClientRect();"
                           " const hit = document.elementFromPoint(r.x + r.width / 2, r.y + "
                           "r.height / 2);"
                           " return JSON.stringify({ st: sc.scrollTop, ry: Math.round(r.y), rh: "
                           "Math.round(r.height),"
                           " hit: hit ? (hit.getAttribute('data-testid') || hit.tagName) : 'null',"
                           " bodies: document.querySelectorAll('[data-testid=tool-body]').length "
                           "}); })()"));
            check(clickedToggle && toggleWorked, "SCRIPTED：真实点击能展开 List 内的工具卡");
            if (sView) sView->forceActiveFocus();
            scrollToCenter(QStringLiteral("user-copy"));
            // 复制按钮用 DOM click 触发：虚拟化行高沉降期的瞬态重叠会让真实鼠标
            // 落到邻行文本上（List 命中已由上面的工具卡折叠柄真实点击断言）。
            // 权限放行 + writeText 落地仍是真实路径：granted 权限下无需用户激活
            const bool clickedCopy =
                pageEval(QStringLiteral(
                    "(() => { const el = document.querySelector('[data-testid=user-copy]');"
                    " if (!el) return 'missing'; el.click(); return 'ok'; })()")) ==
                QLatin1String("ok");
            // 闪反馈（900ms 窗口）证明点击真的落在按钮上
            const bool flashed = waitUntil(
                [&] {
                    return pageEval(QStringLiteral("(document.querySelector('[data-testid=user-"
                                                   "copy]') || {}).title || ''")) !=
                           QStringLiteral("复制");
                },
                900);
            const bool clipOk = waitUntil(
                [&] { return QGuiApplication::clipboard()->text() == QStringLiteral("text:你好"); },
                5000);
            if (!clipOk)
                qDebug().noquote()
                    << "    [SC7 诊断] flashed =" << flashed << "clicked =" << clickedCopy
                    << "hit =" << lastHit << "rect =" << lastRect
                    << "clip =" << QGuiApplication::clipboard()->text();
            check(clickedCopy && flashed && clipOk,
                  "SCRIPTED：真实点击复制经放行的剪贴板权限写进系统剪贴板");

            // SC8. fail 剧本：错误落转录行的 error 泳道
            sSend(QStringLiteral("{\"id\":\"s8\",\"type\":\"prompt\",\"message\":\"fail:错\"}"));
            // 频道层先断言错误收场；DOM 行可能落在虚拟化窗口外（SC7 关掉了贴底跟随），
            // 滚到底再查
            const bool errSettled = rec.waitPaper([](const QJsonObject &o) {
                return o.value("type").toString() == QLatin1String("message_end") &&
                       o.value("message").toObject().value("stopReason").toString() ==
                           QLatin1String("error");
            });
            pageEval(QStringLiteral(
                "(() => { const sc = document.querySelector('[data-testid=session-transcript]');"
                " if (sc) sc.scrollTop = sc.scrollHeight; return 'ok'; })()"));
            const bool errRow = waitUntil(
                [&] {
                    return pageEval(QStringLiteral("!!document.querySelector('[data-testid=entry-"
                                                   "error]') ? 'true' : 'false'")) ==
                           QLatin1String("true");
                },
                8000);
            if (!errRow)
                qDebug().noquote()
                    << "    [SC8 诊断] body ="
                    << pageEval(QStringLiteral("document.body.innerText.slice(0, 200)"));
            check(errSettled && errRow, "SCRIPTED：失败一轮的错误进转录行");

            // SC9. 弹出层不越界、文档不被撑出滚动条：模型菜单在页脚（贴底），
            // 打开后应翻到 trigger 上方且整体在视口内；文档滚动区恒等于视口。
            // v2 契约：点开即聚焦搜索框（不必再点一下才能打字）；provider 分组头
            // 两行——第一行显示名、第二行 id（等宽淡墨），显示名来自
            // _zu/providers/list，不在 Pi 原生的模型目录里。走真实鼠标
            const bool clickedPicker = clickTestID(QStringLiteral("model-picker"));
            const bool menuOpen = waitUntil(
                [&] {
                    return pageEval(QStringLiteral("!!document.querySelector('[data-testid=model-"
                                                   "menu]') ? 'true' : 'false'")) ==
                           QLatin1String("true");
                },
                5000);
            const QString menuMetrics = pageEval(QStringLiteral(
                "(() => { const el = document.querySelector('[data-testid=model-menu]');"
                " if (!el) return 'missing'; const r = el.getBoundingClientRect();"
                " const d = document.documentElement;"
                " return JSON.stringify({ t: r.top, b: r.bottom, l: r.left, r: r.right,"
                " vw: innerWidth, vh: innerHeight,"
                " sw: d.scrollWidth, sh: d.scrollHeight, cw: d.clientWidth, ch: d.clientHeight }); "
                "})()"));
            const QJsonObject mm = QJsonDocument::fromJson(menuMetrics.toUtf8()).object();
            const bool menuInside = clickedPicker && menuOpen && mm.value("t").toDouble() >= 0 &&
                                    mm.value("b").toDouble() <= mm.value("vh").toDouble() &&
                                    mm.value("l").toDouble() >= 0 &&
                                    mm.value("r").toDouble() <= mm.value("vw").toDouble();
            const bool noDocScroll = mm.value("sw").toDouble() == mm.value("cw").toDouble() &&
                                     mm.value("sh").toDouble() == mm.value("ch").toDouble();
            if (!(menuInside && noDocScroll))
                qDebug().noquote() << "    [SC9 诊断] menu =" << menuMetrics;
            check(menuInside && noDocScroll,
                  "SCRIPTED：菜单视口内避让，文档无滚动条（页面恒等于 sheet 尺寸）");
            const bool searchFocused = waitUntil(
                [&] {
                    return pageEval(QStringLiteral("(document.activeElement === "
                                                   "document.querySelector('[data-testid=model-"
                                                   "search]')) ? 'true' : 'false'")) ==
                           QLatin1String("true");
                },
                3000);
            const QString headingLines = pageEval(
                QStringLiteral("(() => { const el = "
                               "document.querySelector('[data-testid=model-provider-scripted]');"
                               " return el ? JSON.stringify(Array.from(el.children).map((n) => "
                               "n.textContent)) : 'missing'; })()"));
            const QJsonArray lines = QJsonDocument::fromJson(headingLines.toUtf8()).array();
            const bool headingOk = lines.size() == 2 &&
                                   lines.at(1).toString() == QLatin1String("scripted") &&
                                   lines.at(0).toString() != lines.at(1).toString();
            if (!(searchFocused && headingOk))
                qDebug().noquote()
                    << "    [SC9b 诊断] focused =" << searchFocused << "heading =" << headingLines;
            check(searchFocused && headingOk,
                  "SCRIPTED：点开模型菜单光标直接落在搜索框；provider 分组头两行（显示名 + id）");
            pageEval(
                QStringLiteral("document.dispatchEvent(new KeyboardEvent('keydown', { key: "
                               "'Escape', bubbles: true })); 'ok'"));

            // SC11. 长转录滚动回归：bulk 剧本一轮落 45 对消息，窗口外的行被
            // 虚拟化卸载；滚到底再滚回顶，端点行仍可达（首条用户行是 SC2 的
            // 「text:你好」——转录跨用例累积）。回归：卸载行的 0 高度
            // 回调污染偏移表会让 totalHeight 塌陷、scrollTop 被夹紧，往上翻
            // 历史翻不动（评审①）
            sSend(QStringLiteral(
                "{\"id\":\"s11\",\"type\":\"prompt\",\"message\":\"bulk:填充转录\"}"));
            const bool bulkSettled = rec.waitPaper(
                [](const QJsonObject &o) {
                    return o.value("type").toString() == QLatin1String("agent_settled");
                },
                0, 15000);
            const int transcriptTall =
                pageEval(QStringLiteral("(document.querySelector('[data-testid=session-transcript]'"
                                        ") || {}).scrollHeight || 0"))
                    .toInt();
            auto scrollTo = [&](const QString &expr) {
                pageEval(
                    QStringLiteral("(() => { const el = "
                                   "document.querySelector('[data-testid=session-transcript]');"
                                   " if (el) el.scrollTop = %1; return 'ok'; })()")
                        .arg(expr));
            };
            auto firstVisible = [&] {
                return waitUntil(
                    [&] {
                        return pageEval(QStringLiteral(
                                   "(() => { const u = "
                                   "document.querySelector('[data-testid=user-message]');"
                                   " return u && u.textContent.includes('text:你好') ? 'true' : "
                                   "'false'; })()")) == QLatin1String("true");
                    },
                    5000);
            };
            auto lastVisible = [&] {
                return waitUntil(
                    [&] {
                        return pageEval(QStringLiteral(
                                   "(() => { const us = "
                                   "document.querySelectorAll('[data-testid=user-message]');"
                                   " const u = us[us.length - 1];"
                                   " return u && u.textContent.includes('bulk 用户消息 45') ? "
                                   "'true' : 'false'; })()")) == QLatin1String("true");
                    },
                    5000);
            };
            scrollTo(QStringLiteral("el.scrollHeight"));
            const bool bottom1 = lastVisible();
            scrollTo(QStringLiteral("0"));
            const bool top1 = firstVisible();
            scrollTo(QStringLiteral("el.scrollHeight"));
            const bool bottom2 = lastVisible();
            scrollTo(QStringLiteral("0"));
            const bool top2 = firstVisible();
            if (!(bulkSettled && transcriptTall > 2000 && bottom1 && top1 && bottom2 && top2))
                qDebug().noquote()
                    << "    [SC11 诊断] settled =" << bulkSettled << "tall =" << transcriptTall
                    << "bottom1 =" << bottom1 << "top1 =" << top1 << "bottom2 =" << bottom2
                    << "top2 =" << top2;
            check(bulkSettled && transcriptTall > 2000 && bottom1 && top1 && bottom2 && top2,
                  "SCRIPTED：长转录滚到底再滚回顶，端点行可达（卸载行不污染偏移表）");

            // SC12. mermaid 图真的画出来（节点标签在）。图源夹带的 themeCSS
            // 信标指令的出网风险是已披露的残余风险（坑清单 §1.11，CSP 待决策），
            // 这里钉的是渲染正确性；「不出网」的断言要等 CSP 落地才成立
            sSend(
                QStringLiteral("{\"id\":\"s12\",\"type\":\"prompt\",\"message\":\"mermaid:图\"}"));
            const bool mermaidSettled = rec.waitPaper(
                [](const QJsonObject &o) {
                    return o.value("type").toString() == QLatin1String("agent_settled");
                },
                0, 8000);
            pageEval(QStringLiteral(
                "(() => { const el = document.querySelector('[data-testid=session-transcript]');"
                " if (el) el.scrollTop = el.scrollHeight; return 'ok'; })()"));
            const bool mermaidRendered = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const s = document.querySelector('.md-fence-mermaid');"
                               " if (!s || s.dataset.rendered !== '1' || !s.querySelector('svg')) "
                               "return 'false';"
                               " const labels = Array.from(s.querySelectorAll('svg text, svg "
                               ".nodeLabel')).map((n) => n.textContent).join(' ');"
                               " return labels.includes('开始') && labels.includes('判断') ? "
                               "'true' : 'false'; })()")) == QLatin1String("true");
                },
                20000);
            if (!(mermaidSettled && mermaidRendered))
                qDebug().noquote() << "    [SC12 诊断] settled =" << mermaidSettled
                                   << "rendered =" << mermaidRendered;
            check(mermaidSettled && mermaidRendered, "SCRIPTED：mermaid 图渲染出来且节点标签可见");

            // SC13. 图片粘贴（Q40）：真引擎里合成 ClipboardEvent（DataTransfer +
            // 由 canvas 现场生成的 3000×1500 PNG），走页面自己的粘贴捕获 → 客户端
            // 降采样（长边 2048，WebP/JPEG）→ 附件条 → 真实点击发送 → 脚本后端
            // 回显 image 块 → 用户横幅渲染 → 切走再切回，快照里仍有图片。
            // 这条同时是 Q28 的真引擎验证：canvas/createImageBitmap/ClipboardEvent
            // 全在 Qt WebEngine 里跑一遍，而不是只在单测的 happy-dom 里。
            scrollTo(QStringLiteral("el.scrollHeight"));
            if (sView) sView->forceActiveFocus();
            const QString imagePasteStart = pageEval(QStringLiteral(
                "(() => {"
                " const canvas = document.createElement('canvas');"
                " canvas.width = 3000; canvas.height = 1500;"
                " const ctx = canvas.getContext('2d');"
                " ctx.fillStyle = '#3366ff'; ctx.fillRect(0, 0, 3000, 1500);"
                " ctx.fillStyle = '#ffffff'; ctx.font = '160px sans-serif';"
                " ctx.fillText('SELFTEST IMAGE', 120, 820);"
                " canvas.toBlob((blob) => {"
                "   if (!blob) return;"
                "   const file = new File([blob], 'selftest.png', { type: 'image/png' });"
                "   const dt = new DataTransfer(); dt.items.add(file);"
                "   const input = document.querySelector('[data-testid=session-input]');"
                "   if (!input) return; input.focus();"
                "   let ev;"
                "   try { ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, "
                "clipboardData: dt }); }"
                "   catch (e) { ev = new Event('paste', { bubbles: true, cancelable: true }); }"
                "   if (!ev.clipboardData)"
                "     Object.defineProperty(ev, 'clipboardData', { value: dt });"
                "   input.dispatchEvent(ev);"
                " }, 'image/png');"
                " return 'ok'; })()"));
            const bool imageChips = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const strip = "
                               "document.querySelector('[data-testid=session-attachments]');"
                               " return strip && strip.querySelectorAll('img').length === 1 ? "
                               "'true' : 'false'; })()")) == QLatin1String("true");
                },
                20000);
            // 原始是 PNG；缩略图必须是降采样后的 WebP/JPEG（还是 PNG 说明管线没走）
            const QString imageChipSrc = pageEval(
                QStringLiteral("(() => { const img = "
                               "document.querySelector('[data-testid=session-attachments] img');"
                               " return img ? img.src.slice(0, 24) : 'none'; })()"));
            // 解码缩略图量尺寸：3000×1500 等比缩到长边 2048 → 2048×1024
            pageEval(QStringLiteral(
                "window.__steerImageDims = 'pending'; (() => {"
                " const img = document.querySelector('[data-testid=session-attachments] img');"
                " if (!img) { window.__steerImageDims = 'missing'; return 'missing'; }"
                " const probe = new Image();"
                " probe.onload = () => { window.__steerImageDims = probe.naturalWidth + 'x' + "
                "probe.naturalHeight; };"
                " probe.onerror = () => { window.__steerImageDims = 'error'; };"
                " probe.src = img.src; return 'ok'; })()"));
            waitUntil(
                [&] {
                    return pageEval(QStringLiteral("window.__steerImageDims || ''"))
                        .contains(QLatin1Char('x'));
                },
                5000);
            const QString imageDims = pageEval(QStringLiteral("window.__steerImageDims || ''"));
            const bool imageReencoded =
                imageChipSrc.startsWith(QStringLiteral("data:image/webp")) ||
                imageChipSrc.startsWith(QStringLiteral("data:image/jpeg"));
            const QString typedImageResult = pageEval(
                QLatin1String(kComposerHelpersJs) +
                QStringLiteral(
                    "(() => { const el = document.querySelector('[data-testid=session-input]');"
                    " return window.__steerType(el, 'text:图片粘贴', false); })()"));
            const int beforeImagePrompt = static_cast<int>(rec.papers().size());
            const bool clickedImageSend = clickTestID(QStringLiteral("session-send"));
            const bool imagePromptAnswered = waitUntil(
                [&] {
                    for (int i = beforeImagePrompt; i < rec.papers().size(); i++) {
                        const QJsonObject o = rec.papers().at(i);
                        if (o.value("type").toString() == QLatin1String("response") &&
                            o.value("command").toString() == QLatin1String("prompt") &&
                            o.value("success").toBool())
                            return true;
                    }
                    return false;
                },
                10000);
            // 脚本后端收到的图片数（用户消息 message_end 的 content 里回显的 image 块）
            int echoedImages = 0;
            QString echoedMime;
            const bool imageEchoed = waitUntil(
                [&] {
                    echoedImages = 0;
                    echoedMime.clear();
                    for (int i = beforeImagePrompt; i < rec.papers().size(); i++) {
                        const QJsonObject o = rec.papers().at(i);
                        if (o.value("type").toString() != QLatin1String("message_end")) continue;
                        const QJsonObject message = o.value("message").toObject();
                        if (message.value("role").toString() != QLatin1String("user")) continue;
                        const QJsonArray blocks = message.value("content").toArray();
                        for (const auto &block : blocks) {
                            const QJsonObject b = block.toObject();
                            if (b.value("type").toString() != QLatin1String("image")) continue;
                            echoedImages += 1;
                            echoedMime = b.value("mimeType").toString();
                        }
                    }
                    return echoedImages == 1;
                },
                10000);
            // 一轮收场（发送位回到空闲）再把转录滚到底看用户横幅
            const bool imageSettled = waitUntil(
                [&] {
                    return pageEval(QStringLiteral("!!document.querySelector('[data-testid=session-"
                                                   "send]') ? 'true' : 'false'")) ==
                           QLatin1String("true");
                },
                15000);
            scrollTo(QStringLiteral("el.scrollHeight"));
            const bool imageBanner = waitUntil(
                [&] {
                    scrollTo(QStringLiteral("el.scrollHeight"));
                    return pageEval(QStringLiteral(
                               "(() => { const img = "
                               "document.querySelector('[data-testid=user-images] img');"
                               " return img && img.src.indexOf('data:image/') === 0 ? 'true' : "
                               "'false'; })()")) == QLatin1String("true");
                },
                15000);
            const bool attachmentsCleared =
                pageEval(QStringLiteral("!document.querySelector('[data-testid=session-attachments]"
                                        "') ? 'true' : 'false'")) == QLatin1String("true");
            // 快照路径：切走（视图卸载）再切回（重建），get_entries 里仍有图片
            const QString imageNid = call(selfTest, "activeNid").toString();
            call(selfTest, "addSheetTo", imageNid, QVariant(), 1);
            call(selfTest, "activateTab", imageNid, 1, 2);
            const bool imageUnloaded = waitUntil([&] { return sViewOf() == nullptr; });
            call(selfTest, "activateTab", imageNid, 0, 2);
            const bool imageReloaded = waitUntil([&] { return sViewOf() != nullptr; });
            sView = sViewOf();
            if (sView)
                call(selfTest, "attachJsProbe", QVariant::fromValue<QObject *>(sView), {}, 1);
            const bool snapshotImage = waitUntil(
                [&] {
                    scrollTo(QStringLiteral("el.scrollHeight"));
                    return pageEval(QStringLiteral(
                               "(() => { const img = "
                               "document.querySelector('[data-testid=user-images] img');"
                               " return img && img.src.indexOf('data:image/') === 0 ? 'true' : "
                               "'false'; })()")) == QLatin1String("true");
                },
                15000);
            const bool imageOk = imagePasteStart == QLatin1String("ok") && imageChips &&
                                 imageReencoded && imageDims == QLatin1String("2048x1024") &&
                                 typedImageResult == QLatin1String("ok") && clickedImageSend &&
                                 imagePromptAnswered && imageEchoed && echoedImages == 1 &&
                                 echoedMime.startsWith(QStringLiteral("image/")) &&
                                 echoedMime != QLatin1String("image/png") && imageSettled &&
                                 imageBanner && attachmentsCleared && imageUnloaded &&
                                 imageReloaded && snapshotImage;
            if (!imageOk)
                qDebug().noquote()
                    << "    [SC13 诊断] start =" << imagePasteStart << "chips =" << imageChips
                    << "src =" << imageChipSrc << "dims =" << imageDims
                    << "typed =" << typedImageResult << "clicked =" << clickedImageSend
                    << "answered =" << imagePromptAnswered << "echoed =" << imageEchoed
                    << "count =" << echoedImages << "mime =" << echoedMime
                    << "settled =" << imageSettled << "banner =" << imageBanner
                    << "cleared =" << attachmentsCleared << "unloaded =" << imageUnloaded
                    << "reloaded =" << imageReloaded << "snapshot =" << snapshotImage;
            check(imageOk,
                  "SCRIPTED：真引擎粘贴图片 → 降采样附件 → 发送带 images → 后端回显 → "
                  "横幅与快照都渲染");

            // SC14. 图片交互打磨（Q40 后续）：
            // (a) 剪贴板多表示仲裁——Excel/Numbers 复制单元格时同时有制表符文本、
            //     表格 HTML 与合成 PNG。应用必须放行文本（不拦默认、不挂 chip），
            //     否则表格会被粘贴成图片。合成 paste 不执行浏览器默认插入，确认
            //     没被拦后用输入命令模拟默认落字。
            // (b) pane 级 drop——文件落在转录区（不是 composer）也进附件条；
            //     dropEffect 是 copy，悬停提示在 drop 后消失。真引擎里合成拖拽
            //     不进入 drag 事件的数据集市（Chromium 对 new DataTransfer() 的
            //     dropEffect 赋值是 no-op），所以用可观察的垫片记应用写入的值；
            //     应用读的是 files/types，形状与真 DataTransfer 一致。
            // (c) 看图面——真鼠标点缩略图就地展开（查看器开在那条消息里、页面
            //     没有对话框）、合成滚轮缩放改变 transform、点 ✕ 收起、焦点回到
            //     缩略图。
            if (sView) sView->forceActiveFocus();
            pageEval(
                QLatin1String(kComposerHelpersJs) +
                QStringLiteral(
                    "window.__steerTable = 'pending'; (() => {"
                    " const canvas = document.createElement('canvas');"
                    " canvas.width = 40; canvas.height = 40;"
                    " canvas.getContext('2d').fillRect(0, 0, 40, 40);"
                    " canvas.toBlob((blob) => {"
                    "   if (!blob) { window.__steerTable = 'no-blob'; return; }"
                    "   const file = new File([blob], 'table.png', { type: 'image/png' });"
                    "   const dt = new DataTransfer(); dt.items.add(file);"
                    "   dt.setData('text/plain', '姓名\\t年龄\\n张三\\t30');"
                    "   dt.setData('text/html', "
                    "'<table><tr><td>姓名</td><td>年龄</td></tr></table>');"
                    "   const input = document.querySelector('[data-testid=session-input]');"
                    "   if (!input) { window.__steerTable = 'no-input'; return; }"
                    "   input.focus();"
                    "   let ev;"
                    "   try { ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, "
                    "clipboardData: dt }); }"
                    "   catch (e) { ev = new Event('paste', { bubbles: true, cancelable: true }); }"
                    "   if (!ev.clipboardData) Object.defineProperty(ev, 'clipboardData', { value: "
                    "dt });"
                    "   input.dispatchEvent(ev);"
                    "   const prevented = ev.defaultPrevented;"
                    "   if (!prevented) document.execCommand('insertText', false, '姓名\\t年龄');"
                    "   setTimeout(() => {"
                    "     const chips = document.querySelectorAll("
                    "       '[data-testid=session-attachments] > "
                    "[data-testid^=session-attachment-]').length;"
                    "     window.__steerTable = JSON.stringify({ prevented: prevented, chips: "
                    "chips, value: window.__steerVal(input) });"
                    "   }, 400);"
                    " }, 'image/png');"
                    " return 'ok'; })()"));
            waitUntil(
                [&] {
                    const QString state = pageEval(QStringLiteral("window.__steerTable || ''"));
                    return !state.isEmpty() && state != QLatin1String("pending");
                },
                5000);
            const QJsonObject tableResult =
                QJsonDocument::fromJson(
                    pageEval(QStringLiteral("window.__steerTable || ''")).toUtf8())
                    .object();
            // 「不拦成图片」的语义判据 = 无附件 chip 且表格文本落草稿。CM6 的
            // 内建粘贴道插入文本时自己 preventDefault，prevented 不再等于
            // 「被仲裁拦下」（textarea 时代无人 preventDefault 的旧判据退役）
            const bool tableOk = tableResult.value("chips").toInt() == 0 &&
                                 tableResult.value("value").toString().contains(QLatin1Char('\t'));
            // 清掉模拟落字的草稿，别把表格文字带进后面的 drop 场景
            pageEval(
                QLatin1String(kComposerHelpersJs) +
                QStringLiteral(
                    "(() => { const el = document.querySelector('[data-testid=session-input]');"
                    " return window.__steerType(el, '', false); })()"));

            pageEval(QStringLiteral(
                "window.__steerDrop = 'pending'; (() => {"
                " const canvas = document.createElement('canvas');"
                " canvas.width = 64; canvas.height = 64;"
                " canvas.getContext('2d').fillRect(0, 0, 64, 64);"
                " canvas.toBlob((blob) => {"
                "   if (!blob) { window.__steerDrop = 'no-blob'; return; }"
                "   const file = new File([blob], 'pane-drop.png', { type: 'image/png' });"
                "   const dt = { files: [file], types: ['Files'], _dropEffect: 'none',"
                "     get dropEffect() { return this._dropEffect; },"
                "     set dropEffect(v) { this._dropEffect = v; } };"
                "   const target = document.querySelector('[data-testid=transcript]');"
                "   if (!target) { window.__steerDrop = 'no-target'; return; }"
                "   const over = new Event('dragover', { bubbles: true, cancelable: true });"
                "   Object.defineProperty(over, 'dataTransfer', { value: dt });"
                "   target.dispatchEvent(over);"
                "   const drop = new Event('drop', { bubbles: true, cancelable: true });"
                "   Object.defineProperty(drop, 'dataTransfer', { value: dt });"
                "   target.dispatchEvent(drop);"
                "   setTimeout(() => {"
                "     const chips = document.querySelectorAll("
                "       '[data-testid=session-attachments] > "
                "[data-testid^=session-attachment-]').length;"
                "     const hint = !!document.querySelector('[data-testid=session-image-drop]');"
                "     window.__steerDrop = JSON.stringify({ chips: chips, effect: dt.dropEffect,"
                "       prevented: drop.defaultPrevented, hint: hint });"
                "   }, 800);"
                " }, 'image/png');"
                " return 'ok'; })()"));
            waitUntil(
                [&] {
                    const QString state = pageEval(QStringLiteral("window.__steerDrop || ''"));
                    return !state.isEmpty() && state != QLatin1String("pending");
                },
                5000);
            const QJsonObject dropResult =
                QJsonDocument::fromJson(
                    pageEval(QStringLiteral("window.__steerDrop || ''")).toUtf8())
                    .object();
            const bool dropOk = dropResult.value("chips").toInt() == 1 &&
                                dropResult.value("effect").toString() == QLatin1String("copy") &&
                                dropResult.value("prevented").toBool() &&
                                !dropResult.value("hint").toBool();
            // 收起拖进来的那张，看图场景从干净状态开始
            pageEval(QStringLiteral(
                "(() => { const chip = "
                "document.querySelector('[data-testid^=session-attachment-remove-]');"
                " if (chip) chip.click(); return 'ok'; })()"));
            waitUntil(
                [&] {
                    return pageEval(QStringLiteral("!document.querySelector('[data-testid=session-"
                                                   "attachments]') ? 'true' : 'false'")) ==
                           QLatin1String("true");
                },
                3000);

            scrollToCenter(QStringLiteral("user-image-0"));
            const bool clickedThumb = clickTestID(QStringLiteral("user-image-0"));
            const bool viewerOpen = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const v = "
                               "document.querySelector('[data-testid=image-viewer]');"
                               " if (!v) return 'missing';"
                               " return (v.closest('[data-testid=user-message]') ? 'inline' : "
                               "'outside')"
                               " + (document.querySelector('[role=dialog]') ? '+dialog' : "
                               "'+no-dialog'); })()")) == QLatin1String("inline+no-dialog");
                },
                5000);
            const QString wheelStart = pageEval(QStringLiteral(
                "(() => { const stage = document.querySelector('[data-testid=image-viewer]');"
                " const img = document.querySelector('[data-testid=image-viewer-image]');"
                " if (!stage || !img) return 'missing';"
                " const r = stage.getBoundingClientRect();"
                " stage.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true,"
                "   deltaY: -240, clientX: r.x + r.width * 0.7, clientY: r.y + r.height * 0.4 }));"
                " return img.getAttribute('data-zoom') || ''; })()"));
            const bool zoomed = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const img = "
                               "document.querySelector('[data-testid=image-viewer-image]');"
                               " return img && img.getAttribute('data-zoom') !== '1' ? 'true' : "
                               "'false'; })()")) == QLatin1String("true");
                },
                3000);
            const QString zoomTransform = pageEval(QStringLiteral(
                "(() => { const img = document.querySelector('[data-testid=image-viewer-image]');"
                " return img ? img.style.transform : 'missing'; })()"));
            // 真实点击 ✕ 收起（查看器里被滚轮缩放后，钮仍在原位）
            scrollToCenter(QStringLiteral("image-viewer-close"));
            const bool clickedClose = clickTestID(QStringLiteral("image-viewer-close"));
            const bool viewerClosed = waitUntil(
                [&] {
                    return pageEval(QStringLiteral("!document.querySelector('[data-testid=image-"
                                                   "viewer]') ? 'true' : 'false'")) ==
                           QLatin1String("true");
                },
                3000);
            const bool focusReturned =
                pageEval(QStringLiteral(
                    "(() => { const thumb = document.querySelector('[data-testid=user-image-0]');"
                    " return thumb && document.activeElement === thumb ? 'true' : 'false'; "
                    "})()")) == QLatin1String("true");
            const bool imageUxOk = tableOk && dropOk && clickedThumb && viewerOpen &&
                                   wheelStart != QLatin1String("missing") && zoomed &&
                                   zoomTransform.contains(QLatin1String("scale(")) &&
                                   clickedClose && viewerClosed && focusReturned;
            if (!imageUxOk)
                qDebug().noquote()
                    << "    [SC14 诊断] table =" << tableResult << "drop =" << dropResult
                    << "clicked =" << clickedThumb << "open =" << viewerOpen
                    << "wheel =" << wheelStart << "zoomed =" << zoomed
                    << "transform =" << zoomTransform << "closeClick =" << clickedClose
                    << "closed =" << viewerClosed << "focus =" << focusReturned;
            check(imageUxOk,
                  "SCRIPTED：表格多表示不拦成图片；转录区 drop "
                  "进附件条；看图面就地展开（页面没有对话框）、滚轮缩放、✕ 收起、焦点归还");

            // SC15. 结构化提问（ask_user_question）：脚本后端发 zu.ask 公告
            // 条目（entry_appended）→ 页面挂卡 → 真实点击选项、翻页、Submit →
            // 脚本后端收到 accept 与逐题答案并写收据 → 收据条目退休卡片。
            const int beforeAsk = static_cast<int>(rec.papers().size());
            sSend(QStringLiteral("{\"id\":\"s15\",\"type\":\"prompt\",\"message\":\"ask:提问\"}"));
            const bool askCardShown = waitUntil(
                [&] {
                    return pageEval(QStringLiteral("!!document.querySelector('[data-testid=ask-"
                                                   "card]') ? 'true' : 'false'")) ==
                           QLatin1String("true");
                },
                15000);
            const QString askProgress = pageEval(QStringLiteral(
                "(() => { const el = document.querySelector('[data-testid=ask-progress]');"
                " return el ? el.textContent : 'missing'; })()"));
            const bool askProgressOk =
                askProgress.contains(QLatin1Char('1')) && askProgress.contains(QLatin1Char('2'));
            const bool clickedAskDb = clickTestID(QStringLiteral("ask-option-0"));
            const bool clickedAskNext = clickTestID(QStringLiteral("ask-next"));
            const bool clickedAskCache = clickTestID(QStringLiteral("ask-option-1"));
            const bool clickedAskSubmit = clickTestID(QStringLiteral("ask-submit"));
            // 脚本后端对 _zu/ask/answer 的应答：delivered "live" 证明命令真的到了
            const bool askAnswered = rec.waitPaper(
                [](const QJsonObject &o) {
                    return o.value("type").toString() == QLatin1String("response") &&
                           o.value("command").toString() == QLatin1String("_zu/ask/answer") &&
                           o.value("success").toBool() &&
                           o.value("data").toObject().value("delivered").toString() ==
                               QLatin1String("live");
                },
                0, 10000);
            // 收据条目里保留着 accept 与逐题答案（后端收到的就是这些）
            QString askReceiptDiag;
            const bool askReceiptOk = rec.waitPaper(
                [&](const QJsonObject &o) {
                    if (o.value("type").toString() != QLatin1String("entry_appended")) return false;
                    const QJsonObject entry = o.value("entry").toObject();
                    if (entry.value("customType").toString() != QLatin1String("zu.ask.answer"))
                        return false;
                    const QJsonObject data = entry.value("data").toObject();
                    askReceiptDiag =
                        QString::fromUtf8(QJsonDocument(data).toJson(QJsonDocument::Compact));
                    if (data.value("toolCallId").toString() !=
                        QLatin1String("toolcall-scripted-ask-1"))
                        return false;
                    const QJsonObject response = data.value("response").toObject();
                    if (response.value("action").toString() != QLatin1String("accept"))
                        return false;
                    const QJsonArray answers = response.value("answers").toArray();
                    if (answers.size() != 2) return false;
                    const QJsonArray first = answers.at(0).toObject().value("labels").toArray();
                    const QJsonArray second = answers.at(1).toObject().value("labels").toArray();
                    askReceiptDiag += QStringLiteral(" [n=%1 f=%2/%3 s=%4/%5]")
                                          .arg(answers.size())
                                          .arg(first.size())
                                          .arg(first.at(0).toString())
                                          .arg(second.size())
                                          .arg(second.at(0).toString());
                    return first.size() == 1 && first.at(0).toString() == QLatin1String("SQLite") &&
                           second.size() == 1 &&
                           second.at(0).toString() == QString::fromUtf8("不加");
                },
                0, 10000);
            const bool askRetired = waitUntil(
                [&] {
                    return pageEval(QStringLiteral("!document.querySelector('[data-testid=ask-card]"
                                                   "') ? 'true' : 'false'")) ==
                           QLatin1String("true");
                },
                8000);
            const bool askSettled = waitUntil(
                [&] {
                    for (int i = beforeAsk; i < rec.papers().size(); i++) {
                        const QJsonObject o = rec.papers().at(i);
                        if (o.value("type").toString() == QLatin1String("agent_settled"))
                            return true;
                    }
                    return false;
                },
                15000);
            const bool askOk = askCardShown && askProgressOk && clickedAskDb && clickedAskNext &&
                               clickedAskCache && clickedAskSubmit && askAnswered && askReceiptOk &&
                               askRetired && askSettled;
            if (!askOk)
                qDebug().noquote()
                    << "    [SC15 诊断] card =" << askCardShown << "progress =" << askProgress
                    << "clicks =" << clickedAskDb << clickedAskNext << clickedAskCache
                    << clickedAskSubmit << "answered =" << askAnswered
                    << "receipt =" << askReceiptOk << "receiptData =" << askReceiptDiag
                    << "retired =" << askRetired << "settled =" << askSettled << "body ="
                    << pageEval(QStringLiteral("document.body.innerText.slice(0, 300)"));
            check(askOk,
                  "SCRIPTED：ask 卡片出现、真实选题并提交，后端收到 accept 与答案，收据退休卡片");

            // SC16. 计划面板：todos 剧本经 todo_* 工具回 details.plan → 计划
            // 横幅显示当前项 → 真实点击开面板 → 非模态（无遮罩、composer 可
            // 聚焦）与几何约束（面板底不压停靠栈）→ 添加与勾选发
            // _zu/todos/write → 脚本后端按 op 改计划回显，面板与横幅据应答
            // 更新（事件驱动，无轮询）。
            // testid 面随 867c2a0（plan bar × subagents bar 合并为按 Agent 分组
            // 的合并节）remap：plan-banner → agent-plan-banner（合并节摘要行，
            // 当前项经 ticker 的 agent-frame-main 播放）；plan-item/plan-toggle 不变
            // （主 Agent 组内迁，编辑能力守恒）。常驻表单退役后 plan-add-input 由
            // 节头的 plan-add-toggle（平铺形态的「+」）开合。
            const int beforeTodos = static_cast<int>(rec.papers().size());
            // 诊断缝：页面级 error 监听（SC10 的宿主探针只有 message，这里补
            // file/line/stack），失败诊断时随 [SC16 诊断] 打印
            pageEval(QStringLiteral(
                "(() => { window.__sc16errs = [];"
                " window.addEventListener('error', (e) => window.__sc16errs.push({ msg: e.message, "
                "file: e.filename, line: e.lineno, col: e.colno, stack: e.error && e.error.stack "
                "}));"
                " window.addEventListener('unhandledrejection', (e) => window.__sc16errs.push({ "
                "msg: 'rejection: ' + String(e.reason), stack: e.reason && e.reason.stack }));"
                " return 'ok'; })()"));
            sSend(QStringLiteral(
                "{\"id\":\"s16\",\"type\":\"prompt\",\"message\":\"todos:做计划\"}"));
            const bool todosSettled = waitUntil(
                [&] {
                    for (int i = beforeTodos; i < rec.papers().size(); i++) {
                        const QJsonObject o = rec.papers().at(i);
                        if (o.value("type").toString() == QLatin1String("agent_settled"))
                            return true;
                    }
                    return false;
                },
                20000);
            // 横幅：todo_update 把 t-1 置为进行中，当前项标题进横幅
            const bool bannerShown = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const el = "
                               "document.querySelector('[data-testid=agent-plan-banner]');"
                               " return el && el.textContent.includes('写计划面板') ? 'true' : "
                               "'false'; })()")) == QLatin1String("true");
                },
                10000);
            const bool clickedBanner = clickUntil(QStringLiteral("agent-plan-banner"),
                                                  expandedIs(QStringLiteral("agent-plan-banner")));
            const bool panelOpen = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const b = "
                               "document.querySelector('[data-testid=agent-plan-banner]');"
                               " return b && b.getAttribute('aria-expanded') === 'true' ? 'true' : "
                               "'false'; })()")) == QLatin1String("true");
                },
                5000);
            const bool panelHasItem = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const el = "
                               "document.querySelector('[data-testid=plan-item-t-1]');"
                               " return el && el.textContent.includes('写计划面板') ? 'true' : "
                               "'false'; })()")) == QLatin1String("true");
                },
                5000);
            // 非模态：没有遮罩/背板元素；composer 输入框仍可聚焦（真实点击）——
            // 面板开着不影响对话的任何交互。节展开有开合动画、composer 跟着挪位，
            // 点到聚焦为止
            const bool noScrim =
                pageEval(QStringLiteral(
                    "!document.querySelector('[data-testid=plan-backdrop]') ? 'true' : 'false'")) ==
                QLatin1String("true");
            const bool composerFocusable = clickUntil(
                QStringLiteral("session-input"),
                QStringLiteral(
                    "(() => { const el = document.querySelector('[data-testid=session-input]');"
                    " return el && document.activeElement === el ? 'true' : 'false'; })()"));
            // 几何约束（composer dock 架构）：计划节是停靠栈内的折叠节，摘要行
            // 在 composer dock 内、输入道上方（bar 堆在发丝线上方，docs/composer-dock.md §2）
            const QString panelGeometry = pageEval(QStringLiteral(
                "(() => { const p = document.querySelector('[data-testid=agent-plan-banner]');"
                " const c = document.querySelector('[data-testid=composer]');"
                " const i = document.querySelector('[data-testid=session-input]');"
                " if (!p || !c || !i) return 'missing';"
                " if (!c.contains(p)) return 'false:not-in-dock';"
                " const pr = p.getBoundingClientRect(); const ir = i.getBoundingClientRect();"
                " return pr.bottom <= ir.top + 0.5 && pr.top >= 0 ? 'true' : 'false:' + "
                "JSON.stringify({ pb: pr.bottom, it: ir.top, pt: pr.top }); })()"));
            const bool geometryOk = panelGeometry == QLatin1String("true");
            // 添加：常驻表单已退役——节头的「+」展开内联编辑器（多行文本，每行一条）
            const bool addToggleShown = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const el = "
                               "document.querySelector('[data-testid=plan-add-toggle]');"
                               " return el && el.getAttribute('aria-expanded') === 'false' ? "
                               "'true' : 'false'; })()")) == QLatin1String("true");
                },
                5000);
            const bool clickedAddToggle = clickTestID(QStringLiteral("plan-add-toggle"));
            const bool addEditorShown = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const el = "
                               "document.querySelector('[data-testid=plan-add-input]');"
                               " return el && el.tagName === 'TEXTAREA' ? 'true' : 'false'; "
                               "})()")) == QLatin1String("true");
                },
                5000);
            // React 受控输入走原生 setter + input 事件（照 SC6 的手法；输入框是
            // textarea），再真实点击添加钮。分步 try/catch：抛错时带回栈，诊断不再猜
            const QString typedAddJson = pageEval(QStringLiteral(
                "(() => { const el = document.querySelector('[data-testid=plan-add-input]');"
                " if (!el) return JSON.stringify({ step: 'missing' });"
                " const out = { step: 'start', tag: el.tagName };"
                " try {"
                "  const d = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "
                "'value');"
                "  out.desc = d ? (d.get ? 'accessor' : 'data') : 'null';"
                "  if (!d || !d.set) { out.step = 'no-setter'; return JSON.stringify(out); }"
                "  d.set.call(el, '面板加的一步');"
                "  out.step = 'set-ok';"
                "  el.dispatchEvent(new Event('input', { bubbles: true }));"
                "  out.step = 'dispatch-ok';"
                "  out.value = el.value;"
                "  return JSON.stringify(out);"
                " } catch (e) { out.err = e.message; out.stack = e.stack; return "
                "JSON.stringify(out); } })()"));
            const bool typedAdd = typedAddJson.contains(QLatin1String("dispatch-ok"));
            const bool clickedAdd = clickTestID(QStringLiteral("plan-add"));
            // 后端收到 add op（origin user）且回显的计划里有它
            const bool addApplied = rec.waitPaper(
                [](const QJsonObject &o) {
                    if (o.value("type").toString() != QLatin1String("response") ||
                        o.value("command").toString() != QLatin1String("_zu/todos/write") ||
                        !o.value("success").toBool())
                        return false;
                    const QJsonArray todos = o.value("data")
                                                 .toObject()
                                                 .value("plan")
                                                 .toObject()
                                                 .value("todos")
                                                 .toArray();
                    return std::ranges::any_of(todos, [](const auto &item) {
                        const QJsonObject obj = item.toObject();
                        return obj.value("title").toString() == QString::fromUtf8("面板加的一步") &&
                               obj.value("origin").toString() == QLatin1String("user");
                    });
                },
                0, 10000);
            const bool addItemShown = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const el = "
                               "document.querySelector('[data-testid=plan-item-t-2]');"
                               " return el && el.textContent.includes('面板加的一步') ? 'true' : "
                               "'false'; })()")) == QLatin1String("true");
                },
                5000);
            // 全部落盘后编辑器自己收起（草稿清空）
            const bool addEditorClosed = waitUntil(
                [&] {
                    return pageEval(QStringLiteral("!document.querySelector('[data-testid=plan-add-"
                                                   "input]') ? 'true' : 'false'")) ==
                           QLatin1String("true");
                },
                5000);
            // 勾选：真实点击 t-2 的勾选圆 → update op → 回显 done → 勾选态回画
            const bool clickedPlanToggle = clickTestID(QStringLiteral("plan-toggle-t-2"));
            const bool updateApplied = rec.waitPaper(
                [](const QJsonObject &o) {
                    if (o.value("type").toString() != QLatin1String("response") ||
                        o.value("command").toString() != QLatin1String("_zu/todos/write") ||
                        !o.value("success").toBool())
                        return false;
                    const QJsonArray todos = o.value("data")
                                                 .toObject()
                                                 .value("plan")
                                                 .toObject()
                                                 .value("todos")
                                                 .toArray();
                    return std::ranges::any_of(todos, [](const auto &item) {
                        const QJsonObject obj = item.toObject();
                        return obj.value("id").toString() == QLatin1String("t-2") &&
                               obj.value("status").toString() == QLatin1String("done");
                    });
                },
                0, 10000);
            const bool toggleRepainted = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const el = "
                               "document.querySelector('[data-testid=plan-toggle-t-2]');"
                               " return el && el.getAttribute('aria-checked') === 'true' ? 'true' "
                               ": 'false'; })()")) == QLatin1String("true");
                },
                5000);
            const bool todosOk = todosSettled && bannerShown && clickedBanner && panelOpen &&
                                 panelHasItem && noScrim && composerFocusable && geometryOk &&
                                 addToggleShown && clickedAddToggle && addEditorShown && typedAdd &&
                                 clickedAdd && addApplied && addItemShown && addEditorClosed &&
                                 clickedPlanToggle && updateApplied && toggleRepainted;
            if (!todosOk)
                qDebug().noquote()
                    << "    [SC16 诊断] settled =" << todosSettled << "banner =" << bannerShown
                    << "openClick =" << clickedBanner << "panel =" << panelOpen
                    << "item =" << panelHasItem << "noScrim =" << noScrim
                    << "composerFocus =" << composerFocusable << "geometry =" << panelGeometry
                    << "addToggle =" << addToggleShown << "addToggleClick =" << clickedAddToggle
                    << "addEditor =" << addEditorShown << "typed =" << typedAdd
                    << "addClick =" << clickedAdd << "addApplied =" << addApplied
                    << "addShown =" << addItemShown << "addEditorClosed =" << addEditorClosed
                    << "toggleClick =" << clickedPlanToggle << "updateApplied =" << updateApplied
                    << "repaint =" << toggleRepainted << "errs ="
                    << pageEval(QStringLiteral("JSON.stringify(window.__sc16errs || [])"))
                    << "typed =" << typedAdd << "typedJson =" << typedAddJson << "body ="
                    << pageEval(QStringLiteral("document.body.innerText.slice(0, 400)"));
            check(
                todosOk,
                "SCRIPTED：计划横幅显示当前项，真实点击开合折叠节（无遮罩、composer "
                "可聚焦、节在停靠栈内输入上方），节头「+」展开内联编辑器（textarea），添加与勾选经 "
                "_zu/todos/write 落到脚本后端并按应答回画，落盘后编辑器收起");

            // SC16b. 会话标题（权威状态条目 + 派生投影）：title 剧本的
            // first_input 截断立即上屏 → generated sidecar 桩异步收敛 →
            // composer 打字 /rename 走 set_session_name（custom 永远赢）→
            // 隐藏卸载再切回，快照从权威条目恢复标题。页签标题读壳侧 handle
            // （页面 reportTitle → 桥 title 属性 → sheet 转写），全链路与
            // SC-W 的 web 标题上报同缝。编号照 SC2b 先例：须在 SC17（/quit
            // 退休本 sheet）之前跑。
            const int beforeTitle = static_cast<int>(rec.papers().size());
            sSend(QStringLiteral(
                "{\"id\":\"s18\",\"type\":\"prompt\",\"message\":\"title:会话标题自检\"}"));
            auto titleEntry = [](const QJsonObject &o, const QString &source) {
                if (o.value("type").toString() != QLatin1String("entry_appended")) return false;
                const QJsonObject entry = o.value("entry").toObject();
                return entry.value("customType").toString() == QLatin1String("zu.session_title") &&
                       entry.value("data").toObject().value("source").toString() == source;
            };
            const bool firstInputEntry = rec.waitPaper(
                [&](const QJsonObject &o) { return titleEntry(o, QLatin1String("first_input")); });
            const bool firstInputTab = waitUntil(
                [&] {
                    return call(selfTest, "sheetTitle", sId, {}, 1).toString() ==
                           QString::fromUtf8("title:会话标题自检");
                },
                10000);
            const bool generatedEntry = rec.waitPaper(
                [&](const QJsonObject &o) { return titleEntry(o, QLatin1String("generated")); }, 0,
                10000);
            const bool generatedTab = waitUntil(
                [&] {
                    return call(selfTest, "sheetTitle", sId, {}, 1).toString() ==
                           QString::fromUtf8("会话速写：title:会话标题自检");
                },
                10000);
            // 本轮收场再打字（发送位回 send）
            const bool titleSettled = waitUntil(
                [&] {
                    for (int i = beforeTitle; i < rec.papers().size(); i++) {
                        const QJsonObject o = rec.papers().at(i);
                        if (o.value("type").toString() == QLatin1String("agent_settled"))
                            return true;
                    }
                    return false;
                },
                20000);
            if (sView) sView->forceActiveFocus();
            const QString typedRename = pageEval(
                QLatin1String(kComposerHelpersJs) +
                QStringLiteral(
                    "(() => { const el = document.querySelector('[data-testid=session-input]');"
                    " return window.__steerType(el, '/rename 自检改名', false); })()"));
            const bool clickedRenameSend = clickTestID(QStringLiteral("session-send"));
            const bool renameApplied = rec.waitPaper(
                [](const QJsonObject &o) {
                    return o.value("type").toString() == QLatin1String("response") &&
                           o.value("command").toString() == QLatin1String("set_session_name") &&
                           o.value("success").toBool();
                },
                0, 10000);
            const bool customEntry = rec.waitPaper(
                [&](const QJsonObject &o) { return titleEntry(o, QLatin1String("custom")); });
            const bool customTab = waitUntil(
                [&] {
                    return call(selfTest, "sheetTitle", sId, {}, 1).toString() ==
                           QString::fromUtf8("自检改名");
                },
                10000);
            // 隐藏卸载再切回：标题从快照的权威条目恢复（页面重投影再上报）
            const QString tNid = call(selfTest, "activeNid").toString();
            call(selfTest, "addSheetTo", tNid, QVariant(), 1);
            call(selfTest, "activateTab", tNid, 1, 2);
            const bool titleUnloaded = waitUntil([&] { return sViewOf() == nullptr; });
            call(selfTest, "activateTab", tNid, 0, 2);
            const bool titleReloaded = waitUntil([&] { return sViewOf() != nullptr; });
            sView = sViewOf();
            if (sView)
                call(selfTest, "attachJsProbe", QVariant::fromValue<QObject *>(sView), {}, 1);
            const bool snapshotRestored = rec.waitPaper(
                [](const QJsonObject &o) {
                    if (o.value("type").toString() != QLatin1String("response") ||
                        o.value("command").toString() != QLatin1String("get_entries") ||
                        !o.value("success").toBool())
                        return false;
                    const QJsonArray entries =
                        o.value("data").toObject().value("entries").toArray();
                    return std::ranges::any_of(entries, [](const auto &v) {
                        const QJsonObject e = v.toObject();
                        return e.value("customType").toString() ==
                                   QLatin1String("zu.session_title") &&
                               e.value("data").toObject().value("source").toString() ==
                                   QLatin1String("custom");
                    });
                },
                0, 15000);
            const bool titleSurvived = waitUntil(
                [&] {
                    return call(selfTest, "sheetTitle", sId, {}, 1).toString() ==
                           QString::fromUtf8("自检改名");
                },
                10000);
            const bool titleOk = firstInputEntry && firstInputTab && generatedEntry &&
                                 generatedTab && titleSettled &&
                                 typedRename == QLatin1String("ok") && clickedRenameSend &&
                                 renameApplied && customEntry && customTab && titleUnloaded &&
                                 titleReloaded && snapshotRestored && titleSurvived;
            if (!titleOk)
                qDebug().noquote()
                    << "    [SC16b 诊断] firstEntry =" << firstInputEntry
                    << "firstTab =" << firstInputTab << "genEntry =" << generatedEntry
                    << "genTab =" << generatedTab << "settled =" << titleSettled
                    << "typed =" << typedRename << "sendClick =" << clickedRenameSend
                    << "renameApplied =" << renameApplied << "customEntry =" << customEntry
                    << "customTab =" << customTab << "unloaded =" << titleUnloaded
                    << "reloaded =" << titleReloaded << "snapshot =" << snapshotRestored
                    << "survived =" << titleSurvived
                    << "handleTitle =" << call(selfTest, "sheetTitle", sId, {}, 1).toString();
            check(titleOk,
                  "SCRIPTED：会话标题 first_input/generated 依次收敛上页签，/rename 的 custom "
                  "永远赢，隐藏切回快照恢复标题");

            // SC16f. skill 调用只显示命令与参数（v2 的修复项）：Pi SDK 把
            // /skill:<name> <args> 在 prompt() 里原地展开成 <skill> 全文落盘，频道上
            // 回来的用户消息是展开形——页面归约时还原成「技能标签 + 参数」，气泡
            // 里不铺全文（旧会话重载同样生效）；点标签才展开正文
            const int beforeSkill = static_cast<int>(rec.papers().size());
            sSend(
                QStringLiteral("{\"id\":\"s16f\",\"type\":\"prompt\",\"message\":\"/"
                               "skill:scripted-skill 列出风险点\"}"));
            const bool skillSettled = waitUntil(
                [&] {
                    for (int i = beforeSkill; i < rec.papers().size(); i++) {
                        const QJsonObject o = rec.papers().at(i);
                        if (o.value("type").toString() == QLatin1String("agent_settled"))
                            return true;
                    }
                    return false;
                },
                20000);
            // 收起态：技能标签在场，气泡里有命令与参数、没有 skill 正文
            const bool skillCollapsed = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const tag = "
                               "document.querySelector('[data-testid=user-skill-tag]');"
                               " if (!tag || !tag.textContent.includes('/skill:scripted-skill')) "
                               "return 'false:tag';"
                               " const bubble = tag.closest('[data-testid=user-message]');"
                               " if (!bubble || !bubble.textContent.includes('列出风险点')) return "
                               "'false:args';"
                               " if (bubble.textContent.includes('读 git diff')) return "
                               "'false:body-leaked';"
                               " if (document.querySelector('[data-testid=user-skill-body]')) "
                               "return 'false:body-open';"
                               " return 'true'; })()")) == QLatin1String("true");
                },
                10000);
            scrollToCenter(QStringLiteral("user-skill-toggle"));
            const bool clickedSkillToggle = clickTestID(QStringLiteral("user-skill-toggle"));
            const bool skillExpanded = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const body = "
                               "document.querySelector('[data-testid=user-skill-body]');"
                               " return body && body.textContent.includes('读 git diff') ? 'true' "
                               ": 'false'; })()")) == QLatin1String("true");
                },
                5000);
            if (!(skillSettled && skillCollapsed && clickedSkillToggle && skillExpanded))
                qDebug().noquote()
                    << "    [SC16f 诊断] settled =" << skillSettled
                    << "collapsed =" << skillCollapsed << "click =" << clickedSkillToggle
                    << "expanded =" << skillExpanded << "body ="
                    << pageEval(QStringLiteral("document.body.innerText.slice(0, 300)"));
            check(skillSettled && skillCollapsed && clickedSkillToggle && skillExpanded,
                  "SCRIPTED：skill 调用只显示命令与参数，气泡不铺全文；点标签才展开正文");

            // SC16g. 模型切换分隔线（issues-1209 #3）：会话中途换模型，转录里在
            // 新模型首条回复的上方落一行轻量分隔（→ provider/model），不另起会话。
            // 走页面自己的路：真实点开模型菜单、真实点另一款模型（scripted-max；
            // 分隔线只在选择真变了时成行，scripted-mini 是缺省模型）。SDK 的
            // setModel 只落盘不广播 entry_appended，页面是靠 set_model 成功后重取
            // 条目快照拿到 model_change 条目的——宿主侧直接发 set_model 页面无从
            // 得知，那不是产品里存在的路径
            const int beforeModel = static_cast<int>(rec.papers().size());
            const bool menuClickedForModel = clickTestID(QStringLiteral("model-picker"));
            const bool menuItemShown = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "!!document.querySelector('[data-testid=model-scripted-scripted-max]"
                               "') ? 'true' : 'false'")) == QLatin1String("true");
                },
                5000);
            const bool clickedModel = clickTestID(QStringLiteral("model-scripted-scripted-max"));
            const bool modelSet = waitUntil(
                [&] {
                    for (int i = beforeModel; i < rec.papers().size(); i++) {
                        const QJsonObject o = rec.papers().at(i);
                        if (o.value("type").toString() == QLatin1String("response") &&
                            o.value("command").toString() == QLatin1String("set_model") &&
                            o.value("success").toBool())
                            return true;
                    }
                    return false;
                },
                8000);
            const int beforeModelReply = static_cast<int>(rec.papers().size());
            sSend(QStringLiteral(
                "{\"id\":\"s16g2\",\"type\":\"prompt\",\"message\":\"text:换个模型再说一句\"}"));
            const bool modelReplySettled = waitUntil(
                [&] {
                    for (int i = beforeModelReply; i < rec.papers().size(); i++) {
                        const QJsonObject o = rec.papers().at(i);
                        if (o.value("type").toString() == QLatin1String("agent_settled"))
                            return true;
                    }
                    return false;
                },
                20000);
            // 分隔线写新选择，且紧贴新模型首条回复的上方（文档序：下一行就是助手回复）
            const bool separatorShown = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const seps = "
                               "document.querySelectorAll('[data-testid=model-separator]');"
                               " const sep = seps[seps.length - 1];"
                               " if (!sep || sep.getAttribute('aria-label') !== '→ "
                               "scripted/scripted-max') return 'false:sep';"
                               " const row = sep.closest('[data-list-key]');"
                               " const next = row && row.nextElementSibling;"
                               " return next && "
                               "next.querySelector('[data-testid=assistant-markdown]') ? 'true' : "
                               "'false:next'; })()")) == QLatin1String("true");
                },
                10000);
            if (!(menuClickedForModel && menuItemShown && clickedModel && modelSet &&
                  modelReplySettled && separatorShown))
                qDebug().noquote()
                    << "    [SC16g 诊断] menu =" << menuClickedForModel << menuItemShown
                    << "click =" << clickedModel << "set =" << modelSet
                    << "settled =" << modelReplySettled << "separator =" << separatorShown
                    << "seps ="
                    << pageEval(QStringLiteral(
                           "document.querySelectorAll('[data-testid=model-separator]').length"));
            check(menuClickedForModel && menuItemShown && clickedModel && modelSet &&
                      modelReplySettled && separatorShown,
                  "SCRIPTED：菜单里换模型，新模型首条回复上方落一行模型分隔线（→ provider/model）");

            // SC18. 用户消息导航 rail：bulk 长转录一条提问一个刻度（左缘
            // 12/宽 24），滚回顶 active 落第一刻度，真实 hover 出两段预览
            // 气泡，真实点击刻度 align-start 跳转（行顶贴容器顶，按 DOM 实测——
            // 偏移表里没量过的行是估高，按表落点会差出估高误差）且 scroll-spy 加深，focus
            // 也开气泡，窄容器照常常驻（恒显示，宽度门退役）。几何与交互
            // 全走真实鼠标/布局。
            const QSize railOldSize = window->size();
            window->resize(1400, 900);
            pump(120);
            const bool railShown = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const el = "
                               "document.querySelector('[data-testid=message-rail]');"
                               " return el && getComputedStyle(el).visibility === 'visible' ? "
                               "'true' : 'false'; })()")) == QLatin1String("true");
                },
                5000);
            const QString railMetrics = pageEval(QStringLiteral(
                "(() => { const el = document.querySelector('[data-testid=message-rail]');"
                " const host = el && el.parentElement;"
                " if (!el || !host) return 'missing';"
                " const r = el.getBoundingClientRect(); const h = host.getBoundingClientRect();"
                " return JSON.stringify({ left: r.left - h.left, width: r.width, setsize: "
                "Number(el.getAttribute('data-setsize')) }); })()"));
            const QJsonObject railM = QJsonDocument::fromJson(railMetrics.toUtf8()).object();
            // 刻度总数与剧本解耦：比对线上真实收到的 user message_end（到此刻
            // 各 SC 发过的全部 prompt），不写死场景常量。按 timestamp 去重——
            // 隐藏再切回会重放在途一轮的事件，同一条 message_end 会到两次
            QSet<double> userTs;
            for (const QJsonObject &o : rec.papers())
                if (o.value("type").toString() == QLatin1String("message_end") &&
                    o.value("message").toObject().value("role").toString() == QLatin1String("user"))
                    userTs.insert(o.value("message").toObject().value("timestamp").toDouble());
            const int userEnds = static_cast<int>(userTs.size());
            const bool railGeometry = railM.value("left").toDouble() >= 11.5 &&
                                      railM.value("left").toDouble() <= 12.5 &&
                                      railM.value("width").toDouble() == 24 && userEnds >= 2 &&
                                      railM.value("setsize").toInt() == userEnds;
            // 滚回顶：active 落第一刻度，rail 自滚到顶保证 tick-0 挂载
            pageEval(QStringLiteral(
                "(() => { const el = document.querySelector('[data-testid=session-transcript]');"
                " if (el) el.scrollTop = 0; return 'ok'; })()"));
            const bool activeFirst = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const t = "
                               "document.querySelector('[data-testid=message-rail-tick-0]');"
                               " return t && t.getAttribute('data-active') === 'true' ? 'true' : "
                               "'false'; })()")) == QLatin1String("true");
                },
                5000);
            // 真实 hover：移到 tick-0 中心，120ms 后气泡带首问预览
            auto hoverTestID = [&](const QString &testID) {
                const QString rect = pageEval(
                    QStringLiteral("(() => { const el = document.querySelector('[data-testid=%1]');"
                                   " if (!el) return ''; const r = el.getBoundingClientRect();"
                                   " return JSON.stringify({ x: r.x + r.width / 2, y: r.y + "
                                   "r.height / 2 }); })()")
                        .arg(testID));
                if (rect.isEmpty() || !sView) return;
                const QJsonObject r = QJsonDocument::fromJson(rect.toUtf8()).object();
                mouseMove(window, sView->mapToScene(
                                      QPointF(r.value("x").toDouble(), r.value("y").toDouble())));
            };
            hoverTestID(QStringLiteral("message-rail-tick-0"));
            const bool hoverPopover = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const p = "
                               "document.querySelector('[data-testid=message-rail-popover]');"
                               " return p && p.textContent.includes('text:你好') ? 'true' : "
                               "'false'; })()")) == QLatin1String("true");
                },
                3000);
            // 移开收起气泡，再真实点击 tick-2：align-start 落顶 + spy 加深。落点
            // 对齐的是行的起点；一轮的首行自带一段上内边距（轮间留白），气泡顶
            // 距视口顶正好是这段内边距——按行上实测的内边距核对
            mouseMove(window, sView ? sView->mapToScene(QPointF(700, 450)) : QPointF(700, 450));
            pump(150);
            const bool clickedTick = clickTestID(QStringLiteral("message-rail-tick-2"));
            const bool jumpAligned = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const sc = "
                               "document.querySelector('[data-testid=session-transcript]');"
                               " if (!sc) return 'false'; const sr = sc.getBoundingClientRect();"
                               " const us = "
                               "Array.from(sc.querySelectorAll('[data-testid=user-message]'));"
                               " return us.some((u) => { const turn = "
                               "u.closest('[data-testid=entry-turn-start]');"
                               "   if (!turn) return false;"
                               "   const pad = parseFloat(getComputedStyle(turn).paddingTop);"
                               "   return Math.abs(u.getBoundingClientRect().top - sr.top - pad) "
                               "<= 2; }) ? 'true' : 'false'; })()")) == QLatin1String("true");
                },
                5000);
            const bool activeFollows = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const t = "
                               "document.querySelector('[data-testid=message-rail-tick-2]');"
                               " return t && t.getAttribute('data-active') === 'true' ? 'true' : "
                               "'false'; })()")) == QLatin1String("true");
                },
                5000);
            // 键盘可达：focus 当前 active 刻度也开气泡。真实点击已把焦点落在
            // 它上面，再 focus 是 no-op 不发事件——先 blur 再 focus 走完整路径
            pageEval(QStringLiteral(
                "(() => { const t = document.querySelector('[data-testid=message-rail-tick-2]');"
                " if (t) { t.blur(); t.focus(); } return 'ok'; })()"));
            const bool focusPopover = waitUntil(
                [&] {
                    return pageEval(QStringLiteral("!!document.querySelector('[data-testid=message-"
                                                   "rail-popover]') ? 'true' : 'false'")) ==
                           QLatin1String("true");
                },
                5000);
            // 恒显示（User 定案，宽度门退役）：窄容器（760 窗宽，transcript
            // <640）rail 照常常驻可见，不再有隐藏/伸出语义；恢复窗宽不变
            window->resize(760, 800);
            pump(120);
            const bool narrowResident = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const el = "
                               "document.querySelector('[data-testid=message-rail]');"
                               " return el && getComputedStyle(el).visibility === 'visible' ? "
                               "'true' : 'false'; })()")) == QLatin1String("true");
                },
                3000);
            window->resize(1400, 900);
            pump(120);
            const bool wideBack = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const el = "
                               "document.querySelector('[data-testid=message-rail]');"
                               " return el && getComputedStyle(el).visibility === 'visible' ? "
                               "'true' : 'false'; })()")) == QLatin1String("true");
                },
                3000);
            window->resize(railOldSize);
            const bool railOk = railShown && railGeometry && activeFirst && hoverPopover &&
                                clickedTick && jumpAligned && activeFollows && focusPopover &&
                                narrowResident && wideBack;
            if (!railOk)
                qDebug().noquote()
                    << "    [SC18 诊断] shown =" << railShown << "geometry =" << railMetrics
                    << "userEnds =" << userEnds << "activeFirst =" << activeFirst
                    << "hover =" << hoverPopover << "tickClick =" << clickedTick
                    << "aligned =" << jumpAligned << "activeFollows =" << activeFollows
                    << "focus =" << focusPopover << "narrowResident =" << narrowResident
                    << "wideBack =" << wideBack << "rect =" << lastRect << "hit =" << lastHit;
            check(railOk,
                  "SCRIPTED：导航 rail 一条提问一个刻度（左 12/宽 24），hover/focus "
                  "出预览气泡，点击 align-start 跳转且 spy 加深，窄容器照常常驻（恒显示）");

            // SC19. 高装载块死带回归（List reflow 扣 inset）：转录开头装载块的
            // 技能面展开后把 header 撑到数百 px，raw scrollTop 对行区偏移表会高估
            // 窗口起点，视口顶部出现一段「已滚入但不挂载」的死带——首条用户消息
            // 恰好落在装载块正下方最深的死带里，用户看到的就是消息消失/被遮挡。
            // 展开：滚回转录开头真实点装载块摘要行（展开整块），再点技能面头（定稿态面
            // 默认折叠）。探针：脚本后端给自检的 120 个填充技能撑高技能面（inset ≫ overscan 8 行
            // 覆盖，死带必露）；bulk 拉伸在中段且行高均匀（短行，overscan 盖不住
            // inset），逐分数滚动定位一条 bulk 用户消息，把它的行顶精确滚到视口顶
            // 下 4px，断言该节点仍在 DOM 且落在视口顶（修复前被裁 'culled'）。行标
            // 记用 dataset——被裁重挂是新节点，标记丢失即判负
            bool probeVisible = false;
            bool probePicked = false;
            double blockH = 0;
            QString probePick;
            QString probeState;
            const bool sc19BlockOpened =
                clickUntil(QStringLiteral("loadout-block-toggle"),
                           expandedIs(QStringLiteral("loadout-block-toggle")));
            const bool sc19SkillsOpened =
                clickTestID(QStringLiteral("init-loadout-face-head-skills"));
            pump(250);
            const double fractions[] = {0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8};
            for (const double fraction : fractions) {
                pageEval(
                    QStringLiteral("(() => { const sc = "
                                   "document.querySelector('[data-testid=session-transcript]');"
                                   " if (!sc) return 'missing'; sc.scrollTop = sc.scrollHeight * "
                                   "%1; return 'ok'; })()")
                        .arg(QString::number(fraction, 'f', 2)));
                pump(150);
                probePick = pageEval(QStringLiteral(
                    "(() => { const sc = "
                    "document.querySelector('[data-testid=session-transcript]');"
                    " if (!sc) return JSON.stringify({ error: 'missing' });"
                    " const block = document.querySelector('[data-testid=loadout-block]');"
                    " const bulk = Array.from(sc.querySelectorAll('[data-testid=user-message]'))"
                    "   .filter((u) => u.textContent.startsWith('bulk 用户消息'));"
                    " const probe = bulk[10] ?? bulk[bulk.length - 1];"
                    " if (!block || !probe) return JSON.stringify({ error: 'no-rows' });"
                    " probe.dataset.scProbe = '1';"
                    " const wrapper = probe.parentElement;"
                    " const layer = wrapper.parentElement;"
                    " const inset = layer.getBoundingClientRect().top - "
                    "sc.getBoundingClientRect().top + sc.scrollTop;"
                    " return JSON.stringify({ top: parseFloat(wrapper.style.top), inset, blockH: "
                    "block.getBoundingClientRect().height }); })()"));
                const QJsonObject attempt = QJsonDocument::fromJson(probePick.toUtf8()).object();
                if (!attempt.contains("error")) {
                    probePicked = true;
                    blockH = attempt.value("blockH").toDouble();
                    break;
                }
            }
            if (probePicked) {
                // 把该行滚到视口顶下 4px：scroll 事件驱动 reflow，真实窗口重挂。
                // 位置在滚动的那一次求值里现量（量与滚之间没有布局漂移的缝）；
                // 滚完行若只是「挪了位」（上方行实测高度回填让偏移表重算），
                // 再量再滚——行被裁才是死带回归：重挂是新节点，标记已丢，再滚也
                // 找不回，就地停
                const QString scrollProbeToTop = QStringLiteral(
                    "(() => { const sc = "
                    "document.querySelector('[data-testid=session-transcript]');"
                    " if (!sc) return 'missing'; const found = "
                    "sc.querySelector('[data-sc-probe=\"1\"]');"
                    " if (!found) return 'culled';"
                    " sc.scrollTop = found.parentElement.parentElement.getBoundingClientRect().top"
                    " - sc.getBoundingClientRect().top + sc.scrollTop - 4; return 'ok'; })()");
                const QString probeStateJs = QStringLiteral(
                    "(() => { const sc = "
                    "document.querySelector('[data-testid=session-transcript]');"
                    " if (!sc) return 'missing'; const sr = sc.getBoundingClientRect();"
                    " const found = sc.querySelector('[data-sc-probe=\"1\"]');"
                    " if (!found) return 'culled';"
                    " const r = found.getBoundingClientRect();"
                    " if (r.top >= sr.top - 2 && r.top <= sr.top + 60) return 'visible';"
                    " return 'moved:' + Math.round(r.top - sr.top); })()");
                for (int attempt = 0; attempt < 3 && !probeVisible; ++attempt) {
                    pageEval(scrollProbeToTop);
                    probeVisible = waitUntil(
                        [&] {
                            probeState = pageEval(probeStateJs);
                            return probeState == QLatin1String("visible");
                        },
                        1500);
                    if (probeState.startsWith(QLatin1String("culled"))) break;
                }
            }
            // 前提门：装载块必须真的高过 overscan 覆盖（填充技能在撑），否则探针空转
            const bool blockTall = sc19BlockOpened && sc19SkillsOpened && blockH >= 380.0;
            const bool sc19Ok = blockTall && probeVisible;
            if (!sc19Ok)
                qDebug().noquote() << "    [SC19 诊断] pick =" << probePick
                                   << "visible =" << probeVisible << "state =" << probeState
                                   << "blockH =" << blockH << "skillsOpened =" << sc19SkillsOpened;
            check(sc19Ok,
                  "SCRIPTED：高装载块（inset ≫ overscan）下滚到视口顶的行仍挂载可见（reflow 扣 "
                  "inset，死带回归）");
            // 收回：装载块在转录开头、此刻不在视口里——header 不被窗口化，DOM 点击
            // 即可（面头再点收起技能面，摘要行再点收起整块）
            pageEval(QStringLiteral(
                "(() => { const face = "
                "document.querySelector('[data-testid=init-loadout-face-head-skills]');"
                " if (face) face.click(); const toggle = "
                "document.querySelector('[data-testid=loadout-block-toggle]');"
                " if (toggle) toggle.click(); return 'ok'; })()"));

            // SC16c. 运行中发送三态（打断/引导/排队）：长剧本在跑时，真实键入
            // 草稿并按 Enter（排队，纯客户端暂存）/ ⌘Enter（引导，steer RPC）/
            // ⇧⌘Enter（打断，_zu/interrupt）；停靠区出现、空草稿主位变停止且
            // 停止后队列暂停。须在 SC17（/quit 退休本 sheet）之前跑。
            sSend(QStringLiteral(
                "{\"id\":\"s16c\",\"type\":\"prompt\",\"message\":\"long:发送三态\"}"));
            const bool lanesRunning = rec.waitPaper(
                [](const QJsonObject &o) {
                    return o.value("type").toString() == QLatin1String("agent_start");
                },
                0, 10000);
            // 键入草稿并按回车（原生 setter + input 事件让受控 textarea 认领，
            // 再发 keydown；meta+ctrl 同置使 mod 在任一平台判定下成立）
            auto typeEnter = [&](const QString &text, bool mod, bool shift) {
                // 先原生 setter + input 事件让受控 textarea 认领草稿（同 SC6），
                // 泵一下让 React 落定，再单独发 keydown——同一同步块里 input 与
                // keydown 连发时草稿还没认领，回车会按空草稿处理。
                const QString setJs =
                    QLatin1String(kComposerHelpersJs) +
                    QStringLiteral(
                        "(() => { const el = document.querySelector('[data-testid=session-input]');"
                        " return window.__steerType(el, %1, false); })()")
                        .arg(QLatin1String("\"%1\"").arg(text));
                if (pageEval(setJs) != QLatin1String("ok")) return false;
                pump(60);
                // CM6 keymap 按精确修饰键组合匹配（Mod 在 mac 展开 Meta、其余
                // Ctrl）：meta+ctrl 同置会拼出 Ctrl-Meta-Enter 落空——按页面
                // 平台只置其一（旧 Input 是平台 OR 判定，才允许同置）
                const QString keyJs =
                    QStringLiteral(
                        "(() => { const el = document.querySelector('[data-testid=session-input]');"
                        " if (!el) return 'no-input';"
                        " const mac = /Mac/.test(navigator.platform);"
                        " el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: "
                        "true, cancelable: true,"
                        " metaKey: mac ? %1 : false, ctrlKey: mac ? false : %1, shiftKey: %2 })); "
                        "return 'ok'; })()")
                        .arg(mod ? QLatin1String("true") : QLatin1String("false"))
                        .arg(shift ? QLatin1String("true") : QLatin1String("false"));
                return pageEval(keyJs) == QLatin1String("ok");
            };
            auto hasTestID = [&](const QString &testID) {
                return pageEval(
                           QStringLiteral(
                               "!!document.querySelector('[data-testid=%1]') ? 'true' : 'false'")
                               .arg(testID)) == QLatin1String("true");
            };
            // 排队：Enter → 客户端暂存（停靠区出现），不立即发 prompt
            const bool typedQueue = typeEnter(QStringLiteral("排队一句"), false, false);
            const QString queueInputVal = pageEval(
                QLatin1String(kComposerHelpersJs) +
                QStringLiteral(
                    "(() => { const el = document.querySelector('[data-testid=session-input]'); "
                    "return el ? window.__steerVal(el) : 'no-el'; })()"));
            const bool dockShown =
                waitUntil([&] { return hasTestID(QStringLiteral("session-staging")); }, 8000);
            const bool queueEntryShown = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const el = "
                               "document.querySelector('[data-testid^=session-staging-entry-]');"
                               " return el && el.textContent.includes('排队一句') ? 'true' : "
                               "'false'; })()")) == QLatin1String("true");
                },
                8000);
            // 引导：⌘Enter → steer RPC（后端收到）
            const bool typedSteer = typeEnter(QStringLiteral("引导一句"), true, false);
            const bool steerSent = rec.waitPaper(
                [](const QJsonObject &o) {
                    return o.value("type").toString() == QLatin1String("response") &&
                           o.value("command").toString() == QLatin1String("steer") &&
                           o.value("success").toBool();
                },
                0, 8000);
            // 打断：⇧⌘Enter → _zu/interrupt（后端收到），队列保留。打断消息本身
            // 起接管回合（harness：abort → 等落定 → runScript(message)），这里用
            // long 剧本让它持续流：默认文本剧本只有几段，快机器上几十毫秒就自然
            // 落定，而正常落定按产品语义自动投递暂存——「队列保留」与「停止后
            // 暂停」都来不及验（macOS runner 两轮确定性红）。接管回合长流期间
            // 引导条目也不会被认领（harness 只在回合落定后 dequeueNext）
            const bool typedInterrupt = typeEnter(QStringLiteral("long:打断一句"), true, true);
            const bool interruptSent = rec.waitPaper(
                [](const QJsonObject &o) {
                    return o.value("type").toString() == QLatin1String("response") &&
                           o.value("command").toString() == QLatin1String("_zu/interrupt") &&
                           o.value("success").toBool();
                },
                0, 10000);
            // 打断后队列里仍有「排队一句」（保留），清空草稿后主位变停止
            const bool queueSurvives = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const el = "
                               "document.querySelector('[data-testid^=session-staging-entry-]');"
                               " return el && el.textContent.includes('排队一句') ? 'true' : "
                               "'false'; })()")) == QLatin1String("true");
                },
                8000);
            const bool stopShown =
                waitUntil([&] { return hasTestID(QStringLiteral("session-stop")); }, 8000);
            const bool clickedStop = clickTestID(QStringLiteral("session-stop"));
            const bool pausedShown = waitUntil(
                [&] { return hasTestID(QStringLiteral("session-staging-paused")); }, 8000);
            const bool lanesOk = lanesRunning && typedQueue && dockShown && queueEntryShown &&
                                 typedSteer && steerSent && typedInterrupt && interruptSent &&
                                 queueSurvives && stopShown && clickedStop && pausedShown;
            if (!lanesOk)
                qDebug().noquote()
                    << "    [SC16c 诊断] running =" << lanesRunning << "typedQueue =" << typedQueue
                    << "inputVal =" << queueInputVal << "dock =" << dockShown
                    << "queueEntry =" << queueEntryShown << "typedSteer =" << typedSteer
                    << "steer =" << steerSent << "typedInterrupt =" << typedInterrupt
                    << "interrupt =" << interruptSent << "survives =" << queueSurvives
                    << "stop =" << stopShown << clickedStop << "paused =" << pausedShown << "body ="
                    << pageEval(QStringLiteral("document.body.innerText.slice(0, 300)"));
            check(lanesOk,
                  "SCRIPTED：运行中三态发送（排队暂存/引导 steer/打断 "
                  "interrupt），停靠区与暂停徽标就位");
            // SC16c2. 暂存区不收纳（User 定案：对暂存消息的操作是高频的，一行行
            // 堆放，不藏在第二次点击后面）：头行写条数，清空钮一键清
            // 头行条数 = 堆放的行数，此刻恰好两条：排队的那句与引导的那句——
            // 引导条目要等接管回合落定才被认领退休，long 接管回合把它钉在场，
            // 停止（中止落定，不投递）后两条都留在暂停的暂存区。两条在场才能
            // 抓住「收纳成折叠条目」的回归（头行报真实总数、条目藏进二级点击）：
            // 一条时头行与行数恒等，抓不住
            const QString stagingHead = pageEval(QStringLiteral(
                "(() => { const head = "
                "document.querySelector('[data-testid=session-staging-head]');"
                " const rows = "
                "document.querySelectorAll('[data-testid^=session-staging-entry-]').length;"
                " const shown = head ? head.textContent : '';"
                " const counted = Number((shown.match(/(\\d+)/) || [])[1]);"
                " return JSON.stringify({ shown, rows, counted, stacked: "
                "counted === rows && rows === 2 }); })()"));
            const QJsonObject stageHead = QJsonDocument::fromJson(stagingHead.toUtf8()).object();
            const bool stageHeadOk = stageHead.value("stacked").toBool();
            const bool clickedStageClear = clickTestID(QStringLiteral("session-staging-clear"));
            const bool stagingCleared = waitUntil(
                [&] {
                    return pageEval(QStringLiteral("(!document.querySelector('[data-testid=session-"
                                                   "staging]')) ? 'true' : 'false'")) ==
                           QLatin1String("true");
                },
                5000);
            if (!(stageHeadOk && clickedStageClear && stagingCleared))
                qDebug().noquote()
                    << "    [SC16c2 诊断] head =" << stagingHead << "click =" << clickedStageClear
                    << "cleared =" << stagingCleared;
            check(stageHeadOk && clickedStageClear && stagingCleared,
                  "SCRIPTED：暂存区一行行堆放，头行计条数，清空一键清");

            // visualize 点「打开」会切到浏览器页签、卸载会话视图；先记下会话
            // 页签的节点与下标，visualize 之后恢复，/quit（SC17）需要会话视图活着
            const QString vizNid = call(selfTest, "activeNid").toString();
            const QJsonObject vizActiveMap =
                QJsonDocument::fromJson(call(selfTest, "activeMapJson").toString().toUtf8())
                    .object();
            const int vizSessionIdx = vizActiveMap.value(vizNid).toInt();
            // SC16d. visualize 卡（工具卡注册表的第一个消费者）：visualize 剧本回
            // details 引用 → 页面渲染注册卡（tool-card 包裹只在注册表命中时渲染，
            // 「其他」紧凑块没有这个包裹），caption/路径/Diff 行/两个打开动作与
            // HTML 提示就位；真实点击「打开」不崩。宿主侧的打开效果（应用内
            // 浏览器 sheet）由外壳通道 V 组与 ShellBridge 的白名单背书，这里不追。
            // details 指向的小文件在会话 cwd 下现建现删（.pi/artifacts/ 是
            // ARTIFACTS_RULE 的交付物去处；cwd 可能带 ~，先展开）
            const int beforeViz = static_cast<int>(rec.papers().size());
            // 会话 cwd = 容器 cwd（WebAppSheet 的 sessionCwd 经 open 的 params.cwd
            // 交给夹具；镜像页与频道都不带 cwd 属性），与 Workspaces.expandPath 同款展开 ~
            QString vizCwd = call(selfTest, "containerCwd",
                                  call(selfTest, "sheetContainerId", sId, {}, 1), {}, 1)
                                 .toString();
            if (vizCwd.startsWith(QLatin1String("~/"))) vizCwd = QDir::homePath() + vizCwd.mid(1);
            const QString vizDir = vizCwd + QStringLiteral("/.pi/artifacts");
            QDir().mkpath(vizDir);
            const QString vizFiles[2] = {vizDir + QStringLiteral("/preview.html"),
                                         vizDir + QStringLiteral("/preview.before.html")};
            const QByteArray vizBody = QByteArrayLiteral(
                "<!doctype html><html><body><h1>steer selftest preview</h1></body></html>\n");
            for (const QString &name : vizFiles) {
                QFile fixture(name);
                if (fixture.open(QIODevice::WriteOnly | QIODevice::Truncate))
                    fixture.write(vizBody);
            }
            sSend(QStringLiteral(
                "{\"id\":\"s19\",\"type\":\"prompt\",\"message\":\"visualize:看交付物\"}"));
            const bool vizSettled = waitUntil(
                [&] {
                    for (int i = beforeViz; i < rec.papers().size(); i++) {
                        const QJsonObject o = rec.papers().at(i);
                        if (o.value("type").toString() == QLatin1String("agent_settled"))
                            return true;
                    }
                    return false;
                },
                20000);
            // SC11 把列表留在了转录中部；visualize 卡是最后一行，虚拟化窗口外
            // 不挂载——先滚到底再等卡挂载（照 SC11 的滚底手法）
            pageEval(QStringLiteral(
                "(() => { const el = document.querySelector('[data-testid=session-transcript]');"
                " if (el) el.scrollTop = el.scrollHeight; return 'ok'; })()"));
            const bool cardShown = waitUntil(
                [&] {
                    pageEval(QStringLiteral(
                        "(() => { const el = "
                        "document.querySelector('[data-testid=session-transcript]');"
                        " if (el) el.scrollTop = el.scrollHeight; return 'ok'; })()"));
                    return pageEval(QStringLiteral(
                               "!!document.querySelector('[data-testid=tool-card] "
                               "[data-testid=visualize-card]') ? 'true' : 'false'")) ==
                           QLatin1String("true");
                },
                10000);
            auto vizText = [&](const QString &testID) {
                return pageEval(
                    QStringLiteral("(() => { const el = document.querySelector('[data-testid=%1]');"
                                   " return el ? el.textContent : ''; })()")
                        .arg(testID));
            };
            const bool captionOk = vizText(QStringLiteral("visualize-filename"))
                                       .contains(QString::fromUtf8("自检交付物"));
            const bool pathOk = vizText(QStringLiteral("visualize-path")) ==
                                QLatin1String(".pi/artifacts/preview.html");
            const bool diffOk =
                vizText(QStringLiteral("visualize-diff-note"))
                    .contains(QString::fromUtf8(
                        "Diff: .pi/artifacts/preview.before.html → .pi/artifacts/preview.html"));
            const bool buttonsOk =
                pageEval(QStringLiteral(
                    "!!document.querySelector('[data-testid=visualize-open]')"
                    " && !!document.querySelector('[data-testid=visualize-open-before]') ? 'true' "
                    ": 'false'")) == QLatin1String("true");
            const bool hintOk = vizText(QStringLiteral("visualize-scripts-note"))
                                    .contains(QString::fromUtf8("本地文件；脚本会运行"));
            // 真实点击「打开」：web 可渲染类型走应用内浏览器 sheet（宿主按 cwd
            // 解析夹具文件成 file://）。点击后新 web 页签接管，会话视图可能随之
            // 卸载——「不崩」由自检进程活着走到后续断言背书，页面求值不再可信
            scrollToCenter(QStringLiteral("visualize-open"));
            const bool clickedOpen = clickTestID(QStringLiteral("visualize-open"));
            pump(400);
            for (const QString &name : vizFiles) QFile::remove(name);
            const bool vizOk = vizSettled && cardShown && captionOk && pathOk && diffOk &&
                               buttonsOk && hintOk && clickedOpen;
            if (!vizOk)
                qDebug().noquote()
                    << "    [SC16d 诊断] settled =" << vizSettled << "card =" << cardShown
                    << "caption =" << captionOk << "path =" << pathOk << "diff =" << diffOk
                    << "buttons =" << buttonsOk << "hint =" << hintOk << "click =" << clickedOpen
                    << "lastRect =" << lastRect << "lastHit =" << lastHit << "list ="
                    << pageEval(QStringLiteral(
                           "(() => { const sc = "
                           "document.querySelector('[data-testid=session-transcript]');"
                           " return JSON.stringify({ cards: "
                           "document.querySelectorAll('[data-testid=tool-card]').length,"
                           " compacts: document.querySelectorAll('[data-testid=tool-call]').length,"
                           " viz: document.querySelectorAll('[data-testid=visualize-card]').length,"
                           " st: sc ? Math.round(sc.scrollTop) : -1, sh: sc ? sc.scrollHeight : -1 "
                           "}); })()"))
                    << "body ="
                    << pageEval(QStringLiteral("document.body.innerText.slice(0, 400)"));
            check(vizOk,
                  "SCRIPTED：visualize 卡渲染注册卡（caption/路径/Diff 行/双打开动作/HTML "
                  "提示），真实点击「打开」不崩");
            // 恢复会话页签（visualize 的浏览器页签接管后），供 /quit 使用
            call(selfTest, "activateTab", vizNid, vizSessionIdx, 2);
            pump(300);
            // SC16e. 子代理名册：subagents 剧本种入 running+settled 两份运行
            //（zu.dispatch / zu.delivery 条目经 entry_appended 触发名册刷新——
            // 不轮询），完成消息（zu.subagent.completion 自定义消息）进转录的
            // 通知泳道；摘要行点击开非模态节（无遮罩、composer 可聚焦、节底
            // 不压停靠栈，同 SC16 的三条断言），run 行的状态是可见文字（aria-label
            // 与本体同文，不只靠颜色与状态图标；文案随 locale，断言只锁结构），
            // 分隔线只在组与组之间、头行不挂原生 title（hover 提示词退役）。
            // testid 面随 867c2a0 remap：独立 subagent-banner/subagent-list 已
            // 退役——名册合并进 agent-plan 节（按 Agent 分组），开合断言改按
            // section 单一开合面（agent-plan-banner 的 aria-expanded）＋组行
            // （agent-group-<runId>）在场；「计数 2」改锁摘要聚合的 running 计数
            // （agent-plan-agg 含 ⠹1）＋展开后两 run 组行都在。chip 去文本化
            //（867c2a0 §6）：文字与 aria 一致的旧判据退役，改锁 aria-label 非空
            // 且与 tooltip（title）一致。「行头整行开只读页签」退役（867c2a0 §7
            // 交互三分：组头主体/caret=组开合，↗=开镜像页签）：改点
            // subagent-mirror-<runId> → 子页签激活（captain 视图随之卸载）→
            // 子页签自己的视图上断言无 composer、转录含运行任务 → 关子页签不
            // drain captain → captain 视图重载、重开节 → 真实点击中止 → 后端
            // 收到 _zu/subagents/abort，名册按交付条目回画（chip aria 变化）。
            // 编号照 SC2b 先例：须在 SC17（/quit 退休本 sheet）之前跑；中途会切
            // 到子页签再切回（故 captain 页的断言分两段），提示 id 取 s20（main
            // 已用 s16/s16c/s18/s19）。
            const int beforeSubagents = static_cast<int>(rec.papers().size());
            sSend(QStringLiteral(
                "{\"id\":\"s20\",\"type\":\"prompt\",\"message\":\"subagents:派个活\"}"));
            const bool subagentsSettled = waitUntil(
                [&] {
                    for (int i = beforeSubagents; i < rec.papers().size(); i++) {
                        const QJsonObject o = rec.papers().at(i);
                        if (o.value("type").toString() == QLatin1String("agent_settled"))
                            return true;
                    }
                    return false;
                },
                20000);
            // 名册刷新（zu.dispatch/delivery 条目到达）→ 多 Agent 态标题 run-chip
            // 在场且 total=3（两 run + 主）；running 计数含主 Agent 瞬态不锁死。
            // 旧聚合 agent-plan-agg 仅单 Agent 态渲染，多 Agent 态以 run-chip/
            // main-chip 取代（f6c819b）——探针随产品迁移；旧「横幅计数 2」随独立
            // roster banner 退役（867c2a0）
            const bool rosterBannerShown = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const el = "
                               "document.querySelector('[data-testid=agent-plan-banner]');"
                               " const chip = "
                               "document.querySelector('[data-testid=agent-plan-run-chip]');"
                               " return el && chip && chip.textContent.includes('运行')"
                               "  && chip.textContent.includes('/3') ? 'true' : 'false'; })()")) ==
                           QLatin1String("true");
                },
                10000);
            const bool rosterClickedBanner = clickTestID(QStringLiteral("agent-plan-banner"));
            // 开合 = section 单一开合面（aria-expanded）＋名册组行在场：running
            // 组默认展开；已完成的 settled 被收纳在「查看更多」开关后（未展开时
            // 组行不在 DOM，开关 aria-expanded=false）
            const bool rosterPanelOpen = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const b = "
                               "document.querySelector('[data-testid=agent-plan-banner]');"
                               " const f = "
                               "document.querySelector('[data-testid=agent-finished-toggle]');"
                               " return b && b.getAttribute('aria-expanded') === 'true'"
                               "  && "
                               "!!document.querySelector('[data-testid=agent-group-run-selftest-"
                               "running]')"
                               "  && f && f.getAttribute('aria-expanded') === 'false'"
                               "  && "
                               "!document.querySelector('[data-testid=agent-group-run-selftest-"
                               "settled]') ? 'true' : 'false'; })()")) == QLatin1String("true");
                },
                5000);
            const bool rosterFinishedClicked =
                clickUntil(QStringLiteral("agent-finished-toggle"),
                           expandedIs(QStringLiteral("agent-finished-toggle")));
            const bool finishedRevealed = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const f = "
                               "document.querySelector('[data-testid=agent-finished-toggle]');"
                               " return f && f.getAttribute('aria-expanded') === 'true'"
                               "  && "
                               "!!document.querySelector('[data-testid=agent-group-run-selftest-"
                               "settled]') ? 'true' : 'false'; })()")) == QLatin1String("true");
                },
                5000);
            // 完成消息进转录的子代理横幅泳道（zu.subagent.completion 的 message_end，
            // issue_7 起走 subagent-message 行而非 session-note——判据随产品泳道迁移）
            const bool completionShown = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const rows = "
                               "document.querySelectorAll('[data-testid=subagent-message]');"
                               " for (const row of rows) if (row.textContent.includes('Subagent "
                               "results')) return 'true';"
                               " return 'false'; })()")) == QLatin1String("true");
                },
                8000);
            // run 行的状态文字：可见（不靠颜色/状态图标）——判据锁 aria-label 非空、
            // 与本体文字同文（running 的本体 = 状态词 + 活时长，故用前缀判）、
            // data-status 标状态、不挂原生 title；两行状态不同
            const QString chipRunningLabel = pageEval(QStringLiteral(
                "(() => { const el = "
                "document.querySelector('[data-testid=subagent-chip-run-selftest-running]');"
                " if (!el) return 'no-el'; const label = el.getAttribute('aria-label') || ''; "
                "const text = el.textContent || '';"
                " return JSON.stringify({ label, matches: label !== '' && text.startsWith(label)"
                "  && el.getAttribute('data-status') === 'running' && !el.hasAttribute('title') "
                "}); })()"));
            const QString chipSettledLabel = pageEval(QStringLiteral(
                "(() => { const el = "
                "document.querySelector('[data-testid=subagent-chip-run-selftest-settled]');"
                " if (!el) return 'no-el'; const label = el.getAttribute('aria-label') || ''; "
                "const text = el.textContent || '';"
                " return JSON.stringify({ label, matches: label !== '' && text === label"
                "  && el.getAttribute('data-status') === 'settled' && !el.hasAttribute('title') "
                "}); })()"));
            const bool chipsOk = chipRunningLabel.contains(QLatin1String("\"matches\":true")) &&
                                 chipSettledLabel.contains(QLatin1String("\"matches\":true")) &&
                                 chipRunningLabel != chipSettledLabel;
            // 归属的画法：组分隔线只由容器的 divide-y 画（非末尾的组各一条底边线、
            // 都没有顶边线——线只在组与组之间，不夹在 agent 与它自己的 todos 之间），
            // 头行自身没有原生 title
            const QString groupSeparators = pageEval(QStringLiteral(
                "(() => { const wrap = document.querySelector('[data-testid=agent-groups]');"
                " if (!wrap || !wrap.classList.contains('divide-y')) return 'false:no-wrap';"
                " for (const head of wrap.querySelectorAll('[data-testid^=\"agent-head-\"]')) {"
                "  if (head.hasAttribute('title')) return 'false:title';"
                "  for (const el of head.querySelectorAll('[title]')) {"
                "   if "
                "(!/^(subagent-(mirror|abort)|agent-add)-/.test(el.getAttribute('data-testid') || "
                "'')) return 'false:title'; } }"
                // divide-y 的实现 = 非末尾子元素各带 1px 底边线：线只在组与组之间，
                // 末尾的组后面没有线（线不夹在 agent 与它自己的 todos 之间）
                " const groups = Array.from(wrap.children);"
                " for (let i = 0; i < groups.length; i++) {"
                "  const s = getComputedStyle(groups[i]);"
                "  if (s.borderTopWidth !== '0px') return 'false:border-top:' + i;"
                "  if (s.borderBottomWidth !== (i === groups.length - 1 ? '0px' : '1px')) return "
                "'false:border-bottom:' + i; }"
                " return 'true'; })()"));
            const bool groupSeparatorsOk = groupSeparators == QLatin1String("true");
            const QString runningStatusLabel = QJsonDocument::fromJson(chipRunningLabel.toUtf8())
                                                   .object()
                                                   .value("label")
                                                   .toString();
            // 非模态：没有遮罩/背板元素；composer 输入框仍可聚焦（真实点击）
            const bool rosterNoScrim =
                pageEval(QStringLiteral("!document.querySelector('[data-testid=subagent-backdrop]')"
                                        " ? 'true' : 'false'")) == QLatin1String("true");
            const bool rosterClickedComposer = clickTestID(QStringLiteral("session-input"));
            const bool rosterComposerFocusable =
                pageEval(QStringLiteral(
                    "(() => { const el = document.querySelector('[data-testid=session-input]');"
                    " return el && document.activeElement === el ? 'true' : 'false'; })()")) ==
                QLatin1String("true");
            // 几何约束（composer dock 架构）：合并节是停靠栈内的折叠节，摘要行
            // 在 composer dock 内、输入道上方（docs/composer-dock.md §2）
            const QString rosterGeometry = pageEval(QStringLiteral(
                "(() => { const p = document.querySelector('[data-testid=agent-plan-banner]');"
                " const c = document.querySelector('[data-testid=composer]');"
                " const i = document.querySelector('[data-testid=session-input]');"
                " if (!p || !c || !i) return 'missing';"
                " if (!c.contains(p)) return 'false:not-in-dock';"
                " const pr = p.getBoundingClientRect(); const ir = i.getBoundingClientRect();"
                " return pr.bottom <= ir.top + 0.5 && pr.top >= 0 ? 'true' : 'false:' + "
                "JSON.stringify({ pb: pr.bottom, it: ir.top, pt: pr.top }); })()"));
            const bool rosterGeometryOk = rosterGeometry == QLatin1String("true");
            // 直达流：↗ 镜像钮是「开只读页签」的动作入口（867c2a0 §7 交互三分：
            // 组头主体/caret=组开合，行头整行直达退役；压扁转录通道更早退役，
            // 转录属于页签不属于节）。点 ↗ 会激活子页签、卸载 captain 视图（隐藏
            // 即卸载），所以子页签的 DOM 断言打在**它自己的视图**上——findSheetBody
            // 按 handle.sheetId 精确定位，不用全局 findItem（那命中谁取决于谁可见）；
            // captain 页的后续断言一律排在子页签关掉、视图重载之后。
            const QString scSubId = QStringLiteral("subsession:%1/run-selftest-running").arg(sSid);
            const QString scCid = call(selfTest, "sheetContainerId", sId, {}, 1).toString();
            // 关子页签后要显式切回 captain：本组不止两个页签（SC16d 的 visualize
            // 浏览器页也在），spliceTab 只把活动下标夹到末位——那未必是 captain。
            // 先记下 captain 此刻的组与下标（子页签追加在末位，不影响它）。
            const QString scNid = call(selfTest, "activeNid").toString();
            const int scCaptainIdx =
                QJsonDocument::fromJson(call(selfTest, "activeMapJson").toString().toUtf8())
                    .object()
                    .value(scNid)
                    .toInt(-1);
            const bool scRowClicked =
                clickTestID(QStringLiteral("subagent-mirror-run-selftest-running"));
            // 开页签生效：id 即镜像地址、kind subsession、落 captain 容器、频道按整串
            // 登记且只读（路由表 1:1，故同一条 run 只能 focus-or-create）
            const QString scSubAddr = QStringLiteral("%1/run-selftest-running").arg(sSid);
            const QPointer<SidecarChannel> scSubChannel = waitChannel(process, scSubAddr, 12000);
            const bool scSubOpened = scRowClicked && scSubChannel &&
                                     call(selfTest, "hasOpenSheet", scSubId, {}, 1).toBool();
            // 只读旗标只有一个来源：manifest 的 surface readOnly（sheet 的 readOnly
            // 探针读它；镜像频道的 get_state 回 readOnly: true 由 SUBSESSION 组钉住）
            const bool scSubPlacement =
                scSubOpened && scSubChannel->address() == scSubAddr &&
                call(selfTest, "sheetKind", scSubId, {}, 1).toString() ==
                    QLatin1String("subsession") &&
                call(selfTest, "sheetContainerId", scSubId, {}, 1).toString() == scCid &&
                call(selfTest, "sheetReadOnly", scSubId, {}, 1).toBool();
            // 在指定视图上跑 JS（pageEval 绑的是全局首个 webview，子页签面不能用它）
            auto scEvalOn = [&](QQuickItem *view, const QString &js) -> QString {
                if (!view) return QString();
                call(selfTest, "runJs", QVariant::fromValue<QObject *>(view), QVariant(js), 2);
                waitUntil([&] { return selfTest->property("jsDone").toBool(); });
                return selfTest->property("jsResult").toString();
            };
            // 子页签 DOM：composer 整块不渲染（只读形态 = 无法输入本身），转录在且
            // 含镜像 get_entries 给的运行任务文本（假后端 mirrorEntries 的 user 消息
            // 就是 run.task）。页面装载 + 快照是异步的，等到事实出现为止。
            QPointer<QQuickItem> scSubBody;
            const bool scSubBodyReady = waitUntil(
                [&] {
                    scSubBody = findSheetBody(window, QStringLiteral("webAppSheet"), scSubId);
                    return scSubBody != nullptr && findItem(scSubBody, "webAppWebView") != nullptr;
                },
                10000);
            QString scSubDom = QStringLiteral("no-body");
            const bool scSubDomOk =
                scSubBodyReady &&
                waitUntil(
                    [&] {
                        scSubDom = scEvalOn(
                            findItem(scSubBody, "webAppWebView"),
                            QStringLiteral("(() => { const t = "
                                           "document.querySelector('[data-testid=transcript]');"
                                           " return JSON.stringify({ composer: "
                                           "!!document.querySelector('[data-testid=composer]'),"
                                           " transcript: !!t, task: !!(t && "
                                           "t.textContent.includes('找一下名册的入口')) }); })()"));
                        const QJsonObject o = QJsonDocument::fromJson(scSubDom.toUtf8()).object();
                        return !o.value(QLatin1String("composer")).toBool() &&
                               o.value(QLatin1String("transcript")).toBool() &&
                               o.value(QLatin1String("task")).toBool();
                    },
                    15000);
            // 关子页签走产品路径（closeSheetById → closeTab → 终止 drain）：captain
            // 必须无恙——频道仍在、页签仍在、后端从未收到 captain 的 close。
            // close 的缺席照 SUB8 看夹具 stderr：镜像地址都以 <sSid>/ 开头，按
            // 「[mux] close <sSid>，」全串比对才分得开 captain 与镜像
            call(selfTest, "closeSheet", scSubId, {}, 1);
            const bool scSubClosed = waitUntil(
                [&] { return !call(selfTest, "hasOpenSheet", scSubId, {}, 1).toBool(); }, 12000);
            pump(300);  // 收口 activity 与后续应答落定，缺席断言才有意义
            const bool scCaptainClosed =
                rec.closed() ||
                process->stderrTail().contains(QStringLiteral("[mux] close %1，").arg(sSid));
            const bool scCaptainIntact =
                scSubClosed && !scCaptainClosed &&
                call(selfTest, "hasOpenSheet", sId, {}, 1).toBool() && sChannel &&
                process->findChannel(sSid) == sChannel.data() && sChannel->established();
            // captain 视图重载过（隐藏即卸载 → 回来重建），节开合是页面 store、
            // 随页面重载归零：先切回 captain 页签（见上），再重开节才能继续中止链。
            call(selfTest, "activateTab", scNid, scCaptainIdx, 2);
            pump(300);
            const bool scCaptainBack =
                scCaptainIntact &&
                waitUntil(
                    [&] {
                        return pageEval(QStringLiteral(
                                   "!!document.querySelector('[data-testid=agent-plan-banner]') ? "
                                   "'true' : 'false'")) == QLatin1String("true");
                    },
                    15000);
            const bool scReopenedPanel =
                scCaptainBack && clickTestID(QStringLiteral("agent-plan-banner")) &&
                waitUntil(
                    [&] {
                        return pageEval(QStringLiteral(
                                   "(() => { const b = "
                                   "document.querySelector('[data-testid=agent-plan-banner]');"
                                   " return b && b.getAttribute('aria-expanded') === 'true'"
                                   "  && "
                                   "!!document.querySelector('[data-testid=agent-group-run-"
                                   "selftest-running]') ? 'true' : 'false'; })()")) ==
                               QLatin1String("true");
                    },
                    5000);
            // 按 Agent 追加（常驻表单退役后的交互）：头行「+」只在主组与在飞 sub 上
            //（落定的 run 没有 future），节头有纸飞机。点在飞 sub 的「+」→ 该组自己
            // 的内联编辑器（textarea，多行）→ 两行文本 = 两条待办，_zu/todos/write
            // 带 runId 定向写进该运行的计划：新条目落在该 sub 的树里、不进主计划，
            // 全部落盘后编辑器收起。纸飞机只验开合（不派发：本组后面的链路按既有
            // 名册走，多出一个在飞运行会改了空闲判定）
            // 等待式取证：视图刚重载时名册先到、主计划投影后到——主组头行（「+」）要等
            // plan 投影落地才画，瞬时断言会抢在它前面
            // 逐项取证（头行有哪些一并记下），失败诊断时不必再猜是哪一项没到位
            QString scAddButtonsJson;
            const bool scAddButtonsOk = waitUntil(
                [&] {
                    scAddButtonsJson = pageEval(QStringLiteral(
                        "(() => JSON.stringify({"
                        " main: !!document.querySelector('[data-testid=agent-add-main]'),"
                        " running: "
                        "!!document.querySelector('[data-testid=agent-add-run-selftest-running]'),"
                        " settled: "
                        "!!document.querySelector('[data-testid=agent-add-run-selftest-settled]'),"
                        " dispatch: "
                        "!!document.querySelector('[data-testid=agent-dispatch-toggle]'),"
                        " heads: "
                        "Array.from(document.querySelectorAll('[data-testid^=agent-head-]')).map(("
                        "el) => el.getAttribute('data-testid')),"
                        " empty: !!document.querySelector('[data-testid=agent-plan-empty]'),"
                        " groups: !!document.querySelector('[data-testid=agent-groups]'),"
                        " treeMain: !!document.querySelector('[data-testid=agent-tree-main]') "
                        "}))()"));
                    const QJsonObject o =
                        QJsonDocument::fromJson(scAddButtonsJson.toUtf8()).object();
                    return o.value(QLatin1String("main")).toBool() &&
                           o.value(QLatin1String("running")).toBool() &&
                           !o.value(QLatin1String("settled")).toBool() &&
                           o.value(QLatin1String("dispatch")).toBool();
                },
                5000);
            // 体帽内滚：点之前先把目标滚进可视区（体帽随视口预算变，自检不依赖窗口高）
            auto revealAndClick = [&](const QString &testID) -> bool {
                pageEval(QStringLiteral(
                             "(() => { const el = document.querySelector('[data-testid=%1]');"
                             " if (el) el.scrollIntoView({ block: 'nearest' }); return 'ok'; })()")
                             .arg(testID));
                pump(120);
                return clickTestID(testID);
            };
            const bool scDispatchOpened =
                scAddButtonsOk && clickTestID(QStringLiteral("agent-dispatch-toggle")) &&
                waitUntil(
                    [&] {
                        return pageEval(QStringLiteral(
                                   "!!document.querySelector('[data-testid=subagent-dispatch]') ? "
                                   "'true' : 'false'")) == QLatin1String("true");
                    },
                    5000);
            const bool scDispatchCancelled =
                scDispatchOpened && revealAndClick(QStringLiteral("subagent-dispatch-cancel")) &&
                waitUntil(
                    [&] {
                        return pageEval(QStringLiteral(
                                   "!document.querySelector('[data-testid=subagent-dispatch]') ? "
                                   "'true' : 'false'")) == QLatin1String("true");
                    },
                    5000);
            // React 受控 textarea 走原生 setter + input 事件（SC16 同款手法）。多行文本
            // 要按 JS 字面量转义（换行 → \n）才能进同一条求值串——真换行落在双引号里
            // 就是语法错
            auto jsStringLiteral = [](const QString &text) -> QString {
                QString out = QStringLiteral("\"");
                for (const QChar c : text) {
                    if (c == QLatin1Char('\n')) {
                        out += QLatin1String("\\n");
                        continue;
                    }
                    if (c == QLatin1Char('\\') || c == QLatin1Char('"')) out += QLatin1Char('\\');
                    out += c;
                }
                out += QLatin1Char('"');
                return out;
            };
            auto typeTextArea = [&](const QString &testID, const QString &text) -> bool {
                const QString literal = jsStringLiteral(text);
                return pageEval(
                           QStringLiteral(
                               "(() => { const el = document.querySelector('[data-testid=%1]');"
                               " if (!el) return 'missing';"
                               " const d = "
                               "Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement."
                               "prototype, 'value');"
                               " if (!d || !d.set) return 'no-setter';"
                               " d.set.call(el, %2);"
                               " el.dispatchEvent(new Event('input', { bubbles: true }));"
                               " return el.value === %2 ? 'ok' : 'mismatch:' + el.value; })()")
                               .arg(testID, literal)) == QLatin1String("ok");
            };
            const QString scRunAddInput = QStringLiteral("subplan-add-input-run-selftest-running");
            const bool scRunAddClicked =
                scDispatchCancelled &&
                revealAndClick(QStringLiteral("agent-add-run-selftest-running"));
            const bool scRunEditorShown =
                scRunAddClicked &&
                waitUntil(
                    [&] {
                        return pageEval(QStringLiteral("(() => { const el = "
                                                       "document.querySelector('[data-testid=%1]');"
                                                       " return el && el.tagName === 'TEXTAREA' ? "
                                                       "'true' : 'false'; })()")
                                            .arg(scRunAddInput)) == QLatin1String("true");
                    },
                    5000);
            const bool scRunTyped =
                scRunEditorShown &&
                typeTextArea(scRunAddInput, QString::fromUtf8("面板给子代理加的一步\n第二条"));
            const int beforeRunAdd = static_cast<int>(rec.papers().size());
            const bool scRunSubmitted =
                scRunTyped && revealAndClick(QStringLiteral("subplan-add-run-selftest-running"));
            // 两行 = 两次 _zu/todos/write，都成功，末次回显的计划里两条都在
            const bool scRunAddsApplied =
                scRunSubmitted &&
                waitUntil(
                    [&] {
                        int okCount = 0;
                        bool hasFirst = false;
                        bool hasSecond = false;
                        for (int i = beforeRunAdd; i < rec.papers().size(); i += 1) {
                            const QJsonObject o = rec.papers().at(i);
                            if (o.value("type").toString() != QLatin1String("response") ||
                                o.value("command").toString() != QLatin1String("_zu/todos/write") ||
                                !o.value("success").toBool())
                                continue;
                            okCount += 1;
                            const QJsonArray todos = o.value("data")
                                                         .toObject()
                                                         .value("plan")
                                                         .toObject()
                                                         .value("todos")
                                                         .toArray();
                            for (const auto &item : todos) {
                                const QString title = item.toObject().value("title").toString();
                                if (title == QString::fromUtf8("面板给子代理加的一步"))
                                    hasFirst = true;
                                if (title == QString::fromUtf8("第二条")) hasSecond = true;
                            }
                        }
                        return okCount >= 2 && hasFirst && hasSecond;
                    },
                    10000);
            // 回画：新条目在该 sub 的树里、不在主计划里；编辑器已收起
            const bool scRunAddShown =
                scRunAddsApplied &&
                waitUntil(
                    [&] {
                        return pageEval(
                                   QStringLiteral(
                                       "(() => { const sub = "
                                       "document.querySelector('[data-testid=subplan-tree-run-"
                                       "selftest-running]');"
                                       " const main = "
                                       "document.querySelector('[data-testid=agent-tree-main]');"
                                       " const needle = '面板给子代理加的一步';"
                                       " return sub && sub.textContent.includes(needle) && !(main "
                                       "&& main.textContent.includes(needle))"
                                       "  && !document.querySelector('[data-testid=%1]') ? 'true' "
                                       ": 'false'; })()")
                                       .arg(scRunAddInput)) == QLatin1String("true");
                    },
                    5000);
            const bool clickedAbort =
                scRunAddShown && clickTestID(QStringLiteral("subagent-abort-run-selftest-running"));
            const bool abortReceived = rec.waitPaper(
                [](const QJsonObject &o) {
                    return o.value("type").toString() == QLatin1String("response") &&
                           o.value("command").toString() == QLatin1String("_zu/subagents/abort") &&
                           o.value("success").toBool();
                },
                0, 8000);
            // 名册按交付条目回画：aborted 的运行从在飞区收进已完成收纳（计数
            // 1→2，在飞 chip 退场），再展开「查看更多」验它的状态文字已变
            const bool abortTucked = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const el = "
                               "document.querySelector('[data-testid=subagent-chip-run-selftest-"
                               "running]');"
                               " const count = "
                               "document.querySelector('[data-testid=agent-finished-count]');"
                               " return !el && count && count.textContent.trim() === '2' ? 'true' "
                               ": 'false'; })()")) == QLatin1String("true");
                },
                8000);
            const bool abortFinishedRevealed =
                abortTucked && revealAndClick(QStringLiteral("agent-finished-toggle"));
            const bool abortRepainted =
                abortFinishedRevealed &&
                waitUntil(
                    [&] {
                        return pageEval(QStringLiteral("(() => { const el = "
                                                       "document.querySelector('[data-testid="
                                                       "subagent-chip-run-selftest-running]');"
                                                       " if (!el) return 'false';"
                                                       " return el.getAttribute('aria-label') !== "
                                                       "'%1' ? 'true' : 'false'; })()")
                                            .arg(runningStatusLabel)) == QLatin1String("true");
                    },
                    8000);
            // 收起：再点摘要行开合（折叠节无独立关闭钮，docs/composer-dock.md §4）；
            // 体随开合卸载 → 组行缺席＋aria-expanded 归 false
            const bool clickedRosterClose = clickTestID(QStringLiteral("agent-plan-banner"));
            const bool rosterClosed = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const b = "
                               "document.querySelector('[data-testid=agent-plan-banner]');"
                               " return b && b.getAttribute('aria-expanded') === 'false'"
                               "  && "
                               "!document.querySelector('[data-testid=agent-group-run-selftest-"
                               "running]') ? 'true' : 'false'; })()")) == QLatin1String("true");
                },
                5000);
            const bool subagentsOk =
                subagentsSettled && rosterBannerShown && rosterClickedBanner && rosterPanelOpen &&
                completionShown && rosterFinishedClicked && finishedRevealed && chipsOk &&
                groupSeparatorsOk && rosterNoScrim && rosterClickedComposer &&
                rosterComposerFocusable && rosterGeometryOk && scSubPlacement && scSubDomOk &&
                scCaptainIntact && scAddButtonsOk && scDispatchOpened && scDispatchCancelled &&
                scRunAddClicked && scRunEditorShown && scRunTyped && scRunSubmitted &&
                scRunAddsApplied && scRunAddShown && clickedAbort && abortReceived && abortTucked &&
                abortRepainted && clickedRosterClose && rosterClosed;
            if (!subagentsOk)
                qDebug().noquote()
                    << "    [SC16e 诊断] settled =" << subagentsSettled
                    << "banner =" << rosterBannerShown << "openClick =" << rosterClickedBanner
                    << "panel =" << rosterPanelOpen << "finishedClick =" << rosterFinishedClicked
                    << "finishedRevealed =" << finishedRevealed << "completion =" << completionShown
                    << "chips =" << chipsOk << chipRunningLabel << chipSettledLabel
                    << "separators =" << groupSeparators << "noScrim =" << rosterNoScrim
                    << "composerClick =" << rosterClickedComposer
                    << "composerFocus =" << rosterComposerFocusable
                    << "geometry =" << rosterGeometry << "rowClick =" << scRowClicked
                    << "subOpened =" << scSubOpened << "placement =" << scSubPlacement
                    << "subDom =" << scSubDom << "subClosed =" << scSubClosed
                    << "captainIntact =" << scCaptainIntact << "captainBack =" << scCaptainBack
                    << "panelReopened =" << scReopenedPanel << "addButtons =" << scAddButtonsOk
                    << scAddButtonsJson << "dispatchOpen =" << scDispatchOpened
                    << "dispatchCancel =" << scDispatchCancelled
                    << "runAddClick =" << scRunAddClicked << "runEditor =" << scRunEditorShown
                    << "runTyped =" << scRunTyped << "runSubmitted =" << scRunSubmitted
                    << "runAddsApplied =" << scRunAddsApplied << "runAddShown =" << scRunAddShown
                    << "abortClick =" << clickedAbort << "abortRcvd =" << abortReceived
                    << "abortTucked =" << abortTucked << "repaint =" << abortRepainted
                    << "closeClick =" << clickedRosterClose << "closed =" << rosterClosed
                    << "body ="
                    << pageEval(QStringLiteral("document.body.innerText.slice(0, 400)"));
            check(subagentsOk,
                  "SCRIPTED：子代理名册入合并节（867c2a0），摘要行开合折叠节（无遮罩/composer "
                  "可聚焦/节在停靠栈内输入上方），已完成 sub "
                  "收纳在「查看更多」后（二次展开才见组行），chip aria-label 与 tooltip "
                  "一致，完成消息进子代理横幅泳道（issue_7）；↗ 镜像钮直达只读页签（id "
                  "即镜像地址/kind/落 captain 容器/频道按镜像地址登记且 sheet 只读，子页签无 "
                  "composer 且转录含运行任务），关子页签不 drain captain（频道与页签仍在、后端未收 "
                  "captain 的 close），重载后重开节：头行「+」只在该追加的 agent "
                  "上、纸飞机开合委派面板，在飞 sub 的「+」展开内联编辑器、多行文本每行一条经 "
                  "_zu/todos/write(runId) 落进该运行的计划，再真实点击中止→后端收到 abort "
                  "且名册回画（aborted 收进已完成收纳，展开后状态文字变）");
            // SC20. 待答的卡、后台命令行与派发卡（v2：pi-app 不设对话框）。
            // confirm 剧本的界面请求画在转录末尾——session-elicitation 落在
            // session-transcript 里、页面上没有 role=dialog——真实点「确认」→ 后端
            // 收到 confirmed:true。bg 剧本：后台命令行出现、运行中的那条带停止钮
            // （点它 → 页面发 _zu/tasks/stop），展开出预览终端（xterm 按需加载）。
            // dispatch 剧本：派发卡的动词从「正在派发」走到「已派发」。
            // 等一轮落定：agent_settled 的计数越过当时记下的那条线
            auto settledCount = [&] {
                int n = 0;
                for (const QJsonObject &o : rec.papers())
                    if (o.value("type").toString() == QLatin1String("agent_settled")) n += 1;
                return n;
            };
            sSend(QStringLiteral(
                "{\"id\":\"s20a\",\"type\":\"prompt\",\"message\":\"confirm:要继续吗\"}"));
            const bool elicitInTranscript = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const el = "
                               "document.querySelector('[data-testid=session-transcript] "
                               "[data-testid=session-elicitation]');"
                               " if (!el) return 'missing';"
                               " return (document.querySelector('[role=dialog]') ? 'dialog:' : "
                               "'card:') + el.getAttribute('data-method'); })()")) ==
                           QLatin1String("card:confirm");
                },
                15000);
            const bool clickedConfirm = revealAndClickTestID(QStringLiteral("elicit-yes"));
            // 页面的应答经频道发出、不进这边的录制；能看到的是后果：卡撤下、
            // 脚本后端按「已确认」把这一轮走完
            const int settledAfterConfirmAsk = settledCount();
            const bool confirmAnswered = waitUntil(
                [&] {
                    return pageEval(QStringLiteral("!document.querySelector('[data-testid=session-"
                                                   "elicitation]') ? 'gone' : 'shown'")) ==
                               QLatin1String("gone") &&
                           settledCount() > settledAfterConfirmAsk;
                },
                15000);
            sSend(QStringLiteral(
                "{\"id\":\"s20b\",\"type\":\"prompt\",\"message\":\"bg:起个开发服务器\"}"));
            const bool bgCardShown = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "!!document.querySelector('[data-testid=session-transcript] "
                               "[data-testid=bg-card]') ? 'true' : 'false'")) ==
                           QLatin1String("true");
                },
                15000);
            const bool clickedBgStop = revealAndClickTestID(QStringLiteral("bg-stop"));
            const bool bgStopSent = rec.waitPaper(
                [](const QJsonObject &o) {
                    return o.value("type").toString() == QLatin1String("response") &&
                           o.value("command").toString() == QLatin1String("_zu/tasks/stop") &&
                           o.value("success").toBool() &&
                           o.value("data")
                                   .toObject()
                                   .value("task")
                                   .toObject()
                                   .value("status")
                                   .toString() == QLatin1String("killed");
                },
                0, 8000);
            const bool clickedBgToggle =
                clickUntil(QStringLiteral("bg-toggle"), expandedIs(QStringLiteral("bg-toggle")));
            // xterm 按需加载：首次展开才动态 import；任务已停时还要先把输出头读完
            // 才建终端（OutputTerminal），给足余量
            const bool bgTerminalShown = waitUntil(
                [&] {
                    return pageEval(QStringLiteral(
                               "(() => { const t = "
                               "document.querySelector('[data-testid=bg-terminal]');"
                               " return !!(t && t.querySelector('.xterm')); })()")) ==
                           QLatin1String("true");
                },
                20000);
            const bool bgTurnSettled =
                waitUntil([&] { return settledCount() > settledAfterConfirmAsk + 1; }, 30000);
            const int settledBeforeDispatch = settledCount();
            sSend(QStringLiteral(
                "{\"id\":\"s20c\",\"type\":\"prompt\",\"message\":\"dispatch:派发子代理\"}"));
            const bool dispatchVerbDone = waitUntil(
                [&] {
                    const QString verb = pageEval(QStringLiteral(
                        "(() => { const v = document.querySelector('[data-testid=dispatch-verb]'); "
                        "return v ? v.textContent : ''; })()"));
                    return verb.contains(QStringLiteral("已派发"));
                },
                20000);
            const bool dispatchSettled =
                waitUntil([&] { return settledCount() > settledBeforeDispatch; }, 30000);
            const bool promptCardsOk = elicitInTranscript && clickedConfirm && confirmAnswered &&
                                       bgCardShown && clickedBgStop && bgStopSent &&
                                       clickedBgToggle && bgTerminalShown && bgTurnSettled &&
                                       dispatchVerbDone && dispatchSettled;
            if (!promptCardsOk) {
                // 落点取证：停止钮是否在、页面是否发出了 _zu/tasks/stop、后端应答形态
                qDebug().noquote()
                    << "    [SC20 取证] stopBtn ="
                    << pageEval(QStringLiteral(
                           "(() => { const b = document.querySelector('[data-testid=bg-stop]');"
                           " return b ? ('present:' + (b.disabled ? 'disabled' : 'enabled')) : "
                           "'absent';"
                           " })()"))
                    << "stopFrames =" << rec.papers().size();
                for (const QJsonObject &o : rec.papers()) {
                    if (o.value("command").toString() == QLatin1String("_zu/tasks/stop"))
                        qDebug().noquote() << "    [SC20 取证] stop 帧应答 ="
                                           << QJsonDocument(o).toJson(QJsonDocument::Compact);
                }
            }
            if (!promptCardsOk)
                qDebug().noquote()
                    << "    [SC20 诊断] elicitInTranscript =" << elicitInTranscript
                    << "clickedConfirm =" << clickedConfirm
                    << "confirmAnswered =" << confirmAnswered << "bgCard =" << bgCardShown
                    << "clickedStop =" << clickedBgStop << "stopSent =" << bgStopSent
                    << "clickedToggle =" << clickedBgToggle << "terminal =" << bgTerminalShown
                    << "bgSettled =" << bgTurnSettled << "dispatchVerb =" << dispatchVerbDone
                    << "dispatchSettled =" << dispatchSettled << "body ="
                    << pageEval(QStringLiteral("document.body.innerText.slice(0, 300)"));
            if (!promptCardsOk && !bgTerminalShown)
                // 预览终端没出来时再看一眼卡片面：开合态、终端宿主/加载态/失败态
                // 在不在——区分「点没开」与「开了但 xterm 没挂」
                qDebug().noquote() << "    [SC20 终端取证] card ="
                                   << pageEval(QStringLiteral(
                                          "(() => { const q = (t) => "
                                          "document.querySelector('[data-testid=' + t + ']');"
                                          " const tg = q('bg-toggle'); const body = q('bg-body'); "
                                          "const host = q('bg-terminal');"
                                          " const failed = q('bg-terminal-failed');"
                                          " return JSON.stringify({ expanded: tg ? "
                                          "tg.getAttribute('aria-expanded') : null,"
                                          " body: !!body, host: !!host, hostChildren: host ? "
                                          "host.firstElementChild"
                                          " ? host.firstElementChild.childElementCount : -1 : -1,"
                                          " loading: !!q('bg-terminal-loading'),"
                                          " failed: failed ? failed.textContent : null }); })()"));
            check(
                promptCardsOk,
                "SCRIPTED：扩展的确认请求画在转录末尾（页面没有对话框），点确认后端收到 confirmed；"
                "后台命令行可停（页面发 _zu/tasks/stop）、展开出预览终端（xterm 按需加载）；"
                "派发卡的动词走到「已派发」");

            // SC17. /quit 斜杠命令（与 Pi TUI 同款精确匹配）：composer 打字
            // /quit + 真实点击发送 → 页面经外壳通道（ShellBridge 信号，不带 id）
            // 请外壳关本 sheet → closeTab 产品路径（终止 drain，空闲即 settled）
            // → 优雅 close 释放 runtime（会话文件保留）。sheet 从常驻 body 层
            // 退休。放在 SC10 之前：
            // 此后视图卸载，pageEval 有空守卫，SC10 只读累计计数不受影响
            const bool quitComposerReady = waitUntil(
                [&] {
                    return pageEval(QStringLiteral("!!document.querySelector('[data-testid=session-"
                                                   "input]') ? 'true' : 'false'")) ==
                           QLatin1String("true");
                },
                10000);
            if (sView)
                if (sView) sView->forceActiveFocus();
            const QString quitTyped = pageEval(
                QLatin1String(kComposerHelpersJs) +
                QStringLiteral(
                    "(() => { const el = document.querySelector('[data-testid=session-input]');"
                    " return window.__steerType(el, '/quit', false); })()"));
            const bool quitClickedSend = clickTestID(QStringLiteral("session-send"));
            const bool quitSheetGone = waitUntil(
                [&] { return !call(selfTest, "openSheetIdsJson").toString().contains(sId); },
                10000);
            // sheet 已关，视图随之销毁：sView 置空，不让悬垂指针留到 SC17 之后
            //（pageEval 会自己重找且有空守卫；将来谁直接用 sView 会明白地失败）
            sView = nullptr;
            // close 应答 ok 的两处凭据：频道发 closed()（ack 的回执）并从进程句柄
            // 注销；夹具 stderr 记了「[mux] close <地址>」
            const bool quitClosedOk =
                waitUntil([&] { return rec.closed(); }, 10000) &&
                process->findChannel(sSid) == nullptr &&
                process->stderrTail().contains(QStringLiteral("[mux] close %1，").arg(sSid));
            const bool quitOk = quitComposerReady && quitTyped == QLatin1String("ok") &&
                                quitClickedSend && quitSheetGone && quitClosedOk;
            if (!quitOk)
                qDebug().noquote()
                    << "    [SC17 诊断] composer =" << quitComposerReady << "typed =" << quitTyped
                    << "clicked =" << quitClickedSend << "rect =" << lastRect
                    << "sheetGone =" << quitSheetGone << "closedOk =" << quitClosedOk
                    << "openSheets =" << call(selfTest, "openSheetIdsJson").toString();
            check(quitOk, "SCRIPTED：/quit 经外壳通道关本 sheet，后端收到 close 应答 ok");

            // SC10. 全程页面 JS 控制台无错误：计数跨 attach 累计（P 组的实例、
            // SC5 切回重建的实例都在内），断言的是累计量
            const int sJsErrors = selfTest->property("jsErrorCount").toInt();
            if (sJsErrors > 0)
                qDebug().noquote()
                    << "    [SC10 诊断] 控制台错误（累计）" << sJsErrors << "条，最近一条："
                    << selfTest->property("jsLastError").toString();
            check(sJsErrors == 0, "SCRIPTED：全程页面 JS 控制台无错误（跨 attach 累计）");
        }
        // 复原桩路径（R 组会另行覆盖；无 R 组时保持一致起点）
        qputenv("STEER_PI_HARNESS", QByteArrayLiteral(STEER_SOURCE_DIR) +
                                        QByteArrayLiteral("/script/stub-pi-harness.mjs"));
        qunsetenv("STEER_SCRIPT_DELAY_MS");
    } else {
        qDebug().noquote() << "SKIP  SC 组（脚本化后端端到端）："
                              "未设 STEER_SELFTEST_SCRIPTED_HARNESS，已跳过";
    }

    // ---- R. 真实后端端到端（可选）：STEER_SELFTEST_REAL_HARNESS=1 才跑 ----
    // 隔离：STEER_STATE_ROOT / STEER_PI_AGENT_DIR 指向临时目录，不碰真实 ~/.pi；
    // STEER_PI_IDLE_MS / STEER_PI_EXIT_MS 由子进程继承，调短休眠与退出计时
    if (runReal) {
        const QString realPath =
            QStringLiteral(STEER_SOURCE_DIR) + QStringLiteral("/pi-harness/dist/zu");
        if (!QFileInfo::exists(realPath)) {
            check(false, "REAL 组：找不到 pi-harness/dist/zu（先构建 sidecar）");
        } else {
            // 同 SC 的冷启前置：前序组留活进程时 R 会静默跑在 stub 上
            // （真实后端断言整片失败）。先停再设环境
            stopBackendAndWait(process, "REAL 冷启：旧后端已退出");
            const QString tmpRoot =
                QDir::tempPath() +
                QStringLiteral("/steer-selftest-real-%1").arg(QCoreApplication::applicationPid());
            QDir().mkpath(tmpRoot);
            // 真实后端不叠登录 shell 环境：用户的 shell 配置里有真凭据，隔离的
            // agent 目录下不该出现它们，被测进程也不能拿着真凭据去调模型。
            // P 组夹具留在应用环境里的预置值一并摘掉，登录 shell 还原
            qputenv("STEER_PI_NO_LOGIN_ENV", QByteArrayLiteral("1"));
            qunsetenv("ZDOTDIR");
            qunsetenv("STEER_FIXTURE_BOTH");
            // agent 目录的隔离：harness 自配 PI_CODING_AGENT_DIR（缺省取
            // STEER_PI_AGENT_DIR），但启动终端里显式导出的 PI_CODING_AGENT_DIR 是
            // SDK 自己的变量、优先——不摘掉它，隔离目录就是摆设，真实模型目录照进
            qunsetenv("PI_CODING_AGENT_DIR");
            for (const char *name : {"http_proxy", "https_proxy", "all_proxy", "no_proxy",
                                     "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"})
                qunsetenv(name);
            if (shellBefore.isEmpty())
                qunsetenv("SHELL");
            else
                qputenv("SHELL", shellBefore);
            // 自检不调真实模型：把各家模型的凭据从应用环境里摘掉。后端继承应用
            // 环境，启动自检的终端里要是导出过这些，R3 的 prompt 就会真的打出去。
            // 名单难免有漏，下面还有「没有可用模型」的断言兜底
            for (const char *name : {"ANTHROPIC_API_KEY",
                                     "OPENAI_API_KEY",
                                     "GEMINI_API_KEY",
                                     "GOOGLE_API_KEY",
                                     "GROQ_API_KEY",
                                     "OPENROUTER_API_KEY",
                                     "XAI_API_KEY",
                                     "ZAI_API_KEY",
                                     "MISTRAL_API_KEY",
                                     "DEEPSEEK_API_KEY",
                                     "CEREBRAS_API_KEY",
                                     "DASHSCOPE_API_KEY",
                                     "QWEN_TOKEN_PLAN_API_KEY",
                                     "QWEN_TOKEN_PLAN_CN_API_KEY",
                                     "QWEN_TOKEN_PLAN_TEAM_API_KEY",
                                     "QWEN_TOKEN_PLAN_TEAM_CN_API_KEY",
                                     "QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY",
                                     "QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY",
                                     "AWS_ACCESS_KEY_ID",
                                     "AWS_SECRET_ACCESS_KEY",
                                     "AWS_SESSION_TOKEN"})
                qunsetenv(name);
            qputenv("STEER_PI_HARNESS", realPath.toUtf8());
            qputenv("STEER_STATE_ROOT", tmpRoot.toUtf8());
            qputenv("STEER_PI_AGENT_DIR", (tmpRoot + QStringLiteral("/pi-agent")).toUtf8());
            qputenv("STEER_PI_IDLE_MS", QByteArrayLiteral("300"));
            qputenv("STEER_PI_EXIT_MS", QByteArrayLiteral("600"));

            call(selfTest, "setupSession");
            const QString sidR = layout(selfTest)["sheets"].toArray().at(0).toString();
            const QString piSidR = sidR.startsWith(QLatin1String("session:"))
                                       ? sidR.mid(QStringLiteral("session:").size())
                                       : QString();
            const QPointer<SidecarChannel> channelR = waitChannel(process, piSidR);
            // 录制器先于等 opened 挂上：页面加载期间就会发出快照请求（get_state /
            // get_entries…），晚挂会漏录先到家的一批应答（竞态，曾偶发红）
            ChannelRecorder rRec(channelR, selfTest);
            const bool readyR = channelR && waitChannelEstablished(channelR);
            check(readyR, "REAL 组夹具：会话 sheet 与频道就绪");
            // 页面自己发的 get_state 的成功应答（data 是会话快照；没有为空对象）
            auto stateReply = [&] {
                for (const QJsonObject &o : rRec.papers()) {
                    if (o.value("type").toString() == QLatin1String("response") &&
                        o.value("command").toString() == QLatin1String("get_state") &&
                        o.value("success").toBool())
                        return o.value("data").toObject();
                }
                return QJsonObject();
            };

            // R1. 页面自己发的 get_state：应答到达频道，data.sessionId 与频道地址
            // 一致（地址即会话 id），data.cwd 非空（harness 自配 run 的工作目录）
            const bool r1 = waitUntil([&] { return !stateReply().isEmpty(); }, 20000) &&
                            stateReply().value("sessionId").toString() == piSidR;
            const QString realCwd = stateReply().value("cwd").toString();
            if (!r1) {
                for (const QJsonObject &o : rRec.papers())
                    qDebug().noquote() << "    [R1 诊断]"
                                       << QJsonDocument(o).toJson(QJsonDocument::Compact).left(160);
            }
            check(
                r1 && !realCwd.isEmpty(),
                "REAL：页面 get_state 应答到达频道，data.sessionId 与频道地址一致、data.cwd 非空");

            // 没有凭据时 Pi 选不出模型，get_state 里 model.id 是 unknown（实测）。
            // 它不是 unknown，就说明有凭据漏进了隔离环境——R3 的 prompt 不能发
            const QString realModelId =
                stateReply().value("model").toObject().value("id").toString();
            const bool noModel = r1 && realModelId == QLatin1String("unknown");
            check(noModel,
                  QStringLiteral(
                      "REAL：隔离环境里没有可用模型，自检不会调到真实模型（model.id = %1）")
                      .arg(realModelId));

            // R2. 后端空闲退出（exited(0)、running 变 false）后，经频道重新 establish
            // 并发 get_state：进程重新拉起、会话重新 open（opened 再发），仍拿到成功应答
            const bool exited =
                waitUntil([&] { return rRec.exitCode() == 0 && !process->running(); }, 15000);
            const int markerR2 = static_cast<int>(rRec.papers().size());
            const int openedBefore = rRec.opened();
            if (channelR) {
                channelR->establish();
                channelR->send(probe("51", "get_state"));
            }
            const bool r2 = waitUntil(
                [&] {
                    return process->running() && rRec.opened() > openedBefore &&
                           rRec.hasPaper(
                               [&](const QJsonObject &o) {
                                   return o.value("id").toString() ==
                                              QLatin1String("selftest-51") &&
                                          o.value("type").toString() == QLatin1String("response") &&
                                          o.value("command").toString() ==
                                              QLatin1String("get_state") &&
                                          o.value("success").toBool();
                               },
                               markerR2);
                },
                20000);
            check(exited && r2,
                  "REAL：后端空闲退出后经频道重新 establish 并发 get_state，进程重拉、会话重 "
                  "open（opened 再发）、应答成功");

            // R3. 发 prompt：没有可用模型，后端回一条失败应答，页面一侧不会一直
            // 挂着。只有确认过「没有可用模型」才发——有模型的话这一条就真的打到
            // 模型上去了
            const int markerR3 = static_cast<int>(rRec.papers().size());
            if (noModel && channelR) {
                channelR->send(QStringLiteral(
                    "{\"id\":\"selftest-52\",\"type\":\"prompt\",\"message\":\"hi\"}"));
            }
            const bool r3 =
                noModel &&
                rRec.waitPaper(
                    [](const QJsonObject &o) {
                        return o.value("id").toString() == QLatin1String("selftest-52") &&
                               o.value("type").toString() == QLatin1String("response") &&
                               o.value("command").toString() == QLatin1String("prompt") &&
                               !o.value("success").toBool();
                    },
                    markerR3, 20000);
            check(r3, "REAL：prompt 拿到失败应答（没有可用模型），页面不挂起");

            if (quitOpen) {
                // T 组：会话页留着，走退出路径
                quitWithSheetOpen(selfTest, process);
            } else {
                call(selfTest, "closeOnlySheet");
                stopBackendAndWait(process, "REAL 收尾：后端已退出");
            }
            // 隔离目录用完即删（后端此时已经停了，会话文件没人占着）
            QDir(tmpRoot).removeRecursively();
            qputenv("STEER_STATE_ROOT", stateRootBefore);
        }
    } else {
        qDebug().noquote() << "SKIP  REAL 组（真实后端端到端）："
                              "未设 STEER_SELFTEST_REAL_HARNESS，已跳过";
    }

    qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
    return s_failures == 0 ? 0 : 1;
}

}  // namespace SteerSelfTest
