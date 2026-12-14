/**
 * 图片附件纯逻辑的单测：尺寸规划、base64、data URI 的白名单、附件表增删，
 * 以及 prepareImageAttachment 的直通/降采样/失败分支（编解码用假 codec，
 * 真 canvas 路径在浏览器夹具与真实引擎里验）。
 */
import { describe, expect, test } from "bun:test";
import {
  MAX_ATTACHMENTS,
  MAX_IMAGE_EDGE,
  addAttachment,
  arbitratePaste,
  attachmentSlotsUsed,
  base64Of,
  beginAttachment,
  fitWithin,
  hasTableTextEvidence,
  imageDataUri,
  imageFilesFromClipboard,
  imageFilesFromDrop,
  planImage,
  prepareImageAttachment,
  readyAttachments,
  removeAttachment,
  removeAttachmentEntry,
  retryAttachment,
  settleAttachment,
  toRpcImages,
  toRpcImagesFromEntries,
  type Attachment,
  type ImageCodec,
} from "./attachments";

function blobOf(bytes: number[], type: string): Blob {
  return new Blob([new Uint8Array(bytes)], { type });
}

function fakeCodec(options: {
  width?: number;
  height?: number;
  decodeFails?: boolean;
  encode?: (mimeType: string) => Blob | null;
}): ImageCodec {
  return {
    async decode() {
      if (options.decodeFails) throw new Error("decode failed");
      return {
        source: {} as CanvasImageSource,
        width: options.width ?? 10,
        height: options.height ?? 10,
        dispose: () => {},
      };
    },
    async encode(_source, _width, _height, mimeType) {
      return options.encode ? options.encode(mimeType) : new Blob([new Uint8Array([1, 2, 3])], { type: mimeType });
    },
  };
}

describe("尺寸规划", () => {
  test("长边在框内原样（不放大）", () => {
    expect(fitWithin(800, 600)).toEqual({ width: 800, height: 600 });
    expect(fitWithin(MAX_IMAGE_EDGE, 100)).toEqual({ width: MAX_IMAGE_EDGE, height: 100 });
  });

  test("横图与竖图都按长边等比缩，至少 1px", () => {
    expect(fitWithin(4096, 2048)).toEqual({ width: 2048, height: 1024 });
    expect(fitWithin(1000, 8000)).toEqual({ width: 256, height: 2048 });
    expect(fitWithin(10000, 1)).toEqual({ width: 2048, height: 1 });
  });

  test("非法尺寸给出 0（调用方按 invalid 拒收）", () => {
    expect(fitWithin(0, 100)).toEqual({ width: 0, height: 0 });
    expect(fitWithin(Number.NaN, 100)).toEqual({ width: 0, height: 0 });
  });

  test("小图直通；超长边或超字节数就缩；SVG 与非位图拒收", () => {
    expect(planImage({ width: 800, height: 600, byteLength: 100_000, mimeType: "image/png" })).toEqual({ kind: "passthrough" });
    expect(planImage({ width: 4000, height: 2000, byteLength: 100, mimeType: "image/png" })).toEqual({
      kind: "resize",
      width: 2048,
      height: 1024,
    });
    // 像素不大但字节大（未压缩 PNG）：也重编码
    expect(planImage({ width: 500, height: 500, byteLength: 2_000_000, mimeType: "image/png" }).kind).toBe("resize");
    expect(planImage({ width: 1, height: 1, byteLength: 10, mimeType: "image/svg+xml" })).toEqual({
      kind: "reject",
      reason: "unsupported",
    });
    expect(planImage({ width: 0, height: 0, byteLength: 10, mimeType: "image/png" })).toEqual({
      kind: "reject",
      reason: "invalid",
    });
  });
});

describe("base64 与 data URI", () => {
  test("字节转 base64", () => {
    expect(base64Of(new TextEncoder().encode("hello"))).toBe("aGVsbG8=");
    expect(base64Of(new Uint8Array([]))).toBe("");
  });

  test("只放行位图的 base64 data URI；SVG 与坏 MIME 返回空串", () => {
    expect(imageDataUri({ mimeType: "image/png", data: "AAAA" })).toBe("data:image/png;base64,AAAA");
    expect(imageDataUri({ mimeType: "image/svg+xml", data: "AAAA" })).toBe("");
    expect(imageDataUri({ mimeType: "text/plain", data: "AAAA" })).toBe("");
    expect(imageDataUri({ mimeType: "image/png", data: "" })).toBe("");
  });
});

