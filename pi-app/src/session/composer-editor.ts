/**
 * Chat composer 的 CodeMirror 6 最小内核：裸 textarea + 手搓斜杠菜单升级为
 * CM6 编辑器 + 原生 autocomplete（IDE suggest widget 体验）。本模块不认识
 * React——composer.tsx 经 createComposerView 工厂拿一个 EditorView 挂进 DOM，
 * 草稿真源从此是 CM6 doc（draft signal 只是它的单向投影）。
 *
 * 分工：模糊匹配、键盘导航（↑↓/Enter accept/Esc）、IME 组合期间的门控、
 * 弹层定位与失焦收起全部由 CM6 原生机制承担；本文件只提供四样东西——
 *  1. slashCompletionSource：仅文档前导 `/` 触发的补全源（options 来自
 *     slash.ts 的全量清单：宿主本地五个 + 会话广告的命令）；
 *  2. slashArgumentSource：`/命令␣` 之后的参数补全源（连续 suggest 同款：
 *     候选由 resolve 按命令现取，accept 只替换参数 token，名单随参数键入
 *     经 validFor 存活、敲第二个空格自然收起）；
 *  3. fileCompletionSource：行首或空白后 `@` 触发的文件补全源（候选由
 *     suggest 回调经 RPC 向 harness 现取会话 cwd 子树；filter:false 信任
 *     后端的模糊排序，validFor /^@$/ 让名单随每次键入重取，敲空格形状破掉
 *     自然收起；accept 插入 `@` + 相对路径文本）；
 *  4. placeCompletionInfo：info 面板定位纯函数。CM6 默认 defaultPositionInfo
 *     在窄视口进 narrow 模式会故意叠在列表上——这里改为右够放右、左够放左、
 *     都不够放整个弹层上/下，永不叠列表；
 *  5. 键道：completionKeymap 原生接管 Enter(激活时 accept)/↑↓/Esc
 *     （autocompletion 的 defaultKeymap 挂在 Prec.highest，天然先于本文件的
 *     Prec.high 键道），后者只管「无激活补全」的提交道（Enter/⌘Enter/⇧⌘Enter
 *     三发送道、Shift-Enter 换行、Tab accept）。组合期间（compositionStarted）
 *     Enter 家族一律吞掉——拼音选字不是提交，也不许在组合串里插换行。
 *
 * 测试注记（happy-dom 下已验证）：输入经 view.dispatch({changes, selection,
 * userEvent:"input.type"}) 驱动；激活有 activateOnTypingDelay（75ms）debounce、
 * accept 有 interactionDelay（75ms）守卫，断言前 await ~250ms。keymap 的 Mod
 * 按 CM 的平台嗅探展开（happy-dom 的 UA 判为 linux → Mod=Ctrl；真机 mac 是
 * ⌘）。键事件走 contentDOM.dispatchEvent(new KeyboardEvent(...))，untrusted
 * 也进 handler。
 */
import { Compartment, EditorState, Prec } from "@steer/editor/state";
import { EditorView, keymap, placeholder } from "@steer/editor/view";
import {
  acceptCompletion,
  autocompletion,
  completionStatus,
  type Completion,
  type CompletionContext,
  type CompletionResult,
  type CompletionSource,
} from "@steer/editor/autocomplete";
import { defaultKeymap, history, historyKeymap, insertNewlineAndIndent } from "@steer/editor/commands";
// 提交修饰键的形状住 store（领域状态；ui/input 只是从它转发）——本模块不引 v1 的
// ui/* 界面文件
import type { SubmitModifiers } from "../store/composer";
import type { SlashCommand } from "./slash";
import { K, t } from "../ui/i18n";

// --- info 面板定位（纯函数，positionInfo 单测直接打这里）---------------------

/** 矩形（happy-dom 的 getBoundingClientRect 全零，纯函数收形状数据） */
export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** 视口可用区（CM6 传入的 space：编辑器可视区与视口的交集） */
export type InfoSpace = Rect;

/** CM6 autocomplete 的 positionInfo 返回形状：内联样式 + 附加类 */
export interface InfoPlacement {
  style: string;
  class: string;
}

