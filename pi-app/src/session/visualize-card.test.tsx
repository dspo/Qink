/**
 * visualize 卡的组件测试：details 渲染（caption/路径/Diff 行）、类型 → 动作
 * 路由（web 可渲染走浏览器 sheet，其余交系统应用）、before 的双打开动作、
 * 二次校验拒绝逃逸、HTML 脚本提示；再加注册分发命中——真实事件流里
 * visualize 的卡片走注册卡而不是「其他」紧凑块。
 *
 * 动作路由断言走 openDeliverable 的注入口：bun 同进程并行跑测试文件、共享
 * 全局 window（QWebChannel 现场），组件测试不依赖全局通道的现场——真按钮
 * 只点「逃逸路径」这个什么都不该发生的用例，断言天然免疫竞态；通道本身的
 * 转发与降级归 bridge/shell.test.ts。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { FakeSessionBridge } from "../bridge/fake";
import { ChatView } from "./chat-view";
import { bindBridge, resetStore } from "../store/sessions";
import { detailsOf, isWebRenderable, openDeliverable, safeWorkspacePath, VisualizeCard } from "./visualize-card";
import { toolCardFor } from "./tool-cards";

const SESSION = "test-session";

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function respond(bridge: FakeSessionBridge, commandType: string, data: unknown): void {
  const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === commandType);
  if (!line) throw new Error(`桥上没有发出过 ${commandType}`);
  const command = JSON.parse(line);
  bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: commandType, success: true, data }));
}

function event(bridge: FakeSessionBridge, payload: Record<string, unknown>): void {
  bridge.pushLine(JSON.stringify(payload));
}

async function mount() {
  const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
  bindBridge(bridge);
  respond(bridge, "get_state", {
    thinkingLevel: "off",
    isStreaming: false,
    isCompacting: false,
    steeringMode: "all",
    followUpMode: "all",
    sessionId: SESSION,
    autoCompactionEnabled: true,
    messageCount: 0,
    pendingMessageCount: 0,
  });
  respond(bridge, "get_entries", { entries: [], leafId: null });
  await tick();
  const page = render(<ChatView id={SESSION} />);
  await act(async () => {
    await tick();
  });
  return { bridge, page };
}

/** 注入的动作记录器：路由断言用，不碰全局通道 */
function recordingActions() {
  const calls: Array<["browser" | "system", string]> = [];
  const actions = {
    browser: async (path: string) => {
      calls.push(["browser", path]);
    },
    system: async (path: string) => {
      calls.push(["system", path]);
    },
  };
  return { calls, actions };
}

beforeEach(() => resetStore());
afterEach(() => cleanup());

describe("details 形状校验", () => {
  test("合法 details 原样采信；空串的 before/caption 不带上", () => {
    expect(detailsOf({ kind: "file", path: "a/b.html", before: "a/old.html", caption: "初稿" })).toEqual({
      kind: "file",
      path: "a/b.html",
      before: "a/old.html",
      caption: "初稿",
    });
    expect(detailsOf({ kind: "file", path: "a/b.html", before: "", caption: 42 })).toEqual({
      kind: "file",
      path: "a/b.html",
    });
  });

  test("kind 不是 file、path 非字符串或空、非对象：一律 null", () => {
    expect(detailsOf({ kind: "error" })).toBeNull();
    expect(detailsOf({ kind: "file", path: "" })).toBeNull();
    expect(detailsOf({ kind: "file", path: 7 })).toBeNull();
    expect(detailsOf("file")).toBeNull();
    expect(detailsOf(null)).toBeNull();
  });
});

describe("二次校验与类型路由", () => {
  test("safeWorkspacePath：相对路径放行，绝对与 .. 逃逸拒绝", () => {
    expect(safeWorkspacePath(".zu/artifacts/report.html")).toBe(true);
    expect(safeWorkspacePath("a/b/c.md")).toBe(true);
    expect(safeWorkspacePath("/etc/passwd")).toBe(false);
    expect(safeWorkspacePath("\\windows\\x.html")).toBe(false);
    expect(safeWorkspacePath("../secret.html")).toBe(false);
    expect(safeWorkspacePath("a/../../secret")).toBe(false);
    expect(safeWorkspacePath("")).toBe(false);
  });

  test("isWebRenderable：html/图片/svg/pdf 放行，其余交系统应用", () => {
    for (const name of ["a.html", "b.htm", "c.PNG", "d.jpg", "e.jpeg", "f.gif", "g.svg", "h.pdf"]) {
      expect(isWebRenderable(name)).toBe(true);
    }
    for (const name of ["a.md", "b.ts", "c.txt", "d.htmlx"]) {
      expect(isWebRenderable(name)).toBe(false);
    }
  });

  test("路由：web 可渲染走浏览器 sheet，其余交系统应用；before 各按自己的类型", () => {
    const { calls, actions } = recordingActions();
    openDeliverable(".zu/artifacts/report.html", actions);
    openDeliverable("shot.png", actions);
    openDeliverable("notes/report.md", actions);
    openDeliverable("out/page.html", actions); // before（html）
    openDeliverable("out/notes.diff.md", actions); // before（非 web）
    expect(calls).toEqual([
      ["browser", ".zu/artifacts/report.html"],
      ["browser", "shot.png"],
      ["system", "notes/report.md"],
      ["browser", "out/page.html"],
      ["system", "out/notes.diff.md"],
    ]);
  });

  test("二次校验在路由之前：逃逸路径一个动作都不发生", () => {
    const { calls, actions } = recordingActions();
    openDeliverable("../secret.html", actions);
    openDeliverable("/etc/passwd", actions);
    expect(calls).toEqual([]);
  });
});

