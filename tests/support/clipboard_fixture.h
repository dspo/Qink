#pragma once

#include <QClipboard>
#include <QGuiApplication>
#include <QImage>
#include <QMimeData>
#include <QObject>
#include <QUrl>

#include "boundary/qt_ownership.h"

// ClipboardFixture：qmltest 剪贴板夹具（仅测试支持面，不进生产目标）。
//
// 背景：Composer 的 ⌘V 粘贴仲裁（ImageAttachment.arbitratePaste）读系统剪贴板的
// QMimeData——hasImage / hasUrls / hasText 三路判定。QML 无法直接构造 QImage 也不能写
// urls，而「图文混贴」门控回归（文本 + 图同时在剪贴板）正是这三路同时为真的形态。
// 本夹具以 QML 单例暴露写入缝，让 qmltest 能造出确定性的剪贴板快照。
//
// 形态与 image_attachment_test.cpp 的 setClipboardImage 同款：setText + setImageData
// 两路并存（非表格文本，arbitratePaste 判 "image"）。
namespace steer::test {

class ClipboardFixture : public QObject {
    Q_OBJECT
public:
    // 图文混贴：text 进编辑器（引擎粘贴取 clipboard()->text()），image 触发仲裁挂附件。
    Q_INVOKABLE void setTextAndImage(const QString &text, const QString &imagePath) {
        auto *mime = steer::boundary::qt::createQt<QMimeData>();
        mime->setText(text);
        const QImage image(imagePath);
        if (!image.isNull()) mime->setImageData(image);
        QGuiApplication::clipboard()->setMimeData(mime);  // 剪贴板接管所有权
    }
    // 选区拷贝读缝（tst_AnnotateSelection ⌘C / 菜单拷贝断言）：
    // text() = text/plain 面；markdown() = text/markdown 面（无则空串）
    Q_INVOKABLE QString text() const { return QGuiApplication::clipboard()->text(); }
    Q_INVOKABLE QString markdown() const {
        const QMimeData *mime = QGuiApplication::clipboard()->mimeData();
        return mime != nullptr && mime->hasFormat(QStringLiteral("text/markdown"))
                   ? QString::fromUtf8(mime->data(QStringLiteral("text/markdown")))
                   : QString();
    }
    Q_INVOKABLE void clear() { QGuiApplication::clipboard()->clear(); }
};

}  // namespace steer::test
