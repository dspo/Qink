/**
 * composer-editor 的纯逻辑单测：info 面板定位四象限（右够/左够/窄上/窄下，
 * 任何视口不叠列表）与斜杠补全源形状（仅前导 /、label 带 /、本地 boost、
 * validFor 存活、info 渲染）。CM6 在 happy-dom 下经真 EditorView 驱动。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EditorState } from "@steer/editor/state";
import { EditorView } from "@steer/editor/view";
import { acceptCompletion, autocompletion, completionStatus, currentCompletions, type Completion } from "@steer/editor/autocomplete";
import {
  placeCompletionInfo,
  slashCompletionSource,
  slashArgumentSource,
  fileCompletionSource,
  createComposerView,
  type Rect,
  type ComposerEditor,
} from "./composer-editor";
import type { SlashCommand } from "./slash";

// --- placeCompletionInfo：四象限与钳制 ------------------------------------------

const rect = (left: number, top: number, right: number, bottom: number): Rect => ({ left, top, right, bottom });

describe("placeCompletionInfo（info 面板定位）", () => {
  const space = rect(0, 0, 800, 600); // 视口可用区
  const list = rect(100, 300, 300, 450); // 弹层（列表）：宽 200 高 150
  const option = rect(100, 320, 300, 340); // 选中行
  const info = rect(0, 0, 100, 80); // info 面板：宽 100 高 80

  test("右够放：贴列表右（left:100%），top 跟选中行（相对列表顶）", () => {
    const got = placeCompletionInfo(list, option, info, space);
    expect(got.class).toBe("cm-completionInfo-right");
    expect(got.style).toContain("left: 100%");
    expect(got.style).toContain("top: 20px"); // option.top 320 - list.top 300
    expect(got.style).toContain("max-width: 400px"); // min(400, 500-6)
  });

  test("垂直钳制：选中行靠下时 top 收进可视区底缘", () => {
    const low = rect(100, 580, 300, 600);
    const got = placeCompletionInfo(list, low, info, space);
    expect(got.style).toContain("top: 220px"); // clamp 到 space.bottom - infoH = 520，再减 list.top 300
  });

  test("左够放：贴列表左（right:100%）", () => {
    const atRight = rect(600, 300, 800, 450);
    const got = placeCompletionInfo(atRight, option, info, space);
    expect(got.class).toBe("cm-completionInfo-left");
    expect(got.style).toContain("right: 100%");
  });

  test("窄视口放下方：整个弹层下面（top=列表高+gap，left:0 对齐列表），不叠列表", () => {
    const narrow = rect(0, 0, 400, 600); // 可用宽 400：两边都放不下 106
    const tallList = rect(0, 100, 400, 500); // 列表高 400
    const got = placeCompletionInfo(tallList, option, info, narrow);
    expect(got.class).toBe("cm-completionInfo-steer-below");
    expect(got.style).toContain("top: 406px"); // 列表高 400 + gap 6：起点在列表之外
    expect(got.style).toContain("left: 0");
    expect(got.style).toContain("max-width: 394px"); // 400 - 0 - 6
  });

  test("窄视口放下不够时放上方（bottom=列表高+gap），仍不叠列表", () => {
    const narrow = rect(0, 0, 400, 600);
    const bottomList = rect(0, 200, 400, 560); // 高 360；下方只剩 40 < 86，上方 200 充裕
    const got = placeCompletionInfo(bottomList, option, info, narrow);
    expect(got.class).toBe("cm-completionInfo-steer-above");
    expect(got.style).toContain("bottom: 366px"); // 高 360 + gap 6
    expect(got.style).toContain("left: 0");
  });

  test("窄视口下侧更宽裕时选下方（按剩余空间选侧）", () => {
    const narrow = rect(0, 0, 400, 600);
    const topList = rect(0, 0, 400, 300); // 上方 0、下方 300 充裕
    const got = placeCompletionInfo(topList, option, info, narrow);
    expect(got.class).toBe("cm-completionInfo-steer-below");
  });

  test("窄视口的宽度上限：min(400, 可用宽 - gap)", () => {
    const narrow = rect(0, 50, 300, 600);
    const got = placeCompletionInfo(list, option, info, narrow);
    expect(got.style).toContain("max-width: 194px"); // space.right 300 - list.left 100 - gap 6
  });
});

// --- slashCompletionSource：经真 EditorView 驱动 ---------------------------------

const COMMANDS: SlashCommand[] = [
  { name: "model", description: "打开模型菜单并切换", kind: "local" },
  { name: "thinking", description: "循环切换思考档位", kind: "local" },
  { name: "quit", description: "关闭本页签（会话保留）", kind: "local" },
  { name: "rename", description: "给本会话改名", kind: "local" },
  { name: "compact", description: "压缩当前会话的上下文", kind: "local" },
  { name: "commit", description: "后端广告的命令", kind: "prompt" },
];

function makeView(parent: HTMLElement): EditorView {
  return new EditorView({
    parent,
    state: EditorState.create({
      extensions: [autocompletion({ override: [slashCompletionSource(() => COMMANDS)], defaultKeymap: false, icons: false })],
    }),
  });
}

/** 以「真实输入」的形状驱动（userEvent 对齐 CM 的打字归类） */
function type(view: EditorView, text: string): void {
  view.dispatch({ ...view.state.replaceSelection(text), userEvent: "input.type", scrollIntoView: true });
}

