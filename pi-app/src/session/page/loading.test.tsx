/**
 * 加载页（v2）的组件测试：直接渲染 HistoryLoading，store 夹具用
 * FakeSessionBridge + bindBridge——频道已开且报过状态、data.boot 预置 = 热重开
 * （保留现值只进事实），emitBootProgress 推活阶段 = 冷启动/唤醒重附着的播报，
 * 冷频道（未开、未报过状态）绑定即合成「正在启动」。用例移植 v1
 * session.test.tsx「会话横幅与加载面」里的加载四案；精灵槽位钩子、boot
 * 三新面与标题回退是这里的补充断言。页面壳的挂载/卸载分派归
 * session-page.test.tsx（快照落定加载屏整页卸载在那边已钉住）。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { FakeSessionBridge } from "../../bridge/fake";
import type { BootState, ResourcesBootState } from "../../bridge/types";
import { HistoryLoading, _setLoadingSlot } from "./loading";
import { bindBridge, resetStore } from "../../store/sessions";
import { setLocale } from "@/ui/i18n";

const SESSION = "test-session";

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** 回注一条成功应答给 bridge 上最早发出的指定命令 */
function respond(bridge: FakeSessionBridge, commandType: string, data: unknown): void {
  const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === commandType);
  if (!line) throw new Error(`桥上没有发出过 ${commandType}`);
  const command = JSON.parse(line);
  bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: commandType, success: true, data }));
}

/** 一份 resources 载荷（默认可信、无内容；harness 恒带新三面，缺省空清单） */
function resourcesState(overrides: Partial<ResourcesBootState> = {}): ResourcesBootState {
  // Object.assign 而非对象展开：展开会把可选覆盖项的类型（含 undefined）并进结果
  return Object.assign(
    {
      phase: "resources",
      contextFiles: [],
      skills: [],
      skillWarnings: [],
      extensions: [],
      extensionErrors: [],
      trusted: true,
      tools: [],
      mcps: [],
      subagents: [],
      elapsedMs: 5,
    } satisfies ResourcesBootState,
    overrides,
  );
}

const STATE_DATA = {
  model: {
    id: "claude-x",
    name: "Claude X",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://example.invalid",
    input: ["text"],
    cost: {},
    contextWindow: 200000,
    maxTokens: 8192,
    reasoning: true,
  },
  thinkingLevel: "medium",
  isStreaming: false,
  isCompacting: false,
  steeringMode: "all",
  followUpMode: "all",
  sessionFile: "/home/x/.pi/sessions/abc.jsonl",
  sessionId: SESSION,
  sessionName: "测试会话",
  autoCompactionEnabled: true,
  messageCount: 0,
  pendingMessageCount: 0,
};

/** 精灵 svg 里染了某色墨的格子数（按 class 属性数，不依赖 SVG className 实现） */
function inkRects(page: ReturnType<typeof render>, ink: string): number {
  return Array.from(page.getByTestId("session-loading-sprite").querySelectorAll("rect")).filter((rect) =>
    rect.getAttribute("class")?.includes(ink),
  ).length;
}

beforeEach(() => {
  resetStore();
  setLocale("zh-CN");
  _setLoadingSlot(0);
});
afterEach(() => cleanup());

