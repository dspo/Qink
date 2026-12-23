#pragma once

#include <QtQml/qqmlregistration.h>
#include <QtQuick/qquickimageprovider.h>

#include <QImage>
#include <QObject>
#include <QSize>
#include <QString>

class QQmlEngine;
class QJSEngine;

// 转录图片 image:// provider（issues-1222 #3 段三，A）。
//
// 注册：QQuickImageProvider 派生类带 QML_ELEMENT → Qt 按类名自动登记为 image provider，
// scheme 经 Qt 小写化 = "steerattach"（类名 SteerAttach；Qt 对 image:// scheme 大小写不敏感
// 且内部小写——实测 `image://steerAttach/` 会报 Invalid image provider）。QML 侧
// Image.source = "image://steerattach/<id>"。steer_qmltest_runner 手写注册面须显式
// addImageProvider("steerattach")。
//
// 数据流：TranscriptStore 在主线程把 user 行图片登记进 ImageCache 得到引用
// {id,mimeType,width,height,byteLength}（行快照 imagesJson）；Qt 在**图像加载线程**调
// requestImage(id)，经 ImageCache::resolve(id) 直读字节（评审 th_5CAEPW 裁定：ImageCache
// 内部互斥、任意线程可调，是进程内图片字节的**唯一**副本——本 provider 不再持副本表、
// 不做第二次 base64 解码）。
//
// 线程模型：resolve 在锁内只做 hash 查找 + 访问序搬运 + 隐式共享拷贝（常数时间）；
// 解码/缩放在解锁后做，不阻塞主线程登记。逐出由 ImageCache 的 LRU（64 张 / 128 MiB）
// 统一裁决：逐出后 requestImage 返回空 QImage，QML 侧按「图片不可用」占位渲染。
//
// 缩略图：requested 有效时按 Qt::SmoothTransformation 等比缩到 ≤ requested（不把 2048px
// 原图整张交给 Image 元素）；size 回填原图尺寸。无 requested 时返回原图尺寸。
namespace steer::thinking {

class SteerAttach : public QQuickImageProvider {
    Q_OBJECT
    QML_ELEMENT

public:
    SteerAttach();
    ~SteerAttach() override;

    QImage requestImage(const QString &id, QSize *size, const QSize &requested) override;
};

}  // namespace steer::thinking