describe("slashCompletionSource（斜杠补全源形状）", () => {
  let parent: HTMLDivElement;
  let view: EditorView;

  beforeEach(() => {
    parent = document.createElement("div");
    document.body.appendChild(parent);
    view = makeView(parent);
  });
  afterEach(() => {
    view.destroy();
    parent.remove();
  });

  /** 激活有 activateOnTypingDelay（默认 75ms）debounce */
  async function settle(ms = 250): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  test("前导 / 出候选：label 全带 /，本地 boost 压过广告命令，info 是渲染函数", async () => {
    type(view, "/");
    await settle();
    expect(completionStatus(view.state)).toBe("active");
    const options = currentCompletions(view.state);
    expect(options.length).toBe(COMMANDS.length);
    expect(options.every((option) => option.label.startsWith("/"))).toBe(true);
    // boost 3：本地五个全部排在无 boost 的广告命令 /commit 之前（同分 tie-break
    // 是 CM 默认的字典序，见 composer-editor.ts 注释）
    expect(options.at(-1)!.label).toBe("/commit");
    expect(options.slice(0, -1).every((option) => COMMANDS.find((command) => `/${command.name}` === option.label)?.kind === "local")).toBe(true);
    // info 是渲染函数：标题带命令名、键位提示词条在列
    const info = options[0]!.info as () => Node;
    const node = info() as HTMLElement;
    expect(node.textContent).toContain("/compact");
    expect(node.textContent).toContain("Enter 插入");
  });

  test("子序列模糊过滤：/mo 收敛到 model；validFor 让名单随输入存活", async () => {
    type(view, "/");
    await settle();
    type(view, "m");
    await settle();
    // validFor 命中：不重查询，内核就地过滤
    expect(currentCompletions(view.state).map((option) => option.label)).toEqual(["/model"]);
    type(view, "o");
    await settle();
    expect(currentCompletions(view.state).map((option) => option.label)).toEqual(["/model"]);
  });

  test("正文里的斜杠不触发（from!==0）：补全只在文档前导", async () => {
    type(view, "试试 /mo");
    await settle();
    expect(completionStatus(view.state)).not.toBe("active");
  });

  test("非斜杠文本不触发", async () => {
    type(view, "普通消息");
    await settle();
    expect(completionStatus(view.state)).not.toBe("active");
  });
});

// --- slashArgumentSource：参数补全源形状（经真 EditorView 驱动）-------------------

/** model 的参数候选：provider/id 全名（与 composer.tsx 的 resolver 同形状） */
const ARG_MODELS: Completion[] = [
  { label: "opencode/glm-5.3", detail: "GLM 5.3", type: "model" },
  { label: "opencode/glm-5.3-flash", detail: "GLM 5.3 Flash", type: "model" },
  { label: "bigmodel/glm-5.3", detail: "GLM 5.3", type: "model" },
];

