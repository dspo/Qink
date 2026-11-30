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
  base64Of,
  fitWithin,
  imageDataUri,
  imageFilesFromClipboard,
  imageFilesFromDrop,
  planImage,
  prepareImageAttachment,
  removeAttachment,
  toRpcImages,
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