describe("附件表", () => {
  const image = (id: string): Attachment => ({ id, mimeType: "image/png", data: "AAAA", byteLength: 3, width: 1, height: 1 });

  test("追加、移除、转线上 images", () => {
    const one = addAttachment([], image("a"));
    expect(one.rejected).toBeNull();
    const two = addAttachment(one.list, image("b"));
    expect(two.list.map((item) => item.id)).toEqual(["a", "b"]);
    expect(removeAttachment(two.list, "a").map((item) => item.id)).toEqual(["b"]);
    expect(toRpcImages(two.list)).toEqual([
      { type: "image", data: "AAAA", mimeType: "image/png" },
      { type: "image", data: "AAAA", mimeType: "image/png" },
    ]);
  });

  test("超过张数上限不并入", () => {
    const full: Attachment[] = Array.from({ length: MAX_ATTACHMENTS }, (_, index) => image(`i${index}`));
    const next = addAttachment(full, image("overflow"));
    expect(next.rejected).toBe("full");
    expect(next.list).toHaveLength(MAX_ATTACHMENTS);
    expect(next.list.some((item) => item.id === "overflow")).toBe(false);
  });
});

describe("粘贴与拖拽的取文件", () => {
  const file = new File([new Uint8Array([1])], "x.png", { type: "image/png" });
  const text = new File(["hello"], "x.txt", { type: "text/plain" });

  test("只拿 kind=file 且 image/* 的粘贴项", () => {
    const data = {
      items: [
        { kind: "file", type: "image/png", getAsFile: () => file },
        { kind: "string", type: "text/plain", getAsFile: () => text },
        { kind: "file", type: "text/plain", getAsFile: () => text },
        { kind: "file", type: "image/jpeg", getAsFile: () => null },
      ],
    } as unknown as DataTransfer;
    expect(imageFilesFromClipboard(data)).toEqual([file]);
    expect(imageFilesFromClipboard(null)).toEqual([]);
  });

  test("拖拽只挑图片文件", () => {
    expect(imageFilesFromDrop({ files: [file, text] } as unknown as DataTransfer)).toEqual([file]);
    expect(imageFilesFromDrop(undefined)).toEqual([]);
  });
});

describe("剪贴板多表示仲裁", () => {
  const image = new File([new Uint8Array([1])], "shot.png", { type: "image/png" });

  /** 合成剪贴板：文件项 + text/plain/text/html 两个表示 */
  function clipboard(files: File[], text: { plain?: string; html?: string } = {}): DataTransfer {
    return {
      items: files.map((item) => ({ kind: "file", type: item.type, getAsFile: () => item })),
      files,
      getData: (type: string) =>
        type === "text/plain" ? text.plain ?? "" : type === "text/html" ? text.html ?? "" : "",
    } as unknown as DataTransfer;
  }

  test("表格的三种表示同时在：文本优先，不拦默认", () => {
    const data = clipboard([image], {
      plain: "姓名\t年龄\n张三\t30",
      html: '<table><tr><td>姓名</td><td>年龄</td></tr></table>',
    });
    expect(hasTableTextEvidence("姓名\t年龄", "")).toBe(true);
    expect(arbitratePaste(data)).toEqual({ kind: "text" });
  });

  test("只有表格 HTML（拿不到制表符文本）也算表格证据", () => {
    expect(hasTableTextEvidence("", '<table class="x"><tr></tr></table>')).toBe(true);
    expect(hasTableTextEvidence("", '<meta name="ProgId" content="Excel.Sheet">')).toBe(false);
    expect(
      hasTableTextEvidence(
        "",
        '<html xmlns:x="urn:schemas-microsoft-com:office:excel"><body></body></html>',
      ),
    ).toBe(true);
    expect(arbitratePaste(clipboard([image], { html: "<table><tr></tr></table>" }))).toEqual({ kind: "text" });
  });

  test("纯截图（无文本表示）：拦默认进附件管线", () => {
    expect(arbitratePaste(clipboard([image]))).toEqual({ kind: "attach", files: [image], text: "" });
  });

  test("图片 + 无表格证据的普通文本：图片进附件管线，文字随结果带回", () => {
    const data = clipboard([image], { plain: "一段普通文字", html: '<p>一段普通文字</p><img src="x.png">' });
    expect(arbitratePaste(data)).toEqual({ kind: "attach", files: [image], text: "一段普通文字" });
  });

  test("没有图片文件：与图片无关，什么都不做", () => {
    expect(arbitratePaste(clipboard([], { plain: "a\tb" }))).toEqual({ kind: "ignore" });
    expect(arbitratePaste(null)).toEqual({ kind: "ignore" });
  });
});

