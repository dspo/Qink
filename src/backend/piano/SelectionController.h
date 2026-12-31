#pragma once

#include <QtQml/qqmlregistration.h>

#include <QJSValue>
#include <QList>
#include <QObject>
#include <QPointF>
#include <QPointer>
#include <QQuickItem>
#include <QRectF>
#include <QString>
#include <QVariant>
#include <QVariantList>
#include <QVariantMap>
#include <memory>

class QJSEngine;

// 跨 delegate 选区控制器（原 Steer/piano/annotate/SelectionController.qml
// 迁入 C++ QML 类型）。
//
// 契约面保持：blocks / dragStart / dragCurrent / selectedItems / current /
// registeredCount 属性，registerBlock/unregisterBlock/refreshBlocks/
// beginFromItem/updateFromItem/beginAtMeta/updateAtMeta/finishDrag/cancelDrag/
// clearSelection/describeCurrent/copyCurrent 方法，以及三条选区信号。
// 文本面经 Qt Quick TextEdit Q_INVOKABLE（positionAt/getText/positionToRectangle/
// select/deselect）驱动；几何面走 QQuickItem mapToItem。跨块拖选按登记表与
// fixture selectableBlock 遍历合流，排序/吸附/并集锚点语义与原 QML 单源一致。
//
// 拷贝面（Piano 二期 #7）：copyCurrent 按阅读顺序（refreshBlocks 的 top/left
// 排序）拼接当前选区写系统剪贴板——text/plain 必有；te 暴露非空 markdownSource
// 且选区整块覆盖（格式化块：标题/代码/数学等）时按块 markdown 源产出
// text/markdown，部分块选区按块内选区纯文本。返回 {text, markdown,
// hasMarkdown} 供调用方回显，无选区返回空表且不动剪贴板。
class SelectionController : public QObject {
    Q_OBJECT
    QML_ELEMENT

    Q_PROPERTY(QObject *listView READ listView WRITE setListView NOTIFY listViewChanged)
    Q_PROPERTY(QQuickItem *coordinateRoot READ coordinateRoot WRITE setCoordinateRoot NOTIFY
                   coordinateRootChanged)
    Q_PROPERTY(bool dragging READ dragging NOTIFY draggingChanged)
    Q_PROPERTY(QVariantList blocks READ blocks NOTIFY blocksChanged)
    Q_PROPERTY(QJSValue dragStart READ dragStart NOTIFY dragStartChanged)
    Q_PROPERTY(QJSValue dragCurrent READ dragCurrent NOTIFY dragCurrentChanged)
    Q_PROPERTY(QVariantList selectedItems READ selectedItems NOTIFY selectedItemsChanged)
    Q_PROPERTY(QJSValue current READ current NOTIFY currentChanged)
    Q_PROPERTY(int registeredCount READ registeredCount NOTIFY registeredCountChanged)

public:
    explicit SelectionController(QObject *parent = nullptr);

    QObject *listView() const;
    void setListView(QObject *listView);
    QQuickItem *coordinateRoot() const;
    void setCoordinateRoot(QQuickItem *coordinateRoot);
    bool dragging() const;
    QVariantList blocks() const;
    QJSValue dragStart() const;
    QJSValue dragCurrent() const;
    QVariantList selectedItems() const;
    QJSValue current() const;
    int registeredCount() const;

