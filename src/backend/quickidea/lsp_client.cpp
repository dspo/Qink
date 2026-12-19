#include "lsp_client.h"

#include <QJsonValue>
#include <QStringList>
#include <utility>

namespace quickidea {

QJsonObject lspPos(int line, int col) {
    return QJsonObject{{QStringLiteral("line"), line}, {QStringLiteral("col"), col}};
}

QJsonObject lspRange(int startLine, int startCol, int endLine, int endCol) {
    return QJsonObject{{QStringLiteral("start"), lspPos(startLine, startCol)},
                       {QStringLiteral("end"), lspPos(endLine, endCol)}};
}

LspClient::LspClient(IdeWindowSession *client, QObject *parent)
    : QObject(parent), m_client(client) {}

bool LspClient::hasCommand(const QString &cmd) const {
    return m_client != nullptr && m_client->commands().contains(cmd);
}

qint64 LspClient::nextRequestId() { return m_nextRequestId++; }

qint64 LspClient::newRequestId() { return nextRequestId(); }

bool LspClient::checkAvailable(const QString &cmd, const Callback &cb) {
    if (m_client == nullptr || !m_client->ready()) {
        const QString message = QStringLiteral("后端未就绪，无法调用 %1").arg(cmd);
        if (cb) {
            cb(RpcResult::failure(-32000, message, QStringLiteral("unavailable")));
        }
        return false;
    }
    if (!m_client->commands().contains(cmd)) {
        const QString message = QStringLiteral("sidecar 缺少必需命令：%1").arg(cmd);
        emit errorOccurred(message);
        if (cb) {
            cb(RpcResult::failure(-32601, message, QStringLiteral("unavailable")));
        }
        return false;
    }
    return true;
}

void LspClient::setSyncGate(SyncGate gate) { m_syncGate = std::move(gate); }

bool LspClient::invokeChecked(const QString &cmd, const QJsonObject &args, Callback cb) {
    Callback callback = std::move(cb);
    if (!checkAvailable(cmd, callback)) {
        return false;
    }
    auto send = [this, cmd, args, callback]() mutable {
        if (!checkAvailable(cmd, callback)) {
            return;
        }
        m_client->invoke(cmd, args, std::move(callback));
    };
    const bool bypassGate =
        cmd == QLatin1String("cancel_request") || cmd == QLatin1String("lsp_servers");
    if (m_syncGate && !bypassGate) {
        auto fail = [cmd, callback]() {
            if (callback) {
                callback(RpcResult::failure(-32000,
                                            QStringLiteral("文档同步失败，已取消 %1 请求").arg(cmd),
                                            QStringLiteral("unavailable")));
            }
        };
        m_syncGate(std::move(send), std::move(fail));
    } else {
        send();
    }
    return true;
}

qint64 LspClient::completion(int doc, int line, int col, const QString &trigger, Callback cb) {
    const qint64 request = nextRequestId();
    QJsonObject args;
    args.insert(QStringLiteral("request"), request);
    args.insert(QStringLiteral("doc"), doc);
    args.insert(QStringLiteral("pos"), lspPos(line, col));
    args.insert(QStringLiteral("trigger"),
                trigger.isEmpty() ? QJsonValue::Null : QJsonValue(trigger));
    return invokeChecked(QStringLiteral("lsp_completion"), args, std::move(cb)) ? request : 0;
}

qint64 LspClient::resolveCompletion(int doc, const QJsonObject &item, Callback cb) {
    return invokeChecked(QStringLiteral("lsp_resolve_completion"),
                         QJsonObject{{QStringLiteral("doc"), doc}, {QStringLiteral("item"), item}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 LspClient::hover(int doc, int line, int col, Callback cb) {
    const qint64 request = nextRequestId();
    return invokeChecked(QStringLiteral("lsp_hover"),
                         QJsonObject{{QStringLiteral("request"), request},
                                     {QStringLiteral("doc"), doc},
                                     {QStringLiteral("pos"), lspPos(line, col)}},
                         std::move(cb))
               ? request
               : 0;
}

qint64 LspClient::signatureHelp(int doc, int line, int col, Callback cb) {
    return invokeChecked(QStringLiteral("lsp_signature_help"),
                         QJsonObject{{QStringLiteral("doc"), doc},
                                     {QStringLiteral("pos"), lspPos(line, col)}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 LspClient::gotoLocation(int doc, int line, int col, const QString &kind, Callback cb) {
    return invokeChecked(QStringLiteral("lsp_goto"),
                         QJsonObject{{QStringLiteral("doc"), doc},
                                     {QStringLiteral("pos"), lspPos(line, col)},
                                     {QStringLiteral("kind"), kind}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 LspClient::implementations(int doc, const QJsonArray &positions, Callback cb) {
    const qint64 request = nextRequestId();
    return invokeChecked(QStringLiteral("lsp_implementations"),
                         QJsonObject{{QStringLiteral("request"), request},
                                     {QStringLiteral("doc"), doc},
                                     {QStringLiteral("positions"), positions}},
                         std::move(cb))
               ? request
               : 0;
}

qint64 LspClient::references(int doc, int line, int col, bool includeDeclaration, bool projectWide,
                             Callback cb) {
    const qint64 request = nextRequestId();
    return invokeChecked(QStringLiteral("lsp_references"),
                         QJsonObject{{QStringLiteral("request"), request},
                                     {QStringLiteral("doc"), doc},
                                     {QStringLiteral("pos"), lspPos(line, col)},
                                     {QStringLiteral("includeDeclaration"), includeDeclaration},
                                     {QStringLiteral("projectWide"), projectWide}},
                         std::move(cb))
               ? request
               : 0;
}

qint64 LspClient::documentHighlights(int doc, int line, int col, Callback cb) {
    return invokeChecked(QStringLiteral("lsp_document_highlights"),
                         QJsonObject{{QStringLiteral("doc"), doc},
                                     {QStringLiteral("pos"), lspPos(line, col)}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 LspClient::workspaceSymbols(const QString &query, Callback cb) {
    const qint64 request = nextRequestId();
    return invokeChecked(
               QStringLiteral("lsp_workspace_symbols"),
               QJsonObject{{QStringLiteral("request"), request}, {QStringLiteral("query"), query}},
               std::move(cb))
               ? request
               : 0;
}

qint64 LspClient::documentOutline(int doc, Callback cb) {
    return invokeChecked(QStringLiteral("doc_outline"), QJsonObject{{QStringLiteral("doc"), doc}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 LspClient::callHierarchy(int doc, int line, int col, const QString &direction, Callback cb) {
    const qint64 request = nextRequestId();
    return invokeChecked(QStringLiteral("lsp_call_hierarchy"),
                         QJsonObject{{QStringLiteral("request"), request},
                                     {QStringLiteral("doc"), doc},
                                     {QStringLiteral("pos"), lspPos(line, col)},
                                     {QStringLiteral("direction"), direction}},
                         std::move(cb))
               ? request
               : 0;
}

qint64 LspClient::typeHierarchy(int doc, int line, int col, const QString &direction, Callback cb) {
    return invokeChecked(QStringLiteral("lsp_type_hierarchy"),
                         QJsonObject{{QStringLiteral("doc"), doc},
                                     {QStringLiteral("pos"), lspPos(line, col)},
                                     {QStringLiteral("direction"), direction}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 LspClient::syntaxHighlights(int doc, Callback cb) {
    return invokeChecked(QStringLiteral("doc_highlights"),
                         QJsonObject{{QStringLiteral("doc"), doc}}, std::move(cb))
               ? 1
               : 0;
}

qint64 LspClient::servers(Callback cb) {
    return invokeChecked(QStringLiteral("lsp_servers"), {}, std::move(cb)) ? 1 : 0;
}

qint64 LspClient::restartServer(int serverId, Callback cb) {
    return invokeChecked(QStringLiteral("lsp_restart"),
                         QJsonObject{{QStringLiteral("server"), serverId}}, std::move(cb))
               ? 1
               : 0;
}

qint64 LspClient::syntaxSupport(const QString &language, Callback cb) {
    return invokeChecked(QStringLiteral("syntax_support"),
                         QJsonObject{{QStringLiteral("language"), language}}, std::move(cb))
               ? 1
               : 0;
}

qint64 LspClient::syntaxNodeAt(int doc, int startLine, int startCol, int endLine, int endCol,
                               Callback cb) {
    return invokeChecked(QStringLiteral("syntax_node_at"),
                         QJsonObject{{QStringLiteral("doc"), doc},
                                     {QStringLiteral("range"),
                                      lspRange(startLine, startCol, endLine, endCol)},
                                     {QStringLiteral("request"), QJsonValue::Null}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 LspClient::syntaxLocals(int doc, int line, int col, Callback cb) {
    return invokeChecked(QStringLiteral("syntax_locals"),
                         QJsonObject{{QStringLiteral("doc"), doc},
                                     {QStringLiteral("pos"), lspPos(line, col)},
                                     {QStringLiteral("request"), QJsonValue::Null}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 LspClient::syntaxIdentifiers(int doc, const QString &name, Callback cb) {
    return invokeChecked(QStringLiteral("syntax_identifiers"),
                         QJsonObject{{QStringLiteral("doc"), doc},
                                     {QStringLiteral("name"), name},
                                     {QStringLiteral("request"), QJsonValue::Null}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 LspClient::syntaxErrors(int doc, Callback cb) {
    return invokeChecked(QStringLiteral("syntax_errors"),
                         QJsonObject{{QStringLiteral("doc"), doc},
                                     {QStringLiteral("request"), QJsonValue::Null}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 LspClient::codeActions(int doc, int startLine, int startCol, int endLine, int endCol,
                              const QStringList &only, Callback cb) {
    QJsonArray onlyArray;
    for (const QString &kind : only) {
        onlyArray.append(kind);
    }
    return invokeChecked(QStringLiteral("lsp_code_actions"),
                         QJsonObject{{QStringLiteral("doc"), doc},
                                     {QStringLiteral("range"),
                                      lspRange(startLine, startCol, endLine, endCol)},
                                     {QStringLiteral("only"), onlyArray}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 LspClient::applyCodeAction(int doc, const QJsonObject &action, Callback cb) {
    return invokeChecked(
               QStringLiteral("lsp_apply_code_action"),
               QJsonObject{{QStringLiteral("doc"), doc}, {QStringLiteral("action"), action}},
               std::move(cb))
               ? 1
               : 0;
}

qint64 LspClient::prepareRename(int doc, int line, int col, Callback cb) {
    return invokeChecked(QStringLiteral("lsp_prepare_rename"),
                         QJsonObject{{QStringLiteral("doc"), doc},
                                     {QStringLiteral("pos"), lspPos(line, col)}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 LspClient::rename(int doc, int line, int col, const QString &newName, Callback cb) {
    const qint64 request = nextRequestId();
    return invokeChecked(QStringLiteral("lsp_rename"),
                         QJsonObject{{QStringLiteral("request"), request},
                                     {QStringLiteral("doc"), doc},
                                     {QStringLiteral("pos"), lspPos(line, col)},
                                     {QStringLiteral("newName"), newName}},
                         std::move(cb))
               ? request
               : 0;
}

qint64 LspClient::formatDocument(int doc, Callback cb) {
    QJsonObject options;
    options.insert(QStringLiteral("tabSize"), 4);
    options.insert(QStringLiteral("insertSpaces"), true);
    return invokeChecked(QStringLiteral("lsp_format"),
                         QJsonObject{{QStringLiteral("doc"), doc},
                                     {QStringLiteral("range"), QJsonValue::Null},
                                     {QStringLiteral("options"), options}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 LspClient::inlayHints(int doc, int startLine, int startCol, int endLine, int endCol,
                             Callback cb) {
    return invokeChecked(QStringLiteral("lsp_inlay_hints"),
                         QJsonObject{{QStringLiteral("doc"), doc},
                                     {QStringLiteral("range"),
                                      lspRange(startLine, startCol, endLine, endCol)}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 LspClient::inlineCompletion(int doc, int line, int col, bool automatic, Callback cb) {
    const qint64 request = nextRequestId();
    return invokeChecked(QStringLiteral("lsp_inline_completion"),
                         QJsonObject{{QStringLiteral("request"), request},
                                     {QStringLiteral("doc"), doc},
                                     {QStringLiteral("pos"), lspPos(line, col)},
                                     {QStringLiteral("automatic"), automatic}},
                         std::move(cb))
               ? request
               : 0;
}

qint64 LspClient::applyWorkspaceEdit(const QJsonObject &edit, Callback cb) {
    return invokeChecked(QStringLiteral("apply_workspace_edit"),
                         QJsonObject{{QStringLiteral("edit"), edit}}, std::move(cb))
               ? 1
               : 0;
}

qint64 LspClient::cancelRequest(qint64 requestId, Callback cb) {
    return invokeChecked(QStringLiteral("cancel_request"),
                         QJsonObject{{QStringLiteral("id"), requestId}}, std::move(cb))
               ? requestId
               : 0;
}

}  // namespace quickidea
