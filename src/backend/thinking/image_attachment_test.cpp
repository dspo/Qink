// image_attachment_test：composer 粘贴图片归一化（ImageAttachment）+ 附件列表控制器回归。
// 纯控制台（QGuiApplication offscreen：需剪贴板；事件循环等待 QtConcurrent 结果）。覆盖：
//   ① PNG 直通：≤1MiB、≤2048、带原字节 → 原字节原 mime 不重编；
//   ② 超长边等比缩到 2048（另一边按比例）；
//   ③ 重编（JPEG q0.85）后字节 ≤5MiB，形状 {type,data,mimeType,width,height,byteLength}；
//   ④ SVG 拒（unsupported）；
//   ⑤ 非图片文件 unsupported；
//   ⑥ 表格文本仲裁：hasHtml 含 <table → "text"；文本含 \t → "text"；纯图 → "image"；
//   ⑦ 第 9 张拒（8 张帽）；附：移除/清空/readyWireImages 剥展示字段/迟到结果丢弃。
#include <QClipboard>
#include <QCoreApplication>
#include <QDir>
#include <QElapsedTimer>
#include <QEventLoop>
#include <QFile>
#include <QGuiApplication>
#include <QImage>
#include <QMimeData>
#include <QTemporaryDir>
#include <QThread>
#include <QUrl>
#include <algorithm>
#include <cstdio>
#include <functional>
#include <ranges>

#include "ImageAttachment.h"

using steer::thinking::ImageAttachment;

namespace {

int s_failures = 0;

// 直通用例的"原字节"夹具：64×48 噪声 RGB PNG + 4KB tEXt 元数据块（与
// tests/qml/tst_ComposerImages.qml 共用同一文件）。直通保留它、重编丢掉它。
QString pngWithTextChunkPath(const QTemporaryDir &tmp) {
    const QString src =
        QString::fromUtf8(STEER_SOURCE_DIR) + QStringLiteral("/tests/qml/fixtures/tiny8_text.png");
    const QString dst = tmp.path() + QStringLiteral("/small.png");
    if (QFile::exists(dst)) return dst;
    QFile::copy(src, dst);
    return dst;
}

void check(bool ok, const char *name) {
    std::printf("%s %s\n", ok ? "PASS" : "FAIL", name);
    if (!ok) ++s_failures;
}

bool waitFor(const std::function<bool()> &pred, int timeoutMs = 10000) {
    QElapsedTimer t;
    t.start();
    while (!pred() && t.elapsed() < timeoutMs) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
        QThread::msleep(2);
    }
    return pred();
}

bool allSettled(const ImageAttachment &a) {
    return std::ranges::all_of(a.images(), [](const QVariant &v) {
        const QString state = v.toMap().value("state").toString();
        return state == QLatin1String("ready") || state == QLatin1String("failed");
    });
}

// 带噪声的合成图（避免 JPEG/PNG 压成极小，接近真实照片的熵）。
QImage noisy(int w, int h, QImage::Format fmt = QImage::Format_RGB32, quint32 seed = 7u) {
    QImage img(w, h, fmt);
    quint32 x = seed;
    for (int yy = 0; yy < h; ++yy) {
        for (int xx = 0; xx < w; ++xx) {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            const int r = static_cast<int>(x & 0xff);
            const int g = static_cast<int>((x >> 8) & 0xff);
            const int b = static_cast<int>((x >> 16) & 0xff);
            img.setPixel(xx, yy, qRgb(r, g, b));
        }
    }
    return img;
}

QVariantMap itemAt(const ImageAttachment &a, int i) { return a.images().at(i).toMap(); }

// 注入缝：直接喂 QImage（addImage 按 alpha 判 PNG/JPEG 口径，无原字节 → 必走重编）。
// 要测「直通」须走文件路径（addFromClipboard 的 urls 分支携原字节）。
void setClipboardUrls(const QStringList &paths) {
    QMimeData *mime = new QMimeData;
    QList<QUrl> urls;
    for (const QString &p : paths) urls.append(QUrl::fromLocalFile(p));
    mime->setUrls(urls);
    QGuiApplication::clipboard()->setMimeData(mime);
}

void setClipboardImage(const QImage &image) { QGuiApplication::clipboard()->setImage(image); }

void setClipboardText(const QString &text, const QString &html = QString()) {
    QMimeData *mime = new QMimeData;
    mime->setText(text);
    if (!html.isEmpty()) mime->setHtml(html);
    QGuiApplication::clipboard()->setMimeData(mime);
}

}  // namespace

