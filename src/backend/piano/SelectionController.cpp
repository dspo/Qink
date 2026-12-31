#include "SelectionController.h"

#include <QAbstractTextDocumentLayout>
#include <QClipboard>
#include <QGuiApplication>
#include <QJSEngine>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QJsonValue>
#include <QMetaObject>
#include <QMimeData>
#include <QQmlEngine>
#include <QQuickItem>
#include <QQuickTextDocument>
#include <QRegularExpression>
#include <QStringList>
#include <QTextBlock>
#include <QTextCursor>
#include <QTextDocument>
#include <QTextLayout>
#include <QTextLine>
#include <algorithm>
#include <cmath>
#include <limits>

#include "boundary/qt_ownership.h"

namespace {

constexpr qreal kBlockSnapMargin = 2.0;
constexpr qreal kNearestHorizontalWeight = 0.05;
constexpr qreal kMarkBubbleSize = 18.0;
constexpr qreal kMarkBubbleOverhang = 14.0;
constexpr qreal kMarkEndInset = 3.0;

// 消息归属键：助手消息内各 block 的 rowId 形如 <stableKey>:c<slot>，用户行是
// entryId。去掉 :cN 后缀后同一条消息的多个块共享 owner（选区门禁同消息口径）。
QString ownerFromRowId(const QString &rowId) {
    static const QRegularExpression suffix(QStringLiteral(":c\\d+$"));
    QString owner = rowId;
    owner.remove(suffix);
    return owner;
}

void invokeVoid(QObject *object, const char *method, int a, int b) {
    if (!object) return;
    QMetaObject::invokeMethod(object, method, Qt::DirectConnection, Q_ARG(int, a), Q_ARG(int, b));
}

void invokeVoid(QObject *object, const char *method) {
    if (!object) return;
    QMetaObject::invokeMethod(object, method, Qt::DirectConnection);
}

}  // namespace

SelectionController::SelectionController(QObject *parent) : QObject(parent) {}

QObject *SelectionController::listView() const { return m_listView.data(); }

void SelectionController::setListView(QObject *listView) {
    if (m_listView.data() == listView) return;
    m_listView = listView;
    emit listViewChanged();
}

QQuickItem *SelectionController::coordinateRoot() const { return m_coordinateRoot.data(); }

void SelectionController::setCoordinateRoot(QQuickItem *coordinateRoot) {
    if (m_coordinateRoot.data() == coordinateRoot) return;
    m_coordinateRoot = coordinateRoot;
    emit coordinateRootChanged();
}

bool SelectionController::dragging() const { return m_dragging; }

QVariantList SelectionController::blocks() const {
    QVariantList out;
    out.reserve(m_blocks.size());
    for (const BlockPtr &block : m_blocks) out.append(blockToMap(*block));
    return out;
}

QJSValue SelectionController::dragStart() const {
    if (!m_dragStart.valid) return QJSValue(QJSValue::NullValue);
    return toJs(QVariant(dragPointToMap(m_dragStart)));
}

QJSValue SelectionController::dragCurrent() const {
    if (!m_dragCurrent.valid) return QJSValue(QJSValue::NullValue);
    return toJs(QVariant(dragPointToMap(m_dragCurrent)));
}

QVariantList SelectionController::selectedItems() const {
    QVariantList out;
    out.reserve(m_selectedItems.size());
    for (const QPointer<QObject> &te : m_selectedItems) {
        if (te) out.append(QVariant::fromValue<QObject *>(te.data()));
    }
    return out;
}

QJSValue SelectionController::current() const {
    if (!m_hasCurrent) return QJSValue(QJSValue::NullValue);
    return toJs(QVariant(m_current));
}

int SelectionController::registeredCount() const { return static_cast<int>(m_registered.size()); }

QQuickItem *SelectionController::contentItem() const {
    if (!m_listView) return nullptr;
    return m_listView->property("contentItem").value<QQuickItem *>();
}

QJSValue SelectionController::toJs(const QVariant &value) const {
    if (!value.isValid()) return QJSValue(QJSValue::NullValue);
    QJSEngine *engine = qmlEngine(this);
    if (!engine) return QJSValue(QJSValue::NullValue);
    return engine->toScriptValue(value);
}

QObject *SelectionController::objectFromVariant(const QVariant &value) {
    if (!value.isValid() || value.isNull()) return nullptr;
    if (value.metaType().flags().testFlag(QMetaType::PointerToQObject))
        return value.value<QObject *>();
    if (value.metaType().id() == qMetaTypeId<QJSValue>())
        return value.value<QJSValue>().toQObject();
    return nullptr;
}

