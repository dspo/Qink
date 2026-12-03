/**
 * 选区文字锚点：把一段 DOM Range 记成「来源行 → 字符偏移区间」，之后（虚拟
 * 滚动卸载又挂回、流式追加、重排之后）再还原成 Range 画标记。
 *
 * 不存 DOM 引用，也不靠全文搜索：同一句话在回答里可能出现多次，只有偏移能
 * 指到用户真正框的那一处。还原时必须校验文字，校验不过就放弃画标记——宁可
 * 少画也不画到别处（流式重渲染使锚点失效的标记隐藏而非错位）。
 *
 * 口径与参考语义一致（clean-room）：偏移是行元素内所有 Text 节点 data 顺序
 * 拼接串里的下标（左闭右开）；比较用去空白文本。布局量测（逐行矩形）依赖
 * 真实布局，独立在 lineRectsOf。
 */

/** 锚点形状（store 的 SelectionTextAnchor 的结构镜像，渲染层自治） */
export interface CapturedTextAnchor {
  start: number;
  end: number;
  /** 描述时的选区原文（去空白比较口径），还原时校验 */
  text: string;
}

/** 选区跨的一行文字矩形（视口坐标） */
export interface SelectionLineRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** 行元素内所有 Text 节点（文档顺序） */
function textNodesOf(row: Element): Text[] {
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node as Text);
  return nodes;
}

/** 选区文字里的空白（Range.toString 会在块之间补换行）不参与比较 */
export function normalizeAnchorText(text: string): string {
  return text.replace(/\s+/g, "");
}

/** 端点（node, offset）在拼接串里的下标；端点不在任何文本里时 null */
function offsetWithin(nodes: readonly Text[], container: Node, offset: number): number | null {
  let cursor = 0;
  for (const node of nodes) {
    if (node === container) return cursor + offset;
    cursor += node.data.length;
  }
  // 端点落在元素节点上：等价于「它的第 offset 个子节点之前」——换算成该子
  // 节点之前所有文本的长度；offset 指过全部子节点时就是行文本末尾。
  if (container.nodeType !== Node.ELEMENT_NODE) return null;
  const before = (container as Element).childNodes[offset] ?? null;
  if (!before) {
    return nodes.reduce((sum, node) => sum + node.data.length, 0);
  }
  cursor = 0;
  for (const node of nodes) {
    if (node.contains(before)) return cursor;
    cursor += node.data.length;
  }
  return cursor;
}

/** 描述选区锚点；端点不在同一行元素内或区间为空时 null */
export function captureTextAnchor(row: Element, range: Range): CapturedTextAnchor | null {
  if (!row.contains(range.startContainer) || !row.contains(range.endContainer)) return null;
  const nodes = textNodesOf(row);
  const start = offsetWithin(nodes, range.startContainer, range.startOffset);
  const end = offsetWithin(nodes, range.endContainer, range.endOffset);
  if (start === null || end === null || end <= start) return null;
  return { start, end, text: normalizeAnchorText(range.toString()) };
}

/** 还原锚点；行未挂载、内容变了或文字对不上时 null（标记隐藏） */
export function resolveTextAnchor(row: Element, anchor: CapturedTextAnchor): Range | null {
  const nodes = textNodesOf(row);
  let cursor = 0;
  let startNode: { node: Text; offset: number } | null = null;
  let endNode: { node: Text; offset: number } | null = null;
  for (const node of nodes) {
    const length = node.data.length;
    if (!startNode && anchor.start < cursor + length) startNode = { node, offset: anchor.start - cursor };
    if (anchor.end <= cursor + length) {
      endNode = { node, offset: anchor.end - cursor };
      break;
    }
    cursor += length;
  }
  if (!startNode || !endNode || !startNode.node || !endNode.node) return null;
  const range = document.createRange();
  try {
    range.setStart(startNode.node, startNode.offset);
    range.setEnd(endNode.node, endNode.offset);
  } catch {
    return null;
  }
  return normalizeAnchorText(range.toString()) === anchor.text ? range : null;
}

/**
 * Range 的逐行文字矩形（视口坐标），按从上到下排序。加粗、链接、行内代码各是
 * 独立文本节点，同一视觉行合并成一条线：垂直重叠超过较矮者一半即同一行。
 * 公式（KaTeX 逐字符小盒子）不做特殊归并——P1+P2 接受公式选区的下划线碎成
 * 数段（锚点与校验语义不受影响）。
 */
export function lineRectsOf(range: Range): SelectionLineRect[] {
  const rects: SelectionLineRect[] = [];
  for (const rect of range.getClientRects()) {
    if (rect.width > 0.5 && rect.height > 0.5) {
      rects.push({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom });
    }
  }
  const lines: SelectionLineRect[] = [];
  for (const rect of rects) {
    const line = lines.find((candidate) => {
      const overlap = Math.min(candidate.bottom, rect.bottom) - Math.max(candidate.top, rect.top);
      return overlap > Math.min(candidate.bottom - candidate.top, rect.bottom - rect.top) / 2;
    });
    if (line) {
      line.left = Math.min(line.left, rect.left);
      line.right = Math.max(line.right, rect.right);
      line.top = Math.min(line.top, rect.top);
      line.bottom = Math.max(line.bottom, rect.bottom);
    } else {
      lines.push({ ...rect });
    }
  }
  return lines.sort((a, b) => a.top - b.top || a.left - b.left);
}
