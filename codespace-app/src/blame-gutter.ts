/**
 * blame 内联 gutter 的 CodeMirror 6 扩展（clean-room 自实现，只用现有
 * @codemirror/state / @codemirror/view 的 StateField + gutter API，不引新包）。
 *
 * 数据流：editor.ts 的 blame Compartment 挂载本扩展；数据经 setBlameData
 * 效应写进 blameField（StateField），gutter 的 lineMarker 按行号查表渲染
 * 作者缩写。关闭 blame = Compartment 重配成 []（gutter 连同 StateField 整体
 * 移除，不留占位）。
 *
 * hover tooltip：gutter 的 domEventHandlers（mouseover/mouseout）驱动一个
 * 挂在 view.dom 下的绝对定位 div（纯 CSS 吃 app.css 变量，明暗随主题）。
 * tooltip 是 view.dom 的子节点——EditorView.destroy() 随 DOM 一起回收；
 * 关闭 / 更新数据时经 hideBlameTooltip 主动摘除，防悬挂。
 */
import { StateEffect, StateField, type Extension } from "@steer/editor/state";
import { EditorView, GutterMarker, gutter } from "@steer/editor/view";
import type { GitBlameLine } from "./bridge/types";
import { authorAbbr, blameTooltip, isUncommittedHash } from "./git";

/** blame 数据写入效应：null = 清空（gutter 保留但无标记） */
export const setBlameData = StateEffect.define<readonly GitBlameLine[] | null>();

/** 行号（1-based）→ blame 行。存查表而非数组：lineMarker 每行 O(1) */
export const blameField = StateField.define<ReadonlyMap<number, GitBlameLine> | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (!effect.is(setBlameData)) continue;
      if (effect.value === null) return null;
      const map = new Map<number, GitBlameLine>();
      for (const line of effect.value) {
        if (Number.isInteger(line.line) && line.line >= 1) map.set(line.line, line);
      }
      return map;
    }
    return value;
  },
});

/** 单行标记：作者缩写。eq 按内容比对，避免滚动 / 重配时反复重建 DOM */
class BlameMarker extends GutterMarker {
  constructor(private readonly info: GitBlameLine | null) {
    super();
  }

  override eq(other: GutterMarker): boolean {
    if (!(other instanceof BlameMarker)) return false;
    const a = this.info;
    const b = other.info;
    if (a === null || b === null) return a === b;
    return a.line === b.line && a.hash === b.hash && a.author === b.author && a.date === b.date && a.summary === b.summary;
  }

  override toDOM(): Node {
    const span = document.createElement("span");
    span.className = "cm-blame-marker";
    // 未提交行（全零 hash）给「•」而非作者缩写（tooltip 已有正确提示）
    span.textContent = this.info
      ? (isUncommittedHash(this.info.hash) ? "•" : authorAbbr(this.info.author))
      : "";
    return span;
  }
}

/** 撑基础宽度的隐形 spacer（两个拉丁字符位，缩写最长两位） */
class BlameSpacer extends GutterMarker {
  override toDOM(): Node {
    const span = document.createElement("span");
    // 与真实标记类分离：CSS 给 cm-blame-marker 上可见样式时，spacer 占位不显形（D-1）
    span.className = "cm-blame-spacer";
    span.textContent = "WW";
    return span;
  }
}

// --- hover tooltip（每 view 一个 div，WeakMap 记账随 view 回收） ----------------

const tooltips = new WeakMap<EditorView, HTMLElement>();

export function hideBlameTooltip(view: EditorView): void {
  tooltips.get(view)?.remove();
  tooltips.delete(view);
}

function showBlameTooltip(view: EditorView, lineNumber: number, event: MouseEvent): void {
  const info = view.state.field(blameField)?.get(lineNumber);
  if (!info) {
    hideBlameTooltip(view);
    return;
  }
  let tip = tooltips.get(view);
  if (!tip) {
    tip = document.createElement("div");
    tip.className = "cm-blame-tooltip";
    view.dom.appendChild(tip);
    tooltips.set(view, tip);
  }
  const [summary, meta] = blameTooltip(info).split("\n");
  tip.textContent = "";
  const summaryEl = document.createElement("div");
  summaryEl.className = "cm-blame-tooltip-summary";
  summaryEl.textContent = summary ?? "";
  tip.appendChild(summaryEl);
  if (meta) {
    const metaEl = document.createElement("div");
    metaEl.className = "cm-blame-tooltip-meta";
    metaEl.textContent = meta;
    tip.appendChild(metaEl);
  }
  // 定位：gutter 右缘 + 8px，鼠标行下方；view.dom（.cm-editor）是
  // position:relative 的锚点，坐标用 client 系换局部系
  const rect = view.dom.getBoundingClientRect();
  const guttersRight = view.dom.querySelector(".cm-gutters")?.getBoundingClientRect().right ?? rect.left;
  tip.style.left = `${Math.max(0, guttersRight - rect.left + 8)}px`;
  tip.style.top = `${Math.min(event.clientY - rect.top + 14, Math.max(0, rect.height - 48))}px`;
}

/** blame gutter 扩展（StateField + gutter）。经 Compartment 挂载 / 移除 */
export function blameGutterExtension(): Extension {
  return [
    blameField,
    gutter({
      class: "cm-blame-gutter",
      renderEmptyElements: true,
      initialSpacer: () => new BlameSpacer(),
      lineMarker: (view, line) => {
        const map = view.state.field(blameField);
        if (!map) return null;
        const lineNumber = view.state.doc.lineAt(line.from).number;
        return new BlameMarker(map.get(lineNumber) ?? null);
      },
      // 数据效应或文档变化（行号移位）都要重算标记
      lineMarkerChange: (update) =>
        update.docChanged || update.transactions.some((tr) => tr.effects.some((effect) => effect.is(setBlameData))),
      domEventHandlers: {
        mouseover: (view, line, event) => {
          showBlameTooltip(view, view.state.doc.lineAt(line.from).number, event as MouseEvent);
          return false;
        },
        mouseout: (view) => {
          hideBlameTooltip(view);
          return false;
        },
      },
    }),
  ];
}
