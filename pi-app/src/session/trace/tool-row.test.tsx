/**
 * 工具行（Trace）的组件测试：收拢/展开、页脚的状态/耗时/退出码、edit 的
 * 红绿 diff 与汇总、截断事实（收拢紧凑计数 + 展开正文事实行）、页脚列
 * 网格与无分割线的结构钉、注册卡分派、复制动作。v1 的
 * session/tool-block.test.tsx 是行为规格——用例逐条移植，装配从 ChatView
 * 换成手造 ToolEntry 夹具直接渲染（行为断言不变，查询随 v2 的实现调整：
 * diff 的红绿行在 CodeBlockLine 的 data-variant 上，不在文本的 -/+ 前缀里）。
 */
import { beforeEach, afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { registerToolCard, toolCardFor } from "@/session/tool-cards";
import { COL_GAP, GUTTER, ICON_SLOT, ToolBlock, openFileTarget } from "./tool-row";
import type { ToolEntry } from "@/store/transcript";

// happy-dom 下动画 promise 永不完成，Collapsible 的退出动画会卡住不卸载；
// BASE_UI_ANIMATIONS_DISABLED 是 Base UI 的官方开关，让开合动画立即结束。
const globalFlags = globalThis as { BASE_UI_ANIMATIONS_DISABLED?: boolean };
globalFlags.BASE_UI_ANIMATIONS_DISABLED = true;

/** 分派用例的替身卡占用的两个键：注册表是进程级共享模块，替身只在用例期间
 * 在位——用例结束把真实卡（visualize-card / ask-result-card 装配期自注册的）
 * 放回去，否则同一进程里后跑的卡自己的测试会拿到替身 */
const STAND_IN_KEYS = ["visualize", "ask_user_question"] as const;
let realCards: Partial<Record<(typeof STAND_IN_KEYS)[number], ReturnType<typeof toolCardFor>>> = {};

beforeEach(() => {
  realCards = { visualize: toolCardFor("visualize"), ask_user_question: toolCardFor("ask_user_question") };
  // 逐例重注册保证本文件的分派 wiring 不受真实卡导入顺序影响
  registerToolCard("visualize", (props) => (
    <div data-testid="fake-visualize" data-islast={props.isLast ? "true" : "false"} />
  ));
  registerToolCard("ask_user_question", () => <div data-testid="fake-ask" />);
});

afterEach(() => {
  cleanup();
  for (const key of STAND_IN_KEYS) {
    const real = realCards[key];
    if (real) registerToolCard(key, real);
  }
});

/** 照 Pi 真实载荷形状的手造夹具（与 store 的 deriveToolFacts 出口同形） */
function tool(overrides: Partial<ToolEntry> = {}): ToolEntry {
  return {
    kind: "tool",
    id: "tool:1",
    toolCallId: "call-1",
    title: "read",
    name: "read",
    toolKind: "read",
    status: "completed",
    output: "",
    diffs: [],
    ...overrides,
  };
}

function renderTool(entry: ToolEntry, isLast = false) {
  return render(<ToolBlock entry={() => entry} isLast={() => isLast} />);
}

describe("通用行：收拢与展开", () => {
  test("bash：收拢是命令首行；展开有 $ 命令与输出；页脚退出码与耗时", () => {
    const page = renderTool(
      tool({
        toolCallId: "t1",
        toolKind: "execute",
        name: "bash",
        title: "bash",
        rawInput: { command: "echo build ok" },
        output: "build ok",
        meta: { durationMs: 1200, exitCode: 0 },
      }),
    );
    expect(page.queryByTestId("tool-preview")!.textContent).toContain("$ echo build ok");
    expect(page.queryByTestId("tool-body")).toBeNull();
    // 页脚：勾 + 1.2s + exit 0（勾与 Spinner 的形状在页脚测试里分开钉）
    expect(page.queryByTestId("tool-duration")!.textContent).toBe("1.2s");
    expect(page.queryByTestId("tool-exit")!.textContent).toBe("exit 0");
    act(() => fireEvent.click(page.queryByTestId("tool-toggle")!));
    expect(page.queryByTestId("tool-command")!.textContent).toBe("$ echo build ok");
    expect(page.queryByTestId("tool-full-output")!.textContent).toContain("build ok");
    // 再点收拢
    act(() => fireEvent.click(page.queryByTestId("tool-toggle")!));
    expect(page.queryByTestId("tool-body")).toBeNull();
    expect(page.queryByTestId("tool-call")).not.toBeNull();
  });

  test("输出保换行：多行文本原样落 DOM（pre-wrap 由 CodeBlockContent 的 wrap 出）", () => {
    const page = renderTool(
      tool({
        toolCallId: "t0",
        toolKind: "execute",
        name: "bash",
        title: "bash",
        rawInput: { command: "cat f" },
        output: "第一行\n第二行\n  缩进保留",
        meta: { durationMs: 5 },
      }),
    );
    act(() => fireEvent.click(page.queryByTestId("tool-toggle")!));
    const lane = page.queryByTestId("tool-full-output")!;
    // wrap=true 落 data-wrap：whitespace-pre-wrap 折长行、保留换行与缩进
    expect(lane.querySelector("pre")!.getAttribute("data-wrap")).not.toBeNull();
    expect(lane.textContent).toBe("第一行\n第二行\n  缩进保留");
  });

  test("bash 多行命令：收拢只露首个非空行；展开触发条是完整命令原文（$ 只在行首）", () => {
    const command = 'set -euo pipefail\nfor dir in a b; do\n  echo "== $dir =="\ndone';
    const page = renderTool(
      tool({
        toolCallId: "t9",
        toolKind: "execute",
        name: "bash",
        title: "bash",
        rawInput: { command },
        output: "== a ==",
        meta: { durationMs: 5, exitCode: 0 },
      }),
    );
    expect(page.queryByTestId("tool-preview")!.textContent).toBe("$ set -euo pipefail");
    act(() => fireEvent.click(page.queryByTestId("tool-toggle")!));
    expect(page.queryByTestId("tool-command")!.textContent).toBe(`$ ${command}`);
    expect(page.queryByTestId("tool-preview")).toBeNull();
  });

  test("展开多行命令：行首图标钉在首行（触发条子项顶对齐，图标在行里下沉 2px 居中）", () => {
    const page = renderTool(
      tool({
        toolCallId: "t9-icon",
        toolKind: "execute",
        name: "bash",
        title: "bash",
        rawInput: { command: "bun install\nbun test\nbun run build" },
      }),
    );
    act(() => fireEvent.click(page.queryByTestId("tool-toggle")!));
    // 布局在 happy-dom 里量不出来，钉的是对齐契约：子项居中时，多行命令会把
    // 16px 的图标推到块的中部
    const trigger = page.queryByTestId("tool-toggle")!;
    expect(trigger.className).toContain("items-start");
    expect(trigger.className).not.toContain("items-center");
    expect(trigger.querySelector("[data-slot=trace-icon]")!.className).toContain("mt-0.5");
  });

  test("bash 非零退出：状态行不进正文，页脚 exit 3 带 destructive 色", () => {
    const page = renderTool(
      tool({
        toolCallId: "t2",
        toolKind: "execute",
        name: "bash",
        title: "bash",
        rawInput: { command: "exit 3" },
        output: "boom",
        meta: { durationMs: 40, exitCode: 3 },
      }),
    );
    act(() => fireEvent.click(page.queryByTestId("tool-toggle")!));
    expect(page.queryByTestId("tool-full-output")!.textContent).toBe("boom");
    const exit = page.queryByTestId("tool-exit")!;
    expect(exit.textContent).toBe("exit 3");
    expect(exit.className).toContain("text-destructive");
  });

  test("空正文展开：触发条落工具名（tool-fallback），正文为空壳", () => {
    const page = renderTool(tool({ toolCallId: "tf", title: "webfetch", name: "webfetch", toolKind: "other" }));
    act(() => fireEvent.click(page.queryByTestId("tool-toggle-other")!));
    expect(page.queryByTestId("tool-fallback")!.textContent).toBe("webfetch");
    expect(page.queryByTestId("tool-preview")).toBeNull();
    act(() => fireEvent.click(page.queryByTestId("tool-toggle-other")!));
    expect(page.queryByTestId("tool-fallback")).toBeNull();
    expect(page.queryByTestId("tool-preview")!.textContent).toBe("webfetch");
  });
});

describe("通用行：edit 的红绿 diff", () => {
  test("diff 红绿行与 +/− 汇总；复制走 diff", () => {
    const page = renderTool(
      tool({
        toolCallId: "t3",
        toolKind: "edit",
        name: "edit",
        title: "edit",
        rawInput: { path: "src/app.ts", edits: [] },
        output: "Successfully replaced 1 block(s).",
        diffs: [{ path: "src/app.ts", oldText: "line 2", newText: "LINE 2" }],
        meta: { durationMs: 10 },
      }),
    );
    act(() => fireEvent.click(page.queryByTestId("tool-toggle-edit")!));
    // 触发条上是参数行，正文里是 diff 与结果输出
    expect(page.queryByTestId("tool-params")!.textContent).toBe("edit src/app.ts");
    const diff = page.queryByTestId("tool-diff")!;
    const removed = diff.querySelectorAll('[data-variant="removed"]');
    const added = diff.querySelectorAll('[data-variant="added"]');
    expect(removed.length).toBe(1);
    expect(added.length).toBe(1);
    expect(removed[0]!.textContent).toBe("line 2");
    expect(added[0]!.textContent).toBe("LINE 2");
    const summary = page.queryByTestId("tool-diff-summary")!.textContent ?? "";
    expect(summary).toContain("+1");
    expect(summary).toContain("−1");
    expect(page.queryByTestId("tool-copy-diff")).not.toBeNull();
    expect(page.queryByTestId("tool-output")!.textContent).toBe("Successfully replaced 1 block(s).");
  });

  test("纯删除的 edit 行：汇总不报凭空 +1，diff 没有绿行（评审必修 1 的意图）", () => {
    const page = renderTool(
      tool({
        toolCallId: "td",
        toolKind: "edit",
        name: "edit",
        title: "edit",
        rawInput: { path: "a.ts", edits: [] },
        output: "ok",
        diffs: [{ path: "a.ts", oldText: "a\nb\nc", newText: "" }],
        meta: { durationMs: 5 },
      }),
    );
    act(() => fireEvent.click(page.queryByTestId("tool-toggle-edit")!));
    const summary = page.queryByTestId("tool-diff-summary")!.textContent ?? "";
    expect(summary).toContain("+0");
    expect(summary).toContain("−3");
    expect(summary).not.toContain("+1");
    const diff = page.queryByTestId("tool-diff")!;
    expect(diff.querySelectorAll('[data-variant="added"]').length).toBe(0);
    expect(diff.querySelectorAll('[data-variant="removed"]').length).toBe(3);
    expect(diff.querySelectorAll('[data-variant="removed"]')[0]!.textContent).toBe("a");
  });
});

describe("通用行：截断事实", () => {
  test("收拢点名紧凑计数（可扫描性不随开合消失）；展开正文里是完整事实行——总行数与路径；不画打开完整输出（依赖外壳通道）", () => {
    const page = renderTool(
      tool({
        toolCallId: "t4",
        toolKind: "execute",
        name: "bash",
        title: "bash",
        rawInput: { command: "cat log" },
        output: "…",
        meta: { truncated: true, totalLines: 2600, fullOutputPath: "/tmp/x.log" },
      }),
    );
    // 收拢态：触发条尾部的紧凑计数（与 diff 汇总同槽位语言）——「哪条 bash
    // 吞了 2600 行」扫转录时可见，v1 的「收拢态也点名」以更轻的形态保留
    expect(page.queryByTestId("tool-truncated-count")!.textContent).toContain("2600");
    act(() => fireEvent.click(page.queryByTestId("tool-toggle")!));
    // 展开态：完整事实行随正文（总行数/路径是这份被截断正文的属性，不是行 chrome）
    expect(page.queryByTestId("tool-total-lines")!.textContent).toContain("2600");
    expect(page.queryByTestId("tool-full-output-path")!.textContent).toBe("/tmp/x.log");
    expect(page.queryByTestId("tool-total-lines")!.closest("[data-testid=tool-body]")).not.toBeNull();
    expect(page.queryByTestId("tool-open-full")).toBeNull();
  });
});

describe("通用行：页脚", () => {
  test("执行中：Spinner 在页脚（tool-running），无耗时与退出码", () => {
    const page = renderTool(
      tool({
        toolCallId: "t5",
        toolKind: "execute",
        name: "bash",
        title: "bash",
        rawInput: { command: "sleep 1" },
        status: "in_progress",
      }),
    );
    expect(page.queryByTestId("tool-running")).not.toBeNull();
    expect(page.queryByTestId("tool-duration")).toBeNull();
    expect(page.queryByTestId("tool-exit")).toBeNull();
    expect(page.queryByTestId("tool-footer")).not.toBeNull();
  });

  test("整行不带分割线段：常态与截断态各全行扫一次（「不加线」定案的结构钉）", () => {
    // 全行扫而非只看页脚前驱：把线画回正文侧（tool-body 之后）同样落在页脚
    // 上方，前驱钉挡不住；code-block/trace/spinner 今天都没有 h-px 线段元素
    const hasRule = (row: HTMLElement) =>
      Array.from(row.querySelectorAll("*")).some((el) => /h-px/.test(el.className) && /bg-line|bg-border/.test(el.className));
    const plain = renderTool(
      tool({ toolCallId: "t9", toolKind: "execute", name: "bash", title: "bash", rawInput: { command: "echo hi" }, output: "hi" }),
    );
    expect(hasRule(within(plain.container).getByTestId("tool-call"))).toBe(false);
    // 同例第二 render 不卸载：用 within() 把查询限在新容器里，卸载交给 afterEach
    const truncated = renderTool(
      tool({
        toolCallId: "ta",
        toolKind: "execute",
        name: "bash",
        title: "bash",
        rawInput: { command: "cat log" },
        output: "…",
        meta: { truncated: true, totalLines: 2600, fullOutputPath: "/tmp/x.log" },
      }),
    );
    expect(hasRule(within(truncated.container).getByTestId("tool-call"))).toBe(false);
  });

  test("页脚排在与触发条同一副列网格上：GUTTER/ICON_SLOT/COL_GAP 从常量取值（单一断言点）", () => {
    const page = renderTool(
      tool({ toolCallId: "tb", toolKind: "execute", name: "bash", title: "bash", rawInput: { command: "echo hi" }, output: "hi" }),
    );
    // glyph 光学中心 12px（GUTTER 4 + ICON_SLOT 16/2）与触发条引导 icon 同列；
    // 耗时起点 24px（4 + 16 + COL_GAP 4）与触发条标题列同列——算术见常量块
    expect(within(page.container).getByTestId("tool-status").className).toContain(ICON_SLOT);
    const footer = within(page.container).getByTestId("tool-footer");
    expect(footer.className).toContain(GUTTER);
    expect(footer.className).toContain(COL_GAP);
  });

  test("失败：警标在页脚；read 已落定带路径时给打开文件钮，执行中不给", () => {
    const done = renderTool(
      tool({ toolCallId: "t6", toolKind: "read", title: "read", rawInput: { path: "src/a.ts" } }),
    );
    expect(done.queryByTestId("tool-open-file")).not.toBeNull();
    done.unmount();
    const running = renderTool(
      tool({ toolCallId: "t7", toolKind: "read", title: "read", rawInput: { path: "src/a.ts" }, status: "in_progress" }),
    );
    expect(running.queryByTestId("tool-open-file")).toBeNull();
    running.unmount();
    const failed = renderTool(
      tool({
        toolCallId: "t8",
        toolKind: "execute",
        name: "bash",
        title: "bash",
        rawInput: { command: "nope" },
        status: "failed",
        output: "command not found",
        meta: { exitCode: 127 },
      }),
    );
    expect(failed.queryByTestId("tool-exit")!.textContent).toBe("exit 127");
  });

  test("复制动作按语境选择：diff > 输出 > 命令 > 输入", () => {
    const command = renderTool(
      tool({ toolCallId: "c1", toolKind: "execute", name: "bash", title: "bash", rawInput: { command: "ls" } }),
    );
    expect(command.queryByTestId("tool-copy-command")).not.toBeNull();
    command.unmount();
    const output = renderTool(
      tool({ toolCallId: "c2", toolKind: "search", name: "grep", title: "grep", rawInput: { pattern: "x" }, output: "hit" }),
    );
    expect(output.queryByTestId("tool-copy-output")).not.toBeNull();
    output.unmount();
    const input = renderTool(tool({ toolCallId: "c3", toolKind: "read", title: "read", rawInput: { path: "a.ts" } }));
    expect(input.queryByTestId("tool-copy-input")).not.toBeNull();
    input.unmount();
    const none = renderTool(tool({ toolCallId: "c4", title: "webfetch", name: "webfetch", toolKind: "other" }));
    expect(none.queryByTestId("tool-copy-command")).toBeNull();
    expect(none.queryByTestId("tool-copy-output")).toBeNull();
    expect(none.queryByTestId("tool-copy-input")).toBeNull();
  });

  test("复制命令：写进剪贴板的是完整多行命令原文（含换行与缩进，不加 $ 提示符）", async () => {
    const command = "python3 - <<'PY'\nimport json\n\n    indent = True\nprint(\"ok\")\nPY";
    const writes: string[] = [];
    const descriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, "clipboard");
    Object.defineProperty(globalThis.navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: (text: string) => {
          writes.push(text);
          return Promise.resolve();
        },
      },
    });
    try {
      const page = renderTool(
        tool({ toolCallId: "c10", toolKind: "execute", name: "bash", title: "bash", rawInput: { command } }),
      );
      fireEvent.click(page.queryByTestId("tool-copy-command")!);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(writes).toEqual([command]);
      page.unmount();
    } finally {
      // 桩用完装回（或卸掉）：同进程里别的用例的剪贴板不受影响
      if (descriptor) Object.defineProperty(globalThis.navigator, "clipboard", descriptor);
      else delete (globalThis.navigator as { clipboard?: unknown }).clipboard;
    }
  });
});

