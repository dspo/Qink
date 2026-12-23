// transcript_image_provider_test：转录图片 image:// provider + 看图器开合位 + 缩放/平移
// 几何纯函数回归（issues-1222 #3 段三）。纯控制台，不依赖 QML 引擎。
//   A. provider：已登记 id 返回正确尺寸 QImage；未知 id 返回空；requested 缩放等比且
//      size 回填原图；LRU 逐出后返回空；parseRefs 坏 JSON → 空表。
//   B. ImageViewerState：open/indexFor/close/reset。
//   C. 几何：clampZoom 上下限与非法值；zoomAfterWheel 方向与有界；zoomAt 指针锚定点不动
//      （显式尺寸）；clampOffset 溢出夹取 / 未溢出归零；panBy；canPan。
#include <QBuffer>
#include <QCoreApplication>
#include <QImage>
#include <QSize>
#include <cmath>
#include <cstdio>
#include <cstdlib>

#include "ImageCache.h"
#include "ImageViewerGeometry.h"
#include "ImageViewerState.h"
#include "TranscriptImageProvider.h"

namespace {

int s_failures = 0;

void check(bool ok, const char *name) {
    std::printf("%s %s\n", ok ? "PASS" : "FAIL", name);
    if (!ok) ++s_failures;
}

bool near(double a, double b, double eps = 1e-6) { return std::abs(a - b) <= eps; }

using steer::thinking::ImageViewerState;
using steer::thinking::SteerAttach;
namespace geo = steer::thinking::viewer;

}  // namespace