/**
 * info 面板定位：右够放贴列表右（对齐选中行），左够放贴列表左；两边都放不下
 * 时贴**整个弹层**的下面/上面（按剩余空间选侧，gap 6px，宽 min(400, 可用)），
 * 自定义类把 info 左缘对齐列表——任何视口都不叠列表。垂直位置与 CM6 默认公式
 * 同款：跟随选中行、clamp 进可视区。
 */
export function placeCompletionInfo(list: Rect, option: Rect, info: Rect, space: InfoSpace): InfoPlacement {
  const gap = 6;
  const infoW = info.right - info.left;
  const infoH = info.bottom - info.top;
  // 垂直：跟随选中行，超出可视区就 clamp（同 CM 默认），坐标折算成相对列表顶
  const top = Math.max(space.top, Math.min(option.top, space.bottom - infoH)) - list.top;
  const rightSpace = space.right - list.right;
  const leftSpace = list.left - space.left;
  if (rightSpace >= infoW + gap)
    return { style: `top: ${top}px; left: 100%; max-width: ${Math.min(400, rightSpace - gap)}px`, class: "cm-completionInfo-right" };
  if (leftSpace >= infoW + gap)
    return { style: `top: ${top}px; right: 100%; max-width: ${Math.min(400, leftSpace - gap)}px`, class: "cm-completionInfo-left" };
  // 窄视口：放整个弹层（列表）下方/上方，左缘对齐列表（class 里 left:0）
  const width = Math.min(400, space.right - list.left - gap);
  const height = list.bottom - list.top;
  const belowSpace = space.bottom - list.bottom;
  const aboveSpace = list.top - space.top;
  if (belowSpace >= infoH + gap || belowSpace >= aboveSpace)
    return { style: `top: ${height + gap}px; left: 0; max-width: ${width}px`, class: "cm-completionInfo-steer-below" };
  return { style: `bottom: ${height + gap}px; left: 0; max-width: ${width}px`, class: "cm-completionInfo-steer-above" };
}

/** positionInfo 适配器：CM6 的签名直接转发纯函数 */
function positionCompletionInfo(
  _view: EditorView,
  list: Rect,
  option: Rect,
  info: Rect,
  space: InfoSpace,
): InfoPlacement {
  return placeCompletionInfo(list, option, info, space);
}

// --- 斜杠补全源 ---------------------------------------------------------------

/** 命令行的行内图标（补全行 label 前的小小终端符，随行文字着色） */
const COMMAND_ICON =
  '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5.5l3 2.5-3 2.5"/><path d="M8.5 10.5h3.5"/></svg>';

/**
 * info 面板的内容：标题 + 描述 + 键位提示（DOM 渲染，文本全是自己的）。
 * 命令候选与参数候选共用这套三层排版——命令候选的标题是命令名，参数候选
 * （模型全名等）的标题是候选全名本身。
 */
export function candidateInfoNode(title: string, description: string): Node {
  const wrap = document.createElement("div");
  wrap.className = "steer-cmd-info";
  const head = document.createElement("div");
  head.className = "steer-cmd-info-title";
  head.textContent = title;
  const desc = document.createElement("div");
  desc.className = "steer-cmd-info-desc";
  desc.textContent = description;
  const hint = document.createElement("div");
  hint.className = "steer-cmd-info-hint";
  hint.textContent = t(K.slash.hint);
  wrap.append(head, desc, hint);
  return wrap;
}

/** SlashCommand → CM Completion：label 带 `/`，本地命令 boost 压过散命中。
 * apply 显式追加一个尾随空格（行业惯例：补全即进入参数位）——带参命令
 * 自然落入 slashCompletionSource 的参数领地（`/命令␣` 形状）；无参命令
 * 的空参数位是 settled-empty（validFor /^$/），Enter 落回提交道，不劫持
 * 也不产生重查询死循环。@ 文件补全不走这里（toFileCompletion 默认
 * apply=label，无尾随空格）。 */
function toCompletion(command: SlashCommand): Completion {
  return {
    label: `/${command.name}`,
    apply: `/${command.name} `,
    detail: command.description,
    type: "command",
    section: { name: t(K.slash.section) },
    boost: command.kind === "local" ? 3 : 0,
    info: () => candidateInfoNode(`/${command.name}`, command.description),
  };
}

