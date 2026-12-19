#pragma once

#include <QJsonObject>
#include <QJsonValue>
#include <QString>

namespace quickidea {

struct RpcError {
    int code = 0;
    QString kind;     // IdeError.kind（outOfSync/cancelled/...），可能为空
    QString message;  // 面向用户的消息

    [[nodiscard]] bool isError() const { return code != 0; }
};

struct RpcResult {
    bool ok = false;
    QJsonValue result;
    RpcError error;

    [[nodiscard]] static RpcResult success(const QJsonValue &value) {
        RpcResult out;
        out.ok = true;
        out.result = value;
        return out;
    }

    [[nodiscard]] static RpcResult failure(int code, const QString &message,
                                           const QString &kind = {}) {
        RpcResult out;
        out.ok = false;
        out.error.code = code;
        out.error.message = message;
        out.error.kind = kind;
        return out;
    }
};

}  // namespace quickidea