QString SelectionController::cleanText(const QString &text) {
    QString out;
    out.reserve(text.size());
    for (const QChar ch : text) {
        const char16_t code = ch.unicode();
        const bool privateUse = code >= 0xFDD0 && code <= 0xFDEF;
        const bool invalid = code == 0xFFFC || code == 0xFFFE || code == 0xFFFF;
        // StreamDown 空块/空列表项的零宽占位符不属于用户文本（宿主若未剥离也不外泄）
        const bool emptyPlaceholder = code == 0x200B;
        if (!privateUse && !invalid && !emptyPlaceholder) out.append(ch);
    }
    return out;
}

int SelectionController::jsRound(qreal value) { return static_cast<int>(std::floor(value + 0.5)); }

QString SelectionController::linkAt(QObject *textEdit, qreal x, qreal y) const {
    if (!textEdit) return {};
    auto *quickDoc =
        qobject_cast<QQuickTextDocument *>(textEdit->property("textDocument").value<QObject *>());
    QTextDocument *doc = quickDoc ? quickDoc->textDocument() : nullptr;
    if (!doc) return {};
    // TextEdit handles layout offsets (padding, margins) in positionAt; inspect
    // the format on that character rather than duplicating layout geometry.
    const int pos = positionAt(textEdit, x, y);
    const int length = doc->characterCount() - 1;
    for (int offset : {1, 0}) {
        QTextCursor cursor(doc);
        cursor.setPosition(std::clamp(pos + offset, 0, length));
        if (cursor.charFormat().isAnchor()) return cursor.charFormat().anchorHref();
    }
    return {};
}

int SelectionController::positionAt(QObject *te, qreal x, qreal y) const {
    if (!te) return 0;
    int out = 0;
    if (!QMetaObject::invokeMethod(te, "positionAt", Qt::DirectConnection, Q_RETURN_ARG(int, out),
                                   Q_ARG(double, static_cast<double>(x)),
                                   Q_ARG(double, static_cast<double>(y))))
        return 0;
    return out;
}

QRectF SelectionController::positionToRectangle(QObject *te, int pos) const {
    if (!te) return {};
    QRectF out;
    if (!QMetaObject::invokeMethod(te, "positionToRectangle", Qt::DirectConnection,
                                   Q_RETURN_ARG(QRectF, out), Q_ARG(int, pos)))
        return {};
    return out;
}

QString SelectionController::getText(QObject *te, int start, int end) const {
    if (!te) return {};
    QString out;
    if (QMetaObject::invokeMethod(te, "getText", Qt::DirectConnection, Q_RETURN_ARG(QString, out),
                                  Q_ARG(int, start), Q_ARG(int, end)))
        return out;
    const QString text = te->property("text").toString();
    return text.mid(start, end - start);
}

void SelectionController::selectText(QObject *te, int start, int end) const {
    invokeVoid(te, "select", start, end);
}

void SelectionController::deselectText(QObject *te) const { invokeVoid(te, "deselect"); }

void SelectionController::registerBlock(const QVariantMap &meta) {
    QObject *te = objectFromVariant(meta.value(QStringLiteral("textEdit")));
    if (!te) return;
    for (const Registered &reg : m_registered) {
        if (reg.textEdit.data() == te) return;
    }
    m_registered.append(Registered{QPointer<QObject>(te),
                                   meta.value(QStringLiteral("rowId")).toString(),
                                   meta.value(QStringLiteral("blockId")).toString()});
    emit registeredCountChanged();
}

void SelectionController::unregisterBlock(const QVariantMap &meta) {
    QObject *te = objectFromVariant(meta.value(QStringLiteral("textEdit")));
    if (!te) return;
    for (qsizetype i = m_registered.size() - 1; i >= 0; --i) {
        if (m_registered.at(i).textEdit.data() != te) continue;
        m_registered.removeAt(i);
        emit registeredCountChanged();
        pruneRefs(te);
        return;
    }
}

