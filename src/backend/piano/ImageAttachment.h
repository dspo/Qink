#pragma once

#include <QtQml/qqmlregistration.h>

#include <QImage>
#include <QObject>
#include <QString>
#include <QVariantList>
#include <QVariantMap>

// ImageAttachment：composer 粘贴图片的归一化 + 附件列表控制器（issues-1222 #3 段二，A）。
//
// 职责（两段）：
//   1) 归一化（纯函数 normalize，worker 线程跑）：剪贴板图片（QImage 或指向本地图片
//      文件的 url）→ 业务 images 元素 {type:"image", data:<base64>, mimeType, width,
//      height, byteLength} + 附件条缩略图 thumb（≤128px JPEG base64）。规则照 pi-app
//      attachments.ts：支持 png/jpeg/webp/gif/bmp，SVG 拒；长边 ≤2048 不缩放、否则等比
//      缩到 2048；字节 ≤1 MiB 且未缩放 → 直通原字节与 mime；否则重编（PNG 保 PNG，其余
//      JPEG q0.85，WebP 可写则保 WebP）；结果 >5 MiB 拒。最多 8 张（本件计数）。
//   2) 附件列表状态机（主线程，QML 卫生：业务逻辑迁 C++，QML 只绑定与转发）：
//      images 属性（NOTIFY）承载三态条目 preparing / ready / failed；prepare() 内部分配
//      对账序号并落占位项，结果到达后原位替换（已移除/已清空的序号丢弃迟到结果）；
//      remove(index) / retry(index) / clear() / readyWireImages()（发送载荷，剥展示字段）。
//
// 线程：解码/缩放/重编可能几十到几百 ms，**不在 UI 线程做**——QtConcurrent::run 跑纯
// 函数 normalize，QFutureWatcher 回主线程（任务只捕值不触达 this；watcher 挂 parent）。
//
// 边界纪律（AGENTS.instructions §2.4）：QImage 值语义安全；base64 编解码在 C++ 完成，
// **QML 不碰字节**；文件读取经 QFile 只读；无裸 new（watcher 经 createQt）、无异常，
// 失败以条目 error 字段表达（unsupported / too_large / decode_failed / read_failed）。
// 非 QML 单例：Composer 实例化一个（每 sheet 一份）。
namespace steer::piano {

class ImageAttachment : public QObject {
    Q_OBJECT
    QML_ELEMENT
    // 附件条目（[{type,data,mimeType,width,height,byteLength,thumb,thumbMime,state,error?}])
    Q_PROPERTY(QVariantList images READ images NOTIFY imagesChanged)
    // 附件上限（QML 计数/禁用态用）：moc 只暴露实例成员，static constexpr 进不了元数据
    Q_PROPERTY(int maxAttachments READ maxAttachments CONSTANT)

public:
    // 条目 state 三态。
    static constexpr auto kStatePreparing = "preparing";
    static constexpr auto kStateReady = "ready";
    static constexpr auto kStateFailed = "failed";
    // 失败原因（条目 error 字段）。
    static constexpr auto kErrUnsupported = "unsupported";
    static constexpr auto kErrDecodeFailed = "decode_failed";
    static constexpr auto kErrReadFailed = "read_failed";
    static constexpr auto kErrTooLarge = "too_large";

    // 归一化常量（pi-app attachments.ts 对齐；业务预算 images.ts 5 MiB 同口径）。
    static constexpr int kMaxEdge = 2048;
    static constexpr qint64 kPassthroughMaxBytes = 1024LL * 1024;  // 1 MiB
    static constexpr qint64 kMaxResultBytes = 5LL * 1024 * 1024;   // 5 MiB
    static constexpr int kThumbEdge = 128;
    static constexpr int kMaxAttachments = 8;

    explicit ImageAttachment(QObject *parent = nullptr);

    [[nodiscard]] QVariantList images() const { return m_images; }
    [[nodiscard]] int maxAttachments() const { return kMaxAttachments; }

    /**
     * 粘贴仲裁（pi-app arbitratePaste 两条规则）：
     *   "none"  ：剪贴板无图也无指向图片的 url → 不截获，走引擎原有粘贴；
     *   "image" ：有图（或 url 指向支持格式图片）且应挂附件；
     *   "text"  ：有图但剪贴板同时携带表格文本证据（hasHtml 含 <table，或文本含制表符 /
     *            多行等列对齐）→ 按**纯文本**处理，不挂附件（Excel/Numbers「表格 + 图」
     *            不误判为图）。只读剪贴板，无副作用。
     */
    Q_INVOKABLE QString arbitratePaste() const;

    /**
     * 归一化剪贴板当前图片并加入附件列表（已满 → 返回 false 不加）。内部落占位项
     *（preparing）、分配对账序号、起 worker；结果原位替换。images 属性变化即通知。
     * 规则①「有图即入附件，文本照常插入」由调用方在调用前先走引擎文本粘贴。
     */
    Q_INVOKABLE bool addFromClipboard();
    /** 同 addFromClipboard，但显式喂 QImage（C++ 测试注入缝；不经剪贴板）。 */
    Q_INVOKABLE bool addImage(const QImage &image);
    /**
     * 按本地图片文件路径加入附件（ Finder 复制文件 / 段三拖拽文件路径共用入口；
     * 亦供 qmltest 做确定性注入——QML 侧无法构造 QImage，文件路径是可造夹具）。
     * SVG / 非图片 → failed(unsupported)；读失败 → failed(read_failed)。
     */
    Q_INVOKABLE bool addFromPath(const QString &path);
    /** 移除第 index 张；越界 no-op。 */
    Q_INVOKABLE void remove(int index);
    /** 重试第 index 张（重取当前剪贴板图；显式喂图的重试走 addImage）。 */
    Q_INVOKABLE void retry(int index);
    /** 清空（发送后 / 组件销毁前）。 */
    Q_INVOKABLE void clear();
    /**
     * 恢复 wire ImageInput 列表（takeBack 暂存行带图取回）：解码已在正文/收件箱里
     * 归一化过的 base64、生成缩略图，直接落 ready 条目；超上限截断。返回是否有新增。
     */
    Q_INVOKABLE bool restoreWireImages(const QVariantList &images);
    /** 发送载荷：仅 ready 条目，剥展示字段 → [{type:"image",data,mimeType}]。 */
    [[nodiscard]] Q_INVOKABLE QVariantList readyWireImages() const;
    /**
     * 发送拦截态（评审 th_P5MM5C）：存在 preparing 条目 → "preparing"；否则存在 failed
     * 条目 → "failed"；全部 ready（或无附件）→ 空串。fire() 据此拦下部分发送，避免
     * 「8 张只 ready 3 张就发 3 张、其余随 clearDraft 清掉」的静默丢图。
     */
    [[nodiscard]] Q_INVOKABLE QString blockingState() const;

signals:
    void imagesChanged();

private:
    // 落占位项（preparing）并返回对账序号；失败态直接落一条 failed 条目。
    [[nodiscard]] int beginPlaceholder();
    void addFailed(const char *error);
    // 归一化结果按序号原位替换（已移除/已清空的序号丢弃迟到结果）。
    void replaceBySeq(int requestId, const QVariantMap &result);
    [[nodiscard]] int indexOfSeq(int requestId) const;

    QVariantList m_images;
    int m_seq = 0;
};

}  // namespace steer::piano
