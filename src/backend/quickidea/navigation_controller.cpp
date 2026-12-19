#include "navigation_controller.h"

#include <QDir>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonValue>
#include <algorithm>
#include <functional>

#include "boundary/qt_ownership.h"
#include "lsp_client.h"
#include "text_positions.h"

namespace quickidea {

namespace {

[[nodiscard]] int lineOf(const QJsonObject &position) {
    return position.value(QStringLiteral("line")).toInt();
}

[[nodiscard]] int colOf(const QJsonObject &position) {
    return position.value(QStringLiteral("col")).toInt();
}

void readRange(const QJsonValue &value, LocationModel::Item *item) {
    if (!value.isObject()) {
        return;
    }
    const QJsonObject range = value.toObject();
    const QJsonObject start = range.value(QStringLiteral("start")).toObject();
    const QJsonObject end = range.value(QStringLiteral("end")).toObject();
    if (item == nullptr) {
        return;
    }
    item->line = lineOf(start);
    item->col = colOf(start);
    item->endLine = lineOf(end);
    item->endCol = colOf(end);
}

}  // namespace

NavigationController::NavigationController(LspClient *lsp, QObject *parent)
    : QObject(parent),
      m_lsp(lsp),
      m_references(steer::boundary::qt::createQt<LocationModel>(this)),
      m_symbols(steer::boundary::qt::createQt<LocationModel>(this)),
      m_hierarchy(steer::boundary::qt::createQt<LocationModel>(this)) {}

LocationModel *NavigationController::activeModel() const {
    if (m_mode == QLatin1String("references")) {
        return m_references;
    }
    if (m_mode == QLatin1String("symbols") || m_mode == QLatin1String("outline")) {
        return m_symbols;
    }
    if (m_mode == QLatin1String("hierarchy")) {
        return m_hierarchy;
    }
    return nullptr;
}

void NavigationController::setSymbolQuery(const QString &query) {
    if (m_symbolQuery == query) {
        return;
    }
    m_symbolQuery = query;
    emit symbolQueryChanged();
}

void NavigationController::setStatus(const QString &status) {
    if (m_statusText == status) {
        return;
    }
    m_statusText = status;
    emit statusTextChanged();
}

void NavigationController::setMode(const QString &mode, const QString &title) {
    if (m_mode == mode && m_title == title) {
        return;
    }
    m_mode = mode;
    m_title = title;
    emit modeChanged();
}

void NavigationController::setProjectRoot(const QString &root) {
    if (m_projectRoot == root) {
        return;
    }
    m_projectRoot = root;
    ++m_generation;
}

QString NavigationController::relativePath(const QString &path) const {
    if (m_projectRoot.isEmpty()) {
        return path;
    }
    const QString relative = QDir(m_projectRoot).relativeFilePath(path);
    return relative.isEmpty() ? path : relative;
}

void NavigationController::setContext(int docId, const QString &path, const QString &text,
                                      int cursor) {
    if (docId != m_docId || path != m_path) {
        ++m_generation;
    }
    m_docId = docId;
    m_path = path;
    m_text = text;
    m_cursor = std::clamp(cursor, 0, static_cast<int>(text.size()));
}

void NavigationController::clearContext() {
    ++m_generation;
    m_docId = -1;
    m_path.clear();
    m_text.clear();
    m_cursor = 0;
    m_references->clear();
    m_symbols->clear();
    m_hierarchy->clear();
    if (!m_mode.isEmpty()) {
        m_mode.clear();
        m_title.clear();
        emit modeChanged();
    }
    setStatus({});
}

LocationModel::Item NavigationController::locationItem(const QJsonObject &location,
                                                       const QString &fallbackName,
                                                       const QString &fallbackKind,
                                                       const QString &fallbackDetail) const {
    LocationModel::Item item;
    item.name = fallbackName;
    item.kind = fallbackKind;
    item.detail = fallbackDetail;
    item.path = location.value(QStringLiteral("path")).toString();
    if (item.path.isEmpty()) {
        item.path = location.value(QStringLiteral("uri")).toString();
    }
    if (item.name.isEmpty()) {
        item.name = QFileInfo(item.path).fileName();
    }
    item.relPath = relativePath(item.path);
    readRange(location.value(QStringLiteral("range")), &item);
    const QJsonValue selection = location.value(QStringLiteral("selectionRange"));
    if (selection.isObject()) {
        readRange(selection, &item);
    }
    if (item.name.isEmpty() && item.detail.isEmpty()) {
        item.detail =
            QStringLiteral("%1:%2:%3").arg(item.relPath).arg(item.line + 1).arg(item.col + 1);
    }
    return item;
}

QVector<LocationModel::Item> NavigationController::parseLocations(const QJsonValue &value,
                                                                  bool flattenResults) const {
    QVector<LocationModel::Item> items;
    QJsonArray array;
    if (value.isArray()) {
        array = value.toArray();
    } else if (value.isObject()) {
        const QJsonObject object = value.toObject();
        if (object.value(QStringLiteral("locations")).isArray()) {
            array = object.value(QStringLiteral("locations")).toArray();
        } else if (object.value(QStringLiteral("items")).isArray()) {
            array = object.value(QStringLiteral("items")).toArray();
        } else if (flattenResults) {
            array.append(object);
        }
    }
    for (const auto &entry : array) {
        if (!entry.isObject()) {
            continue;
        }
        const QJsonObject object = entry.toObject();
        QJsonObject location = object;
        QString name;
        QString kind;
        QString detail;
        const QJsonValue nestedLocation = object.value(QStringLiteral("location"));
        if (nestedLocation.isObject()) {
            location = nestedLocation.toObject();
            name = object.value(QStringLiteral("name")).toString();
            kind = object.value(QStringLiteral("kind")).toString();
            const QJsonValue container = object.value(QStringLiteral("container"));
            if (container.isString()) {
                detail = container.toString();
            } else if (container.isObject()) {
                detail = container.toObject().value(QStringLiteral("name")).toString();
            }
        }
        if (name.isEmpty()) {
            name = object.value(QStringLiteral("name")).toString();
        }
        if (kind.isEmpty()) {
            kind = object.value(QStringLiteral("kind")).toString();
        }
        if (detail.isEmpty()) {
            detail = object.value(QStringLiteral("detail")).toString();
        }
        items.append(locationItem(location, name, kind, detail));
    }
    return items;
}

void NavigationController::gotoDefinition() { gotoActive(QStringLiteral("definition")); }
void NavigationController::gotoDeclaration() { gotoActive(QStringLiteral("declaration")); }
void NavigationController::gotoImplementation() { gotoActive(QStringLiteral("implementation")); }
void NavigationController::gotoTypeDefinition() { gotoActive(QStringLiteral("typeDefinition")); }

void NavigationController::gotoActive(const QString &kind) {
    if (m_lsp == nullptr || m_docId < 0) {
        emit errorOccurred(QStringLiteral("没有可导航的活动文档"));
        return;
    }
    const TextPosition position = textPositionForOffset(m_text, m_cursor);
    ++m_gotoRequestCount;
    const quint64 generation = m_generation;
    setStatus(QStringLiteral("正在查找定义…"));
    m_lsp->gotoLocation(m_docId, position.line, position.col, kind,
                        [this, generation](const RpcResult &result) {
                            if (generation != m_generation) {
                                return;
                            }
                            handleGotoResult(result);
                        });
}

void NavigationController::handleGotoResult(const RpcResult &result) {
    if (!result.ok) {
        setStatus({});
        emit errorOccurred(result.error.message);
        return;
    }
    QVector<LocationModel::Item> items;
    if (result.result.isArray()) {
        items = parseLocations(result.result, false);
    } else if (result.result.isObject()) {
        items = parseLocations(result.result, true);
    }
    if (items.isEmpty()) {
        setStatus(QStringLiteral("未找到定义"));
        return;
    }
    setStatus(QStringLiteral("找到 %1 个位置").arg(items.size()));
    openItem(items.first());
}

void NavigationController::openItem(const LocationModel::Item &item) {
    if (item.path.isEmpty()) {
        return;
    }
    const int endCol = item.endLine == item.line ? item.endCol : item.col;
    emit navigateRequested(item.path, item.line, item.col, endCol, 0);
}

void NavigationController::findReferences() {
    if (m_lsp == nullptr || m_docId < 0) {
        emit errorOccurred(QStringLiteral("没有可查找引用的活动文档"));
        return;
    }
    const TextPosition position = textPositionForOffset(m_text, m_cursor);
    ++m_referenceRequestCount;
    const quint64 generation = m_generation;
    setStatus(QStringLiteral("正在查找引用…"));
    m_lsp->references(m_docId, position.line, position.col, true, false,
                      [this, generation](const RpcResult &result) {
                          if (generation != m_generation) {
                              return;
                          }
                          if (!result.ok) {
                              setStatus({});
                              emit errorOccurred(result.error.message);
                              return;
                          }
                          QVector<LocationModel::Item> items = parseLocations(result.result, false);
                          m_references->setItems(items);
                          m_title = QStringLiteral("引用（%1）").arg(items.size());
                          setMode(QStringLiteral("references"), m_title);
                          setStatus(items.isEmpty() ? QStringLiteral("未找到引用") : QString());
                      });
}

void NavigationController::openSymbolSearch() {
    ++m_generation;
    m_symbols->clear();
    setMode(QStringLiteral("symbols"), QStringLiteral("工作区符号"));
    setStatus({});
}

void NavigationController::findDocumentSymbols() {
    if (m_lsp == nullptr || m_docId < 0) {
        emit errorOccurred(QStringLiteral("没有可列出符号的活动文档"));
        return;
    }
    ++m_symbolRequestCount;
    const quint64 generation = m_generation;
    const QString contextPath = m_path;
    setStatus(QStringLiteral("正在读取文档符号…"));
    m_lsp->documentOutline(m_docId, [this, generation, contextPath](const RpcResult &result) {
        if (generation != m_generation) {
            return;
        }
        if (!result.ok) {
            setStatus({});
            emit errorOccurred(result.error.message);
            return;
        }
        QVector<LocationModel::Item> items;
        QJsonArray array = result.result.toArray();
        std::function<void(const QJsonArray &)> flatten = [&](const QJsonArray &nodes) {
            for (const auto &value : nodes) {
                if (!value.isObject()) {
                    continue;
                }
                const QJsonObject object = value.toObject();
                LocationModel::Item item;
                item.name = object.value(QStringLiteral("name")).toString();
                item.detail = object.value(QStringLiteral("detail")).toString();
                item.kind = object.value(QStringLiteral("kind")).toString();
                item.path = contextPath;
                item.relPath = relativePath(contextPath);
                QJsonValue range = object.value(QStringLiteral("selectionRange"));
                if (!range.isObject()) {
                    range = object.value(QStringLiteral("range"));
                }
                readRange(range, &item);
                items.append(item);
                if (object.value(QStringLiteral("children")).isArray()) {
                    flatten(object.value(QStringLiteral("children")).toArray());
                }
            }
        };
        flatten(array);
        m_symbols->setItems(items);
        setMode(QStringLiteral("outline"), QStringLiteral("文档符号（%1）").arg(items.size()));
        setStatus(items.isEmpty() ? QStringLiteral("无文档符号") : QString());
    });
}

void NavigationController::searchWorkspaceSymbols(const QString &query) {
    if (m_lsp == nullptr) {
        return;
    }
    setSymbolQuery(query);
    ++m_symbolRequestCount;
    const quint64 generation = m_generation;
    setStatus(QStringLiteral("正在搜索符号…"));
    m_lsp->workspaceSymbols(query, [this, query, generation](const RpcResult &result) {
        if (generation != m_generation || query != m_symbolQuery) {
            return;
        }
        if (!result.ok) {
            setStatus({});
            emit errorOccurred(result.error.message);
            return;
        }
        QVector<LocationModel::Item> items;
        const QJsonArray array = result.result.toArray();
        for (const auto &value : array) {
            if (!value.isObject()) {
                continue;
            }
            items.append(parseLocations(QJsonArray{value}, false).value(0));
        }
        m_symbols->setItems(items);
        setMode(QStringLiteral("symbols"),
                QStringLiteral("工作区符号“%1”（%2）").arg(query).arg(items.size()));
        setStatus(items.isEmpty() ? QStringLiteral("未找到符号") : QString());
    });
}

void NavigationController::findCallHierarchy(bool incoming) {
    if (m_lsp == nullptr || m_docId < 0) {
        emit errorOccurred(QStringLiteral("没有可查看层级的活动文档"));
        return;
    }
    const TextPosition position = textPositionForOffset(m_text, m_cursor);
    ++m_hierarchyRequestCount;
    const quint64 generation = m_generation;
    setStatus(QStringLiteral("正在查询调用层级…"));
    m_lsp->callHierarchy(
        m_docId, position.line, position.col,
        incoming ? QStringLiteral("incoming") : QStringLiteral("outgoing"),
        [this, incoming, generation](const RpcResult &result) {
            if (generation != m_generation) {
                return;
            }
            if (!result.ok) {
                setStatus({});
                emit errorOccurred(result.error.message);
                return;
            }
            const QJsonValue root = result.result;
            QVector<LocationModel::Item> items = parseLocations(
                root.isObject() ? root.toObject().value(QStringLiteral("items")) : root, true);
            m_hierarchyKind = QStringLiteral("call");
            m_hierarchyIncoming = incoming;
            m_hierarchy->setItems(items);
            setMode(QStringLiteral("hierarchy"),
                    QStringLiteral("调用层级 · %1（%2）")
                        .arg(incoming ? QStringLiteral("调用者") : QStringLiteral("被调用者"))
                        .arg(items.size()));
            setStatus(items.isEmpty() ? QStringLiteral("无调用层级") : QString());
        });
}

void NavigationController::findTypeHierarchy(bool incoming) {
    if (m_lsp == nullptr || m_docId < 0) {
        emit errorOccurred(QStringLiteral("没有可查看层级的活动文档"));
        return;
    }
    const TextPosition position = textPositionForOffset(m_text, m_cursor);
    ++m_hierarchyRequestCount;
    const quint64 generation = m_generation;
    setStatus(QStringLiteral("正在查询类型层级…"));
    m_lsp->typeHierarchy(
        m_docId, position.line, position.col,
        incoming ? QStringLiteral("incoming") : QStringLiteral("outgoing"),
        [this, incoming, generation](const RpcResult &result) {
            if (generation != m_generation) {
                return;
            }
            if (!result.ok) {
                setStatus({});
                emit errorOccurred(result.error.message);
                return;
            }
            QVector<LocationModel::Item> items = parseLocations(result.result, true);
            m_hierarchyKind = QStringLiteral("type");
            m_hierarchyIncoming = incoming;
            m_hierarchy->setItems(items);
            setMode(QStringLiteral("hierarchy"),
                    QStringLiteral("类型层级 · %1（%2）")
                        .arg(incoming ? QStringLiteral("父类型") : QStringLiteral("子类型"))
                        .arg(items.size()));
            setStatus(items.isEmpty() ? QStringLiteral("无类型层级") : QString());
        });
}

void NavigationController::requestHierarchy(bool incoming) {
    if (m_hierarchyKind == QLatin1String("type")) {
        findTypeHierarchy(incoming);
    } else {
        findCallHierarchy(incoming);
    }
}

void NavigationController::openActiveItem(int row) {
    const LocationModel *model = activeModel();
    if (model == nullptr) {
        return;
    }
    const LocationModel::Item *item = model->itemAt(row);
    if (item != nullptr) {
        openItem(*item);
    }
}

void NavigationController::close() {
    ++m_generation;
    setMode({}, {});
    setStatus({});
}

}  // namespace quickidea
