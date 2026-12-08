/**
 * composer `@` 文件补全源的单测（fileCompletionSource，独立文件避免与正在改
 * composer-editor.test.ts 的并行分支冲突）：触发领地（行首/空白后的 @，单词
 * 中间不触发）、候选形状（label 带 @、displayLabel 只露 basename、目录段进
 * detail）、filter:false 保序（排序信任后端）、accept 插入 @ + 相对路径、
 * validFor /^@$/ 的每键重查询、与 slash 源共存。CM6 在 happy-dom 下经真
 * EditorView 驱动（模式照 composer-editor.test.ts）。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EditorState } from "@steer/editor/state";
import { EditorView } from "@steer/editor/view";
import { acceptCompletion, autocompletion, completionStatus, currentCompletions, type CompletionSource } from "@steer/editor/autocomplete";
import {
  createComposerView,
  fileCompletionSource,
  slashCompletionSource,
  type ComposerEditor,
} from "./composer-editor";
import type { SlashCommand } from "./slash";

/** 候选夹具：后端已排序的形状（basename 命中在前），顺序必须原样透传 */
const FILES = ["foo.ts", "src/foo.ts", "docs/readme.md"];

/** 会记录查询串的 suggest 桩（模拟 harness 的 RPC） */
function makeSuggest(paths: string[] | null = FILES): { suggest: (query: string) => Promise<string[] | null>; queries: string[] } {
  const queries: string[] = [];
  return {
    queries,
    suggest: (query: string) => {
      queries.push(query);
      return Promise.resolve(paths);
    },
  };
}

function makeView(parent: HTMLElement, suggest: (query: string) => Promise<string[] | null>, extraSources: CompletionSource[] = []): EditorView {
  return new EditorView({
    parent,
    state: EditorState.create({
      extensions: [
        autocompletion({ override: [...extraSources, fileCompletionSource(suggest)], defaultKeymap: false, icons: false }),
      ],
    }),
  });
}

/** 以「真实输入」的形状驱动（userEvent 对齐 CM 的打字归类） */
function type(view: EditorView, text: string): void {
  view.dispatch({ ...view.state.replaceSelection(text), userEvent: "input.type", scrollIntoView: true });
}

describe("fileCompletionSource（@ 文件补全源形状）", () => {
  let parent: HTMLDivElement;
  let view: EditorView;

  beforeEach(() => {
    parent = document.createElement("div");
    document.body.appendChild(parent);
  });
  afterEach(() => {
    view?.destroy();
    parent.remove();
  });

  /** 激活有 activateOnTypingDelay（默认 75ms）debounce */
  async function settle(ms = 250): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  test("行首 @ 触发：候选顺序原样透传（filter:false，排序信任后端）", async () => {
    const { suggest, queries } = makeSuggest();
    view = makeView(parent, suggest);
    type(view, "@");
    await settle();
    expect(completionStatus(view.state)).toBe("active");
    expect(queries).toEqual([""]);
    expect(currentCompletions(view.state).map((option) => option.label)).toEqual(FILES.map((path) => `@${path}`));
  });

  test("候选形状：label=@相对路径、displayLabel 只露 basename、目录段进 detail", async () => {
    view = makeView(parent, makeSuggest().suggest);
    type(view, "@");
    await settle();
    const options = currentCompletions(view.state);
    expect(options[0]).toMatchObject({ label: "@foo.ts", displayLabel: "@foo.ts", type: "file" });
    expect(options[0]?.detail).toBeUndefined(); // 根下文件无目录段
    expect(options[1]).toMatchObject({ label: "@src/foo.ts", displayLabel: "@foo.ts", detail: "src", type: "file" });
    expect(options[2]).toMatchObject({ label: "@docs/readme.md", displayLabel: "@readme.md", detail: "docs" });
  });

  test("空白后的 @ 触发；accept 插入 @ + 相对路径（前缀保留，token 整体替换）", async () => {
    view = makeView(parent, makeSuggest().suggest);
    type(view, "看看 ");
    type(view, "@sr");
    await settle();
    expect(completionStatus(view.state)).toBe("active");
    // 候选按后端顺序；@sr 由 stub 全量返回（匹配在后端做）
    expect(currentCompletions(view.state).map((option) => option.label)).toEqual(FILES.map((path) => `@${path}`));
    // 选中的是 @foo.ts（后端排序第一）：accept 把 @sr 整体替换
    acceptCompletion(view);
    expect(view.state.doc.toString()).toBe("看看 @foo.ts");
  });

  test("单词中间的 @ 不触发（邮箱语义）；普通文本不触发", async () => {
    const { suggest, queries } = makeSuggest();
    view = makeView(parent, suggest);
    type(view, "邮箱 a@b.com");
    await settle();
    expect(completionStatus(view.state)).not.toBe("active");
    expect(queries).toEqual([]);
    type(view, " 普通消息 ");
    await settle();
    expect(completionStatus(view.state)).not.toBe("active");
    expect(queries).toEqual([]);
  });

  test("每键重查询（validFor /^@$/）：名单随输入向后端收敛，空格形状破掉收起", async () => {
    const { suggest, queries } = makeSuggest();
    view = makeView(parent, suggest);
    type(view, "@s");
    await settle();
    expect(queries).toEqual(["s"]);
    type(view, "r");
    await settle();
    expect(queries).toEqual(["s", "sr"]);
    // 空格：token 形状破掉 → 源不中 → 弹层收起（不再发查询）
    type(view, " ");
    await settle();
    expect(completionStatus(view.state)).not.toBe("active");
    expect(queries).toEqual(["s", "sr"]);
  });

  test("suggest 失败（null / reject）按无候选落定，不冒错误", async () => {
    view = makeView(parent, () => Promise.resolve(null));
    type(view, "@");
    await settle();
    expect(currentCompletions(view.state)).toHaveLength(0);

    const boom = makeView(parent, () => Promise.reject(new Error("backend gone")));
    type(boom, "@");
    await settle();
    // CM6 对 async 源的 reject 是关弹层 + 记异常：编辑器仍可用
    expect(boom.state.doc.toString()).toBe("@");
    boom.destroy();
  });

  test("斜杠领地不受影响：/mo 出命令候选，@ 源不被问", async () => {
    const COMMANDS: SlashCommand[] = [{ name: "model", description: "切换模型", kind: "local" }];
    const { suggest, queries } = makeSuggest();
    view = makeView(parent, suggest, [slashCompletionSource(() => COMMANDS)]);
    type(view, "/mo");
    await settle();
    expect(completionStatus(view.state)).toBe("active");
    expect(currentCompletions(view.state).map((option) => option.label)).toEqual(["/model"]);
    expect(queries).toEqual([]);
  });

  test("createComposerView 的 suggestFiles 接线：@ 触发、草稿照常投影", async () => {
    const { suggest } = makeSuggest();
    const drafts: string[] = [];
    let editor: ComposerEditor | null = null;
    try {
      editor = createComposerView({
        parent,
        commands: () => [],
        suggestFiles: suggest,
        onDraftChange: (text) => drafts.push(text),
        onSubmit: () => {},
        placeholder: "test",
      });
      type(editor.view, "@");
      await settle();
      expect(completionStatus(editor.view.state)).toBe("active");
      expect(currentCompletions(editor.view.state).map((option) => option.label)).toEqual(FILES.map((path) => `@${path}`));
      acceptCompletion(editor.view);
      expect(editor.getText()).toBe("@foo.ts");
      expect(drafts.at(-1)).toBe("@foo.ts");
    } finally {
      editor?.destroy();
    }
  });
});