void SelectionController::pruneRefs(QObject *te) {
    bool blocksRemoved = false;
    for (qsizetype i = m_blocks.size() - 1; i >= 0; --i) {
        if (m_blocks.at(i)->te.data() == te) {
            m_blocks.removeAt(i);
            blocksRemoved = true;
        }
    }
    if (blocksRemoved) emit blocksChanged();

    bool selectedRemoved = false;
    for (qsizetype i = m_selectedItems.size() - 1; i >= 0; --i) {
        if (m_selectedItems.at(i).data() == te) {
            m_selectedItems.removeAt(i);
            selectedRemoved = true;
        }
    }
    if (selectedRemoved) emit selectedItemsChanged();

    if (m_dragStart.valid && m_dragStart.block && m_dragStart.block->te.data() == te) {
        m_dragStart = DragPoint{};
        emit dragStartChanged();
    }
    if (m_dragCurrent.valid && m_dragCurrent.block && m_dragCurrent.block->te.data() == te) {
        m_dragCurrent = DragPoint{};
        emit dragCurrentChanged();
    }
}

bool SelectionController::teAlive(const QPointer<QObject> &te) const { return !te.isNull(); }

int SelectionController::textLength(QObject *te) const {
    if (!te) return 0;
    const QVariant value = te->property("length");
    if (value.isValid()) return value.toInt();
    return static_cast<int>(te->property("text").toString().size());
}

void SelectionController::collectSelectable(QQuickItem *node, QList<QObject *> &out) const {
    if (!node) return;
    const QList<QQuickItem *> children = node->childItems();
    for (QQuickItem *child : children) {
        if (!child) continue;
        if (child->property("selectableBlock").toBool() && child->isVisible()) out.append(child);
        collectSelectable(child, out);
    }
}

QVariantList SelectionController::refreshBlocks() {
    QList<QObject *> found;
    QQuickItem *content = contentItem();
    if (m_listView && content) collectSelectable(content, found);

    QList<BlockPtr> outBlocks;
    outBlocks.reserve(found.size() + m_registered.size());
    auto appendBlock = [&outBlocks, content](QObject *teObj, const QString &rowId,
                                             const QString &blockId) {
        if (!teObj) return;
        auto *item = qobject_cast<QQuickItem *>(teObj);
        if (!item) return;
        const QVariant lengthValue = item->property("length");
        const int effectiveLength =
            lengthValue.isValid() ? lengthValue.toInt()
                                  : static_cast<int>(item->property("text").toString().size());
        if (effectiveLength <= 0) return;
        const QPointF p = item->mapToItem(content, QPointF(0, 0));
        auto block = std::make_shared<Block>();
        block->te = teObj;
        block->item = item;
        block->rowId = rowId;
        block->blockId = blockId;
        block->top = p.y();
        block->left = p.x();
        block->bottom = p.y() + item->height();
        block->right = p.x() + item->width();
        outBlocks.append(block);
    };

    if (m_listView && content) {
        for (QObject *entry : found) {
            appendBlock(entry, entry->property("rowId").toString(),
                        entry->property("blockId").toString());
        }
        for (const Registered &reg : m_registered) {
            QObject *te = reg.textEdit.data();
            if (!te || !teAlive(reg.textEdit)) continue;
            auto *item = qobject_cast<QQuickItem *>(te);
            if (!item || !item->isVisible()) continue;
            appendBlock(te, reg.rowId, reg.blockId);
        }
    }

    std::sort(outBlocks.begin(), outBlocks.end(), [](const BlockPtr &a, const BlockPtr &b) {
        if (std::abs(a->top - b->top) > 0.5) return a->top < b->top;
        return a->left < b->left;
    });
    m_blocks = outBlocks;
    emit blocksChanged();
    return blocks();
}

QVariantMap SelectionController::blockToMap(const Block &block) const {
    return QVariantMap{
        {QStringLiteral("item"), QVariant::fromValue<QObject *>(block.item.data())},
        {QStringLiteral("te"), QVariant::fromValue<QObject *>(block.te.data())},
        {QStringLiteral("rowId"), block.rowId},
        {QStringLiteral("blockId"), block.blockId},
        {QStringLiteral("top"), block.top},
        {QStringLiteral("left"), block.left},
        {QStringLiteral("bottom"), block.bottom},
        {QStringLiteral("right"), block.right},
    };
}

QVariantMap SelectionController::dragPointToMap(const DragPoint &point) const {
    QVariantMap out;
    if (point.block) out.insert(QStringLiteral("block"), blockToMap(*point.block));
    out.insert(QStringLiteral("pos"), point.pos);
    return out;
}

int SelectionController::clampPos(const Block &block, qreal pos) const {
    const int length = textLength(block.te.data());
    const int rounded = jsRound(pos);
    if (rounded < 0) return 0;
    if (rounded > length) return length;
    return rounded;
}