/**
 * 斜杠补全源（命令 + 参数合一，连续补全/IDE suggest 语义）：按光标前缀形状分支——
 *  - 命令领地（前导 `/`、尚无空白）：命令候选，from 0，validFor /^\/[\w-]*$/
 *    让名单随输入存活（内核就地过滤，不重查询）；
 *  - 参数领地（`/命令␣` 之后）：resolve 按命令现取候选，from 即参数 token 起点
 *    （accept 只替换参数 token、命令名原样），validFor /^\S*$/ 随参数键入存活；
 *    再敲空格（下一参数位）形状破掉 → 重查询，单参数命令名单自然收起；
 *  - 空参数位：空名单 + validFor /^$/（评审收口：「/model␣ + Enter 想开菜单」
 *    不该被默认选中第一项的 accept 劫持成静默换模型；Enter 落回提交道走无参
 *    纪律）。/^$/ 只在仍为空时成立——键入首字符即失活重查询，无死区。
 * 合一而非双源：CM6 在任一源 pending 期间 disable 既有弹层，双源会让名单每键
 * 闪空；单源按形状分支则命令领地的结果始终 settled，IME 组合期原生冻结也保留。
 * 光标须在第一行——斜杠草稿只此一行。resolve 返回 null 的命令（/rename 自由
 * 文本、广告命令）不出候选；async resolve 直接返回 Promise，CM6 原生接住。
 */
export function slashCompletionSource(
  getCommands: () => SlashCommand[],
  resolveArguments?: (command: string) => Completion[] | Promise<Completion[]> | null,
): CompletionSource {
  return (context: CompletionContext): CompletionResult | null | Promise<CompletionResult | null> => {
    const line = context.state.doc.lineAt(context.pos);
    if (line.number !== 1) return null;
    const prefix = context.state.sliceDoc(line.from, context.pos);
    // 命令名 + 恰一段空白 + 参数 token（可空）：`/model `、`/model glm` 命中；
    // `/mod`（命令 token 内）、`/model glm `（第二个空格）、`/model  glm`（双空格）不命中
    const head = resolveArguments ? /^\/(\S+)[ \t](\S*)$/.exec(prefix) : null;
    if (head) {
      // argToken 而非 token：模块级 import 的 token() 令牌助手不被遮蔽
      const argToken = context.matchBefore(/\S*$/);
      if (!argToken) return null;
      const empty: CompletionResult = { from: argToken.from, options: [], validFor: /^$/ };
      if (!argToken.text) return empty;
      const options = resolveArguments!(head[1]!.toLowerCase());
      // Promise（async resolve，如 model 的目录加载）原样上抛——CM6 原生接住
      if (options instanceof Promise)
        return options.then((list) => (list.length ? { from: argToken.from, options: list, validFor: /^\S*$/ } : empty));
      if (!options || options.length === 0) return empty;
      return { from: argToken.from, options, validFor: /^\S*$/ };
    }
    const match = context.matchBefore(/^\/[\w-]*/);
    if (!match || match.from !== 0) return null;
    return { from: 0, options: getCommands().map(toCompletion), validFor: /^\/[\w-]*$/ };
  };
}

/** 参数领地面（测试与复用入口）：命令清单置空的合一源 */
export function slashArgumentSource(
  resolve: (command: string) => Completion[] | Promise<Completion[]> | null,
): CompletionSource {
  return slashCompletionSource(() => [], resolve);
}

// --- 文件补全源 ---------------------------------------------------------------

/**
 * 文件行的行内图标（补全行 label 前的小小纸页，随行文字着色）。命令行的
 * 终端符与它共用同一槽位（addToOptions 按 type 分支）。
 */
const FILE_ICON =
  '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 1.5h5.5L13 5v9.5H4z"/><path d="M9.5 1.5V5H13"/></svg>';

/**
 * 相对路径 → CM Completion。label 带 `@` 前缀即插入文本（默认 apply=label，
 * accept 把 `@token` 整体替换成 `@相对路径`，前缀保留）；displayLabel 只露
 * basename（打字意图所在），目录段进 detail（淡色右位，与 slash 行同一版式
 * ——label 加重 + detail 淡色的两段行）。排序与过滤信任后端（filter:false）。
 */
function toFileCompletion(path: string): Completion {
  const slash = path.lastIndexOf("/");
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  const dir = slash >= 0 ? path.slice(0, slash) : "";
  return {
    label: `@${path}`,
    displayLabel: `@${base}`,
    ...(dir ? { detail: dir } : {}),
    type: "file",
  };
}

