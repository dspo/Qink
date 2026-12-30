// SelectionController::copyCurrent 单测（Piano 二期 #7）：选区拼接语义。
// 契约：按阅读顺序（refreshBlocks 的 top/left 排序）拼接 text/plain；
// te 暴露非空 markdownSource 且选区整块覆盖时该块按 markdown 源产出
// text/markdown 面；部分块选区按块内选区纯文本；无选区返回空表且不动剪贴板。
// 文本面以 FakeEdit（QQuickItem + text/length/markdownSource 属性 + getText
// Q_INVOKABLE）满足控制器经 QMetaObject 的反射调用面（与 Qt Quick TextEdit
// 同形子集：length/text 属性、getText(start,end) 方法）。
#include <QClipboard>
#include <QGuiApplication>
#include <QMimeData>
#include <QQuickItem>
#include <QSignalSpy>
#include <QVariantMap>
#include <QtTest/QtTest>
#include <memory>
#include <utility>

#include "SelectionController.h"

namespace {

// 控制器反射面最小实现：readOnly TextEdit 的 length/text/getText 子集
class FakeEdit : public QQuickItem {
    Q_OBJECT
    Q_PROPERTY(QString text READ text CONSTANT)
    Q_PROPERTY(int length READ length CONSTANT)
    Q_PROPERTY(QString markdownSource READ markdownSource CONSTANT)

public:
    explicit FakeEdit(QString text, QString markdownSource = QString(),
                      QQuickItem *parent = nullptr)
        : QQuickItem(parent),
          m_text(std::move(text)),
          m_markdownSource(std::move(markdownSource)) {}

    QString text() const { return m_text; }
    int length() const { return static_cast<int>(m_text.size()); }
    QString markdownSource() const { return m_markdownSource; }
    Q_INVOKABLE QString getText(int start, int end) const { return m_text.mid(start, end - start); }

private:
    QString m_text;
    QString m_markdownSource;
};

// contentItem 属性宿主（控制器经 listView->property("contentItem") 取坐标根）
class FakeList : public QObject {
    Q_OBJECT
    Q_PROPERTY(QQuickItem *contentItem READ contentItem CONSTANT)

public:
    explicit FakeList(QQuickItem *content, QObject *parent = nullptr)
        : QObject(parent), m_content(content) {}
    QQuickItem *contentItem() const { return m_content; }

private:
    QQuickItem *m_content;
};

QVariantMap blockMeta(const QString &rowId, const QString &blockId, QObject *te) {
    return QVariantMap{
        {QStringLiteral("rowId"), rowId},
        {QStringLiteral("blockId"), blockId},
        {QStringLiteral("textEdit"), QVariant::fromValue<QObject *>(te)},
    };
}

}  // namespace

class SelectionCopyTest : public QObject {
    Q_OBJECT

private slots:
    void plainJoinAcrossBlocks();
    void markdownFaceForFormattedBlocks();
    void noSelectionLeavesClipboardAlone();
    void zeroWidthPlaceholderFiltered();

private:
    // 三块装配（纵向排布，阅读顺序 top 升序）：e1 纯段落（无 markdown 源）/
    // e2 纯段落 / e3 纯段落。拖拽面：beginAtMeta(r1,b1,0) → updateAtMeta。
    struct Fixture {
        SelectionController controller;
        QQuickItem content;
        FakeList list{&content};
        FakeEdit e1{QStringLiteral("hello world")};
        FakeEdit e2{QStringLiteral("title")};
        FakeEdit e3{QStringLiteral("partial text")};
    };

    static std::unique_ptr<Fixture> makeFixture() {
        auto fx = std::make_unique<Fixture>();
        fx->e1.setParent(&fx->content);
        fx->e1.setPosition(QPointF(0, 0));
        fx->e1.setSize(QSizeF(200, 20));
        fx->e2.setParent(&fx->content);
        fx->e2.setPosition(QPointF(0, 28));
        fx->e2.setSize(QSizeF(200, 20));
        fx->e3.setParent(&fx->content);
        fx->e3.setPosition(QPointF(0, 56));
        fx->e3.setSize(QSizeF(200, 20));
        fx->controller.setListView(&fx->list);
        fx->controller.setCoordinateRoot(&fx->content);
        fx->controller.registerBlock(blockMeta("r1", "b1", &fx->e1));
        fx->controller.registerBlock(blockMeta("r2", "b2", &fx->e2));
        fx->controller.registerBlock(blockMeta("r3", "b3", &fx->e3));
        fx->controller.refreshBlocks();
        return fx;
    }
};