describe("附件条目（占位/就绪/失败）", () => {
  const file = new File([new Uint8Array([1])], "shot.png", { type: "image/png" });
  const prepared = { ok: true as const, image: { mimeType: "image/png", data: "AAAA", byteLength: 3, width: 8, height: 8 } };

  test("先挂占位；成功换就绪缩略图（同一 id）", () => {
    const begun = beginAttachment([], "image:1", file);
    expect(begun.rejected).toBeNull();
    expect(begun.list).toEqual([{ id: "image:1", status: "preparing", file }]);
    const settled = settleAttachment(begun.list, "image:1", prepared, file);
    expect(settled).toEqual([
      { id: "image:1", status: "ready", file, image: { id: "image:1", ...prepared.image } },
    ]);
    expect(toRpcImagesFromEntries(settled)).toEqual([{ type: "image", data: "AAAA", mimeType: "image/png" }]);
  });

  test("失败换 failed（原因留着）；重试回到占位且 File 还在；再成功就绪", () => {
    const failed = settleAttachment(beginAttachment([], "image:1", file).list, "image:1", { ok: false, reason: "unreadable" }, file);
    expect(failed).toEqual([{ id: "image:1", status: "failed", file, reason: "unreadable" }]);
    // 失败不算附件：不进 images，也不占名额
    expect(toRpcImagesFromEntries(failed)).toEqual([]);
    expect(attachmentSlotsUsed(failed)).toBe(0);
    const retried = retryAttachment(failed, "image:1");
    expect(retried).toEqual([{ id: "image:1", status: "preparing", file }]);
    const ready = settleAttachment(retried, "image:1", prepared, file);
    expect(readyAttachments(ready).map((item) => item.id)).toEqual(["image:1"]);
  });

  test("失败可移除；占位与就绪占名额、满额拒绝新占位", () => {
    const failed = settleAttachment(beginAttachment([], "image:0", file).list, "image:0", { ok: false, reason: "invalid" }, file);
    expect(removeAttachmentEntry(failed, "image:0")).toEqual([]);
    let list = failed;
    for (let index = 1; index <= MAX_ATTACHMENTS; index += 1) {
      list = beginAttachment(list, `image:${index}`, file).list;
    }
    expect(attachmentSlotsUsed(list)).toBe(MAX_ATTACHMENTS);
    const overflow = beginAttachment(list, "image:overflow", file);
    expect(overflow.rejected).toBe("full");
    expect(overflow.list.some((entry) => entry.id === "image:overflow")).toBe(false);
  });
});

describe("prepareImageAttachment", () => {
  test("够小的 PNG 直通：字节原样、mimeType 不变", async () => {
    const bytes = [137, 80, 78, 71];
    const result = await prepareImageAttachment(blobOf(bytes, "image/png"), fakeCodec({ width: 10, height: 10 }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.image.mimeType).toBe("image/png");
    expect(result.image.data).toBe(base64Of(new Uint8Array(bytes)));
    expect(result.image.byteLength).toBe(4);
    expect(result.image.width).toBe(10);
  });

  test("超限重编码：长边 ≤ 2048，优先 WebP", async () => {
    const result = await prepareImageAttachment(
      blobOf([1, 2, 3], "image/png"),
      fakeCodec({ width: 4000, height: 2000 }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.image.mimeType).toBe("image/webp");
    expect(result.image.width).toBe(MAX_IMAGE_EDGE);
    expect(result.image.height).toBe(1024);
  });

  test("WebP 编不出来退 JPEG", async () => {
    const result = await prepareImageAttachment(
      blobOf([1], "image/png"),
      fakeCodec({
        width: 4000,
        height: 4000,
        encode: (mimeType) =>
          mimeType === "image/webp" ? null : new Blob([new Uint8Array([9])], { type: "image/jpeg" }),
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.image.mimeType).toBe("image/jpeg");
  });

  test("解码失败、两种编码都失败、类型不收都按失败收场", async () => {
    expect(await prepareImageAttachment(blobOf([1], "image/png"), fakeCodec({ decodeFails: true }))).toEqual({
      ok: false,
      reason: "unreadable",
    });
    expect(
      await prepareImageAttachment(blobOf([1], "image/png"), fakeCodec({ width: 4000, height: 4000, encode: () => null })),
    ).toEqual({ ok: false, reason: "unreadable" });
    expect(await prepareImageAttachment(blobOf([1], "image/svg+xml"))).toEqual({ ok: false, reason: "unsupported" });
  });
});
