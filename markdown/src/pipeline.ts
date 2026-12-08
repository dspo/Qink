/**
 * 管线内部件的高级用法面：消毒/切块/流式补全/围栏工具的实现细节。
 * 包内由 render.ts 与测试使用；外部宿主默认走包根消费面（Markdown 组件 +
 * registerFence 扩展缝），只有需要自组管线时才经本子路径取件。
 */

export {
  closeStreaming,
  fenceLanguage,
  parseBlocks,
  renderBlockHtml,
  sanitizeHtml,
  svgImageMarkup,
} from "./render";