int SelectionController::charAt(const Block &block, const QPointF &pt) const {
    QObject *te = block.te.data();
    if (!te) return 0;
    if (pt.y() <= block.top) return 0;
    if (pt.y() >= block.bottom) return textLength(te);
    auto *item = block.item.data();
    if (!item) return 0;
    const qreal maxX = std::max<qreal>(0.0, item->width() - 1.0);
    const qreal maxY = std::max<qreal>(0.0, item->height() - 1.0);
    const qreal x = std::clamp(pt.x() - block.left, 0.0, maxX);
    const qreal y = std::clamp(pt.y() - block.top, 0.0, maxY);
    return clampPos(block, positionAt(te, x, y));
}

SelectionController::BlockPtr SelectionController::blockAt(const QPointF &pt) const {
    BlockPtr best;
    for (const BlockPtr &block : m_blocks) {
        if (pt.x() >= block->left - kBlockSnapMargin && pt.x() <= block->right + kBlockSnapMargin &&
            pt.y() >= block->top && pt.y() <= block->bottom) {
            if (!best || (block->bottom - block->top) < (best->bottom - best->top)) best = block;
        }
    }
    return best;
}

SelectionController::BlockPtr SelectionController::nearestBlock(const QPointF &pt) const {
    BlockPtr best;
    qreal bestDistance = std::numeric_limits<qreal>::max();
    for (const BlockPtr &block : m_blocks) {
        qreal d = 0;
        if (pt.y() < block->top)
            d = block->top - pt.y();
        else if (pt.y() > block->bottom)
            d = pt.y() - block->bottom;
        if (pt.x() < block->left)
            d += (block->left - pt.x()) * kNearestHorizontalWeight;
        else if (pt.x() > block->right)
            d += (pt.x() - block->right) * kNearestHorizontalWeight;
        if (d < bestDistance) {
            bestDistance = d;
            best = block;
        }
    }
    return best;
}

SelectionController::BlockPtr SelectionController::findMeta(const QString &rowId,
                                                            const QString &blockId) const {
    for (const BlockPtr &block : m_blocks) {
        if (block->rowId == rowId && block->blockId == blockId) return block;
    }
    return {};
}

QList<SelectionController::Part> SelectionController::selectionParts() const {
    if (!m_dragStart.valid || !m_dragCurrent.valid || !m_dragStart.block || !m_dragCurrent.block)
        return {};
    int i0 = -1;
    int i1 = -1;
    for (qsizetype i = 0; i < m_blocks.size(); ++i) {
        if (m_blocks.at(i).get() == m_dragStart.block.get()) i0 = static_cast<int>(i);
        if (m_blocks.at(i).get() == m_dragCurrent.block.get()) i1 = static_cast<int>(i);
    }
    if (i0 < 0 || i1 < 0) return {};
    qreal p0 = m_dragStart.pos;
    qreal p1 = m_dragCurrent.pos;
    if (i0 > i1 || (i0 == i1 && p0 > p1)) {
        std::swap(i0, i1);
        std::swap(p0, p1);
    }
    QList<Part> parts;
    for (int i = i0; i <= i1; ++i) {
        const BlockPtr &block = m_blocks.at(i);
        if (!block || !block->te) continue;
        const int length = textLength(block->te.data());
        const int s = i == i0 ? clampPos(*block, p0) : 0;
        const int e = i == i1 ? clampPos(*block, p1) : length;
        if (e > s) parts.append(Part{block, s, e});
    }
    return parts;
}

void SelectionController::applyHighlight(const QList<Part> &parts) {
    QList<QPointer<QObject>> keep;
    for (const Part &part : parts) {
        QObject *te = part.block ? part.block->te.data() : nullptr;
        if (!te) continue;
        selectText(te, part.start, part.end);
        keep.append(QPointer<QObject>(te));
    }
    for (const QPointer<QObject> &old : m_selectedItems) {
        if (!old) continue;
        bool found = false;
        for (const QPointer<QObject> &kept : keep) {
            if (kept.data() == old.data()) {
                found = true;
                break;
            }
        }
        if (!found) deselectText(old.data());
    }
    m_selectedItems = keep;
    emit selectedItemsChanged();
}

void SelectionController::applyDrag() {
    applyHighlight(selectionParts());
    emit selectionUpdated();
}

void SelectionController::clearHighlight() {
    for (const QPointer<QObject> &te : m_selectedItems) {
        if (te) deselectText(te.data());
    }
    if (!m_selectedItems.isEmpty()) {
        m_selectedItems.clear();
        emit selectedItemsChanged();
    }
}

