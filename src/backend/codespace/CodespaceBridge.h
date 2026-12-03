#pragma once

#include <QObject>
#include <QString>
#include <QStringList>
#include <QVariantMap>
#include <QtQml/qqml.h>
#include <functional>

class QFileSystemWatcher;
class QTimer;

// 代码空间页与宿主之间的桥：一个 sheet 一座桥（同 PiSessionBridge 的 per-sheet 纪律）。
// 页面经 QWebChannel（WebChannel.id 为 codespace）调 request() 发 fs 请求，宿主在
// 进程内做 QDir/QFile 读取（非 sidecar、非独立进程），经 response() 投回结果。
// 本期只读：readDir / readText / probe / readImage / readRange；写侧随编辑阶段加。
//
// 威胁模型：页面是受信的 qrc 应用，但请求路径仍按 root 沙箱校验（canonicalize +
// 前缀包含），越界即拒——root 由 sheet 从描述符 params 注入（指定仓库/目录）。
//
// 必须 QML 可创建（QML_ELEMENT，不是单例）：QWebChannel 只能注册带 WebChannel.id
// 附加属性的对象（docs/pi-harness-transport.md §3.3）。
class CodespaceBridge : public QObject {
    Q_OBJECT
    QML_ELEMENT

    // 沙箱根（指定仓库/目录的绝对路径；~ 由 setter 展开）。页面只读。
    Q_PROPERTY(QString root READ root WRITE setRoot NOTIFY rootChanged)
    // 外壳主题是否深色（sheet 绑 Theme.dark），QWebChannel 同步给页面
    Q_PROPERTY(bool dark READ dark WRITE setDark NOTIFY darkChanged)
    // 页面 → 宿主：当前预览文件名/目录名，sheet 转写自己的 SheetHandle
    Q_PROPERTY(QString title READ title WRITE setTitle NOTIFY titleChanged)
    // 页面 UI 态（选中文件/展开目录/侧栏标签等 JSON）：页面写、重载读。
    // 桥在视图 Loader 外常驻，hide即卸载重载页面后据此恢复会内状态（不跨重启）
    Q_PROPERTY(QString uiState READ uiState WRITE setUiState NOTIFY uiStateChanged)

public:
    explicit CodespaceBridge(QObject *parent = nullptr);
    ~CodespaceBridge() override;

    QString root() const { return m_root; }
    void setRoot(const QString &root);
    bool dark() const { return m_dark; }
    void setDark(bool dark);
    QString title() const { return m_title; }
    void setTitle(const QString &title);
    QString uiState() const { return m_uiState; }
    void setUiState(const QString &uiState);

    // 页面 → 宿主：一次 fs 请求。method ∈ {readDir, readText, probe, readImage,
    // readRange}，paramsJson 是 JSON 对象字符串。结果经 response(id, resultJson)
    // 投回：成功 {ok:true, ...}，失败 {ok:false, error:"..."}。void + 信号规避
    // QWebChannel 带返回值 Q_INVOKABLE 返回 Promise 的坑（openidea-removal.md §3.2）。
    Q_INVOKABLE void request(int id, const QString &method, const QString &paramsJson);

    // 页面 → 宿主：登记/注销要监听的绝对路径（已展开的目录 + 当前预览文件）。
    // 变更经 fsChanged(pathsJson) 防抖投回，页面据此刷新树/预览。
    Q_INVOKABLE void watch(const QString &pathsJson);
    Q_INVOKABLE void unwatch(const QString &pathsJson);

signals:
    void rootChanged();
    void darkChanged();
    void titleChanged();
    void uiStateChanged();
    // 宿主 → 页面：request 的应答（id 对账）
    void response(int id, const QString &resultJson);
    // 宿主 → 页面：监听路径发生变更（防抖后的绝对路径数组 JSON）
    void fsChanged(const QString &pathsJson);

private:
    // 把请求路径解析为 root 内的绝对路径；越界/非法返回空串
    QString resolveInside(const QString &path) const;
    void emitResponse(int id, const QVariantMap &result);
    // 异步 fs 任务：QtConcurrent 跑只捕值的 work，QFutureWatcher（子对象）回主线程
    // 发应答；桥析构则 watcher 随亡断连，任务不触达悬空 this（D-101）
    void runFs(int id, const std::function<QVariantMap()> &work);
    // 各 fs 操作（在 QtConcurrent 线程跑，结果 queued 回主线程发信号）
    void doReadDir(int id, const QString &abs);
    void doReadText(int id, const QString &abs);
    void doProbe(int id, const QString &abs);
    void doReadImage(int id, const QString &abs);
    void doReadRange(int id, const QString &abs, qint64 offset, qint64 length);
    // 写侧：QSaveFile 原子写；baseMtime 与磁盘不符且非 force 则报冲突（保存兜底）
    void doWriteText(int id, const QString &abs, const QString &text, qint64 baseMtime, bool force);
    // Git 只读视图（GitService 静态方法，值捕获）：status/diff/log
    void doGitStatus(int id, const QString &root);
    void doGitDiff(int id, const QString &root, const QString &path, bool staged);
    void doGitLog(int id, const QString &root, const QString &path, int limit);
    void doGitBlame(int id, const QString &root, const QString &path);
    void doGitShow(int id, const QString &root, const QString &path, const QString &hash);
    void doGitStage(int id, const QString &root, const QStringList &paths);
    void doGitUnstage(int id, const QString &root, const QStringList &paths);
    void doGitCommit(int id, const QString &root, const QString &message);
    void doGitCommitPaths(int id, const QString &root, const QString &message, const QStringList &paths);
    void doGitStageHunk(int id, const QString &root, const QString &path, const QString &hunk, bool reverse);
    void doChangelists(int id, const QString &root);
    void doChangelistCreate(int id, const QString &root, const QString &name);
    void doChangelistRename(int id, const QString &root, const QString &clId, const QString &name);
    void doChangelistDelete(int id, const QString &root, const QString &clId);
    void doChangelistAssign(int id, const QString &root, const QString &path, const QString &clId);
    void doSearch(int id, const QString &root, const QString &query, bool regex, bool caseInsensitive, int limit);
    void doGitAmend(int id, const QString &root, const QString &message, bool noEdit);
    void doGitReplace(int id, const QString &root, const QString &query, const QString &replacement,
                      bool regex, bool caseInsensitive, const QStringList &paths);
    void doGitRebase(int id, const QString &root, const QString &base, const QStringList &todo);

    QString m_root;          // canonical 绝对路径
    bool m_dark = false;
    QString m_title;
    QString m_uiState;
    QFileSystemWatcher *m_watcher = nullptr;
    QTimer *m_debounce = nullptr;
    QStringList m_pendingChanges;
};