describe("slashArgumentSource（斜杠参数补全源形状）", () => {
  let parent: HTMLDivElement;
  let view: EditorView | null = null;
  /** resolve 夹具的调用记录（命令名按序） */
  let calls: string[] = [];

  /** 挂一个只有参数源的编辑器：model 给指定候选（可 Promise），其余命令 null */
  function argViewWith(models: Completion[] | Promise<Completion[]> | null): EditorView {
    calls = [];
    return new EditorView({
      parent,
      state: EditorState.create({
        extensions: [autocompletion({ override: [slashArgumentSource((command) => (calls.push(command), command === "model" ? models : null))], defaultKeymap: false, icons: false })],
      }),
    });
  }

  beforeEach(() => {
    parent = document.createElement("div");
    document.body.appendChild(parent);
  });
  afterEach(() => {
    view?.destroy();
    view = null;
    parent.remove();
  });

  /** 激活有 activateOnTypingDelay（默认 75ms）debounce */
  async function settle(ms = 250): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  test("命令 token 内（无空白）不触发：那是命令补全的地盘，resolve 不被问", async () => {
    view = argViewWith(ARG_MODELS);
    type(view, "/mod");
    await settle();
    expect(completionStatus(view.state)).not.toBe("active");
    expect(calls).toEqual([]);
  });

  test("空参数位（/model␣）不出候选（Enter 落回提交道）；键入首字符才问 resolve（小写命令名）", async () => {
    view = argViewWith(ARG_MODELS);
    type(view, "/model ");
    await settle();
    // 收口：空参数位 settled-empty，不劫持「/model␣ + Enter 开菜单」的习惯
    expect(currentCompletions(view.state)).toHaveLength(0);
    expect(calls).toEqual([]);
    // 多字符子序列（CM 单字符只 hit 词界，"/" 后的 g 不算——用 gl 避开该语义）
    type(view, "gl");
    await settle();
    expect(completionStatus(view.state)).toBe("active");
    const labels = currentCompletions(view.state).map((option) => option.label);
    expect(labels.length).toBeGreaterThan(0);
    expect(labels).toEqual(expect.arrayContaining(ARG_MODELS.map((model) => model.label).filter((l) => l.includes("gl"))));
    expect(calls).toEqual(["model"]);
  });

  test("from 是参数 token 起点：accept 只替换 token，命令名保留", async () => {
    view = argViewWith(ARG_MODELS);
    type(view, "/model gl");
    await settle();
    expect(completionStatus(view.state)).toBe("active");
    const picked = currentCompletions(view.state)[0]!.label;
    acceptCompletion(view);
    expect(view.state.doc.toString()).toBe(`/model ${picked}`);
  });

  test("validFor 存活：token 内续打不重查询（resolve 只被问一次），内核就地过滤", async () => {
    view = argViewWith(ARG_MODELS);
    type(view, "/model gl");
    await settle();
    expect(calls).toEqual(["model"]);
    type(view, "m");
    await settle();
    expect(calls).toEqual(["model"]);
    const labels = currentCompletions(view.state).map((option) => option.label);
    expect(labels.length).toBe(3);
    expect(labels.every((label) => label.includes("glm"))).toBe(true);
  });

  test("再敲空格（进入下一参数位）名单收起：单参数命令自然闭合", async () => {
    view = argViewWith(ARG_MODELS);
    type(view, "/model glm");
    await settle();
    expect(completionStatus(view.state)).toBe("active");
    type(view, " ");
    await settle();
    expect(completionStatus(view.state)).not.toBe("active");
  });

  test("resolve 返回 null 的命令不触发（无参数规格，如 /rename 自由文本）", async () => {
    view = argViewWith(ARG_MODELS);
    type(view, "/rename 我的");
    await settle();
    expect(completionStatus(view.state)).not.toBe("active");
    expect(calls).toEqual(["rename"]);
  });

  test("async resolve：Promise 应答落地后才出候选（CM6 原生接住）", async () => {
    view = argViewWith(new Promise((resolve) => setTimeout(() => resolve(ARG_MODELS), 20)));
    // "fl" 是词界前缀（FuzzyMatcher 对单字符查询只认词首）
    type(view, "/model fl");
    await settle();
    expect(completionStatus(view.state)).toBe("active");
    expect(currentCompletions(view.state).map((option) => option.label)).toEqual(["opencode/glm-5.3-flash"]);
  });

  test("光标在第二行不触发：斜杠草稿只此一行", async () => {
    view = argViewWith(ARG_MODELS);
    view.dispatch({
      changes: { from: 0, insert: "\n/model glm" },
      selection: { anchor: 11 },
      userEvent: "input.type",
    });
    await settle();
    expect(completionStatus(view.state)).not.toBe("active");
  });
});

// --- accept 插入语义：slash 尾随空格 / @ 文件不受影响 -------------------------