describe("加载页", () => {
  test("冷频道（进程未起）：绑定即合成「正在启动」行，标题装载中", () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    const page = render(<HistoryLoading id={SESSION} />);
    expect(page.queryByTestId("session-loading")).not.toBeNull();
    expect(page.queryByTestId("session-loading-sprite")).not.toBeNull();
    // 频道还没开也没报过状态 = 进程未起：桥在订阅时合成 starting（旧宿主在
    // 首条命令发出时合成，现在归页面），清单只有这一行在转
    expect(page.getByTestId("boot-phase-starting")).not.toBeNull();
    expect(page.queryByTestId("boot-phase-models")).not.toBeNull();
    expect(page.getByTestId("session-loading").textContent).toContain("正在加载对话…");
    expect(page.getByTestId("session-loading").textContent).not.toContain("正在恢复对话…");
  });

  test("频道已报过状态但没有装载事实（如只读镜像页）：像素猫鼬 + 装载中标题，无播报清单", () => {
    const bridge = new FakeSessionBridge(SESSION);
    bridge.established = true;
    bridge.state = "ready";
    bindBridge(bridge);
    const page = render(<HistoryLoading id={SESSION} />);
    expect(page.queryByTestId("session-loading")).not.toBeNull();
    expect(page.queryByTestId("session-loading-sprite")).not.toBeNull();
    // 没有活阶段就没有播报清单；也没有装载事实 = 从没装载过——没有历史可
    // 恢复，标题只能是装载中
    expect(page.queryByTestId("boot-checklist")).toBeNull();
    expect(page.getByTestId("session-loading").textContent).toContain("正在加载对话…");
    expect(page.getByTestId("session-loading").textContent).not.toContain("正在恢复对话…");
  });

  test("热重开：频道的保留现值只进装载事实，加载屏标题走恢复中、不回放播报清单", () => {
    const bridge = new FakeSessionBridge(SESSION);
    // 页面重载订阅时频道已开、报过 ready，data.boot 还留着上一轮装载的现值
    bridge.established = true;
    bridge.state = "ready";
    bridge.bootState = resourcesState({ contextFiles: ["/tmp/workdir/AGENTS.md"], skills: ["alpha"], elapsedMs: 128 });
    bindBridge(bridge);
    const page = render(<HistoryLoading id={SESSION} />);
    // 有事实、无活阶段 = 热重开（runtime 活着，只差快照与转录）
    expect(page.queryByTestId("boot-checklist")).toBeNull();
    expect(page.getByTestId("session-loading").textContent).toContain("正在恢复对话…");
    expect(page.getByTestId("session-loading").textContent).not.toContain("正在加载对话…");
    // 清单不画，事实里的名单自然也不出现
    expect(page.getByTestId("session-loading").textContent).not.toContain("alpha");
  });

  test("加载屏播报附着进度：阶段勾选与已加载内容", () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    const page = render(<HistoryLoading id={SESSION} />);
    // starting 已由桥在订阅时合成；模型目录到达后 starting 行退场
    act(() => {
      bridge.emitBootProgress({ phase: "models", providers: ["anthropic", "openai"], models: 42, elapsedMs: 320 });
    });
    expect(page.queryByTestId("boot-checklist")).not.toBeNull();
    // 有活阶段 = 冷启动/唤醒重附着（真在装载）：标题用装载中
    expect(page.getByTestId("session-loading").textContent).toContain("正在加载对话…");
    // starting 行在模型目录就绪后退场；models 行带摘要数字
    expect(page.queryByTestId("boot-phase-starting")).toBeNull();
    expect(page.getByTestId("boot-phase-models").textContent).toContain("42");
    expect(page.getByTestId("boot-phase-skills").textContent).not.toContain("42");
    // resources 到达：技能与扩展名单、上下文文件、警告数都输出
    act(() => {
      bridge.emitBootProgress(
        resourcesState({
          contextFiles: ["/tmp/workdir/AGENTS.md"],
          skills: ["alpha", "beta"],
          skillWarnings: [{ path: "/tmp/workdir/.agents/skills/bad/SKILL.md", message: "name contains invalid characters" }],
          extensions: ["builtin:codemode", "<inline:3>", "<inline:zu:visualize>", "/tmp/workdir/exts/echo.ts"],
          elapsedMs: 800,
        }),
      );
    });
    const text = page.getByTestId("boot-checklist").textContent;
    expect(text).toContain("alpha · beta");
    expect(text).toContain("echo.ts");
    // 扩展名单归一（issue #12）：内置与命名 inline 可读，匿名占位不出现
    expect(text).toContain("codemode");
    expect(text).toContain("visualize");
    expect(text).not.toContain("<inline:3>");
    expect(text).not.toContain("builtin:codemode");
    expect(text).toContain("AGENTS.md");
    expect(text).toContain("警告 1");
  });

  test("未信任项目的播报带提示行，只染红不改字号", () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    const page = render(<HistoryLoading id={SESSION} />);
    act(() => {
      bridge.emitBootProgress(resourcesState({ trusted: false }));
    });
    expect(page.getByTestId("boot-checklist").textContent).toContain("项目未信任");
    // 提示行与名单小字同一套（12/16），只染红
    const hint = Array.from(page.getByTestId("boot-checklist").querySelectorAll("p")).find((p) =>
      p.textContent?.startsWith("项目未信任"),
    )!;
    expect(hint.className).toContain("text-xs");
    expect(hint.className).toContain("leading-4");
    expect(hint.className).toContain("text-destructive");
  });

  test("boot 三新面：resources 到达即画三行，计数照 payload", () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    const page = render(<HistoryLoading id={SESSION} />);
    act(() => {
      bridge.emitBootProgress(
        resourcesState({ tools: ["read", "edit", "bash", "grep"], mcps: ["qt-docs", "dingtalk"], subagents: ["Explore", "plan-checker"] }),
      );
    });
    expect(page.getByTestId("boot-phase-tools").textContent).toContain("工具");
    expect(page.getByTestId("boot-phase-tools").textContent).toContain("4");
    expect(page.getByTestId("boot-phase-mcps").textContent).toContain("2");
    expect(page.getByTestId("boot-phase-subagents").textContent).toContain("2");
  });

  test("boot 三新面：空清单也画（harness 恒带三面，计数 0 是诚实结果），既有播报照常", () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    const page = render(<HistoryLoading id={SESSION} />);
    act(() => {
      bridge.emitBootProgress(resourcesState({ contextFiles: ["/tmp/workdir/AGENTS.md"], skills: ["alpha", "beta"] }));
    });
    expect(page.getByTestId("boot-phase-tools").textContent).toContain("0");
    expect(page.getByTestId("boot-phase-mcps").textContent).toContain("0");
    expect(page.getByTestId("boot-phase-subagents").textContent).toContain("0");
    expect(page.getByTestId("boot-checklist").textContent).toContain("alpha · beta");
  });

  test("精灵槽位钩子：idle 帧眼斑齐全，blink 帧眼斑塌掉（鼻梁的墨点仍在）", () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    const page = render(<HistoryLoading id={SESSION} />);
    // F0 的 E 斑 8 格 + d 点 6 格 = 14 格眼色；blink 塌掉 E 斑只剩 d 点 6 格
    expect(inkRects(page, "fill-meerkat-eye")).toBe(14);
    act(() => _setLoadingSlot(2));
    expect(inkRects(page, "fill-meerkat-eye")).toBe(6);
    act(() => _setLoadingSlot(3));
    expect(inkRects(page, "fill-meerkat-eye")).toBe(14); // tail flick：又睁开
  });

  test("会话标题回退：名字 → 会话文件名 → id 前八位", async () => {
    // 没有视图：id 前八位
    const page = render(<HistoryLoading id="unbound-session-id" />);
    expect(page.getByTestId("session-loading").textContent).toContain("unbound-");
    page.unmount();
    // 绑定后的空白视图同样没有名字：仍退到 id
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    const bound = render(<HistoryLoading id={SESSION} />);
    expect(bound.getByTestId("session-loading").textContent).toContain(SESSION.slice(0, 8));
    // 快照给出 sessionName：名字优先于文件名 basename（快照两条都应答，store
    // 才落投影——loadSnapshot 等齐 get_state 与 get_entries 才批量应用）
    await act(async () => {
      respond(bridge, "get_state", STATE_DATA);
      respond(bridge, "get_entries", { entries: [], leafId: null });
      await tick();
    });
    expect(bound.getByTestId("session-loading").textContent).toContain("测试会话");
  });
});
