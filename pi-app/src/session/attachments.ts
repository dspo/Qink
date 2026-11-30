/**
 * 图片附件的客户端归一化与状态（composer 的粘贴/拖拽走同一条管线）。
 *
 * 动机是传输，不是模型限制：单帧上限 32 MiB（contracts/src/frame.ts），原始
 * 截图 PNG 动辄几十 MB；长边压到 2048、转 WebP/JPEG 之后通常只有几百 KB。
 * 模型自己的限制由后端 SDK 的 processImage 按 inputLimits.images.resize 再套
 * 一层，这里不重复它的职责。
 *
 * 纯逻辑（尺寸规划、base64、附件表增删、data URI）与浏览器编解码分开：
 * 前者直接在单测里跑，后者（createImageBitmap + canvas）在真实引擎/夹具里验。
 */
import type { RpcImageContent } from "@steer/pi-contracts";

/** 客户端降采样的长边上限（与模型无关，只为传输） */
export const MAX_IMAGE_EDGE = 2048;
/** 编码质量（WebP/JPEG 同值） */
export const ENCODE_QUALITY = 0.85;
/** 小图直通阈值：长边不超上限且字节数不超这个值就不重编码 */
export const PASSTHROUGH_BYTES = 1_000_000;
/** 一条消息的附件张数上限（32 MiB 帧限的兜底；按 2048 边的编码结果估） */
export const MAX_ATTACHMENTS = 8;

/** `<img>` / canvas 能可靠解码的位图类型（SVG 明确不收：它是文档不是位图） */
const SUPPORTED_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/bmp"]);

/** 归一化后的附件：base64 与 mimeType 可以直接进 Pi 的 ImageContent */
export interface PreparedImage {
  mimeType: string;
  data: string;
  byteLength: number;
  width: number;
  height: number;
}

/** composer 里的一张附件（带本地 id，供移除与 React 键） */
export interface Attachment extends PreparedImage {
  id: string;
}

/** 图片的尺寸与体量事实（规划只看这些） */
export interface ImageMeta {
  width: number;
  height: number;
  byteLength: number;
  mimeType: string;
}

export type ImagePlan =
  | { kind: "passthrough" }
  | { kind: "resize"; width: number; height: number }
  | { kind: "reject"; reason: "unsupported" | "invalid" };

/**
 * 等比缩到长边 ≤ maxEdge 的框内（不放大；整数像素，至少 1）。
 * 已是框内就原样返回。
 */