/**
 * 非 @ 领地的 settled-empty：不是 null（null = 无结果，CM 在每次 doc 变更
 * 后都会把它重查询、期间弹层被 disable——双源下 slash 领地的名单每键闪空，
 * 见 slashCompletionSource 注记），而是一份空名单结果，只要光标前文本的
 * 尾部不出现 @ 触发形状就存活（validFor 函数形态），@ 一出现即失活重查询。
 */
function fileEmptyAlive(text: string): boolean {
  return !/(^|\s)@[\w./\-]*$/.test(text);
}

/**
 * 文件补全源（composer 的 `@`）：行首或空白后的 `@` + 路径字符（[\w./-]，
 * 含 `/` 让 `@src/` 继续过滤）触发；`@` 前紧贴单词字符（邮箱 a@b、代字号）
 * 不触发（同样给 settled-empty，绝不 null）。候选经 suggest 回调现取（RPC
 * 到 harness，会话路由自带 cwd），CM6 原生接住 Promise；失败（null/异常）
 * 按无候选落定，不弹错误。
 *
 * filter:false + validFor /^@$/：后端已做模糊匹配与排序（basename 命中 >
 * 目录段命中 > 纯子序列），CM 就地过滤会重排打碎它——所以名单不滤、每次
 * 键入越过 "@" 形状即重查询（activateOnTyping 的 75ms debounce 收敛连打，
 * 后端有 per-cwd 缓存，往返毫秒级）。敲空格 token 形状破掉 → 下一查询落
 * 进 settled-empty 分支，弹层自然收起。
 *
 * 与 slash 源的关系：两源形状互斥（`/` 领地无 @ token，@ 领地非前导 /），
 * 各自的 settled 态让另一领地的名单原样存活——slash 领地键入不因本源
 * pending 闪空，反之亦然；进入 @ 领地那一下的重查询窗口（≤75ms debounce
 * + RPC）是 CM6 对 async 源的原生 disabled 语义（同 /model 参数目录加载）。
 */
export function fileCompletionSource(suggest: (query: string) => Promise<string[] | null>): CompletionSource {
  return (context: CompletionContext): CompletionResult | null | Promise<CompletionResult | null> => {
    const token = context.matchBefore(/@[\w./\-]*$/);
    if (!token) return { from: context.pos, options: [], validFor: fileEmptyAlive };
    // 触发领地：@ 之前须是行首或空白
    const line = context.state.doc.lineAt(token.from);
    if (token.from !== line.from) {
      const before = context.state.sliceDoc(line.from, token.from);
      if (!/\s$/.test(before)) return { from: context.pos, options: [], validFor: fileEmptyAlive };
    }
    return suggest(token.text.slice(1)).then(
      (paths) => ({
        from: token.from,
        options: (paths ?? []).map(toFileCompletion),
        validFor: /^@$/,
        filter: false as const,
      }),
      () => ({ from: token.from, options: [], validFor: fileEmptyAlive }),
    );
  };
}

// --- 键道 ---------------------------------------------------------------------

/**
 * 提交道键映射。completionKeymap（defaultKeymap:true，Prec.highest）先行：
 * Enter 在补全激活时被原生 accept 消费，↑↓/Esc 同理原生接管；落到这里的
 * Enter 都是无激活补全的——走提交回调。组合期间（compositionStarted，公开
 * getter）Enter 家族一律吞掉（return true）——拼音选字既不是提交也不是换行。
 */
