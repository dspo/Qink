// LSP 命令客户端封装（QI-009）：对上游 openidea-server 的 lsp_* 命令做参数
// 组装、request id 分配、命令表校验与错误映射。坐标一律 0-based line /
// UTF-16 col（Pos），范围 [start, end)（Range）。
//
// 客户端只调用 commands 命令表里存在的命令；缺失命令时回调失败并发出
// errorOccurred，未就绪时仅回调 unavailable（不弹后台错误）；同步闸门延迟发送时
// 若最终不可用或文档同步失败，同样以 unavailable 失败回调调用方。
#pragma once

#include <QJsonArray>
#include <QJsonObject>
#include <QObject>
#include <QString>
#include <functional>

#include "ide_window_session.h"

namespace quickidea {

[[nodiscard]] QJsonObject lspPos(int line, int col);
[[nodiscard]] QJsonObject lspRange(int startLine, int startCol, int endLine, int endCol);

class LspClient : public QObject {
    Q_OBJECT

public:
    using Callback = std::function<void(const RpcResult &)>;
    using SyncGate = std::function<void(std::function<void()> send, std::function<void()> fail)>;

    explicit LspClient(IdeWindowSession *client, QObject *parent = nullptr);

    [[nodiscard]] IdeWindowSession *client() const { return m_client; }
    [[nodiscard]] bool hasCommand(const QString &cmd) const;
    void setSyncGate(SyncGate gate);
    // 分配一个后端可取消请求 id（供同一后端的其它可取消命令复用命名空间）。
    [[nodiscard]] qint64 newRequestId();

    // 返回 JSON-RPC 请求 id（0 表示未发出）；服务端 request id 用于 cancelRequest。
    // 以下 qint64 方法返回请求 id（0 表示未受理）；同步闸门延后发送若最终失败，
    // 由 Callback 以 unavailable 失败回调通知，返回值仅表示初始受理。
    qint64 completion(int doc, int line, int col, const QString &trigger, Callback cb);
    qint64 resolveCompletion(int doc, const QJsonObject &item, Callback cb);
    qint64 hover(int doc, int line, int col, Callback cb);
    qint64 signatureHelp(int doc, int line, int col, Callback cb);
    qint64 gotoLocation(int doc, int line, int col, const QString &kind, Callback cb);
    qint64 implementations(int doc, const QJsonArray &positions, Callback cb);
    qint64 references(int doc, int line, int col, bool includeDeclaration, bool projectWide,
                      Callback cb);
    qint64 documentHighlights(int doc, int line, int col, Callback cb);
    qint64 workspaceSymbols(const QString &query, Callback cb);
    qint64 documentOutline(int doc, Callback cb);
    qint64 callHierarchy(int doc, int line, int col, const QString &direction, Callback cb);
    qint64 syntaxHighlights(int doc, Callback cb);
    qint64 servers(Callback cb);
    qint64 restartServer(int serverId, Callback cb);
    qint64 syntaxSupport(const QString &language, Callback cb);
    qint64 syntaxNodeAt(int doc, int startLine, int startCol, int endLine, int endCol, Callback cb);
    qint64 syntaxLocals(int doc, int line, int col, Callback cb);
    qint64 syntaxIdentifiers(int doc, const QString &name, Callback cb);
    qint64 syntaxErrors(int doc, Callback cb);
    qint64 typeHierarchy(int doc, int line, int col, const QString &direction, Callback cb);
    qint64 codeActions(int doc, int startLine, int startCol, int endLine, int endCol,
                       const QStringList &only, Callback cb);
    qint64 applyCodeAction(int doc, const QJsonObject &action, Callback cb);
    qint64 prepareRename(int doc, int line, int col, Callback cb);
    qint64 rename(int doc, int line, int col, const QString &newName, Callback cb);
    qint64 formatDocument(int doc, Callback cb);
    qint64 inlayHints(int doc, int startLine, int startCol, int endLine, int endCol, Callback cb);
    qint64 inlineCompletion(int doc, int line, int col, bool automatic, Callback cb);
    qint64 applyWorkspaceEdit(const QJsonObject &edit, Callback cb);
    qint64 cancelRequest(qint64 requestId, Callback cb = {});

signals:
    void errorOccurred(const QString &message);

private:
    qint64 nextRequestId();
    bool invokeChecked(const QString &cmd, const QJsonObject &args, Callback cb);
    bool checkAvailable(const QString &cmd, const Callback &cb);

    IdeWindowSession *m_client = nullptr;
    SyncGate m_syncGate;
    qint64 m_nextRequestId = 1;
};

}  // namespace quickidea
