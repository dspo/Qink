/**
 * 代码空间文本编辑器的 CodeMirror 6 内核（镜像 pi-app/src/session/composer-editor.ts
 * 的分工：本模块不认识 React）。CodeEditor.tsx 经 createCodeEditor 工厂拿一个
 * EditorView 挂进 DOM，effect cleanup 必须 destroy()。
 *
 * 职责：
 *  - 基础编辑配置：行号、history、defaultKeymap + historyKeymap + searchKeymap、
 *    indentUnit 两空格、括号匹配、选区同词高亮；
 *  - Mod-s（mac ⌘S / 其余 Ctrl+S）经 Prec.high 键道劫给 onSave——readOnly 也
 *    吞掉（return true），别让浏览器「保存网页」对话框漏进来；
 *  - 语言高亮：.qml 特判同步接自实现的 qmlLanguage（StreamLanguage，无懒加载
 *    chunk）；其余按文件名匹配 @codemirror/language-data 的 LanguageDescription，
 *    异步 load() 后经 Compartment 重配（grammar 各自 chunk-* 懒加载）；
 *  - 主题：dark → oneDark，light → defaultHighlightStyle；外壳 chrome（背景 /
 *    行号槽 / 字体 / 搜索面板）吃 app.css 的 CSS 变量，明暗即换即随。chrome
 *    主题挂在主题 Compartment 之后——同特异性下后挂载者赢，oneDark 的底色
 *    被 var(--bg) 覆盖，与应用外壳一致；
 *  - 程序化整篇替换 setDoc：写前比对（相同即无操作，防 updateListener 回环），
 *    且 addToHistory:false——重载 / 外部刷新不该被 undo 撤回成脏文档；
 *  - blame 内联 gutter：setBlame 经独立 Compartment 挂载 / 移除 blameGutterExtension
 *    （数据走 StateEffect 写 StateField），关闭即整体移除不留占位；
 *  - 搜索跳转 gotoLine：光标定位到行首 + scrollIntoView 居中 + 聚焦
 *    （行号 clamp 到文档范围，越界防御）。
 */
import { Compartment, EditorSelection, EditorState, Prec, Transaction, type Extension } from "@steer/editor/state";
import { EditorView, drawSelection, highlightSpecialChars, keymap, lineNumbers } from "@steer/editor/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@steer/editor/commands";
import {
  LanguageDescription,
  bracketMatching,
  defaultHighlightStyle,
  indentOnInput,
  indentUnit,
  syntaxHighlighting,
} from "@steer/editor/language";
import { highlightSelectionMatches, searchKeymap } from "@steer/editor/search";
import { languages } from "@steer/editor/language-data";
import { oneDark } from "@steer/editor/theme-one-dark";
import type { GitBlameLine } from "./bridge/types";
import { blameGutterExtension, hideBlameTooltip, setBlameData } from "./blame-gutter";
import { qmlLanguage } from "./qml-language";
import { baseName } from "./tree";

/** 明暗语法主题（chrome 主题另外静态挂载，见文件头注记） */
function themeExtensions(dark: boolean): Extension {
  return dark ? oneDark : syntaxHighlighting(defaultHighlightStyle, { fallback: true });
}

/**
 * 外壳 chrome：全部吃 app.css 的 CSS 变量（[data-theme] 驱动明暗，别名层
 * 解析到 Zu 语义令牌）。Chrome consumes the Zu type/space/radius tokens;
 * monospace stays on the app's system mono stack this phase.
 */
const chromeTheme = EditorView.theme({
  "&": {
    backgroundColor: "var(--bg)",
    color: "var(--fg)",
    fontSize: "var(--text-ui-sm)",
    height: "100%",
  },
  ".cm-scroller": {
    fontFamily: "var(--sheet-font-mono)",
    lineHeight: "1.6",
    overflow: "auto",
  },
  ".cm-content": { padding: "var(--space-4) 0" },
  ".cm-line": { padding: "0 var(--space-6) 0 var(--space-4)" },
  "&.cm-focused": { outline: "none" },
  ".cm-gutters": {
    backgroundColor: "var(--bg)",
    color: "var(--line-number)",
    border: "none",
    borderRight: "1px solid var(--line)",
  },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--fg)" },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
    backgroundColor: "var(--sel)",
  },
  ".cm-searchMatch": { backgroundColor: "var(--warn-bg)", outline: "1px solid var(--warn-fg)" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "var(--sel)" },
  ".cm-panels": { backgroundColor: "var(--inset)", color: "var(--fg)" },
  ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--line)" },
  ".cm-panel.cm-search": { fontFamily: "inherit", fontSize: "var(--text-ui-sm)" },
  ".cm-textfield": {
    backgroundColor: "var(--bg)",
    color: "var(--fg)",
    border: "1px solid var(--line)",
    borderRadius: "var(--radius-small)",
    fontFamily: "inherit",
  },
  ".cm-button": {
    backgroundColor: "var(--bg)",
    color: "var(--fg)",
    backgroundImage: "none",
    border: "1px solid var(--line)",
    borderRadius: "var(--radius-control)",
    fontFamily: "inherit",
  },
  ".cm-button:active": { backgroundColor: "var(--hover)" },
  ".cm-tooltip": {
    backgroundColor: "var(--inset)",
    color: "var(--fg)",
    border: "1px solid var(--line)",
  },
});