function composerKeymap(onSubmit: (modifiers: SubmitModifiers) => void) {
  // 组合期间（compositionStarted 是公开 getter，覆盖 compositionstart→end）：
  // Enter 家族一律吞掉（return true）——拼音选字的 Enter 既不是提交也不是换行；
  // 不吞的话会落到 defaultKeymap 的 Enter，在组合串里插进一个换行。吞掉的
  // keydown 不影响 IME 的确认（Chromium 的组合提交不可被 keydown cancel）。
  const composing = (view: EditorView) => view.composing || view.compositionStarted;
  return Prec.high(
    keymap.of([
      {
        key: "Enter",
        run: (view) => {
          if (composing(view)) return true;
          // pending＝补全 debounce 在途（75ms 内的连续键入）。只有斜杠草稿值得
          // 等：名单马上到，吞掉这一下，别把残缺的 /mo 当消息发出去。普通文本
          // 不等——快速打完直接 Enter 必须即时提交（激活 debounce 不拦发送）。
          if (completionStatus(view.state) === "pending" && view.state.sliceDoc(0, 1) === "/") return true;
          onSubmit({ mod: false, shift: false, alt: false });
          return true;
        },
      },
      { key: "Shift-Enter", run: (view) => (composing(view) ? true : insertNewlineAndIndent(view)) },
      { key: "Alt-Enter", run: (view) => (composing(view) ? true : insertNewlineAndIndent(view)) },
      {
        key: "Mod-Enter",
        run: (view) => {
          if (composing(view)) return true;
          onSubmit({ mod: true, shift: false, alt: false });
          return true;
        },
      },
      {
        key: "Shift-Mod-Enter",
        run: (view) => {
          if (composing(view)) return true;
          onSubmit({ mod: true, shift: true, alt: false });
          return true;
        },
      },
      // Tab：激活时 accept（interactionDelay 守卫期内可能 false，落回默认焦点
      // 行为）；无补全不接管——Tab 继续走它自己的焦点移动
      { key: "Tab", run: (view) => (completionStatus(view.state) === "active" ? acceptCompletion(view) : false) },
    ]),
  );
}

// --- 主题（v2 令牌：globals.css 的裸 CSS 变量，明暗跟随 [data-theme]）----------

/**
 * 编辑器与补全弹层的主题。全部吃 globals.css 声明的 v2 令牌（--foreground、
 * --popover、--border、--primary…），明暗主题即换即随。选择器用
 * `.cm-tooltip.cm-tooltip-autocomplete` 双类前缀压过 baseTheme 的 `&light …`
 * 规则（theme 规则挂载在后，特异性打平或更高即赢）。tooltip 容器不设
 * overflow:hidden——info 面板是它 left:100% 的子元素，窄视口还要伸出弹层。
 *
 * 排版（v2 刻度）：输入体 13px/20px 等宽（Geist Mono，等宽档），对齐终端/代码
 * 输入惯例；补全弹层含描述文本，比例更易读，弹层容器显式回 Geist Sans 压住根
 * 的等宽继承（命令名 completionLabel / info-title 仍各自显式等宽，是代码形标签）。
 */