    Q_INVOKABLE void registerBlock(const QVariantMap &meta);
    Q_INVOKABLE void unregisterBlock(const QVariantMap &meta);
    Q_INVOKABLE QVariantList refreshBlocks();
    Q_INVOKABLE void beginFromItem(QObject *item, qreal x, qreal y);
    Q_INVOKABLE void updateFromItem(QObject *item, qreal x, qreal y);
    Q_INVOKABLE bool beginAtMeta(const QString &rowId, const QString &blockId, qreal charPos);
    Q_INVOKABLE bool updateAtMeta(const QString &rowId, const QString &blockId, qreal charPos);
    Q_INVOKABLE void finishDrag();
    Q_INVOKABLE void cancelDrag();
    Q_INVOKABLE void clearSelection();
    // 可滚动/换行的可选文本块几何变化时通知标记层重算（CodeCard 内滚动等）。
    Q_INVOKABLE void noteGeometryChanged();
    Q_INVOKABLE QVariant describeCurrent() const;
    Q_INVOKABLE QVariantMap copyCurrent();
    Q_INVOKABLE QString linkAt(QObject *textEdit, qreal x, qreal y) const;
    // 批注标记几何（坐标相对 list.contentItem，随内容滚动）：返回线段与气泡
    // 图元列表 [{kind:"line"|"bubble", x, y, width, height}]；锚点解析不上时
    // 安静跳过（不画错位）。revision 仅用于 QML 绑定重算依赖。
    Q_INVOKABLE QVariantList markGeometry(const QString &spansJson, int revision) const;
    // 同锚点气泡在 coordinateRoot 视口坐标的锚点 {center, top, bottom}；无则空表。
    Q_INVOKABLE QVariantMap markAnchor(const QString &spansJson) const;
    // 选区锚点集合的并集包围盒（coordinateRoot 视口坐标）：{center, top, bottom}；
    // 新增编辑卡定位用（真实行矩形，避免用光标矩形导致的上下偏移）。
    Q_INVOKABLE QVariantMap selectionBounds(const QVariantList &anchors) const;

signals:
    void listViewChanged();
    void coordinateRootChanged();
    void draggingChanged();
    void blocksChanged();
    void dragStartChanged();
    void dragCurrentChanged();
    void selectedItemsChanged();
    void currentChanged();
    void registeredCountChanged();
    void selectionUpdated();
    void selectionCommitted(const QVariantMap &info);
    void selectionCanceled();
    void geometryChanged();

private:
    struct Block {
        QPointer<QObject> te;
        QPointer<QQuickItem> item;
        QString rowId;
        QString blockId;
        qreal top = 0;
        qreal left = 0;
        qreal bottom = 0;
        qreal right = 0;
    };
    using BlockPtr = std::shared_ptr<Block>;

    struct DragPoint {
        BlockPtr block;
        qreal pos = 0;
        bool valid = false;
    };

    struct Part {
        BlockPtr block;
        int start = 0;
        int end = 0;
    };

    struct Registered {
        QPointer<QObject> textEdit;
        QString rowId;
        QString blockId;
    };

    QQuickItem *contentItem() const;
    void setDragging(bool value);
    void setCurrent(const QVariantMap &info);
    void clearCurrent();

    QVariantMap blockToMap(const Block &block) const;
    QVariantMap dragPointToMap(const DragPoint &point) const;
    QJSValue toJs(const QVariant &value) const;

    void pruneRefs(QObject *te);
    void collectSelectable(QQuickItem *node, QList<QObject *> &out) const;
    bool teAlive(const QPointer<QObject> &te) const;
    int textLength(QObject *te) const;
    int clampPos(const Block &block, qreal pos) const;
    int charAt(const Block &block, const QPointF &pt) const;
    BlockPtr blockAt(const QPointF &pt) const;
    BlockPtr nearestBlock(const QPointF &pt) const;
    BlockPtr findMeta(const QString &rowId, const QString &blockId) const;
    QList<Part> selectionParts() const;
    void applyHighlight(const QList<Part> &parts);
    void applyDrag();
    void clearHighlight();
    void startDrag(const BlockPtr &block, qreal pos);
    QVariantMap buildInfo(const QList<Part> &parts) const;
    QList<QRectF> anchorLineRects(const QVariantMap &anchor, QQuickItem *mapRoot) const;

    static QObject *objectFromVariant(const QVariant &value);
    static QString cleanText(const QString &text);
    static int jsRound(qreal value);

    int positionAt(QObject *te, qreal x, qreal y) const;
    QRectF positionToRectangle(QObject *te, int pos) const;
    QString getText(QObject *te, int start, int end) const;
    void selectText(QObject *te, int start, int end) const;
    void deselectText(QObject *te) const;

    QPointer<QObject> m_listView;
    QPointer<QQuickItem> m_coordinateRoot;
    bool m_dragging = false;
    QList<BlockPtr> m_blocks;
    DragPoint m_dragStart;
    DragPoint m_dragCurrent;
    QList<QPointer<QObject>> m_selectedItems;
    bool m_hasCurrent = false;
    QVariantMap m_current;
    QList<Registered> m_registered;
};
