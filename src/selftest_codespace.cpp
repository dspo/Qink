// 自检 CODESPACE 组合：代码空间 sheet 集成（注册语义 / body / WebChannel /
// C++ 桥真读盘 + 越界拒绝 + git 夹具）。从 selftest.cpp 纯移动。
#include "CodespaceBridge.h"
#include "selftest_util.h"

namespace SteerSelfTest {

// ---- CODESPACE. 代码空间 sheet 集成（STEER_SELFTEST_CODESPACE=1）：
// 注册语义（web-app/auto/immediate）、body 就位、WebChannel 登记 codespace、
// 真实临时目录驱动 C++ 桥（readDir/readText 真读盘 + 越界拒绝）。直接驱动桥
//（不依赖 WebEngine 页面时序），确定性；offscreen 跑。
int runCodespace(QQuickWindow *window, QQuickItem *selfTest) {
    QTemporaryDir tmp;
    check(tmp.isValid(), "CODESPACE 夹具：临时目录铸好");
    const QString csRoot = tmp.path();
    QDir(csRoot).mkpath("sub");
    QFile hf(csRoot + "/hello.txt");
    if (hf.open(QIODevice::WriteOnly)) {
        hf.write("hello codespace\n");
        hf.close();
    }

    const QString csId = call(selfTest, "setupCodespace", csRoot, {}, 1).toString();
    check(!csId.isEmpty() &&
              call(selfTest, "sheetKind", csId, {}, 1).toString() == QLatin1String("codespace"),
          "注册：kind codespace 登记");
    // 测试代码容忍：fromJson 解析失败退化为空对象，下游 check 响亮失败（ERR-2）
    const QJsonObject csSpec =
        QJsonDocument::fromJson(
            call(selfTest, "sheetSpecJson", QStringLiteral("codespace"), {}, 1).toString().toUtf8())
            .object();
    check(csSpec["hosting"].toString() == QLatin1String("web-app") &&
              csSpec["restore"].toString() == QLatin1String("auto") &&
              csSpec["termination"].toString() == QLatin1String("immediate"),
          "注册：web-app 承载 / restore auto / immediate");

    QQuickItem *csBody = nullptr;
    const bool csBodyReady = waitUntil([&] {
        csBody = findSheetBody(window, QStringLiteral("webAppSheet"), csId);
        return csBody != nullptr;
    });
    check(csBodyReady && csBody, "body 就位（webAppSheet）");

    QStringList csChannelIds;
    if (csBody) {
        const QJsonArray arr =
            QJsonDocument::fromJson(call(csBody, "registeredChannelIds").toString().toUtf8())
                .array();
        for (const QJsonValue &v : arr) csChannelIds << v.toString();
    }
    check(csChannelIds.contains(QLatin1String("codespace")), "WebChannel 登记 codespace");

    CodespaceBridge *csBridge = nullptr;
    if (csBody) {
        for (QObject *o : csBody->findChildren<QObject *>()) {
            if (qstrcmp(o->metaObject()->className(), "CodespaceBridge") == 0)
                csBridge = qobject_cast<CodespaceBridge *>(o);
        }
    }
    check(csBridge != nullptr, "桥就位（CodespaceBridge）");

    // 死旗标（四轮评审：首超时后最坏 53×10s 空转总量没降）：桥一旦应答超时
    // 即判死，后续 RPC 立即失败自曝不再等——最坏总量收敛到单次 10s
    static bool s_csRpcDead = false;
    s_csRpcDead = false;
    auto csRpc = [&](int id, const QString &method, const QString &params) -> QVariantMap {
        QVariantMap got;
        if (s_csRpcDead) {
            check(false, QStringLiteral("csRpc: 桥已死（前序应答超时），跳过 %1").arg(method));
            return got;
        }
        bool done = false;
        QMetaObject::Connection conn = QObject::connect(
            csBridge, &CodespaceBridge::response, [&](int rid, const QString &json) {
                if (rid == id) {
                    got = QJsonDocument::fromJson(json.toUtf8()).object().toVariantMap();
                    done = true;
                }
            });
        csBridge->request(id, method, params);
        // 10s 宽限：组合串行负载下 offscreen WebEngine 的 git RPC 可能超 3s
        //（单跑恒绿佐证）。超时即硬失败并归因到 csRpc 应答本身——此前丢弃
        // waitUntil 结果，空回执被下游误判为被测方法语义错（评审阻断项 6）
        const bool answered = waitUntil([&] { return done; }, 10000);
        check(answered, QStringLiteral("csRpc: %1 应答超时").arg(method));
        if (!answered) s_csRpcDead = true;
        QObject::disconnect(conn);
        return got;
    };

    if (csBridge) {
        const QVariantMap dir = csRpc(1, "readDir", QString("{\"path\":\"%1\"}").arg(csRoot));
        bool hasFile = false, hasDir = false;
        for (const QVariant &e : dir["entries"].toList()) {
            const QVariantMap m = e.toMap();
            if (m["name"].toString() == "hello.txt" && m["kind"].toString() == "file")
                hasFile = true;
            if (m["name"].toString() == "sub" && m["kind"].toString() == "dir") hasDir = true;
        }
        check(dir["ok"].toBool() && hasFile && hasDir, "readDir 真读盘：文件与子目录就位");

        const QVariantMap txt =
            csRpc(2, "readText", QString("{\"path\":\"%1/hello.txt\"}").arg(csRoot));
        check(txt["ok"].toBool() && txt["text"].toString() == QLatin1String("hello codespace\n"),
              "readText 真读盘：内容逐字一致");

        const QVariantMap esc = csRpc(3, "readDir", "{\"path\":\"/etc\"}");
        check(!esc["ok"].toBool(), "沙箱：root 越界路径拒绝");

        // 写侧：以 readText 回传的 mtime 为基线原子写，真读盘验证
        const qint64 baseMtime = txt["mtime"].toLongLong();
        const QString helloPath = csRoot + "/hello.txt";
        const QVariantMap wr =
            csRpc(4, "writeText",
                  QString("{\"path\":\"%1\",\"text\":\"edited\\n\",\"baseMtime\":%2}")
                      .arg(helloPath)
                      .arg(baseMtime));
        QFile rf(helloPath);
        const QString diskAfter =
            rf.open(QIODevice::ReadOnly) ? QString::fromUtf8(rf.readAll()) : QString();
        check(wr["ok"].toBool() && diskAfter == QLatin1String("edited\n"),
              "writeText 原子写：磁盘内容更新");

        // 冲突门：陈旧 baseMtime（0）与磁盘不符 → 拒绝，不损原文件
        const QVariantMap cf =
            csRpc(5, "writeText",
                  QString("{\"path\":\"%1\",\"text\":\"x\",\"baseMtime\":0}").arg(helloPath));
        QFile rf2(helloPath);
        const QString diskConflict =
            rf2.open(QIODevice::ReadOnly) ? QString::fromUtf8(rf2.readAll()) : QString();
        check(!cf["ok"].toBool() && cf["error"].toString() == QLatin1String("conflict") &&
                  diskConflict == QLatin1String("edited\n"),
              "writeText 冲突门：陈旧基线拒绝且原文件不损");

        // force 覆盖：跳过冲突门
        const QVariantMap fw =
            csRpc(6, "writeText",
                  QString("{\"path\":\"%1\",\"text\":\"forced\\n\",\"baseMtime\":0,\"force\":true}")
                      .arg(helloPath));
        QFile rf3(helloPath);
        const QString diskForced =
            rf3.open(QIODevice::ReadOnly) ? QString::fromUtf8(rf3.readAll()) : QString();
        check(fw["ok"].toBool() && diskForced == QLatin1String("forced\n"),
              "writeText force：跳过冲突门覆盖写");

        // 非 UTF-8（GBK 字节）→ 严格校验归 binary 不可编辑，杜绝静默转码（问题 1）
        QFile gf(csRoot + "/gbk.txt");
        if (gf.open(QIODevice::WriteOnly)) {
            gf.write(QByteArray("\xD6\xD0\xCE\xC4"));
            gf.close();
        }
        const QVariantMap gbk =
            csRpc(7, "readText", QString("{\"path\":\"%1/gbk.txt\"}").arg(csRoot));
        check(gbk["ok"].toBool() && gbk["binary"].toBool(),
              "readText 非 UTF-8：归 binary 不可编辑（防静默转码）");

        // BOM 文件：读剥 BOM 显示，写保留 BOM（问题 1）
        QFile bf(csRoot + "/bom.txt");
        if (bf.open(QIODevice::WriteOnly)) {
            bf.write(
                QByteArray("\xEF\xBB\xBF"
                           "bom content\n"));
            bf.close();
        }
        const QVariantMap bom =
            csRpc(8, "readText", QString("{\"path\":\"%1/bom.txt\"}").arg(csRoot));
        check(bom["ok"].toBool() && bom["text"].toString() == QLatin1String("bom content\n"),
              "readText BOM：剥除供显示");
        const QVariantMap bomWr =
            csRpc(9, "writeText",
                  QString("{\"path\":\"%1/bom.txt\",\"text\":\"changed\\n\",\"baseMtime\":%2}")
                      .arg(csRoot)
                      .arg(bom["mtime"].toLongLong()));
        QFile brf(csRoot + "/bom.txt");
        const QByteArray bomDisk = brf.open(QIODevice::ReadOnly) ? brf.readAll() : QByteArray();
        check(bomWr["ok"].toBool() && bomDisk == QByteArray("\xEF\xBB\xBF"
                                                            "changed\n"),
              "writeText BOM：保存保留 BOM 不丢");

        // Git 视图：真临时仓库（init/commit/改/未跟踪），status/diff/log 真跑 git
        auto git = [&](const QStringList &args) {
            QProcess p;
            p.setWorkingDirectory(csRoot);
            p.start(QStringLiteral("git"), args);
            p.waitForFinished(8000);
            return p.exitCode();
        };
        git({"init", "-q"});
        git({"config", "user.email", "t@t"});
        git({"config", "user.name", "t"});
        git({"add", "hello.txt"});
        git({"commit", "-q", "-m", "init"});
        QFile mf(csRoot + "/hello.txt");
        if (mf.open(QIODevice::WriteOnly)) {
            mf.write("modified\n");
            mf.close();
        }
        QFile uf(csRoot + "/untracked.txt");
        if (uf.open(QIODevice::WriteOnly)) {
            uf.write("new\n");
            uf.close();
        }

        const QVariantMap st = csRpc(10, "gitStatus", "{}");
        check(st["ok"].toBool() && st["isRepo"].toBool() && !st["branch"].toString().isEmpty(),
              "gitStatus：仓库识别 + 分支名");
        bool hasModified = false, hasUntracked = false;
        for (const QVariant &e : st["files"].toList()) {
            const QVariantMap m = e.toMap();
            const QString p = m["path"].toString();
            if (p.endsWith("/hello.txt") && m["status"].toString() == "modified")
                hasModified = true;
            if (p.endsWith("/untracked.txt") && m["status"].toString() == "untracked")
                hasUntracked = true;
        }
        check(hasModified && hasUntracked, "gitStatus：修改 + 未跟踪徽标");

        const QVariantMap df =
            csRpc(11, "gitDiff", QString("{\"path\":\"%1/hello.txt\"}").arg(csRoot));
        check(df["ok"].toBool() && df["diff"].toString().contains("modified"),
              "gitDiff：工作树 diff 真跑");

        const QVariantMap lg =
            csRpc(12, "gitLog", QString("{\"path\":\"%1/hello.txt\"}").arg(csRoot));
        check(lg["ok"].toBool() && lg["commits"].toList().size() >= 1, "gitLog：文件历史真跑");

        const QVariantMap bl =
            csRpc(13, "gitBlame", QString("{\"path\":\"%1/hello.txt\"}").arg(csRoot));
        check(bl["ok"].toBool() && bl["lines"].toList().size() >= 1, "gitBlame：逐行提交信息真跑");

        const QString initHash = lg["commits"].toList().first().toMap()["hash"].toString();
        const QVariantMap sh =
            csRpc(14, "gitShow",
                  QString("{\"path\":\"%1/hello.txt\",\"hash\":\"%2\"}").arg(csRoot, initHash));
        check(sh["ok"].toBool() && sh["diff"].toString().contains("forced"),
              "gitShow：提交对文件的 diff 真跑");

        const QVariantMap badHash = csRpc(
            15, "gitShow", QString("{\"path\":\"%1/hello.txt\",\"hash\":\"--help\"}").arg(csRoot));
        check(!badHash["ok"].toBool(), "gitShow：非法 hash 拒绝（防选项注入）");

        // log 图：建分支造 fork，--all 拓扑序返回多提交，parents/refs 字段就位
        git({"checkout", "-q", "-b", "feature"});
        QFile ff(csRoot + "/feature.txt");
        if (ff.open(QIODevice::WriteOnly)) {
            ff.write("feature\n");
            ff.close();
        }
        git({"add", "feature.txt"});
        git({"commit", "-q", "-m", "feature commit"});
        const QVariantMap graph = csRpc(16, "gitLog", "{\"limit\":50}");
        const QVariantList gc = graph["commits"].toList();
        check(graph["ok"].toBool() && gc.size() >= 2, "gitLog 图：--all 返回多分支提交");
        bool hasParentLink = false, hasRefs = false;
        for (const QVariant &c : gc) {
            const QVariantMap m = c.toMap();
            if (m["parents"].toList().size() >= 1) hasParentLink = true;
            if (!m["refs"].toString().isEmpty()) hasRefs = true;
        }
        check(hasParentLink && hasRefs, "gitLog 图：parents 边 + refs 标签就位");

        // 提交工作流：暂存→提交→空 message 拒绝→取消暂存→越界拒绝（真仓库）
        const QVariantMap stg =
            csRpc(17, "gitStage", QString("{\"paths\":[\"%1/hello.txt\"]}").arg(csRoot));
        check(stg["ok"].toBool(), "gitStage：暂存文件");
        const QVariantMap stAfter = csRpc(18, "gitStatus", "{}");
        bool helloStaged = false;
        for (const QVariant &e : stAfter["files"].toList()) {
            const QVariantMap m = e.toMap();
            if (m["path"].toString().endsWith("/hello.txt") && m["staged"].toBool())
                helloStaged = true;
        }
        check(helloStaged, "gitStage：status 标记 staged");
        const QVariantMap cmt = csRpc(19, "gitCommit", "{\"message\":\"selftest commit\"}");
        check(cmt["ok"].toBool() && !cmt["hash"].toString().isEmpty(),
              "gitCommit：提交已暂存返回新 hash");
        const QVariantMap emptyMsg = csRpc(20, "gitCommit", "{\"message\":\"   \"}");
        check(!emptyMsg["ok"].toBool(), "gitCommit：空 message 拒绝");
        csRpc(21, "gitStage", QString("{\"paths\":[\"%1/untracked.txt\"]}").arg(csRoot));
        const QVariantMap unstg =
            csRpc(22, "gitUnstage", QString("{\"paths\":[\"%1/untracked.txt\"]}").arg(csRoot));
        check(unstg["ok"].toBool(), "gitUnstage：取消暂存");
        const QVariantMap escStage = csRpc(23, "gitStage", "{\"paths\":[\"/etc/passwd\"]}");
        check(!escStage["ok"].toBool(), "gitStage：越界路径拒绝");

        // hunk 级部分暂存：两 hunk 文件暂存其一（真仓库，git apply --cached）
        // 30 行远隔两处改动（>6 行间隔）强制 git 拆成两个 hunk
        QFile hf2(csRoot + "/hunks.txt");
        if (hf2.open(QIODevice::WriteOnly)) {
            QByteArray base;
            for (int i = 1; i <= 30; ++i) base += "l" + QByteArray::number(i) + "\n";
            hf2.write(base);
            hf2.close();
        }
        git({"add", "hunks.txt"});
        git({"commit", "-q", "-m", "hunks base"});
        if (hf2.open(QIODevice::WriteOnly)) {
            QByteArray mod;
            for (int i = 1; i <= 30; ++i) {
                if (i == 2)
                    mod += "ALPHA\n";
                else if (i == 25)
                    mod += "OMEGA\n";
                else
                    mod += "l" + QByteArray::number(i) + "\n";
            }
            hf2.write(mod);
            hf2.close();
        }
        const QVariantMap hd =
            csRpc(24, "gitDiff", QString("{\"path\":\"%1/hunks.txt\"}").arg(csRoot));
        const QString diffText = hd["diff"].toString();
        const qsizetype firstHunk = diffText.indexOf(QStringLiteral("@@"));
        const qsizetype secondHunk = diffText.indexOf(QStringLiteral("\n@@"), firstHunk + 2);
        check(secondHunk > firstHunk, "gitStageHunk 夹具：diff 确有两个 hunk");
        const QString hunk1 = diffText.mid(firstHunk, secondHunk - firstHunk);
        QJsonObject shParams;
        shParams[QStringLiteral("path")] = csRoot + "/hunks.txt";
        shParams[QStringLiteral("hunk")] = hunk1;
        const QVariantMap hunkStage =
            csRpc(25, "gitStageHunk",
                  QString::fromUtf8(QJsonDocument(shParams).toJson(QJsonDocument::Compact)));
        check(hunkStage["ok"].toBool(), "gitStageHunk：暂存单个 hunk");
        const QVariantMap cached = csRpc(
            26, "gitDiff", QString("{\"path\":\"%1/hunks.txt\",\"staged\":true}").arg(csRoot));
        const QVariantMap work =
            csRpc(27, "gitDiff", QString("{\"path\":\"%1/hunks.txt\"}").arg(csRoot));
        check(cached["diff"].toString().contains("ALPHA") &&
                  !cached["diff"].toString().contains("OMEGA"),
              "gitStageHunk：暂存区仅含第一 hunk");
        check(work["diff"].toString().contains("OMEGA"), "gitStageHunk：工作树仍含第二 hunk");

        // uiState：页面 UI 态读写往返（会内保留基座，桥常驻于视图 Loader 外）
        csBridge->setUiState(QStringLiteral("{\"selected\":\"/x.ts\",\"sideTab\":\"files\"}"));
        check(
            csBridge->uiState() == QStringLiteral("{\"selected\":\"/x.ts\",\"sideTab\":\"files\"}"),
            "uiState：页面态读写往返");

        // changelists：CRUD + 归类 + 持久化往返（应用层元数据，非 git）
        const QString csCanon = QFileInfo(csRoot).canonicalFilePath();
        const QString helloAbs = csCanon + "/hello.txt";
        const QVariantMap cl0 = csRpc(28, "changelists", "{}");
        bool hasDefault = false;
        for (const QVariant &c : cl0["changelists"].toList())
            if (c.toMap()["id"].toString() == "default") hasDefault = true;
        check(cl0["ok"].toBool() && hasDefault, "changelists：default 恒在");
        const QVariantMap clCreate = csRpc(29, "changelistCreate", "{\"name\":\"Feature A\"}");
        const QString clId = clCreate["id"].toString();
        check(clCreate["ok"].toBool() && !clId.isEmpty(), "changelistCreate：新建返回 id");
        csRpc(30, "changelistAssign",
              QString("{\"path\":\"%1\",\"changelistId\":\"%2\"}").arg(helloAbs, clId));
        const QVariantMap cl1 = csRpc(31, "changelists", "{}");
        check(cl1["assignments"].toMap().value(helloAbs).toString() == clId,
              "changelistAssign：归类持久化");
        csRpc(32, "changelistRename", QString("{\"id\":\"%1\",\"name\":\"Renamed\"}").arg(clId));
        const QVariantMap cl2 = csRpc(33, "changelists", "{}");
        bool renamed = false;
        for (const QVariant &c : cl2["changelists"].toList()) {
            const QVariantMap m = c.toMap();
            if (m["id"].toString() == clId && m["name"].toString() == "Renamed") renamed = true;
        }
        check(renamed, "changelistRename：重命名持久化");
        csRpc(34, "changelistDelete", QString("{\"id\":\"%1\"}").arg(clId));
        const QVariantMap cl3 = csRpc(35, "changelists", "{}");
        check(!cl3["assignments"].toMap().contains(helloAbs), "changelistDelete：文件归 default");
        const QVariantMap clDelDef = csRpc(36, "changelistDelete", "{\"id\":\"default\"}");
        check(!clDelDef["ok"].toBool(), "changelistDelete：default 不可删");

        // 跨文件搜索：git grep 真跑（命中行号 / 无匹配 / 空查询）
        const QVariantMap sr = csRpc(37, "search", "{\"query\":\"OMEGA\"}");
        bool foundOmega = false;
        for (const QVariant &m : sr["matches"].toList()) {
            const QVariantMap mm = m.toMap();
            if (mm["path"].toString().endsWith("/hunks.txt") && mm["line"].toInt() == 25 &&
                mm["text"].toString().contains("OMEGA"))
                foundOmega = true;
        }
        check(sr["ok"].toBool() && foundOmega, "search：跨文件命中行号");
        const QVariantMap srNone = csRpc(38, "search", "{\"query\":\"zzz_no_match_zzz\"}");
        check(srNone["ok"].toBool() && srNone["matches"].toList().isEmpty(),
              "search：无匹配空列表（exit 1 非错误）");
        const QVariantMap srEmpty = csRpc(39, "search", "{\"query\":\"   \"}");
        check(srEmpty["ok"].toBool() && srEmpty["matches"].toList().isEmpty(),
              "search：空查询空列表");

        // 严格隔离提交：git commit -- paths 仅提交指定路径，其余暂存保留
        QFile ia(csRoot + "/iso-a.txt");
        if (ia.open(QIODevice::WriteOnly)) {
            ia.write("a\n");
            ia.close();
        }
        QFile ib(csRoot + "/iso-b.txt");
        if (ib.open(QIODevice::WriteOnly)) {
            ib.write("b\n");
            ib.close();
        }
        git({"add", "iso-a.txt", "iso-b.txt"});
        git({"commit", "-q", "-m", "iso base"});
        if (ia.open(QIODevice::WriteOnly)) {
            ia.write("a2\n");
            ia.close();
        }
        if (ib.open(QIODevice::WriteOnly)) {
            ib.write("b2\n");
            ib.close();
        }
        git({"add", "iso-b.txt"});
        const QVariantMap isoCommit =
            csRpc(50, "gitCommitPaths",
                  QString("{\"message\":\"only a\",\"paths\":[\"%1/iso-a.txt\"]}").arg(csRoot));
        check(isoCommit["ok"].toBool() && !isoCommit["hash"].toString().isEmpty(),
              "gitCommitPaths：部分提交返回 hash");
        const QVariantMap isoSt = csRpc(51, "gitStatus", "{}");
        bool aStillChanged = false, bStaged = false;
        for (const QVariant &e : isoSt["files"].toList()) {
            const QVariantMap m = e.toMap();
            if (m["path"].toString().endsWith("/iso-a.txt")) aStillChanged = true;
            if (m["path"].toString().endsWith("/iso-b.txt") && m["staged"].toBool()) bStaged = true;
        }
        check(!aStillChanged && bStaged, "gitCommitPaths：仅提交 a，b 暂存保留（严格隔离）");
        // 未跟踪文件亦可部分提交（先 add 入索引）
        QFile ic(csRoot + "/iso-c.txt");
        if (ic.open(QIODevice::WriteOnly)) {
            ic.write("c\n");
            ic.close();
        }
        const QVariantMap isoUntracked =
            csRpc(52, "gitCommitPaths",
                  QString("{\"message\":\"add c\",\"paths\":[\"%1/iso-c.txt\"]}").arg(csRoot));
        const QVariantMap isoSt2 = csRpc(53, "gitStatus", "{}");
        bool cStillThere = false;
        for (const QVariant &e : isoSt2["files"].toList())
            if (e.toMap()["path"].toString().endsWith("/iso-c.txt")) cStillThere = true;
        check(isoUntracked["ok"].toBool() && !cStillThere, "gitCommitPaths：未跟踪文件部分提交");

        // amend：stage 改动 + 修改最近提交消息
        QFile af(csRoot + "/amend.txt");
        if (af.open(QIODevice::WriteOnly)) {
            af.write("amend me\n");
            af.close();
        }
        git({"add", "amend.txt"});
        const QVariantMap am = csRpc(60, "gitAmend", "{\"message\":\"amended subject\"}");
        check(am["ok"].toBool() && !am["hash"].toString().isEmpty(), "gitAmend：返回新 hash");

        // 跨文件替换：foo→baz
        QFile replf(csRoot + "/replace.txt");
        if (replf.open(QIODevice::WriteOnly)) {
            replf.write("foo bar foo\n");
            replf.close();
        }
        git({"add", "replace.txt"});
        git({"commit", "-q", "-m", "replace base"});
        const QVariantMap rp =
            csRpc(61, "gitReplace", "{\"query\":\"foo\",\"replacement\":\"baz\"}");
        check(
            rp["ok"].toBool() && rp["filesChanged"].toInt() >= 1 && rp["occurrences"].toInt() >= 2,
            "gitReplace：替换计数");
        const QVariantMap rpRead =
            csRpc(62, "readText", QString("{\"path\":\"%1/replace.txt\"}").arg(csRoot));
        check(rpRead["text"].toString() == QLatin1String("baz bar baz\n"),
              "gitReplace：内容已替换");

        // 交互式 rebase：独立分支三提交 drop 中间
        auto gitOut = [&](const QStringList &args) {
            QProcess p;
            p.setWorkingDirectory(csRoot);
            p.start(QStringLiteral("git"), args);
            p.waitForFinished(8000);
            return QString::fromUtf8(p.readAllStandardOutput()).trimmed();
        };
        git({"checkout", "-q", "-b", "rebase-test"});
        git({"add", "-A"});
        git({"commit", "-q", "-m", "pre-rebase wip"});
        for (int i = 1; i <= 3; ++i) {
            QFile ri(csRoot + QString("/r%1.txt").arg(i));
            if (ri.open(QIODevice::WriteOnly)) {
                ri.write(QByteArray("r") + QByteArray::number(i) + "\n");
                ri.close();
            }
            git({"add", QString("r%1.txt").arg(i)});
            git({"commit", "-q", "-m", QString("r%1").arg(i)});
        }
        const QString r3 = gitOut({"rev-parse", "HEAD"});
        const QVariantMap rb = csRpc(
            63, "gitRebase", QString("{\"base\":\"HEAD~2\",\"todo\":[\"pick %1 r3\"]}").arg(r3));
        check(rb["ok"].toBool(), "gitRebase：drop 中间提交成功");
        const QString logAfter = gitOut({"log", "--format=%s"});
        check(logAfter.contains("r3") && !logAfter.contains("r2"), "gitRebase：r2 被 drop");
        git({"checkout", "-q", "feature"});

        // 合并冲突解决流：造真冲突 → readText 含标记 → writeText 解决 + stage → 不再 conflicted
        QFile cfile(csRoot + "/conflict.txt");
        if (cfile.open(QIODevice::WriteOnly)) {
            cfile.write("base\n");
            cfile.close();
        }
        git({"add", "conflict.txt"});
        git({"commit", "-q", "-m", "conflict base"});
        git({"checkout", "-q", "-b", "conflict-other"});
        if (cfile.open(QIODevice::WriteOnly)) {
            cfile.write("THEIRS\n");
            cfile.close();
        }
        git({"commit", "-qam", "theirs"});
        git({"checkout", "-q", "feature"});
        if (cfile.open(QIODevice::WriteOnly)) {
            cfile.write("OURS\n");
            cfile.close();
        }
        git({"commit", "-qam", "ours"});
        git({"merge", "conflict-other"});
        const QVariantMap cr =
            csRpc(40, "readText", QString("{\"path\":\"%1/conflict.txt\"}").arg(csRoot));
        const QString crText = cr["text"].toString();
        check(cr["ok"].toBool() && crText.contains("<<<<<<<") && crText.contains("=======") &&
                  crText.contains(">>>>>>>"),
              "冲突：readText 含冲突标记");
        csRpc(41, "writeText",
              QString("{\"path\":\"%1/conflict.txt\",\"text\":\"RESOLVED\\n\",\"force\":true}")
                  .arg(csRoot));
        csRpc(42, "gitStage", QString("{\"paths\":[\"%1/conflict.txt\"]}").arg(csRoot));
        const QVariantMap cst = csRpc(43, "gitStatus", "{}");
        bool stillConflicted = false;
        for (const QVariant &e : cst["files"].toList()) {
            const QVariantMap m = e.toMap();
            if (m["path"].toString().endsWith("/conflict.txt") &&
                m["status"].toString() == "conflicted")
                stillConflicted = true;
        }
        check(!stillConflicted, "冲突解决：writeText + stage 后不再 conflicted");
    }

    QDir(qEnvironmentVariable("STEER_STATE_ROOT")).removeRecursively();
    qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
    return s_failures == 0 ? 0 : 1;
}

}  // namespace SteerSelfTest