const composerTheme = EditorView.theme({
  "&": {
    fontSize: "13px",
    fontFamily: "var(--font-mono)",
    lineHeight: "20px",
    maxHeight: "240px",
    minHeight: "48px",
    backgroundColor: "transparent",
    color: "var(--foreground)",
    width: "100%",
  },
  ".cm-scroller": { overflowY: "auto", fontFamily: "inherit", lineHeight: "20px" },
  ".cm-content": { padding: "6px 8px", caretColor: "var(--primary)" },
  ".cm-line": { padding: "0", "&::selection": { backgroundColor: "var(--brand-tint)" } },
  "&.cm-focused": { outline: "none" },
  ".cm-placeholder": { color: "var(--faint)" },
  // 弹层壳：popover 视觉（与 shadcn 弹层同一语言：popover 底、border 描边、
  // shadow-md 投影）；比例字体压住根等宽继承
  ".cm-tooltip.cm-tooltip-autocomplete": {
    fontFamily: "var(--font-sans)",
    backgroundColor: "var(--popover)",
    color: "var(--popover-foreground)",
    border: "1px solid var(--border)",
    borderRadius: "var(--radius)",
    boxShadow: "0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1)",
    padding: "4px",
    overflow: "visible",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul": {
    fontFamily: "inherit",
    maxHeight: "280px",
    maxWidth: "min(560px, 92vw)",
    minWidth: "360px",
    height: "auto",
    padding: "0",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li": {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    padding: "4px 6px",
    borderRadius: "calc(var(--radius) * 0.6)",
    cursor: "pointer",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li:hover": {
    backgroundColor: "var(--accent)",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": {
    backgroundColor: "var(--accent)",
    color: "var(--accent-foreground)",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > completion-section": {
    display: "block",
    padding: "4px 6px 2px",
    fontSize: "11px",
    fontWeight: "600",
    letterSpacing: "0.06em",
    color: "var(--faint)",
    opacity: "1",
  },
  ".cm-completionLabel": {
    flex: "0 0 auto",
    fontFamily: "var(--font-mono)",
    fontSize: "13px",
  },
  ".cm-completionMatchedText": { color: "var(--primary)", fontWeight: "600", textDecoration: "none" },
  ".cm-completionDetail": {
    marginLeft: "0",
    flex: "1 1 auto",
    minWidth: "0",
    fontStyle: "normal",
    fontSize: "12px",
    color: "var(--muted-foreground)",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  ".steer-cmd-icon": { display: "inline-flex", flex: "0 0 auto", color: "var(--faint)" },
  ".cm-completionInfo": {
    backgroundColor: "var(--popover)",
    color: "var(--popover-foreground)",
    border: "1px solid var(--border)",
    borderRadius: "var(--radius)",
    boxShadow: "0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1)",
    padding: "0",
    whiteSpace: "normal",
  },
  // 窄视口（放整个弹层上/下）：左缘对齐列表，不叠列表
  ".cm-completionInfo.cm-completionInfo-steer-above, .cm-completionInfo.cm-completionInfo-steer-below": {
    left: "0",
  },
  // info 面板内容三层：命令名（等宽加重）/ 描述 / 键位提示（分隔线压脚）
  ".steer-cmd-info": {
    display: "flex",
    flexDirection: "column",
    gap: "8px",
    padding: "8px 12px",
    fontSize: "12px",
    lineHeight: "1.6",
  },
  ".steer-cmd-info-title": {
    fontFamily: "var(--font-mono)",
    fontSize: "13px",
    fontWeight: "600",
    color: "var(--popover-foreground)",
  },
  ".steer-cmd-info-desc": {
    fontSize: "12px",
    color: "var(--muted-foreground)",
    whiteSpace: "pre-line",
  },
  ".steer-cmd-info-hint": {
    borderTop: "1px solid var(--line)",
    paddingTop: "8px",
    fontSize: "11px",
    color: "var(--faint)",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected] .steer-cmd-icon": {
    color: "var(--accent-foreground)",
  },
});

// --- 工厂 ---------------------------------------------------------------------

/** createComposerView 的命令式句柄：composer.tsx 拿它做程序化读写 */
export interface ComposerEditor {
  readonly view: EditorView;
  /** 草稿现值（CM6 doc 全文） */
  getText(): string;
  /**
   * 程序化整篇替换（set_editor_text 预填、发送清空、appendDraft 追加）。
   * 写前与 doc 比对——相同即无操作，updateListener 不再回写 draft（防回环）。
   */
  setText(text: string): void;
  /**
   * 在光标处插入一段文本（多行照插）。粘贴图片时同一剪贴板里的纯文字由这里
   * 落进输入框——默认粘贴已被附件管线拦下，不补这一下文字就随拦截丢了。
   * 插入后光标落在插入文本之后。
   */
  insertText(text: string): void;
  focus(): void;
  setPlaceholder(text: string): void;
  destroy(): void;
}

