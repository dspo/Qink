/**
 * GFM alerts 抬成提示框：`> [!NOTE]` 这类引用块的首行是类型标记，标记抬到
 * blockquote 的 data-alert 上并从正文剥掉。引用块只有这一段时去掉段的包裹
 * （提示框直接装内容）；段后还有别的块时保持原结构。
 *
 * 这是 CommonMark 之外的约定写法：解析器把它当普通引用块，首段以字面量
 * `[!NOTE]` 开头。
 */

/** hast 节点的最小结构形状（只为遍历改写，不引 @types/hast） */
export interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

/** 引用块首行的标记：`[!类型]` 之后是行尾或空白 */
const ALERT_MARK = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\r?\n|$)/i;

/** 块与块之间由 remark-rehype 留下的纯空白文本节点 */
function isGap(node: HastNode): boolean {
  return node.type === "text" && typeof node.value === "string" && node.value.trim() === "";
}

function liftAlert(blockquote: HastNode): void {
  const siblings = blockquote.children ?? [];
  const lead = siblings.findIndex((node) => !isGap(node));
  const first = siblings[lead];
  if (!first || first.tagName !== "p" || !first.children) return;
  const [mark, ...rest] = first.children;
  if (!mark || mark.type !== "text" || typeof mark.value !== "string") return;
  const kind = ALERT_MARK.exec(mark.value)?.[1];
  if (!kind) return;

  const remaining = mark.value.replace(ALERT_MARK, "");
  const body: HastNode[] = [];
  if (remaining) {
    body.push({ ...mark, value: remaining }, ...rest);
  } else {
    // 标记独占首行：其后的换行是 breaks 开着时落的 <br>，一并去掉
    const lineBreak = rest[0]?.type === "element" && rest[0].tagName === "br";
    body.push(...(lineBreak ? rest.slice(1) : rest));
  }

  const name = kind.toLowerCase();
  blockquote.properties = {
    ...blockquote.properties,
    "data-alert": name,
    className: ["md-alert", `md-alert-${name}`],
  };
  const tail = siblings.slice(lead + 1);
  if (tail.some((node) => !isGap(node))) {
    // 段后还有别的块：保持段落结构；首段被剥空时整个去掉
    blockquote.children = body.length > 0 ? [first, ...tail] : tail;
    first.children = body;
  } else {
    blockquote.children = body;
  }
}

/** 遍历整棵树，逐个引用块尝试抬升（嵌套的引用块各抬各的） */
function walk(parent: HastNode): void {
  for (const node of parent.children ?? []) {
    if (node.type !== "element") continue;
    if (node.tagName === "blockquote") liftAlert(node);
    walk(node);
  }
}

/** 引用块里的 `[!NOTE]` 等标记抬成 data-alert（见文件头）；排在消毒之后跑，
 * 自己写上去的属性不再过消毒器 */
export function rehypeAlerts(): (tree: HastNode) => void {
  return (tree) => {
    walk(tree);
  };
}