describe("注册卡分派", () => {
  test("有注册卡且结果带 details 时走卡（visualize / ask_user_question），isLast 透传", () => {
    const page = renderTool(
      tool({ toolCallId: "r1", name: "visualize", title: "visualize", toolKind: "other", meta: { details: { path: "a.html" } } }),
      true,
    );
    expect(page.queryByTestId("tool-card")).not.toBeNull();
    expect(page.queryByTestId("fake-visualize")).not.toBeNull();
    expect(page.queryByTestId("fake-visualize")!.getAttribute("data-islast")).toBe("true");
    page.unmount();
    const ask = renderTool(
      tool({ toolCallId: "r2", name: "ask_user_question", title: "ask", toolKind: "other", meta: { details: {} } }),
    );
    expect(ask.queryByTestId("tool-card")).not.toBeNull();
    expect(ask.queryByTestId("fake-ask")).not.toBeNull();
  });

  test("bash 自动转后台结果（details.task）条件走 BackgroundCard；普通 bash 结果仍落通用行", () => {
    const backgrounded = renderTool(
      tool({
        toolCallId: "b1",
        name: "bash",
        title: "bash",
        toolKind: "execute",
        rawInput: { command: "bun run dev" },
        meta: {
          details: {
            task: {
              taskId: "bg-1",
              sessionId: "s",
              command: "bun run dev",
              cwd: "/tmp",
              status: "running",
              exitCode: null,
              startedAt: 1,
              outputFile: "/tmp/state/tasks/s/bg-1.log",
              bytes: 0,
              droppedBytes: 0,
            },
          },
        },
      }),
    );
    expect(backgrounded.queryByTestId("tool-card")).not.toBeNull();
    expect(backgrounded.queryByTestId("bg-card")).not.toBeNull();
    expect(backgrounded.queryByTestId("bg-command")!.textContent).toContain("$ bun run dev");
    backgrounded.unmount();

    const foreground = renderTool(
      tool({
        toolCallId: "b2",
        name: "bash",
        title: "bash",
        toolKind: "execute",
        rawInput: { command: "ls" },
        output: "a.txt",
        meta: { details: { truncation: { truncated: false } } },
      }),
    );
    expect(foreground.queryByTestId("tool-card")).toBeNull();
    expect(foreground.queryByTestId("tool-call")).not.toBeNull();
  });

  test("没有卡或没有 details 都落通用行", () => {
    const noDetails = renderTool(tool({ toolCallId: "r3", name: "visualize", title: "visualize", toolKind: "other" }));
    expect(noDetails.queryByTestId("tool-card")).toBeNull();
    expect(noDetails.queryByTestId("tool-call")).not.toBeNull();
    noDetails.unmount();
    const unknown = renderTool(
      tool({ toolCallId: "r4", name: "mystery", title: "mystery", toolKind: "other", meta: { details: { x: 1 } } }),
    );
    expect(unknown.queryByTestId("tool-card")).toBeNull();
    expect(unknown.queryByTestId("tool-call")).not.toBeNull();
  });
});