void SelectionCopyTest::plainJoinAcrossBlocks() {
    const auto fx = makeFixture();
    QSignalSpy committedSpy(&fx->controller, &SelectionController::selectionCommitted);
    QVERIFY(fx->controller.beginAtMeta("r1", "b1", 0));
    QVERIFY(fx->controller.updateAtMeta("r2", "b2", 3));
    fx->controller.finishDrag();
    QCOMPARE(committedSpy.count(), 1);

    // 块 markdownSource 全空（FakeEdit 缺省空串）→ 纯文本拼接，无 markdown 面
    const QVariantMap out = fx->controller.copyCurrent();
    QCOMPARE(out.value(QStringLiteral("text")).toString(), QStringLiteral("hello world\ntit"));
    QCOMPARE(out.value(QStringLiteral("hasMarkdown")).toBool(), false);
    QCOMPARE(out.value(QStringLiteral("markdown")).toString(), QString());
    QCOMPARE(QGuiApplication::clipboard()->text(), QStringLiteral("hello world\ntit"));
}

void SelectionCopyTest::markdownFaceForFormattedBlocks() {
    const auto fx = makeFixture();
    // e2 换标题块（markdown 源 "## 标题行"）
    fx->controller.unregisterBlock(blockMeta("r2", "b2", &fx->e2));
    FakeEdit heading(QStringLiteral("标题行"), QStringLiteral("## 标题行"));
    heading.setParent(&fx->content);
    heading.setPosition(QPointF(0, 28));
    heading.setSize(QSizeF(200, 20));
    fx->controller.registerBlock(blockMeta("r2", "b2h", &heading));
    fx->controller.refreshBlocks();

    // e1 整块（0..length）+ 标题整块 + e3 部分块（0..7 "partial"）
    QVERIFY(fx->controller.beginAtMeta("r1", "b1", 0));
    QVERIFY(fx->controller.updateAtMeta("r3", "b3", 7));
    fx->controller.finishDrag();

    const QVariantMap out = fx->controller.copyCurrent();
    QCOMPARE(out.value(QStringLiteral("text")).toString(),
             QStringLiteral("hello world\n标题行\npartial"));
    QCOMPARE(out.value(QStringLiteral("hasMarkdown")).toBool(), true);
    QCOMPARE(out.value(QStringLiteral("markdown")).toString(),
             QStringLiteral("hello world\n## 标题行\npartial"));
    const QMimeData *mime = QGuiApplication::clipboard()->mimeData();
    QVERIFY(mime != nullptr);
    QVERIFY(mime->hasFormat(QStringLiteral("text/markdown")));
    QCOMPARE(QString::fromUtf8(mime->data(QStringLiteral("text/markdown"))),
             QStringLiteral("hello world\n## 标题行\npartial"));
    QCOMPARE(mime->text(), QStringLiteral("hello world\n标题行\npartial"));
}

void SelectionCopyTest::noSelectionLeavesClipboardAlone() {
    const auto fx = makeFixture();
    QGuiApplication::clipboard()->setText(QStringLiteral("sentinel"));
    const QVariantMap out = fx->controller.copyCurrent();
    QVERIFY(out.isEmpty());
    QCOMPARE(QGuiApplication::clipboard()->text(), QStringLiteral("sentinel"));
}

void SelectionCopyTest::zeroWidthPlaceholderFiltered() {
    SelectionController controller;
    QQuickItem content;
    FakeList list{&content};
    FakeEdit edit(QStringLiteral("\u200Bhello\u200B"));
    edit.setParent(&content);
    edit.setSize(QSizeF(200, 20));
    controller.setListView(&list);
    controller.setCoordinateRoot(&content);
    controller.registerBlock(blockMeta("r", "b", &edit));
    controller.refreshBlocks();
    QVERIFY(controller.beginAtMeta("r", "b", 0));
    QVERIFY(controller.updateAtMeta("r", "b", edit.length()));
    controller.finishDrag();
    const QVariantMap out = controller.copyCurrent();
    QCOMPARE(out.value(QStringLiteral("text")).toString(), QStringLiteral("hello"));
    QCOMPARE(QGuiApplication::clipboard()->text(), QStringLiteral("hello"));

    // 只有占位符的选区不提交（cleanText 后为空）
    SelectionController onlyController;
    QQuickItem onlyContent;
    FakeList onlyList{&onlyContent};
    FakeEdit onlyEdit(QStringLiteral("\u200B"));
    onlyEdit.setParent(&onlyContent);
    onlyEdit.setSize(QSizeF(200, 20));
    onlyController.setListView(&onlyList);
    onlyController.setCoordinateRoot(&onlyContent);
    onlyController.registerBlock(blockMeta("r", "b", &onlyEdit));
    onlyController.refreshBlocks();
    QSignalSpy committedSpy(&onlyController, &SelectionController::selectionCommitted);
    QVERIFY(onlyController.beginAtMeta("r", "b", 0));
    QVERIFY(onlyController.updateAtMeta("r", "b", onlyEdit.length()));
    onlyController.finishDrag();
    QCOMPARE(committedSpy.count(), 0);
}

QTEST_MAIN(SelectionCopyTest)
#include "selection_copy_test.moc"