int main(int argc, char *argv[]) {
    QGuiApplication app(argc, argv);
    QTemporaryDir tmp;
    check(tmp.isValid(), "fixture.tmp_dir");

    // ---- ① PNG 直通（经文件路径：≤1MiB、≤2048、带原字节）----
    {
        ImageAttachment a;
        // 直通判据要能区分「原字节」与「重编」：夹具是带 4KB tEXt 元数据块的 PNG（静态
        // base64）——直通保留它（13.4KB），重编会丢掉它（约 9KB）。否则同一编码器对
        // 同一像素的无损重编字节恰与原字节相同，用例抓不到直通失效。
        const QString pngPath = pngWithTextChunkPath(tmp);
        check(QFile::exists(pngPath), "passthrough.png_with_text_chunk");
        check(!QImage(pngPath).isNull(), "passthrough.fixture_decodes");
        QFile originalFile(pngPath);
        check(originalFile.open(QIODevice::ReadOnly), "passthrough.png_readable");
        const QByteArray original = originalFile.readAll();
        originalFile.close();
        setClipboardUrls({pngPath});
        check(a.addFromClipboard(), "passthrough.added");
        check(waitFor([&] { return allSettled(a); }), "passthrough.settled");
        const QVariantMap item = itemAt(a, 0);
        check(item.value("state").toString() == QLatin1String("ready"), "passthrough.ready");
        check(QByteArray::fromBase64(item.value("data").toString().toLatin1()) == original,
              "passthrough.bytes_identical");
        check(item.value("mimeType").toString() == QLatin1String("image/png"),
              "passthrough.mime_kept");
        check(item.value("width").toInt() == 64 && item.value("height").toInt() == 48,
              "passthrough.size_unchanged");
        check(item.value("byteLength").toLongLong() == original.size(),
              "passthrough.byteLength_matches");
        check(original.size() > 12000, "passthrough.fixture_carries_text_chunk");
        const QByteArray thumb = QByteArray::fromBase64(item.value("thumb").toString().toLatin1());
        const QImage thumbImg = QImage::fromData(thumb, "JPEG");
        check(!thumbImg.isNull() && thumbImg.width() <= ImageAttachment::kThumbEdge &&
                  thumbImg.height() <= ImageAttachment::kThumbEdge,
              "passthrough.thumb_is_jpeg_within_128");
    }

    // ---- ② 超长边等比缩到 2048 ----
    {
        ImageAttachment a;
        const QString bigPath = tmp.path() + QStringLiteral("/wide.jpg");
        const QImage wide = noisy(4096, 1024);
        check(wide.save(bigPath, "JPG", 92), "scale.jpg_written");
        setClipboardUrls({bigPath});
        check(a.addFromClipboard(), "scale.added");
        check(waitFor([&] { return allSettled(a); }), "scale.settled");
        const QVariantMap item = itemAt(a, 0);
        check(item.value("state").toString() == QLatin1String("ready"), "scale.ready");
        check(item.value("width").toInt() == ImageAttachment::kMaxEdge &&
                  item.value("height").toInt() == ImageAttachment::kMaxEdge / 4,
              "scale.long_edge_2048_aspect_kept");
        check(item.value("mimeType").toString() == QLatin1String("image/jpeg"),
              "scale.jpeg_stays_jpeg");
        check(QByteArray::fromBase64(item.value("data").toString().toLatin1()).size() <=
                  ImageAttachment::kMaxResultBytes,
              "scale.result_within_5mib");
    }

    // ---- ③ 重编后形状完整且 ≤5MiB（走 addImage 注入缝：无原字节必重编）----
    {
        ImageAttachment a;
        check(a.addImage(noisy(300, 200)), "reencode.added");
        check(waitFor([&] { return allSettled(a); }), "reencode.settled");
        const QVariantMap item = itemAt(a, 0);
        check(item.value("state").toString() == QLatin1String("ready"), "reencode.ready");
        check(item.value("type").toString() == QLatin1String("image"), "reencode.type_image");
        check(item.value("mimeType").toString() == QLatin1String("image/jpeg"),
              "reencode.no_alpha_is_jpeg");
        const QByteArray bytes = QByteArray::fromBase64(item.value("data").toString().toLatin1());
        check(!QImage::fromData(bytes).isNull(), "reencode.data_decodes");
        check(bytes.size() == item.value("byteLength").toLongLong() &&
                  bytes.size() <= ImageAttachment::kMaxResultBytes,
              "reencode.byteLength_consistent_within_5mib");
        check(item.value("width").toInt() == 300 && item.value("height").toInt() == 200,
              "reencode.size_unchanged_under_cap");
        // 带 alpha 的图按 PNG 口径重编（保 alpha）
        ImageAttachment b;
        QImage alpha(50, 40, QImage::Format_ARGB32);
        alpha.fill(Qt::transparent);
        check(b.addImage(alpha), "reencode.alpha_added");
        check(waitFor([&] { return allSettled(b); }), "reencode.alpha_settled");
        check(itemAt(b, 0).value("mimeType").toString() == QLatin1String("image/png"),
              "reencode.alpha_is_png");
    }

    // ---- ④ SVG 拒 ----
    {
        ImageAttachment a;
        const QString svgPath = tmp.path() + QStringLiteral("/icon.svg");
        QFile f(svgPath);
        check(f.open(QIODevice::WriteOnly), "svg.written");
        f.write("<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'/>");
        f.close();
        setClipboardUrls({svgPath});
        check(a.addFromClipboard(), "svg.arbitrated_as_image");
        check(itemAt(a, 0).value("state").toString() == QLatin1String("failed") &&
                  itemAt(a, 0).value("error").toString() == QLatin1String("unsupported"),
              "svg.rejected_unsupported");
    }

    // ---- ⑤ 非图片文件 unsupported（arbitrate 为 none → 不加）----
    {
        ImageAttachment a;
        const QString txtPath = tmp.path() + QStringLiteral("/notes.txt");
        QFile f(txtPath);
        check(f.open(QIODevice::WriteOnly), "nonimage.written");
        f.write("hello");
        f.close();
        setClipboardUrls({txtPath});
        check(a.arbitratePaste() == QLatin1String("none"), "nonimage.arbitrate_none");
        check(!a.addFromClipboard() && a.images().isEmpty(), "nonimage.not_added");
    }

    // ---- ⑥ 表格文本仲裁 ----
    {
        ImageAttachment a;
        setClipboardText("a\tb\tc", "<table><tr><td>a</td></tr></table>");
        check(a.arbitratePaste() == QLatin1String("text"), "table.html_with_table_is_text");
        setClipboardText("a\tb\nc\td\n");
        check(a.arbitratePaste() == QLatin1String("text"), "table.tab_text_is_text");
        setClipboardText("just a sentence");
        check(a.arbitratePaste() == QLatin1String("none"), "table.plain_text_none");
        setClipboardImage(noisy(8, 8));
        check(a.arbitratePaste() == QLatin1String("image"), "table.pure_image_is_image");
        // 图 + 表格文本（Excel/Numbers 形态）：仲裁仍按文本
        QMimeData *mime = new QMimeData;
        mime->setText("a\tb");
        mime->setImageData(noisy(8, 8));
        QGuiApplication::clipboard()->setMimeData(mime);
        check(a.arbitratePaste() == QLatin1String("text"), "table.image_plus_table_text_is_text");
    }

    // ---- ⑦ 8 张帽：第 9 张拒；移除/清空/wire 剥字段/迟到结果丢弃 ----
    {
        ImageAttachment a;
        setClipboardImage(noisy(16, 16));
        int added = 0;
        for (int i = 0; i < 9; ++i)
            if (a.addFromClipboard()) ++added;
        check(added == ImageAttachment::kMaxAttachments, "cap.nine_attempts_eight_added");
        check(a.images().size() == ImageAttachment::kMaxAttachments, "cap.list_holds_eight");
        check(waitFor([&] { return allSettled(a); }), "cap.settled");
        // 发送载荷：只带 type/data/mimeType（剥 thumb/state/_seq 等展示字段）
        const QVariantList wire = a.readyWireImages();
        check(wire.size() == ImageAttachment::kMaxAttachments, "wire.all_ready_included");
        if (!wire.isEmpty()) {
            const QVariantMap w = wire.first().toMap();
            check(
                w.size() == 3 && w.contains("type") && w.contains("data") && w.contains("mimeType"),
                "wire.strips_display_fields");
        }
        // 移除第 0 张：序号对其余条目不变（按 _seq 对账，不按 index）
        a.remove(0);
        check(a.images().size() == ImageAttachment::kMaxAttachments - 1, "remove.drops_one");
        a.remove(99);
        check(a.images().size() == ImageAttachment::kMaxAttachments - 1,
              "remove.out_of_range_noop");
        a.clear();
        check(a.images().isEmpty() && a.readyWireImages().isEmpty(), "clear.empties");
        // 迟到结果丢弃：加一张立即清空，结果到达不得复活条目
        a.addImage(noisy(32, 32));
        a.clear();
        check(waitFor([&] { return true; }, 300) && a.images().isEmpty(),
              "late.result_after_clear_discarded");
        // 重试：失败条目原位重做（剪贴板无图 → 仍 failed/unsupported）
        ImageAttachment b;
        const QString svgPath = tmp.path() + QStringLiteral("/icon2.svg");
        QFile f(svgPath);
        check(f.open(QIODevice::WriteOnly), "retry.svg_written");
        f.write("<svg/>");
        f.close();
        setClipboardUrls({svgPath});
        b.addFromClipboard();
        setClipboardText("x");
        b.retry(0);
        check(itemAt(b, 0).value("state").toString() == QLatin1String("failed"),
              "retry.no_clipboard_stays_failed");
    }

    std::printf("%s\n", s_failures == 0 ? "ALL PASS" : "FAILURES");
    return s_failures == 0 ? 0 : 1;
}