void SelectionController::startDrag(const BlockPtr &block, qreal pos) {
    clearHighlight();
    clearCurrent();
    m_dragStart = DragPoint{block, static_cast<qreal>(clampPos(*block, pos)), true};
    emit dragStartChanged();
    m_dragCurrent = m_dragStart;
    emit dragCurrentChanged();
    setDragging(true);
    applyDrag();
}

void SelectionController::clearCurrent() {
    if (!m_hasCurrent) return;
    m_hasCurrent = false;
    m_current.clear();
    emit currentChanged();
}

void SelectionController::setCurrent(const QVariantMap &info) {
    m_hasCurrent = true;
    m_current = info;
    emit currentChanged();
}

void SelectionController::setDragging(bool value) {
    if (m_dragging == value) return;
    m_dragging = value;
    emit draggingChanged();
}

void SelectionController::beginFromItem(QObject *item, qreal x, qreal y) {
    if (!m_listView || !item) return;
    refreshBlocks();
    QQuickItem *content = contentItem();
    auto *sourceItem = qobject_cast<QQuickItem *>(item);
    if (!content || !sourceItem) return;
    const QPointF pt = sourceItem->mapToItem(content, QPointF(x, y));
    BlockPtr block = blockAt(pt);
    if (!block) {
        for (const BlockPtr &candidate : m_blocks) {
            if (candidate->item.data() == item) {
                block = candidate;
                break;
            }
        }
    }
    if (!block) return;
    startDrag(block, static_cast<qreal>(charAt(*block, pt)));
}

void SelectionController::updateFromItem(QObject *item, qreal x, qreal y) {
    if (!m_dragging || !item) return;
    QQuickItem *content = contentItem();
    auto *sourceItem = qobject_cast<QQuickItem *>(item);
    if (!content || !sourceItem) return;
    const QPointF pt = sourceItem->mapToItem(content, QPointF(x, y));
    BlockPtr block = blockAt(pt);
    if (!block) block = nearestBlock(pt);
    if (!block) return;
    m_dragCurrent = DragPoint{block, static_cast<qreal>(charAt(*block, pt)), true};
    emit dragCurrentChanged();
    applyDrag();
}

bool SelectionController::beginAtMeta(const QString &rowId, const QString &blockId, qreal charPos) {
    refreshBlocks();
    BlockPtr block = findMeta(rowId, blockId);
    if (!block) return false;
    startDrag(block, charPos);
    return true;
}

bool SelectionController::updateAtMeta(const QString &rowId, const QString &blockId,
                                       qreal charPos) {
    if (!m_dragging) return false;
    BlockPtr block = findMeta(rowId, blockId);
    if (!block) return false;
    m_dragCurrent = DragPoint{block, static_cast<qreal>(clampPos(*block, charPos)), true};
    emit dragCurrentChanged();
    applyDrag();
    return true;
}

