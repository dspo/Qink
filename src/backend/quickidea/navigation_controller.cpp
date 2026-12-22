#include "navigation_controller.h"

#include <QDir>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonValue>
#include <algorithm>
#include <functional>

#include "boundary/qt_ownership.h"
#include "lsp_client.h"
#include "navigation_modifiers.h"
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
      m_usages(steer::boundary::qt::createQt<LocationModel>(this)),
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

void NavigationController::setContext(const DocumentContext &context) {
    if (context.docId != m_context.docId || context.path != m_context.path) {
        ++m_generation;
        // 切换文档：关闭就地用法弹窗并丢弃在途请求（旧列表不应残留）。
        dismissUsagesPopup();
    }
    m_context = context;
    m_context.cursor = std::clamp(m_context.cursor, 0, std::max(0, m_context.documentLength()));
}

void NavigationController::clearContext() {
    ++m_generation;
    dismissUsagesPopup();
    m_context = DocumentContext{};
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
    // 用法行预览：同一文件从当前文档切出（OpenIDEA groupUsages 读文件；sidecar
    // lsp_references 不含预览，跨文件暂为空）。
    if (item.path == m_context.path && item.line >= 0) {
        const int offset = m_context.offsetForPosition(item.line, 0);
        const TextPosition position = m_context.positionAt(offset);
        if (position.line == item.line) {
            item.lineText = m_context.lineTextAt(offset);
        }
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

// 鼠标导航手势判定（对标 OpenIDEA navigation.ts:517-532；keymap.ts:55 hasPrimaryModifier）：
// 只认左键与中键；中键必须不带任何修饰键（IDEA parity：plain middle click），
// 左键必须仅按住本平台主修饰键（macOS ⌘ / 其它 Ctrl），其它组合一律不导航。
// 判定在 C++ 完成，QML 只透传事件字段（AGENTS.instructions.md §3.4）。
bool NavigationController::shouldNavigateOnMousePress(int button, int modifiers) const {
    if (button != Qt::LeftButton && button != Qt::MiddleButton) {
        return false;
    }
    if (button == Qt::MiddleButton) {
        // IDEA parity：中键必须不带任何修饰键。
        return !hasAnyNavigationModifier(modifiers);
    }
    // 左键：仅主修饰键（与悬浮链接态同一口径，见 navigation_modifiers.h）。
    return isNavigationGesture(modifiers);
}

void NavigationController::gotoActive(const QString &kind) {
    if (m_lsp == nullptr || m_context.docId < 0) {
        emit errorOccurred(QStringLiteral("没有可导航的活动文档"));
        return;
    }
    gotoPosition(m_context.cursor, kind);
}

void NavigationController::gotoAt(int offset) {
    if (m_lsp == nullptr || m_context.docId < 0) {
        emit errorOccurred(QStringLiteral("没有可导航的活动文档"));
        return;
    }
    dismissUsagesPopup();
    gotoPosition(offset, QStringLiteral("definition"));
}

void NavigationController::gotoPosition(int offset, const QString &kind) {
    ++m_gotoRequestCount;
    const quint64 generation = m_generation;
    const int clamped = std::clamp(offset, 0, std::max(0, m_context.documentLength()));
    const TextPosition position = m_context.positionAt(clamped);
    setStatus(QStringLiteral("正在查找定义…"));
    m_lsp->gotoLocation(m_context.docId, position.line, position.col, kind,
                        [this, generation, clamped, position, kind](const RpcResult &result) {
                            if (generation != m_generation) {
                                return;
                            }
                            handleGotoResult(result, clamped, kind, position);
                        });
}

// 上游 syntaxFallback.ts:177 isSelfTarget 的 rangeContains 等价实现：(line, col) 字典序
// 比较起止位置，支持跨行声明范围（endLine > line）。
bool NavigationController::rangeContains(const LocationModel::Item &range, int line, int col) {
    const bool afterStart = line > range.line || (line == range.line && col >= range.col);
    const bool beforeEnd = line < range.endLine || (line == range.endLine && col <= range.endCol);
    return afterStart && beforeEnd;
}

void NavigationController::handleGotoResult(const RpcResult &result, int offset,
                                            const QString &kind, const TextPosition &position) {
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
    // IDEA 语义（navigation.ts:222）：只有 definition 才在跳转目标就是点击位置时改显示用法；
    // declaration / implementation / typeDefinition 不走此分支。
    const bool selfTargetShowsUsages = kind == QLatin1String("definition");
    if (selfTargetShowsUsages && items.size() == 1 && items.first().path == m_context.path &&
        rangeContains(items.first(), position.line, position.col)) {
        showUsagesPopup(offset);
        return;
    }
    setStatus(QStringLiteral("找到 %1 个位置").arg(items.size()));
    openItem(items.first());
}

void NavigationController::showUsagesPopup(int offset) {
    // 对标 OpenIDEA usages.ts:297-301 dismissUsagesPopup：发起前取消上一次在途请求，并收起
    // 已打开的旧弹窗（键盘 F12 命中 self-target 时旧列表不得残留；新结果为错误/0/1 条时
    // 各分支直接返回，若不先收起旧弹窗会一直显示）。
    closeUsagesPopup();
    const quint64 generation = ++m_usagesGeneration;
    const int clamped = std::clamp(offset, 0, std::max(0, m_context.documentLength()));
    setStatus(QStringLiteral("正在查找用法…"));
    findReferencesAt(clamped, &m_usagesRequestId, [this, generation](const RpcResult &result) {
        if (generation != m_usagesGeneration) {
            return;  // 已被 dismiss 或被更新的请求取代
        }
        m_usagesRequestId = 0;
        if (!result.ok) {
            // 错误与空结果分流：错误不伪装成「未找到用法」。
            setStatus({});
            emit errorOccurred(result.error.message);
            return;
        }
        const QVector<LocationModel::Item> items = parseLocations(result.result, false);
        // OpenIDEA usages.ts:316-327：无用法只提示；唯一用法直接跳转；否则弹窗。
        if (items.isEmpty()) {
            setStatus(QStringLiteral("未找到用法"));
            return;
        }
        if (items.size() == 1) {
            setStatus(QStringLiteral("仅一处用法"));
            openItem(items.first());
            return;
        }
        m_usages->setItems(items);
        m_usagesCurrentRow = 0;
        m_usagesTitle = QStringLiteral("用法（%1）").arg(items.size());
        m_usagesPopupVisible = true;
        emit usagesPopupChanged();
        setStatus({});
    });
}

void NavigationController::closeUsagesPopup() {
    if (m_usagesRequestId != 0) {
        m_lsp->cancelRequest(m_usagesRequestId);
        m_usagesRequestId = 0;
    }
    m_usages->clear();
    if (!m_usagesPopupVisible) {
        return;
    }
    m_usagesPopupVisible = false;
    emit usagesPopupChanged();
}

void NavigationController::dismissUsagesPopup() {
    // 代次自增使在途回调失效；同时取消服务端在途请求。
    ++m_usagesGeneration;
    closeUsagesPopup();
}

void NavigationController::openUsageItem(int row) {
    // 先按值拷贝：dismissUsagesPopup 会清空 m_usages，指针随之悬垂。
    const LocationModel::Item *item = m_usages->itemAt(row);
    if (item == nullptr) {
        return;
    }
    const LocationModel::Item target = *item;
    dismissUsagesPopup();
    openItem(target);
}

int NavigationController::moveUsageSelection(int delta) {
    if (!m_usagesPopupVisible) {
        return -1;
    }
    const int count = m_usages->count();
    if (count == 0) {
        return -1;
    }
    m_usagesCurrentRow = ((m_usagesCurrentRow + delta) % count + count) % count;
    emit usagesPopupChanged();
    return m_usagesCurrentRow;
}

void NavigationController::activateUsageItem() {
    if (m_usagesPopupVisible) {
        openUsageItem(m_usagesCurrentRow);
    }
}

// 在 offset 处发起 lsp_references，结果以 RpcResult 回调（已通过 m_generation 过期过滤）。
// 调用方据此区分 ok / error / empty，不在此处把错误折叠成空列表。
void NavigationController::findReferencesAt(int offset, qint64 *requestIdOut,
                                            UsagesCallback callback) {
    if (m_lsp == nullptr || m_context.docId < 0) {
        callback(RpcResult::failure(-1, QStringLiteral("没有可查找引用的活动文档")));
        return;
    }
    ++m_referenceRequestCount;
    const quint64 generation = m_generation;
    const TextPosition position = m_context.positionAt(offset);
    const qint64 requestId = m_lsp->references(
        m_context.docId, position.line, position.col, true, false,
        [this, generation, callback = std::move(callback)](const RpcResult &result) {
            if (generation != m_generation) {
                return;
            }
            callback(result);
        });
    if (requestIdOut != nullptr) {
        *requestIdOut = requestId;
    }
}

void NavigationController::openItem(const LocationModel::Item &item) {
    if (item.path.isEmpty()) {
        return;
    }
    const int endCol = item.endLine == item.line ? item.endCol : item.col;
    emit navigateRequested(item.path, item.line, item.col, endCol, 0);
}
void NavigationController::findReferences() {
    if (m_lsp == nullptr || m_context.docId < 0) {
        emit errorOccurred(QStringLiteral("没有可查找引用的活动文档"));
        return;
    }
    setStatus(QStringLiteral("正在查找引用…"));
    // 键盘 Shift+F12 的侧栏引用查询：独立于就地用法弹窗，不占用弹窗请求 id/代次。
    findReferencesAt(m_context.cursor, nullptr, [this](const RpcResult &result) {
        if (!result.ok) {
            setStatus({});
            emit errorOccurred(result.error.message);
            return;
        }
        const QVector<LocationModel::Item> items = parseLocations(result.result, false);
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
    if (m_lsp == nullptr || m_context.docId < 0) {
        emit errorOccurred(QStringLiteral("没有可列出符号的活动文档"));
        return;
    }
    ++m_symbolRequestCount;
    const quint64 generation = m_generation;
    const QString contextPath = m_context.path;
    setStatus(QStringLiteral("正在读取文档符号…"));
    m_lsp->documentOutline(
        m_context.docId, [this, generation, contextPath](const RpcResult &result) {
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
    if (m_lsp == nullptr || m_context.docId < 0) {
        emit errorOccurred(QStringLiteral("没有可查看层级的活动文档"));
        return;
    }
    const TextPosition position = m_context.positionAt(m_context.cursor);
    ++m_hierarchyRequestCount;
    const quint64 generation = m_generation;
    setStatus(QStringLiteral("正在查询调用层级…"));
    m_lsp->callHierarchy(
        m_context.docId, position.line, position.col,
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
    if (m_lsp == nullptr || m_context.docId < 0) {
        emit errorOccurred(QStringLiteral("没有可查看层级的活动文档"));
        return;
    }
    const TextPosition position = m_context.positionAt(m_context.cursor);
    ++m_hierarchyRequestCount;
    const quint64 generation = m_generation;
    setStatus(QStringLiteral("正在查询类型层级…"));
    m_lsp->typeHierarchy(
        m_context.docId, position.line, position.col,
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