describe("补全 accept 插入语义（slash 尾随空格）", () => {
  let parent: HTMLDivElement;
  let view: EditorView | null = null;

  beforeEach(() => {
    parent = document.createElement("div");
    document.body.appendChild(parent);
  });
  afterEach(() => {
    view?.destroy();
    view = null;
    parent.remove();
  });

  async function settle(ms = 250): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  function combinedView(calls: string[]): EditorView {
    return new EditorView({
      parent,
      state: EditorState.create({
        extensions: [
          autocompletion({
            override: [
              slashCompletionSource(
                () => COMMANDS,
                (command) => (calls.push(command), command === "model" ? ARG_MODELS : null),
              ),
            ],
            defaultKeymap: false,
            icons: false,
          }),
        ],
      }),
    });
  }

  test("slash 命令 accept 插入文本带尾随空格（补全即进参数位）", async () => {
    view = combinedView([]);
    type(view, "/mo");
    await settle();
    expect(completionStatus(view.state)).toBe("active");
    const picked = currentCompletions(view.state)[0]!.label;
    acceptCompletion(view);
    expect(view.state.doc.toString()).toBe(`${picked} `);
  });

  test("尾随空格自然进入参数领地：续打参数出候选；无参命令空名单不死循环", async () => {
    const calls: string[] = [];
    view = combinedView(calls);
    type(view, "/mo");
    await settle();
    acceptCompletion(view);
    expect(view.state.doc.toString()).toBe("/model ");
    // 空参数位 settled-empty：不劫持 Enter，resolve 不被问
    await settle();
    expect(currentCompletions(view.state)).toHaveLength(0);
    expect(calls).toEqual([]);
    // 键入参数首字符→参数候选自然接棒（期望行为，非异常重查询）
    type(view, "gl");
    await settle();
    expect(completionStatus(view.state)).toBe("active");
    expect(calls).toEqual(["model"]);
    expect(currentCompletions(view.state).length).toBeGreaterThan(0);
  });

  test("无参命令（/quit）accept 后空名单落定：不重查询不劫持", async () => {
    const calls: string[] = [];
    view = combinedView(calls);
    type(view, "/qu");
    await settle();
    acceptCompletion(view);
    expect(view.state.doc.toString()).toBe("/quit ");
    await settle();
    expect(completionStatus(view.state)).not.toBe("active");
    expect(currentCompletions(view.state)).toHaveLength(0);
  });

  test("@ 文件补全不受影响：accept 插入 @路径，无尾随空格", async () => {
    view = new EditorView({
      parent,
      state: EditorState.create({
        extensions: [
          autocompletion({
            override: [fileCompletionSource(async () => ["src/main.ts"])],
            defaultKeymap: false,
            icons: false,
          }),
        ],
      }),
    });
    type(view, "@ma");
    await settle();
    expect(completionStatus(view.state)).toBe("active");
    acceptCompletion(view);
    expect(view.state.doc.toString()).toBe("@src/main.ts");
  });
});

// --- createComposerView：工厂的接线（testID、回写、提交道）------------------------

describe("createComposerView（工厂接线）", () => {
  let host: HTMLDivElement;
  let editor: ComposerEditor;
  const drafts: string[] = [];
  const submits: string[] = [];

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    drafts.length = 0;
    submits.length = 0;
    editor = createComposerView({
      parent: host,
      commands: () => COMMANDS,
      onDraftChange: (text) => drafts.push(text),
      onSubmit: (modifiers) => submits.push(`${modifiers.mod}${modifiers.shift ? "s" : ""}`),
      placeholder: "给个占位",
    });
  });
  afterEach(() => {
    editor.destroy();
    host.remove();
  });

  test("session-input 落在 CM contentDOM；doc 是草稿真源，updateListener 单向回写", () => {
    const input = host.querySelector('[data-testid="session-input"]');
    expect(input).not.toBeNull();
    editor.setText("草稿一段");
    expect(editor.getText()).toBe("草稿一段");
    expect(drafts.at(-1)).toBe("草稿一段");
  });

  test("setText 写前比对：同值不 dispatch（无回环回写）", () => {
    const before = drafts.length;
    editor.setText("");
    expect(drafts.length).toBe(before);
  });

  test("占位经 Compartment 随 streaming 切换（重配不动草稿）", () => {
    editor.setPlaceholder("流式中的占位");
    const placeholder = host.querySelector(".cm-placeholder");
    expect(placeholder?.textContent).toBe("流式中的占位");
    expect(editor.getText()).toBe("");
  });

  test("补全只向上：高度帽把列表 max-height 钉到上方可用空间（happy-dom 矩形全零 → 下限 80）", async () => {
    editor.view.dispatch({ changes: { from: 0, insert: "/" }, selection: { anchor: 1 }, userEvent: "input.type" });
    await new Promise((r) => setTimeout(r, 250));
    const ul = host.querySelector(".cm-tooltip-autocomplete ul") as HTMLElement | null;
    expect(ul).not.toBeNull();
    expect(ul!.style.maxHeight).toBe("80px");
  });
});