QVariantMap SelectionController::buildInfo(const QList<Part> &parts) const {
    QQuickItem *root = m_coordinateRoot ? m_coordinateRoot.data() : contentItem();
    if (!root) return {};
    QStringList pieces;
    QVariantList anchors;
    bool hasRect = false;
    bool sameOwner = true;
    QString owner;
    qreal x0 = 0;
    qreal y0 = 0;
    qreal x1 = 0;
    qreal y1 = 0;
    auto unionRect = [&hasRect, &x0, &y0, &x1, &y1](const QRectF &r) {
        if (r.width() <= 0 && r.height() <= 0) return;
        if (!hasRect) {
            x0 = r.x();
            y0 = r.y();
            x1 = r.x() + r.width();
            y1 = r.y() + r.height();
            hasRect = true;
            return;
        }
        x0 = std::min(x0, r.x());
        y0 = std::min(y0, r.y());
        x1 = std::max(x1, r.x() + r.width());
        y1 = std::max(y1, r.y() + r.height());
    };
    for (int i = 0; i < parts.size(); ++i) {
        const Part &part = parts.at(i);
        const BlockPtr &block = part.block;
        if (!block || !block->te || !block->item) continue;
        const QString blockOwner = ownerFromRowId(block->rowId);
        if (i == 0)
            owner = blockOwner;
        else if (blockOwner != owner)
            sameOwner = false;
        QObject *te = block->te.data();
        QQuickItem *teItem = block->item.data();
        const QString piece = cleanText(getText(te, part.start, part.end));
        pieces.append(piece);
        anchors.append(QVariantMap{
            {QStringLiteral("rowId"), block->rowId},
            {QStringLiteral("blockId"), block->blockId},
            {QStringLiteral("start"), part.start},
            {QStringLiteral("end"), part.end},
            {QStringLiteral("text"), piece},
        });
        if (parts.size() == 1) {
            const int mid = (part.start + part.end) / 2;
            const int points[] = {part.start, mid, part.end};
            for (int point : points) {
                const QRectF lr = positionToRectangle(te, point);
                const QPointF p = teItem->mapToItem(root, QPointF(lr.x(), lr.y()));
                unionRect(QRectF(p.x(), p.y(), lr.width(), lr.height()));
            }
        } else if (i == 0) {
            const QRectF lr = positionToRectangle(te, part.start);
            const QPointF p = teItem->mapToItem(root, QPointF(lr.x(), lr.y()));
            unionRect(QRectF(p.x(), p.y(), lr.width(), lr.height()));
        } else if (i == parts.size() - 1) {
            const QRectF lr = positionToRectangle(te, part.end);
            const QPointF p = teItem->mapToItem(root, QPointF(lr.x(), lr.y()));
            unionRect(QRectF(p.x(), p.y(), lr.width(), lr.height()));
        } else {
            const QPointF p = teItem->mapToItem(root, QPointF(0, 0));
            unionRect(QRectF(p.x(), p.y(), teItem->width(), teItem->height()));
        }
    }
    return QVariantMap{
        {QStringLiteral("text"), pieces.join(QLatin1Char('\n'))},
        {QStringLiteral("anchors"), anchors},
        {QStringLiteral("rect"),
         QVariantMap{
             {QStringLiteral("x"), hasRect ? x0 : 0},
             {QStringLiteral("y"), hasRect ? y0 : 0},
             {QStringLiteral("width"), hasRect ? x1 - x0 : 0},
             {QStringLiteral("height"), hasRect ? y1 - y0 : 0},
         }},
        {QStringLiteral("blockCount"), static_cast<int>(parts.size())},
        {QStringLiteral("sameOwner"), sameOwner},
    };
}

QList<QRectF> SelectionController::anchorLineRects(const QVariantMap &anchor,
                                                   QQuickItem *mapRoot) const {
    QList<QRectF> out;
    if (!mapRoot) return out;
    const QString rowId = anchor.value(QStringLiteral("rowId")).toString();
    const QString blockId = anchor.value(QStringLiteral("blockId")).toString();
    QObject *te = nullptr;
    for (const Registered &reg : m_registered) {
        if (!reg.textEdit || reg.rowId != rowId || reg.blockId != blockId) continue;
        te = reg.textEdit.data();
        break;
    }
    auto *item = qobject_cast<QQuickItem *>(te);
    if (!item || !item->isVisible()) return out;
    const int limit = textLength(te);
    if (limit <= 0) return out;
    const int start = std::clamp(anchor.value(QStringLiteral("start")).toInt(), 0, limit);
    const int end = std::clamp(anchor.value(QStringLiteral("end")).toInt(), 0, limit);
    if (end <= start) return out;
    const QString expected = anchor.value(QStringLiteral("text")).toString();
    if (!expected.isEmpty() && cleanText(getText(te, start, end)) != expected) return out;

    // 裁到最近的裁剪祖先（CodeCard 内滚动等），避免标记压出卡片。
    QRectF clipRect;
    bool hasClip = false;
    for (QQuickItem *ancestor = item->parentItem(); ancestor && ancestor != mapRoot;
         ancestor = ancestor->parentItem()) {
        if (!ancestor->clip()) continue;
        const QPointF topLeft = ancestor->mapToItem(mapRoot, QPointF(0, 0));
        const QRectF rect(topLeft.x(), topLeft.y(), ancestor->width(), ancestor->height());
        clipRect = hasClip ? clipRect.intersected(rect) : rect;
        hasClip = true;
    }

    auto *quickDoc =
        qobject_cast<QQuickTextDocument *>(te->property("textDocument").value<QObject *>());
    QTextDocument *doc = quickDoc ? quickDoc->textDocument() : nullptr;
    if (doc) {
        int pos = start;
        while (pos < end) {
            const QTextBlock block = doc->findBlock(pos);
            if (!block.isValid()) break;
            const int blockStart = block.position();
            const int blockEnd = blockStart + block.length();
            if (QTextLayout *layout = block.layout()) {
                for (int i = 0; i < layout->lineCount(); ++i) {
                    const QTextLine line = layout->lineAt(i);
                    if (!line.isValid()) continue;
                    const int lineStart = blockStart + line.textStart();
                    const int lineEnd = lineStart + line.textLength();
                    const int segStart = std::max(start, lineStart);
                    const int segEnd = std::min(end, lineEnd);
                    if (segEnd <= segStart) continue;
                    const int layoutStart = segStart - blockStart;
                    const int layoutEnd = segEnd - blockStart;
                    const qreal x1 = line.cursorToX(layoutStart);
                    const qreal x2 = line.cursorToX(layoutEnd);
                    const qreal width = std::abs(x2 - x1);
                    if (width <= 0.01) continue;
                    const QRectF cursor = positionToRectangle(te, segStart);
                    const qreal height = cursor.height() > 0.5 ? cursor.height() : line.height();
                    // RTL/双向文本 x2 < x1：以段首光标为右缘，向左取宽。
                    const qreal leftDelta = x2 < x1 ? x2 - x1 : 0.0;
                    const QRectF local(cursor.x() + leftDelta, cursor.y(), width, height);
                    const QPointF mapped = item->mapToItem(mapRoot, local.topLeft());
                    QRectF mappedRect(mapped, local.size());
                    if (hasClip) mappedRect = mappedRect.intersected(clipRect);
                    if (mappedRect.width() <= 0.01 || mappedRect.height() <= 0.01) continue;
                    out.append(mappedRect);
                }
            }
            if (blockEnd <= pos) break;
            pos = std::min(end, blockEnd);
        }
    }
    if (out.isEmpty()) {
        const QRectF first = positionToRectangle(te, start);
        const QRectF last = positionToRectangle(te, end - 1);
        if (first.height() > 0.5) {
            const qreal left = std::min(first.left(), last.left());
            const qreal right = std::max(first.right(), last.right());
            const QRectF local(left, first.y(), std::max<qreal>(right - left, 1.0), first.height());
            const QPointF mapped = item->mapToItem(mapRoot, local.topLeft());
            QRectF mappedRect(mapped, local.size());
            if (hasClip) mappedRect = mappedRect.intersected(clipRect);
            if (mappedRect.width() > 0.01 && mappedRect.height() > 0.01) out.append(mappedRect);
        }
    }
    return out;
}