describe("工具卡打开文件（纯函数，v1 tool-block-open-file.test 逐条移植）", () => {
  function bare(overrides: Partial<ToolEntry> = {}): ToolEntry {
    return { kind: "tool", id: "tool:1", toolCallId: "call-1", title: "read", name: "read", status: "completed", output: "", diffs: [], ...overrides };
  }

  for (const kind of ["read", "edit", "write"] as const) {
    test(`${kind}：已落定且参数带 path → 返回路径`, () => {
      expect(openFileTarget(bare({ toolKind: kind, rawInput: { path: "src/a.ts" } }))).toBe("src/a.ts");
    });
  }

  test("path 只出现在 locations（结果不带 rawInput）也能打开", () => {
    expect(openFileTarget(bare({ toolKind: "read", locations: [{ path: "/tmp/b.ts" }] }))).toBe("/tmp/b.ts");
  });

  test("bash/grep 不提供打开文件", () => {
    expect(openFileTarget(bare({ toolKind: "execute", rawInput: { command: "ls" } }))).toBeUndefined();
    expect(openFileTarget(bare({ toolKind: "search", rawInput: { pattern: "x" } }))).toBeUndefined();
  });

  test("执行中（pending/in_progress）不提供", () => {
    for (const status of ["pending", "in_progress"] as const) {
      expect(openFileTarget(bare({ toolKind: "write", status, rawInput: { path: "src/a.ts" } }))).toBeUndefined();
    }
  });

  test("没有 path 不提供", () => {
    expect(openFileTarget(bare({ toolKind: "read", rawInput: { line: 1 } }))).toBeUndefined();
  });
});