export function createComposerView(options: {
  parent: HTMLElement;
  /** 补全源的全量命令清单（现取：会话广告的命令与 locale 描述都会变） */
  commands: () => SlashCommand[];
  /**
   * 斜杠参数的候选解析（slashArgumentSource 消费，按命令名现取）：model 给
   * 模型目录全名、thinking 给档位梯，其余命令 null。可返回 Promise（async
   * 目录加载）。不给即没有任何命令有参数候选。
   */
  resolveArguments?: (command: string) => Completion[] | Promise<Completion[]> | null;
  /**
   * `@` 文件补全的候选拉取（fileCompletionSource 消费）：store 的
   * suggestSessionFiles（RPC 到 harness，会话路由自带 cwd），失败回 null。
   * 不给即 `@` 不触发文件补全（测试或降级形态）。
   */
  suggestFiles?: (query: string) => Promise<string[] | null>;
  /** doc 变了（含用户打字与原生 accept）：单向同步 draft signal */
  onDraftChange: (text: string) => void;
  /** 无激活补全时的提交道（Enter/⌘Enter/⇧⌘Enter 的 modifiers 已归一） */
  onSubmit: (modifiers: SubmitModifiers) => void;
  /** 粘贴仲裁：返回 true 表示已消费（preventDefault 过），CM 不再走默认插入 */
  onPaste?: (event: ClipboardEvent) => boolean;
  placeholder: string;
}): ComposerEditor {
  const placeholderCompartment = new Compartment();
  const view = new EditorView({
    parent: options.parent,
    state: EditorState.create({
      doc: "",
      extensions: [
        history(),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        composerKeymap(options.onSubmit),
        // 粘贴仲裁挂在 contentDOM 的用户级 handler：先于 CM 内建粘贴道，consume
        // 即 preventDefault，截图/文件粘贴进附件管线、文本粘贴放行默认
        EditorView.domEventHandlers({
          paste: (event) => (options.onPaste ? options.onPaste(event) : false),
        }),
        autocompletion({
          // 斜杠源按形状分支（命令领地 / 参数领地），文件源是第二个 override：
          // 两源形状互斥（`/` 前导领地无 @ token），slash 同步返回、文件源
          // async pending 的短暂 disable 是 CM6 对 async 源的原生语义——见
          // slashCompletionSource 与 fileCompletionSource 注记
          override: [
            slashCompletionSource(options.commands, options.resolveArguments),
            ...(options.suggestFiles ? [fileCompletionSource(options.suggestFiles)] : []),
          ],
          // 聊天 composer 的补全只许出现在输入上方（User 决定，不同于通用
          // 编辑器 suggest 的上下翻面）：aboveCursor 首选上方；CM6 默认
          // aboveCursor:false 是下方优先、下方不够才翻上——正是「偶现在光标
          // 下方」的根源。再配合 updateListener 的高度帽（见下），上方空间
          // 不足时列表变矮而不是翻面，翻下条件永不成立。
          aboveCursor: true,
          defaultKeymap: true,
          icons: false,
          addToOptions: [
            {
              position: 20,
              // 图标槽按 type 分支：file 行给纸页，其余（命令/参数）维持终端符
              render: (completion: Completion) => {
                const icon = document.createElement("span");
                icon.className = "steer-cmd-icon";
                icon.innerHTML = completion.type === "file" ? FILE_ICON : COMMAND_ICON;
                return icon;
              },
            },
          ],
          positionInfo: positionCompletionInfo,
          maxRenderedOptions: 60,
          tooltipClass: () => "steer-tooltip",
          optionClass: () => "steer-option",
        }),
        EditorView.lineWrapping,
        placeholderCompartment.of(placeholder(options.placeholder)),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) options.onDraftChange(update.state.doc.toString());
          // 高度帽：列表 max-height 钉到「编辑器顶到视口顶」的可用空间内
          // （上限仍 280、下限 80 保证可用）。CM6 只在上方放不下时才翻面到
          // 下方——帽住高度即永不翻面。弹层在激活 debounce（75ms）结果落地
          // 后的 measure 周期才创建，故每次 update 都帽一次，帽不到就 rAF
          // 重试至多 10 帧（覆盖 debounce + measure），弹层关了自然停。
          const cap = () => {
            const ul = update.view.dom.querySelector(".cm-tooltip-autocomplete ul") as HTMLElement | null;
            if (!ul) return false;
            const above = update.view.dom.getBoundingClientRect().top;
            ul.style.maxHeight = `${Math.max(80, Math.min(280, above - 12))}px`;
            return true;
          };
          if (!cap()) {
            let tries = 0;
            const retry = () => {
              if (cap() || ++tries > 10) return;
              requestAnimationFrame(retry);
            };
            requestAnimationFrame(retry);
          }
        }),
        EditorView.contentAttributes.of({
          "data-testid": "session-input",
          "aria-label": t(K.session.placeholder),
        }),
        composerTheme,
      ],
    }),
  });
  return {
    view,
    getText: () => view.state.doc.toString(),
    setText: (text: string) => {
      if (view.state.doc.toString() === text) return;
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text },
        // 程序化写入的两个语义（set_editor_text 预填、appendDraft 追加）都要
        // 「光标到末尾接着输入」；清空后的位置无所谓
        selection: { anchor: text.length },
      });
    },
    insertText: (text: string) => {
      view.dispatch(view.state.replaceSelection(text));
    },
    focus: () => view.focus(),
    setPlaceholder: (text: string) => {
      view.dispatch({ effects: placeholderCompartment.reconfigure(placeholder(text)) });
    },
    destroy: () => view.destroy(),
  };
}