QVariantList SelectionController::markGeometry(const QString &spansJson, int revision) const {
    Q_UNUSED(revision)
    QVariantList out;
    const QJsonDocument doc = QJsonDocument::fromJson(spansJson.toUtf8());
    if (!doc.isArray()) return out;
    QQuickItem *target = contentItem();
    if (!target) target = m_coordinateRoot.data();
    QRectF lastLine;
    bool hasLine = false;
    for (const auto &value : doc.array()) {
        const QList<QRectF> lines = anchorLineRects(value.toObject().toVariantMap(), target);
        for (const QRectF &line : lines) {
            hasLine = true;
            lastLine = line;
            out.append(QVariantMap{{QStringLiteral("kind"), QStringLiteral("line")},
                                   {QStringLiteral("x"), line.x()},
                                   {QStringLiteral("y"), line.y()},
                                   {QStringLiteral("width"), line.width()},
                                   {QStringLiteral("height"), line.height()}});
        }
    }
    if (hasLine) {
        out.append(QVariantMap{
            {QStringLiteral("kind"), QStringLiteral("bubble")},
            {QStringLiteral("x"), lastLine.right() - kMarkEndInset},
            {QStringLiteral("y"), lastLine.top() - kMarkBubbleOverhang},
            {QStringLiteral("width"), kMarkBubbleSize},
            {QStringLiteral("height"), kMarkBubbleSize},
        });
    }
    return out;
}

QVariantMap SelectionController::markAnchor(const QString &spansJson) const {
    QVariantMap out;
    const QJsonDocument doc = QJsonDocument::fromJson(spansJson.toUtf8());
    if (!doc.isArray()) return out;
    QQuickItem *root = m_coordinateRoot ? m_coordinateRoot.data() : contentItem();
    if (!root) return out;
    QRectF lastLine;
    bool hasLine = false;
    for (const auto &value : doc.array()) {
        const QList<QRectF> lines = anchorLineRects(value.toObject().toVariantMap(), root);
        if (lines.isEmpty()) continue;
        hasLine = true;
        lastLine = lines.last();
    }
    if (!hasLine) return out;
    const qreal left = lastLine.right() - kMarkEndInset;
    const qreal top = lastLine.top() - kMarkBubbleOverhang;
    out.insert(QStringLiteral("center"), left + kMarkBubbleSize / 2);
    out.insert(QStringLiteral("top"), top);
    out.insert(QStringLiteral("bottom"), top + kMarkBubbleSize);
    return out;
}