describe("visualize 卡渲染与动作", () => {
  const base = { kind: "file", path: ".zu/artifacts/report.html" };

  test("caption 无则标题是文件名；路径行、打开按钮就位；无 before 没有 Diff 行", () => {
    const page = render(<VisualizeCard name="visualize" details={base} state="done" isLast={false} />);
    expect(page.getByTestId("visualize-card")).not.toBeNull();
    expect(page.getByTestId("visualize-filename")!.textContent).toBe("report.html");
    expect(page.getByTestId("visualize-path")!.textContent).toBe(".zu/artifacts/report.html");
    expect(page.queryByTestId("visualize-open")).not.toBeNull();
    expect(page.queryByTestId("visualize-open-before")).toBeNull();
    expect(page.queryByTestId("visualize-diff-note")).toBeNull();
  });

  test("caption 存在时作标题；before 带来 Diff 行与「打开上一版」", () => {
    const page = render(
      <VisualizeCard
        name="visualize"
        details={{ ...base, path: "out/page.html", before: "out/page.before.html", caption: "改版后的落地页" }}
        state="done"
        isLast={false}
      />,
    );
    expect(page.getByTestId("visualize-filename")!.textContent).toBe("改版后的落地页");
    expect(page.getByTestId("visualize-path")!.textContent).toBe("out/page.html");
    expect(page.getByTestId("visualize-diff-note")!.textContent).toBe("Diff: out/page.before.html → out/page.html");
    expect(page.getByTestId("visualize-open-before")!.textContent).toBe("打开上一版");
  });

  test("details 里的逃逸路径：卡照画，真按钮点下去什么都不发生（二次校验兜底）", () => {
    const page = render(
      <VisualizeCard name="visualize" details={{ kind: "file", path: "../secret.html" }} state="done" isLast={false} />,
    );
    expect(page.getByTestId("visualize-card")).not.toBeNull();
    act(() => fireEvent.click(page.getByTestId("visualize-open")));
    // 不抛、不开窗、不留日志——断言对并行的通道现场免疫（有 shell 也只是转发走）
  });

  test("html 交付物带「本地文件；脚本会运行」提示；before 是 html 也提示；md 不提示", () => {
    const html = render(<VisualizeCard name="visualize" details={base} state="done" isLast={false} />);
    expect(html.getByTestId("visualize-scripts-note")!.textContent).toBe("本地文件；脚本会运行");
    cleanup();
    const beforeHtml = render(
      <VisualizeCard name="visualize" details={{ kind: "file", path: "out/x.md", before: "out/y.html" }} state="done" isLast={false} />,
    );
    expect(beforeHtml.getByTestId("visualize-scripts-note")).not.toBeNull();
    cleanup();
    const plain = render(
      <VisualizeCard name="visualize" details={{ kind: "file", path: "notes/report.md" }} state="done" isLast={false} />,
    );
    expect(plain.queryByTestId("visualize-scripts-note")).toBeNull();
  });

  test("形状不对的 details 渲染成空（走不了卡体）", () => {
    const page = render(<VisualizeCard name="visualize" details={{ kind: "error" }} state="done" isLast={false} />);
    expect(page.queryByTestId("visualize-card")).toBeNull();
  });

  test("注册表命中：toolCardFor('visualize') 就是本卡（装配期注册）", () => {
    expect(toolCardFor("visualize")).toBe(VisualizeCard);
  });
});

describe("注册分发（真实事件流）", () => {
  test("visualize 结果带 details：走注册卡，不落「其他」紧凑块", async () => {
    const { bridge, page } = await mount();
    act(() => {
      event(bridge, {
        type: "tool_execution_start",
        toolCallId: "tv1",
        toolName: "visualize",
        args: { type: "file", path: ".zu/artifacts/report.html" },
      });
      event(bridge, {
        type: "tool_execution_end",
        toolCallId: "tv1",
        toolName: "visualize",
        result: {
          content: [{ type: "text", text: "Preview: .zu/artifacts/report.html — 自检页" }],
          details: { kind: "file", path: ".zu/artifacts/report.html", caption: "自检页" },
        },
        isError: false,
        durationMs: 3,
      });
    });
    // 卡在（注册表命中）且紧凑块不在（没有掉进「其他」兜底）
    expect(page.getByTestId("tool-card")).not.toBeNull();
    expect(page.getByTestId("visualize-card")).not.toBeNull();
    expect(page.getByTestId("visualize-filename")!.textContent).toBe("自检页");
    expect(page.queryByTestId("tool-call")).toBeNull();
    expect(page.queryByTestId("tool-body")).toBeNull();
  });
});