export interface CodeEditorOptions {
  parent: HTMLElement;
  doc: string;
  /** 当前文件路径（语言匹配 + aria-label） */
  path: string;
  dark: boolean;
  /** 超大截断预览：只读展示（不可编辑、无保存道） */
  readOnly: boolean;
  /** 用户编辑（docChanged）：doc 全文单向同步给会话控制器 */
  onChange: (text: string) => void;
  /** Mod-s：保存（干净 / 只读时由会话控制器自行 no-op） */
  onSave: () => void;
}

/** createCodeEditor 的命令式句柄：CodeEditor.tsx 拿它做程序化读写 */
export interface CodeEditor {
  readonly view: EditorView;
  /** 程序化整篇替换（重载 / 外部刷新）：写前比对 + 不进 undo 历史 */
  setDoc(text: string): void;
  /** 明暗切换（Compartment 重配，不动文档） */
  setDark(dark: boolean): void;
  /** blame 内联 gutter：lines 挂载 / 更新数据；null 整体移除 gutter */
  setBlame(lines: readonly GitBlameLine[] | null): void;
  /** 跳转到行（1-based，clamp 到文档范围）：光标定位 + 滚动居中 + 聚焦 */
  gotoLine(line: number): void;
  destroy(): void;
}

export function createCodeEditor(options: CodeEditorOptions): CodeEditor {
  const themeCompartment = new Compartment();
  const languageCompartment = new Compartment();
  const blameCompartment = new Compartment();
  let blameMounted = false;
  let destroyed = false;
  const fileName = baseName(options.path);
  // QML 高亮是零依赖的同步 StreamLanguage：创建即挂，不走懒加载道
  const isQml = /\.qml$/i.test(fileName);
  const view = new EditorView({
    parent: options.parent,
    state: EditorState.create({
      doc: options.doc,
      extensions: [
        lineNumbers(),
        highlightSpecialChars(),
        history(),
        drawSelection(),
        indentOnInput(),
        bracketMatching(),
        highlightSelectionMatches(),
        indentUnit.of("  "),
        EditorState.tabSize.of(2),
        // 保存道先行：readOnly 也吞掉 Mod-s，防浏览器保存对话框
        Prec.high(
          keymap.of([
            {
              key: "Mod-s",
              run: () => {
                options.onSave();
                return true;
              },
            },
          ]),
        ),
        keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
        themeCompartment.of(themeExtensions(options.dark)),
        chromeTheme,
        languageCompartment.of(isQml ? qmlLanguage() : []),
        blameCompartment.of([]),
        EditorState.readOnly.of(options.readOnly),
        EditorView.editable.of(!options.readOnly),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) options.onChange(update.state.doc.toString());
        }),
        EditorView.contentAttributes.of({ "aria-label": fileName }),
      ],
    }),
  });
  // 语言按文件名匹配（扩展名 / 特殊文件名由 language-data 的表承担），
  // grammar 动态 import 懒加载；装载失败保持纯文本，不影响编辑。
  // .qml 已同步挂载，不进此道
  const description = isQml ? null : LanguageDescription.matchFilename(languages, fileName);
  if (description) {
    description
      .load()
      .then((support) => {
        if (!destroyed) view.dispatch({ effects: languageCompartment.reconfigure(support) });
      })
      .catch(() => {
        // grammar 装不上：保持纯文本
      });
  }
  return {
    view,
    setDoc: (text: string) => {
      if (view.state.doc.toString() === text) return;
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text },
        annotations: Transaction.addToHistory.of(false),
      });
    },
    setDark: (dark: boolean) => {
      view.dispatch({ effects: themeCompartment.reconfigure(themeExtensions(dark)) });
    },
    setBlame: (lines: readonly GitBlameLine[] | null) => {
      if (destroyed) return;
      if (lines === null) {
        hideBlameTooltip(view);
        if (!blameMounted) return;
        blameMounted = false;
        view.dispatch({ effects: blameCompartment.reconfigure([]) });
        return;
      }
      // 首次挂载与数据写入同一事务：新 StateField 先 create 再经 update 收效应
      const effects = blameMounted ? [] : [blameCompartment.reconfigure(blameGutterExtension())];
      blameMounted = true;
      hideBlameTooltip(view); // 数据换代：旧 tooltip 可能挂着过期行信息
      view.dispatch({ effects: [...effects, setBlameData.of(lines)] });
    },
    gotoLine: (line: number) => {
      if (destroyed) return;
      const doc = view.state.doc;
      const target = Math.max(1, Math.min(Math.floor(line), doc.lines));
      const pos = doc.line(target).from;
      view.dispatch({
        selection: EditorSelection.cursor(pos),
        effects: EditorView.scrollIntoView(pos, { y: "center" }),
      });
      view.focus();
    },
    destroy: () => {
      destroyed = true;
      view.destroy();
    },
  };
}