QVariantMap SelectionController::selectionBounds(const QVariantList &anchors) const {
    QVariantMap out;
    QQuickItem *root = m_coordinateRoot ? m_coordinateRoot.data() : contentItem();
    if (!root) return out;
    bool has = false;
    qreal x0 = 0;
    qreal y0 = 0;
    qreal x1 = 0;
    qreal y1 = 0;
    for (const QVariant &entry : anchors) {
        const QList<QRectF> lines = anchorLineRects(entry.toMap(), root);
        for (const QRectF &line : lines) {
            if (!has) {
                x0 = line.left();
                y0 = line.top();
                x1 = line.right();
                y1 = line.bottom();
                has = true;
                continue;
            }
            x0 = std::min(x0, line.left());
            y0 = std::min(y0, line.top());
            x1 = std::max(x1, line.right());
            y1 = std::max(y1, line.bottom());
        }
    }
    if (!has) return out;
    out.insert(QStringLiteral("center"), (x0 + x1) / 2);
    out.insert(QStringLiteral("top"), y0);
    out.insert(QStringLiteral("bottom"), y1);
    return out;
}

void SelectionController::noteGeometryChanged() { emit geometryChanged(); }

void SelectionController::finishDrag() {
    if (!m_dragging) return;
    const QList<Part> parts = selectionParts();
    if (parts.isEmpty()) {
        clearSelection();
        return;
    }
    const QVariantMap info = buildInfo(parts);
    if (info.isEmpty() || info.value(QStringLiteral("text")).toString().trimmed().isEmpty()) {
        clearSelection();
        return;
    }
    setDragging(false);
    setCurrent(info);
    emit selectionCommitted(info);
}

void SelectionController::cancelDrag() {
    if (!m_dragging) return;
    clearSelection();
}

void SelectionController::clearSelection() {
    clearHighlight();
    const bool had = m_dragging || m_hasCurrent;
    setDragging(false);
    if (m_dragStart.valid) {
        m_dragStart = DragPoint{};
        emit dragStartChanged();
    }
    if (m_dragCurrent.valid) {
        m_dragCurrent = DragPoint{};
        emit dragCurrentChanged();
    }
    clearCurrent();
    if (had) emit selectionCanceled();
}

QVariant SelectionController::describeCurrent() const {
    if (!m_hasCurrent) return {};
    return QVariantMap{
        {QStringLiteral("text"), m_current.value(QStringLiteral("text"))},
        {QStringLiteral("anchors"), m_current.value(QStringLiteral("anchors"))},
        {QStringLiteral("blockCount"), m_current.value(QStringLiteral("blockCount"))},
    };
}

QVariantMap SelectionController::copyCurrent() {
    const QList<Part> parts = selectionParts();
    if (parts.isEmpty()) return {};
    QStringList plainPieces;
    QStringList markdownPieces;
    bool hasMarkdown = false;
    for (const Part &part : parts) {
        const BlockPtr &block = part.block;
        if (!block || !block->te) continue;
        const QString plain = cleanText(getText(block->te.data(), part.start, part.end));
        plainPieces.append(plain);
        // markdown 面：格式化块（宿主经 markdownSource 注入 StreamDown 块源）
        // 且选区整块覆盖 → 块 markdown 源；部分块选区 → 块内选区纯文本
        const QString markdownSource = block->te.data()->property("markdownSource").toString();
        const bool fullCoverage = part.start == 0 && part.end >= textLength(block->te.data());
        if (!markdownSource.isEmpty() && fullCoverage) {
            markdownPieces.append(markdownSource);
            hasMarkdown = true;
        } else {
            markdownPieces.append(plain);
        }
    }
    if (plainPieces.isEmpty()) return {};
    const QString plain = plainPieces.join(QLatin1Char('\n'));
    const QString markdown = hasMarkdown ? markdownPieces.join(QLatin1Char('\n')) : QString();
    auto *mime = steer::boundary::qt::createQt<QMimeData>();
    mime->setText(plain);
    if (hasMarkdown) mime->setData(QStringLiteral("text/markdown"), markdown.toUtf8());
    if (QClipboard *clip = QGuiApplication::clipboard()) clip->setMimeData(mime);
    return QVariantMap{
        {QStringLiteral("text"), plain},
        {QStringLiteral("markdown"), markdown},
        {QStringLiteral("hasMarkdown"), hasMarkdown},
    };
}