int main(int argc, char *argv[]) {
    QCoreApplication app(argc, argv);
    auto &cache = steer::thinking::transcriptImageCache();
    cache.clear();
    SteerAttach provider;

    // ---- A. provider ----
    {
        QImage img(300, 200, QImage::Format_RGB32);
        img.fill(Qt::red);
        QByteArray png;
        QBuffer buf(&png);
        buf.open(QIODevice::WriteOnly);
        img.save(&buf, "PNG");
        const auto refA = cache.registerImage(QString::fromLatin1(png.toBase64()), "image/png");
        check(refA.has_value() && refA->width == 300 && refA->height == 200,
              "cache.register_png_header_probe");
        const QString idA = refA.value_or(steer::thinking::ImageRef{}).id;
        QSize size;
        const QImage full = provider.requestImage(idA, &size, QSize());
        check(!full.isNull() && full.size() == QSize(300, 200) && size == QSize(300, 200),
              "provider.full_size_and_size_outparam");
        // requested 缩到 ≤96：等比 → 96×64；size 仍回填原图
        QSize size2;
        const QImage thumb = provider.requestImage(idA, &size2, QSize(96, 96));
        check(!thumb.isNull() && thumb.width() == 96 && thumb.height() == 64 &&
                  size2 == QSize(300, 200),
              "provider.requested_scales_keep_aspect_size_outparam_original");
        // requested 比原图大 → 不放大
        const QImage big = provider.requestImage(idA, nullptr, QSize(1000, 1000));
        check(big.size() == QSize(300, 200), "provider.requested_larger_no_upscale");
        // 未知 id → 空
        QSize size3(1, 1);
        check(provider.requestImage("img:missing", &size3, QSize()).isNull() && size3.isEmpty(),
              "provider.unknown_id_empty");
        // 非图片字节：registerImage 不做内容校验（校验归业务层），探测失败记尺寸 0 仍登记；
        // provider 解码失败返回空图；未登记 id 同样返回空图
        const auto refBad = cache.registerImage(
            QString::fromLatin1(QByteArray("not an image").toBase64()), "image/png");
        check(refBad.has_value() && refBad->width == 0 && refBad->height == 0,
              "cache.non_image_bytes_registered_with_zero_size");
        check(
            provider.requestImage(refBad.value_or(steer::thinking::ImageRef{}).id, nullptr, QSize())
                .isNull(),
            "provider.undecodable_bytes_empty");
        check(provider.requestImage("img:unregistered", nullptr, QSize()).isNull(),
              "provider.unregistered_id_empty");
        // parseRefs
        const QVariantList refs = ImageViewerState::parseImageRefs(
            QString::fromUtf8(
                R"([{"id":"%1","mimeType":"image/png","width":300,"height":200,"byteLength":77},{"id":"bogus"}])")
                .arg(idA));
        check(refs.size() == 1 && refs.first().toMap().value("id").toString() == idA &&
                  refs.first().toMap().value("width").toInt() == 300,
              "state.parse_refs_filters_non_img_ids");
        check(ImageViewerState::parseImageRefs(QString()).isEmpty() &&
                  ImageViewerState::parseImageRefs("not json").isEmpty(),
              "state.parse_refs_bad_json_empty");
        // LRU：条目帽 64；每张字节不同（registerImage 按内容哈希去重，同字节只记一条）。
        // 现有 idA + 64 张新图 = 65 条，第 65 次登记逐出最久未访问者 idA。
        QString firstFill;
        for (std::size_t i = 0; i < steer::thinking::ImageCache::kMaxEntries; ++i) {
            const int n = static_cast<int>(i);
            QImage distinct(n + 2, 1, QImage::Format_RGB32);
            distinct.fill(QColor(n + 1, 0, 0));
            QByteArray bytes;
            QBuffer out(&bytes);
            out.open(QIODevice::WriteOnly);
            distinct.save(&out, "PNG");
            const auto ref =
                cache.registerImage(QString::fromLatin1(bytes.toBase64()), "image/png");
            check(ref.has_value(), "cache.register_distinct_fill");
            if (i == 0) firstFill = ref.value_or(steer::thinking::ImageRef{}).id;
        }
        check(cache.count() == steer::thinking::ImageCache::kMaxEntries,
              "cache.entry_cap_enforced");
        check(!cache.resolve(idA).has_value(), "cache.lru_evicts_oldest");
        check(cache.resolve(firstFill).has_value(), "cache.lru_keeps_recent");
        check(provider.requestImage(idA, nullptr, QSize()).isNull(),
              "provider.evicted_id_empty_after_lru");
    }

    // ---- B. ImageViewerState ----
    {
        ImageViewerState s;
        check(s.indexFor("u1") == ImageViewerState::kClosed, "state.closed_by_default");
        s.open("u1", 2);
        check(s.indexFor("u1") == 2, "state.open_sets_index");
        s.open("u1", 0);
        check(s.indexFor("u1") == 0, "state.reopen_updates_index");
        s.open("", 0);
        s.open("u9", -1);
        check(s.indexFor("u9") == ImageViewerState::kClosed, "state.invalid_open_ignored");
        s.close("u1");
        check(s.indexFor("u1") == ImageViewerState::kClosed, "state.close_clears");
        s.close("u1");  // no-op
        s.open("u2", 1);
        s.reset();
        check(s.indexFor("u2") == ImageViewerState::kClosed, "state.reset_closes_all");
    }

    // ---- C. 几何（pi-app 规格，显式尺寸验）----
    {
        // 舞台 400×300，图 200×150（zoom=1 恰好装下）
        const geo::Size viewport{400, 300};
        const geo::Size base{200, 150};
        check(near(geo::clampZoom(0.1), geo::kMinZoom) && near(geo::clampZoom(10), geo::kMaxZoom) &&
                  near(geo::clampZoom(1.5), 1.5),
              "geo.clamp_zoom_bounds");
        check(near(geo::clampZoom(std::nan("")), 1) && near(geo::clampZoom(HUGE_VAL * 10), 1),
              "geo.clamp_zoom_invalid_to_one");
        // 滚轮方向按 **Qt 约定**：angleDelta.y 上滚为正（+120/格；TerminalItem 同口径）→
        // 放大；下滚为负 → 缩小。有界。
        const double up = geo::zoomAfterWheel(1, 120);
        const double down = geo::zoomAfterWheel(1, -120);
        check(up > 1 && down < 1, "geo.wheel_direction_qt_up_is_zoom_in");
        // 温和增量触顶（exp(±1000) 溢出为 inf → clampZoom 按非法值回 1，与 pi-app 一致）
        check(near(geo::zoomAfterWheel(1, 5000), geo::kMaxZoom) &&
                  near(geo::zoomAfterWheel(1, -5000), geo::kMinZoom),
              "geo.wheel_bounded");
        check(near(geo::zoomAfterWheel(1, 1e300), 1) && near(geo::clampZoom(HUGE_VAL), 1),
              "geo.wheel_overflow_delta_falls_back_to_one");
        // 指数曲线：同样滚动量给同样缩放比（用不触顶的小增量）
        check(near(geo::zoomAfterWheel(2, 30) / 2, geo::zoomAfterWheel(1, 30)),
              "geo.wheel_exponential_consistent");
        // 桥接层（QML WheelHandler 实际走的路径）：wheelZoom 以 Qt angleDelta.y 为入参，
        // 上滚 +240 → 放大；下滚 -240 → 缩小。与 tst_TranscriptImages::test_wheelEventEndToEnd
        // 同一约定（两套测试此前共享了浏览器符号的错误假设，此处把桥接层也钉到 Qt 约定）。
        const QVariantMap zUp = ImageViewerState::wheelZoom(
            QVariantMap{{"zoom", 1.0}, {"offsetX", 0.0}, {"offsetY", 0.0}}, 240, 0, 200.0, 150.0,
            800.0, 600.0, 400.0, 300.0);
        const QVariantMap zDown = ImageViewerState::wheelZoom(
            QVariantMap{{"zoom", 1.0}, {"offsetX", 0.0}, {"offsetY", 0.0}}, -240, 0, 200.0, 150.0,
            800.0, 600.0, 400.0, 300.0);
        check(zUp.value("zoom").toDouble() > 1 && zDown.value("zoom").toDouble() < 1,
              "bridge.wheelZoom_qt_up_is_zoom_in");
        // 溢出：zoom=1 图装得下 → 0；zoom=4 夹到 3 → (600-400)/2=100, (450-300)/2=75
        const geo::Size noFlow = geo::overflowOf(1, base, viewport);
        const geo::Size flow = geo::overflowOf(geo::kMaxZoom, base, viewport);
        check(near(noFlow.width, 0) && near(noFlow.height, 0), "geo.overflow_zero_when_fits");
        check(near(flow.width, 100) && near(flow.height, 75), "geo.overflow_at_max_zoom");
        // clampOffset：溢出夹取；未溢出轴归零
        const geo::Point c1 = geo::clampOffset({500, -500}, geo::kMaxZoom, base, viewport);
        check(near(c1.x, 100) && near(c1.y, -75), "geo.clamp_offset_to_overflow");
        const geo::Point c2 = geo::clampOffset({50, 50}, 1, base, viewport);
        check(near(c2.x, 0) && near(c2.y, 0), "geo.clamp_offset_zero_when_fits");
        // 坐标系：舞台中心为原点。锚在中心 (0,0)：zoom 1→3 居中图 offset 仍 0
        const geo::ZoomState s0 = geo::kInitial;
        const geo::ZoomState z1 = geo::zoomAt(s0, 3, {0, 0}, base, viewport);
        check(near(z1.zoom, 3) && near(z1.offsetX, 0) && near(z1.offsetY, 0),
              "geo.zoom_at_center_keeps_center");
        // 锚在舞台中心偏左上 (-100,-75)：该点当前对应图像点 (-100,-75)/1；zoom=3 后期望
        // offset = -100 - (-100)*3 = 200, -75 - (-75)*3 = 150；溢出限 ±100/±75 → 夹到 (100,75)
        const geo::ZoomState z2 = geo::zoomAt(s0, 3, {-100, -75}, base, viewport);
        check(near(z2.offsetX, 100) && near(z2.offsetY, 75), "geo.zoom_at_anchor_then_clamp");
        // 锚定点不越界时精确不动：zoom 1→1.5，锚 (-100,-75)，1.5×200=300<400、1.5×150=225<300
        // → 不溢出 → offset 归零（装得下的图不允许平移）
        const geo::ZoomState z3 = geo::zoomAt(s0, 1.5, {-100, -75}, base, viewport);
        check(near(z3.offsetX, 0) && near(z3.offsetY, 0) && near(z3.zoom, 1.5),
              "geo.zoom_at_no_overflow_offset_zero");
        // 大图 800×600，zoom 1→2，锚 (200,150)：图像点 (200,150)；offset = 200-400=-200,
        // 150-300=-150；溢出 (1600-400)/2=600、(1200-300)/2=450 → 不夹 → (-200,-150)
        const geo::Size big{800, 600};
        const geo::ZoomState z4 = geo::zoomAt(geo::kInitial, 2, {200, 150}, big, viewport);
        check(near(z4.offsetX, -200) && near(z4.offsetY, -150),
              "geo.zoom_at_anchor_exact_when_room");
        // 锚点验证：新状态下舞台点 (200,150) 对应图像点 = ((200-(-200))/2, (150-(-150))/2) = (200,150)
        check(near((200 - z4.offsetX) / z4.zoom, 200) && near((150 - z4.offsetY) / z4.zoom, 150),
              "geo.anchor_point_maps_to_same_image_pixel");
        // panBy：在 z4 基础上拖 (+50,+50) → (-150,-100)；拖出界夹取
        const geo::ZoomState p1 = geo::panBy(z4, {50, 50}, big, viewport);
        check(near(p1.offsetX, -150) && near(p1.offsetY, -100), "geo.pan_by_applies_delta");
        const geo::ZoomState p2 = geo::panBy(z4, {5000, 5000}, big, viewport);
        check(near(p2.offsetX, 600) && near(p2.offsetY, 450), "geo.pan_by_clamps_to_bounds");
        // canPan
        check(!geo::canPan(1, base, viewport) && geo::canPan(3, base, viewport), "geo.can_pan");
    }

    cache.clear();
    std::printf("%s\n", s_failures == 0 ? "ALL PASS" : "FAILURES");
    return s_failures == 0 ? 0 : 1;
}
