/**
 * 模型写的 SVG 按图片嵌入（svg 围栏的内置实现）。
 *
 * `<img>` 里的 SVG 是平台级沙箱：不执行脚本、不加载任何外部资源、不响应
 * 交互、样式不外泄。所以这里不做任何过滤——`<script>`、`<image href>`、
 * `<style>` 里的 url()、foreignObject 里的 HTML 原样留在图片里，出了图片
 * 什么都做不了。
 */

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

export interface SvgImage {
  /** data URL（百分号编码的 SVG 文档） */
  src: string;
  /** 显示宽度（px）；没有量纲信息时交给浏览器的图片默认尺寸 */
  width?: number;
}

/** 根元素的显示宽度：width 属性的像素值，否则 viewBox 的宽 */
function svgDisplayWidth(root: Element): number | undefined {
  const declared = /^\s*(\d+(?:\.\d+)?)\s*(?:px)?\s*$/i.exec(root.getAttribute("width") ?? "");
  // viewBox 是 min-x min-y width height
  const box = (root.getAttribute("viewBox") ?? "").trim().split(/[\s,]+/).map(Number);
  const width = declared ? Number(declared[1]) : box.length === 4 && box.every(Number.isFinite) ? box[2] : undefined;
  return width !== undefined && width > 0 ? width : undefined;
}

/**
 * 把 SVG 源码规整成一份独立的 SVG 文档。`<img>` 里的 SVG 按严格的 XML 文档
 * 解析，而模型写的 SVG 常常是「内联才成立」的形态：漏 xmlns、属性不带引号、
 * 文本里裸 `&`、HTML 风格的未闭合标签——直接塞进 `<img>` 是一张空图。
 * 先按 XML 解析（良构的文档原样用，CDATA、XML 实体都在）；不成再按 HTML
 * 解析（宽容），取第一个 `<svg>` 用 XMLSerializer 重新序列化（补上 xmlns、
 * 转义该转义的）。两种解析都找不到 `<svg>` 返回 null。
 */
export function toSvgDocument(source: string): { document: string; width?: number } | null {
  const xml = new DOMParser().parseFromString(source, "image/svg+xml");
  const root = xml.documentElement;
  if (root && root.localName === "svg" && root.namespaceURI === SVG_NAMESPACE && !xml.querySelector("parsererror")) {
    return { document: source, width: svgDisplayWidth(root) };
  }
  const svg = new DOMParser().parseFromString(source, "text/html").querySelector("svg");
  if (!svg) return null;
  return { document: new XMLSerializer().serializeToString(svg), width: svgDisplayWidth(svg) };
}

/** SVG 源码 → `<img>` 的 data URL 与显示宽度；解析不出 `<svg>` 返回 null */
export function toSvgImage(source: string): SvgImage | null {
  const svg = toSvgDocument(source);
  if (!svg) return null;
  return {
    src: "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg.document),
    width: svg.width,
  };
}