export function fitWithin(width: number, height: number, maxEdge = MAX_IMAGE_EDGE): { width: number; height: number } {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return { width: 0, height: 0 };
  const edge = Math.max(width, height);
  if (edge <= maxEdge) return { width: Math.round(width), height: Math.round(height) };
  const scale = maxEdge / edge;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** 一张图该直通、该缩、还是不该收 */
export function planImage(meta: ImageMeta): ImagePlan {
  if (!SUPPORTED_TYPES.has(meta.mimeType)) return { kind: "reject", reason: "unsupported" };
  if (!Number.isFinite(meta.width) || !Number.isFinite(meta.height) || meta.width <= 0 || meta.height <= 0) {
    return { kind: "reject", reason: "invalid" };
  }
  const edge = Math.max(meta.width, meta.height);
  if (edge <= MAX_IMAGE_EDGE && meta.byteLength <= PASSTHROUGH_BYTES) return { kind: "passthrough" };
  const fit = fitWithin(meta.width, meta.height);
  return { kind: "resize", width: fit.width, height: fit.height };
}

/** 字节 → base64（分块，避免超长参数铺栈） */
export function base64Of(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

/**
 * 附件 → `<img src>`。只接 base64 的位图 data URI（与 Markdown 的远程图片
 * 禁网同一纪律：不进网络，也不碰 SVG）。形状不合法返回空串，调用方不画。
 */
export function imageDataUri(image: { mimeType: string; data: string }): string {
  if (!image.data || !/^image\/[a-z0-9.+-]+$/i.test(image.mimeType)) return "";
  if (/^image\/svg/i.test(image.mimeType)) return "";
  return `data:${image.mimeType};base64,${image.data}`;
}

/** 附件表加上一张；超过上限不并进去（返回原表与原因） */
export function addAttachment(
  list: readonly Attachment[],
  attachment: Attachment,
): { list: Attachment[]; rejected: "full" | null } {
  if (list.length >= MAX_ATTACHMENTS) return { list: [...list], rejected: "full" };
  return { list: [...list, attachment], rejected: null };
}

/** 附件表移除一张（按 id） */
export function removeAttachment(list: readonly Attachment[], id: string): Attachment[] {
  return list.filter((attachment) => attachment.id !== id);
}

/** 附件表 → 线上 images 字段（形状与 SDK 的 ImageContent 一致） */
export function toRpcImages(list: readonly Attachment[]): RpcImageContent[] {
  return list.map((attachment) => ({ type: "image", data: attachment.data, mimeType: attachment.mimeType }));
}

// --- 剪贴板与拖拽 ------------------------------------------------------------

/** 粘贴事件里 kind 为 file 且 MIME 以 image/ 开头的项；文本粘贴不受影响 */
export function imageFilesFromClipboard(data: DataTransfer | null | undefined): File[] {
  if (!data) return [];
  const files: File[] = [];
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  return files;
}

/** 拖拽进来的文件里挑图片（拖文本/目录不受影响） */
export function imageFilesFromDrop(data: DataTransfer | null | undefined): File[] {
  if (!data) return [];
  return Array.from(data.files ?? []).filter((file) => file.type.startsWith("image/"));
}

// --- 浏览器编解码（单测用假的 codec，真引擎用这一份） -------------------------

/** 解码后的位图源；用 createImageBitmap 时记得 close */
export interface DecodedImage {
  source: CanvasImageSource;
  width: number;
  height: number;
  dispose: () => void;
}

/** 编解码的注入面：单测给假实现，生产用 browserCodec */
export interface ImageCodec {
  decode(blob: Blob): Promise<DecodedImage>;
  encode(source: CanvasImageSource, width: number, height: number, mimeType: string, quality: number): Promise<Blob | null>;
}

export const browserCodec: ImageCodec = {
  async decode(blob) {
    if (typeof createImageBitmap === "function") {
      const bitmap = await createImageBitmap(blob);
      return { source: bitmap, width: bitmap.width, height: bitmap.height, dispose: () => bitmap.close() };
    }
    // 兜底（老引擎）：object URL + Image
    const url = URL.createObjectURL(blob);
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      return { source: image, width: image.naturalWidth, height: image.naturalHeight, dispose: () => URL.revokeObjectURL(url) };
    } catch (error) {
      URL.revokeObjectURL(url);
      throw error;
    }
  },
  async encode(source, width, height, mimeType, quality) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.drawImage(source, 0, 0, width, height);
    return await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((blob) => resolve(blob), mimeType, quality);
    });
  },
};

export type PreparedResult =
  | { ok: true; image: PreparedImage }
  | { ok: false; reason: "unsupported" | "invalid" | "unreadable" };

/**
 * 把粘贴/拖拽进来的一张图变成可发送的附件。
 * - 支持且已经够小：原始字节直通（PNG 截屏小图不重编码，保真）
 * - 超限：画到 canvas，长边 ≤ 2048，先试 WebP（截屏文字更省），失败退 JPEG
 * - 解码/编码失败：unreadable（不把坏图挂到消息上）
 */
export async function prepareImageAttachment(blob: Blob, codec: ImageCodec = browserCodec): Promise<PreparedResult> {
  const mimeType = blob.type || "";
  if (!SUPPORTED_TYPES.has(mimeType)) return { ok: false, reason: "unsupported" };
  let decoded: DecodedImage;
  try {
    decoded = await codec.decode(blob);
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  try {
    const plan = planImage({ width: decoded.width, height: decoded.height, byteLength: blob.size, mimeType });
    if (plan.kind === "reject") return { ok: false, reason: plan.reason };
    if (plan.kind === "passthrough") {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      return {
        ok: true,
        image: {
          mimeType,
          data: base64Of(bytes),
          byteLength: blob.size,
          width: decoded.width,
          height: decoded.height,
        },
      };
    }
    const encoded = await encodeWithFallback(codec, decoded.source, plan.width, plan.height);
    if (!encoded) return { ok: false, reason: "unreadable" };
    const bytes = new Uint8Array(await encoded.arrayBuffer());
    return {
      ok: true,
      image: {
        mimeType: encoded.type || "image/webp",
        data: base64Of(bytes),
        byteLength: encoded.size,
        width: plan.width,
        height: plan.height,
      },
    };
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    decoded.dispose();
  }
}

/** WebP 优先，编不出来（老引擎）退 JPEG；两者都失败返回 null */
async function encodeWithFallback(
  codec: ImageCodec,
  source: CanvasImageSource,
  width: number,
  height: number,
): Promise<Blob | null> {
  const webp = await codec.encode(source, width, height, "image/webp", ENCODE_QUALITY);
  if (webp && webp.size > 0 && webp.type === "image/webp") return webp;
  const jpeg = await codec.encode(source, width, height, "image/jpeg", ENCODE_QUALITY);
  return jpeg && jpeg.size > 0 ? jpeg : null;
}
