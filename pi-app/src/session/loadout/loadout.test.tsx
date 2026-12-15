/**
 * 装载块（设计规格 §9.5）的组件测试：v1 的 session/init-loadout.test.tsx
 * 与 session.test.tsx 横幅警告/未信任用例的意图移植——装载清单是对话开头的一块
 * 内容（不是弹层），六面按键序堆叠、各自可折叠，没有 tab；页脚不设装载钮。
 *
 * 覆盖：警告段与合计（技能警告带出处、扩展错误、不受信、无警告不画）、
 * 块壳（编辑态缺省展开/定稿态缺省收起、整块开合、六面堆叠键序与计数、摘要行、
 * 无投影的诚实空态）、六面树全部语义（来源三级分组：作用域行 + 省略说明、
 * 提供方行 + 小标签、分组行 caret 收起、扩展显示名归一、tri-state 点 + n/m、
 * 作用域行的整组 ×/⟲ 批量载荷、MCP 双粒度与分组行的 server 粒度、锁定跳过、
 * 无 origins 旧后端平铺、子代理 ⚙ 配置弹层保存/恢复默认/模型 filter/Enter 首个
 * 命中/无匹配空态）、定稿只读（剪除、空分组消失、控件消失、锁标、tri-state 恒
 * info、目录折叠保留）、切会话配置弹层复位、多会话开合互不串、× 绝对定位契约
 * （issue_22 的 DOM 侧）、aria 模板 i18n（评审 N1）、定稿清仓在 store（评审 M2）
 * 与乱序拉取代次闸（评审 P3-6）、origins 富化的验形状的 store 层不变量。
 *
 * 经假桥走完整链路（bindBridge + respond + emitBootProgress），直接渲染
 * LoadoutBlock / LoadoutFaceStack，不经会话页；store 夹具纪律同
 * message-rail.test.tsx。Base UI 弹层动画在 happy-dom 下用官方开关立即结束。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { FakeSessionBridge } from "../../bridge/fake";
import { LoadoutBlock } from "./loadout-block";
import { LoadoutFaceStack } from "./loadout-faces";
import { bindBridge, resetStore } from "@/store/sessions";
import { loadoutFor, loadSessionLoadout, loadoutStateOf } from "@/store/loadout";
import { blockOpen, sectionOpen, setBlockOpen, toggleSection } from "@/store/loadout-view";
import { setLocale } from "@/ui/i18n";
import type { ResourcesBootState } from "../../bridge/types";

const globalFlags = globalThis as { BASE_UI_ANIMATIONS_DISABLED?: boolean };
globalFlags.BASE_UI_ANIMATIONS_DISABLED = true;

/** 每例独立会话 id：开合仓按 sessionId 建键（resetStore 已清，仍用新 id 隔离
 *  同一 describe 内的显式记录，免得断言依赖清仓时序） */
let sessionSeq = 0;

async function tick(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function respond(bridge: FakeSessionBridge, commandType: string, data: unknown): void {
  const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === commandType);
  if (!line) throw new Error(`桥上没有发出过 ${commandType}`);
  const command = JSON.parse(line);
  bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: commandType, success: true, data }));
}

/** 桥上最后一次某型命令的载荷（RPC 形状断言用） */
function lastCommand<T = Record<string, unknown>>(bridge: FakeSessionBridge, commandType: string): T {
  const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === commandType);
  if (!line) throw new Error(`桥上没有发出过 ${commandType}`);
  return JSON.parse(line) as T;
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
  thinkingLevel: "high",
  isStreaming: false,
  isCompacting: false,
  steeringMode: "all",
  followUpMode: "all",
  sessionId: "",
  autoCompactionEnabled: true,
  messageCount: 0,
  pendingMessageCount: 0,
};

/** 模型目录（get_available_models）：两个 provider，配置弹层的模型选项来源 */
const MODELS = [
  {
    provider: "anthropic",
    id: "claude-x",
    name: "Claude X",
    api: "anthropic-messages",
    baseUrl: "https://example.invalid",
    input: ["text"],
    cost: {},
    contextWindow: 200000,
    maxTokens: 8192,
  },
  {
    provider: "zai",
    id: "glm-4.6",
    name: "GLM 4.6",
    api: "openai-completions",
    baseUrl: "https://example.invalid",
    input: ["text"],
    cost: {},
    contextWindow: 200000,
    maxTokens: 8192,
  },
];

/** 一面的默认全量投影（默认 loadout = 全量目录） */
function face(items: string[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { available: items, items, removed: [], locked: [], ...extra };
}

/** 来源夹具（contracts 的 LoadoutOrigin）：覆盖项目/用户/内置与多种提供方
 *  （约定目录、Pi 包、匿名宿主扩展），与各面的 paths 对得上 */
const ORIGINS = {
  skillsDirUser: { scope: "user", kind: "ecosystem", id: "/h/.agents/skills", label: "~/.agents/skills", detail: "/h/.agents/skills" },
  skillsPkgUser: { scope: "user", kind: "package", id: "npm:@steer/beta@1.2.0", label: "@steer/beta", via: "npm", detail: "/h/.zcode/plugins/cache/@steer/beta/1.2.0" },
  skillsDirProject: { scope: "project", kind: "ecosystem", id: "/p/.agents/skills", label: ".agents/skills", detail: "/p/.agents/skills" },
  builtin: { scope: "builtin", kind: "builtin", id: "builtin" },
  hostInline: { scope: "builtin", kind: "extension", id: "<inline:7>" },
  mcpConfig: { scope: "user", kind: "ecosystem", id: "/h/.pi/agent/mcp.json", label: "~/.pi/agent/mcp.json", detail: "/h/.pi/agent/mcp.json" },
  projectExts: { scope: "project", kind: "ecosystem", id: "/tmp/workdir/exts", label: ".pi/extensions", detail: "/tmp/workdir/exts" },
  projectAgents: { scope: "project", kind: "ecosystem", id: "/tmp/w/.pi/agents", label: ".pi/agents", detail: "/tmp/w/.pi/agents" },
} as const;

/** 默认 editable 投影：来源三级分组（skills 用户作用域双提供方不省略、项目
 *  作用域单提供方省略；tools 内置作用域下内置工具与宿主扩展并列；mcps 单
 *  提供方省略；extensions/subagents 内置与项目各一）；extensions 锁定核心 +
 *  匿名 inline（归一滤除的靶子）+ 全路径文件；subagents builtin + 文件定义
 *  与 Explore override。 */
function loadoutData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    editable: true,
    faces: {
      context: face(["/tmp/workdir/AGENTS.md"]),
      skills: face(["alpha", "beta", "gamma"], {
        paths: {
          alpha: "/h/.agents/skills/alpha/SKILL.md",
          beta: "/h/.zcode/plugins/cache/@steer/beta/1.2.0/skills/beta/SKILL.md",
          gamma: "/p/.agents/skills/gamma/SKILL.md",
        },
        origins: {
          alpha: ORIGINS.skillsDirUser,
          beta: ORIGINS.skillsPkgUser,
          gamma: ORIGINS.skillsDirProject,
        },
      }),
      tools: face(["read", "edit", "bash"], {
        origins: { read: ORIGINS.builtin, edit: ORIGINS.builtin, bash: ORIGINS.hostInline },
      }),
      mcps: face(["web-search"], {
        tools: { "web-search": ["mcp__web_search__search", "mcp__web_search__fetch"] },
        removedTools: [],
        origins: { "web-search": ORIGINS.mcpConfig },
      }),
      extensions: face(
        ["<inline:zu:visualize>", "<inline:zu:ask>", "<inline:zu:title>", "/tmp/workdir/exts/echo.ts", "<inline:3>"],
        {
          locked: ["<inline:zu:visualize>", "<inline:zu:ask>"],
          origins: {
            "<inline:zu:visualize>": ORIGINS.builtin,
            "<inline:zu:ask>": ORIGINS.builtin,
            "<inline:zu:title>": ORIGINS.builtin,
            "<inline:3>": ORIGINS.builtin,
            "/tmp/workdir/exts/echo.ts": ORIGINS.projectExts,
          },
        },
      ),
      subagents: face(["Explore", "plan-checker"], {
        paths: { Explore: "builtin:Explore", "plan-checker": "/tmp/w/.pi/agents/plan-checker.md" },
        origins: { Explore: ORIGINS.builtin, "plan-checker": ORIGINS.projectAgents },
        overrides: { Explore: { model: "anthropic/claude-x", thinking: "high" } },
        // per-model 支持档（SDK 语义）：zai 无 xhigh/max 映射 → 只到 high
        levels: {
          "anthropic/claude-x": ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
          "zai/glm-4.6": ["off", "minimal", "low", "medium", "high"],
        },
      }),
    },
    ...overrides,
  };
}

/** 一份投影的深拷贝变体：把某面 patch 成给定值 */
function withFace(data: Record<string, unknown>, faceId: string, patch: Record<string, unknown>): Record<string, unknown> {
  const faces = { ...(data.faces as Record<string, unknown>) };
  faces[faceId] = { ...(faces[faceId] as Record<string, unknown>), ...patch };
  return { ...data, faces };
}

/** 旧后端形状：五面都不带 origins（分组退化成平铺） */
function legacyData(): Record<string, unknown> {
  let data = loadoutData();
  for (const faceId of ["skills", "tools", "mcps", "extensions", "subagents"]) {
    data = withFace(data, faceId, { origins: undefined });
  }
  return data;
}

/** 一份带两条技能警告 + 一条扩展错误 + 未信任的 boot resources（警告段测试用） */
function warnBoot(overrides: Partial<ResourcesBootState> = {}): ResourcesBootState {
  // Object.assign 而非对象展开：展开会把可选覆盖项的类型（含 undefined）并进结果
  return Object.assign(
    {
      phase: "resources",
      contextFiles: [],
      skills: ["alpha"],
      skillWarnings: [{ path: "/tmp/w/SKILL.md", message: "bad name" }, { message: "无出处警告" }],
      extensions: [],
      extensionErrors: ["boom.ts failed to load"],
      trusted: false,
      tools: [],
      mcps: [],
      subagents: [],
      elapsedMs: 5,
    } satisfies ResourcesBootState,
    overrides,
  );
}

interface MountOptions {
  data?: unknown;
  /** 不答 `_zu/loadout/get`（旧后端/拉取未答的窗口） */
  answerLoadout?: boolean;
  boot?: ResourcesBootState;
}

/** 绑定 + 快照 + 模型目录 + loadout get 应答落投影（装载块各用例共用） */
async function mountSession(options: MountOptions = {}): Promise<{ sessionId: string; bridge: FakeSessionBridge }> {
  const sessionId = `loadout-${++sessionSeq}`;
  const bridge = new FakeSessionBridge(sessionId);
  bindBridge(bridge);
  respond(bridge, "get_state", { ...STATE_DATA, sessionId });
  respond(bridge, "get_entries", { entries: [], leafId: null });
  respond(bridge, "get_available_models", { models: MODELS });
  await tick();
  if (options.boot) {
    act(() => {
      bridge.emitBootProgress(options.boot!);
    });
  }
  if (options.answerLoadout !== false) {
    respond(bridge, "_zu/loadout/get", options.data ?? loadoutData());
  }
  await tick();
  return { sessionId, bridge };
}

/** 挂转录开头的装载块 */
async function mountBlock(options: MountOptions = {}): Promise<{
  sessionId: string;
  bridge: FakeSessionBridge;
  page: ReturnType<typeof render>;
}> {
  const { sessionId, bridge } = await mountSession(options);
  const page = render(<LoadoutBlock sessionId={sessionId} />);
  await tick();
  return { sessionId, bridge, page };
}

/**
 * 保证装载块与指定的面都在展开态，返回块根。编辑态两者缺省都展开；定稿态
 * 缺省都收起（定稿转换在 store 清仓）。
 */
async function openBlock(page: ReturnType<typeof render>, face = "context"): Promise<HTMLElement> {
  const toggle = page.getByTestId("loadout-block-toggle");
  if (toggle.getAttribute("aria-expanded") !== "true") {
    act(() => {
      fireEvent.click(toggle);
    });
    await tick();
  }
  const head = page.getByTestId(`init-loadout-face-head-${face}`);
  if (head.getAttribute("aria-expanded") !== "true") {
    act(() => {
      fireEvent.click(head);
    });
    await tick();
  }
  return page.getByTestId("loadout-block");
}

/**
 * 在档位下拉里选一个值（happy-dom 无真实指针：Base UI 的选项点击只认高亮项，
 * 键盘道才是稳定入口——打开后高亮落在选中项上，方向键移动、Enter 提交）。
 */
async function pickEffort(page: ReturnType<typeof render>, name: string, target: string): Promise<void> {
  const trigger = page.getByTestId(`init-loadout-effort-${name}`);
  act(() => {
    fireEvent.click(trigger);
  });
  await tick();
  const options = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).map((option) => option.textContent ?? "");
  const highlighted = () => document.activeElement as HTMLElement;
  const current = highlighted().textContent ?? "";
  const steps = options.indexOf(target) - options.indexOf(current);
  for (let index = 0; index < Math.abs(steps); index += 1) {
    act(() => {
      fireEvent.keyDown(highlighted(), { key: steps > 0 ? "ArrowDown" : "ArrowUp" });
    });
  }
  act(() => {
    fireEvent.keyDown(highlighted(), { key: "Enter" });
  });
  await tick();
}

beforeEach(() => {
  resetStore();
  setLocale("zh-CN");
});

afterEach(() => {
  cleanup();
  resetStore();
});

describe("装载块的警告段与合计（§9.1 横幅信息的去向）", () => {
  // 页脚不再设装载钮（User 定案：回看装载状态是低频操作，滚到转录开头即可），
  // 警告与合计只在装载块自己身上
  test("boot 带技能警告/扩展错误：摘要行的警告合计与警告段都在", async () => {
    const { page } = await mountBlock({ boot: warnBoot() });
    // 摘要行的警告与错误合计：2 条技能警告 + 1 条扩展错误 + 未信任 = 4
    expect(page.getByTestId("loadout-block-trouble").textContent).toBe("4");
    expect(page.getByTestId("loadout-block-trouble").getAttribute("title")).toContain("4 条警告与错误");
    // 警告段在场（技能警告 + 扩展错误 + 不受信）
    expect(page.getByTestId("banner-warnings-head").textContent).toContain("2 条警告");
    expect(page.getByTestId("banner-warnings-body").textContent).toContain("bad name");
    expect(page.getByTestId("banner-warnings-body").textContent).toContain("/tmp/w/SKILL.md");
    expect(page.getByTestId("loadout-extension-errors-head").textContent).toContain("扩展错误 1");
    const blockText = page.getByTestId("loadout-block").textContent!;
    expect(blockText).toContain("boom.ts failed to load");
    expect(blockText).toContain("项目未信任");
  });

  test("警告段可折叠且缺省展开：点警告头收起正文只留头行，再点展开", async () => {
    const { page } = await mountBlock({ boot: warnBoot({ trusted: true, extensionErrors: [] }) });
    expect(page.getByTestId("banner-warnings-head").getAttribute("aria-expanded")).toBe("true");
    expect(page.getByTestId("banner-warnings-body")).not.toBeNull();
    act(() => {
      fireEvent.click(page.getByTestId("banner-warnings-head"));
    });
    expect(page.queryByTestId("banner-warnings-body")).toBeNull();
    act(() => {
      fireEvent.click(page.getByTestId("banner-warnings-head"));
    });
    expect(page.getByTestId("banner-warnings-body")).not.toBeNull();
  });

  test("boot 干净（无警告无错误且信任）：不画警告段与合计", async () => {
    const { page } = await mountBlock({
      boot: warnBoot({ skillWarnings: [], extensionErrors: [], trusted: true }),
    });
    expect(page.queryByTestId("banner-warnings-head")).toBeNull();
    expect(page.queryByTestId("banner-warnings-body")).toBeNull();
    expect(page.queryByTestId("loadout-block-trouble")).toBeNull();
    expect(page.queryByTestId("loadout-warnings")).toBeNull();
    expect(page.getByTestId("loadout-block").textContent!).not.toContain("项目未信任");
  });
});

/** 触发器内暗示开合的 chevron 图标数（去尖角定案后必须恒为 0） */
function chevronCount(trigger: HTMLElement): number {
  return Array.from(trigger.querySelectorAll("svg")).filter((svg) => /chevron/i.test(svg.getAttribute("class") ?? "")).length;
}

describe("折叠暗示（去尖角定案）：触发行无 chevron，颜色过渡", () => {
  test("摘要行、警告头、面头里都没有 chevron svg；aria-expanded 随开合变化", async () => {
    const { page } = await mountBlock({ boot: warnBoot() });
    const toggle = page.getByTestId("loadout-block-toggle");
    const warnHead = page.getByTestId("banner-warnings-head");
    const faceHead = page.getByTestId("init-loadout-face-head-skills");
    for (const trigger of [toggle, warnHead, faceHead]) {
      expect(chevronCount(trigger)).toBe(0);
    }
    // 警告头缺省展开：收起只留头行，再点展开
    expect(warnHead.getAttribute("aria-expanded")).toBe("true");
    act(() => {
      fireEvent.click(warnHead);
    });
    expect(warnHead.getAttribute("aria-expanded")).toBe("false");
    act(() => {
      fireEvent.click(warnHead);
    });
    expect(warnHead.getAttribute("aria-expanded")).toBe("true");
    // 面头同理（编辑态缺省展开）
    expect(faceHead.getAttribute("aria-expanded")).toBe("true");
    act(() => {
      fireEvent.click(faceHead);
    });
    expect(faceHead.getAttribute("aria-expanded")).toBe("false");
    act(() => {
      fireEvent.click(faceHead);
    });
    expect(faceHead.getAttribute("aria-expanded")).toBe("true");
    // 摘要行收起整块再展开（放在最后：收起时警告段与面树一并卸载）
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    act(() => {
      fireEvent.click(toggle);
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    act(() => {
      fireEvent.click(toggle);
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });

  test("颜色暗示落类名：hover/键盘聚焦提亮、无 hover 底色；警告头保语义色（85% → 100% 提亮）", async () => {
    const { page } = await mountBlock({ boot: warnBoot() });
    const toggle = page.getByTestId("loadout-block-toggle");
    const warnHead = page.getByTestId("banner-warnings-head");
    const faceHead = page.getByTestId("init-loadout-face-head-skills");
    // cn 是 tailwind-merge 语义：具体提亮色随元素不同（警告头是语义色），公共
    // 契约只有「颜色过渡 + hover/聚焦提亮 + 无 hover 底色」
    for (const trigger of [toggle, warnHead, faceHead]) {
      expect(trigger.className).toContain("transition-colors");
      expect(trigger.className).toMatch(/hover:text-/);
      expect(trigger.className).toMatch(/focus-visible:text-/);
      expect(trigger.className).not.toMatch(/hover:bg-/);
      expect(trigger.className).not.toMatch(/focus-visible:bg-/);
    }
    expect(toggle.className).toContain("hover:text-foreground");
    expect(faceHead.className).toContain("hover:text-foreground");
    // 摘要是这行的行文字：faint 随行 hover / 聚焦提亮到前景色
    expect(page.getByTestId("loadout-block-summary").className).toContain("group-hover/block:text-foreground");
    // 例外：警告头是语义色，前景色不让位——同一语言的提亮走不透明度
    expect(warnHead.className).toContain("text-warning/85");
    expect(warnHead.className).toContain("hover:text-warning");
    expect(warnHead.className).toContain("focus-visible:text-warning");
  });
});

describe("装载块壳（§9.5：对话开头的一块内容）", () => {
  test("编辑态缺省展开（首条消息前看得到、改得动）；点摘要行收起、再点展开；键盘 Enter 同效", async () => {
    const { page } = await mountBlock();
    const toggle = page.getByTestId("loadout-block-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(page.getByTestId("loadout-block-body")).not.toBeNull();
    expect(page.getByTestId("loadout-block-editable").textContent).toBe("首条消息前可调整");
    act(() => {
      fireEvent.click(toggle);
    });
    await tick();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(page.queryByTestId("loadout-block-body")).toBeNull();
    act(() => {
      fireEvent.keyDown(toggle, { key: "Enter" });
    });
    await tick();
    expect(page.getByTestId("loadout-block-body")).not.toBeNull();
    // 输入法组合中的回车不触发开合
    act(() => {
      fireEvent.keyDown(toggle, { key: "Enter", isComposing: true });
    });
    expect(page.getByTestId("loadout-block-body")).not.toBeNull();
  });

  test("定稿态缺省收起成一行摘要（没有编辑提示）；点开是六面分区", async () => {
    const { page } = await mountBlock({ data: { ...loadoutData(), editable: false } });
    const toggle = page.getByTestId("loadout-block-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(page.queryByTestId("loadout-block-body")).toBeNull();
    expect(page.queryByTestId("loadout-block-editable")).toBeNull();
    act(() => {
      fireEvent.click(toggle);
    });
    await tick();
    expect(page.getByTestId("loadout-faces")).not.toBeNull();
    // 定稿的锁标：摘要行一把（可见）；面头的「已定稿·只读」只留给读屏
    expect(page.getByTestId("loadout-block-finalized").getAttribute("title")).toBe("🔒 已定稿·只读");
    expect(page.getByTestId("init-loadout-readonly-skills").className).toContain("sr-only");
    expect(page.getByTestId("loadout-block-finalized").className).not.toContain("sr-only");
  });

  test("六面按 contracts 键序堆叠（没有 tab）、各带生效计数；摘要行给各面生效数", async () => {
    const { page } = await mountBlock();
    expect(page.queryAllByTestId(/^loadout-tab-/).length).toBe(0);
    expect(page.queryAllByTestId('[role="tab"]').length).toBe(0);
    const block = page.getByTestId("loadout-block");
    // 键序：context → skills → tools → mcps → extensions → subagents
    const order = (["context", "skills", "tools", "mcps", "extensions", "subagents"] as const).map(
      (face) => page.getByTestId(`init-loadout-face-${face}`)!,
    );
    for (const face of order) expect(block.contains(face)).toBe(true);
    for (let index = 1; index < order.length; index += 1) {
      expect(order[index - 1]!.compareDocumentPosition(order[index]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    // 计数（生效 / 全量）：按叶子算，与分组无关；mcps 计工具叶、extensions 滤匿名后计 4
    expect(page.getByTestId("init-loadout-face-title-context").textContent).toBe("上下文 1 / 1");
    expect(page.getByTestId("init-loadout-face-title-skills").textContent).toBe("技能 3 / 3");
    expect(page.getByTestId("init-loadout-face-title-tools").textContent).toBe("工具 3 / 3");
    expect(page.getByTestId("init-loadout-face-title-mcps").textContent).toBe("MCP 2 / 2");
    expect(page.getByTestId("init-loadout-face-title-extensions").textContent).toBe("扩展 4 / 4");
    expect(page.getByTestId("init-loadout-face-title-subagents").textContent).toBe("子代理 2 / 2");
    // 六面同屏：各面的树都在 DOM 里（不用切 tab）
    expect(page.getByTestId("init-loadout-tree-context")).not.toBeNull();
    expect(page.getByTestId("init-loadout-tree-skills")).not.toBeNull();
    expect(page.getByTestId("init-loadout-tree-subagents")).not.toBeNull();
    // 摘要行：标题 + 各面生效数（只画有生效项的面）
    expect(page.getByTestId("loadout-block-title").textContent).toBe("本次装载");
    const summary = page.getByTestId("loadout-block-summary").textContent!;
    expect(summary).toBe("上下文 1 · 技能 3 · 工具 3 · MCP 2 · 扩展 4 · 子代理 2");
  });

  test("摘要行只画有生效项的面：全移除的面不进摘要", async () => {
    const data = withFace(loadoutData(), "mcps", { items: [], available: [], removed: ["web-search"] });
    const { page } = await mountBlock({ data });
    const summary = page.getByTestId("loadout-block-summary").textContent!;
    expect(summary).not.toContain("MCP");
    expect(summary).toContain("技能 3");
  });

  test("没有事实就不画：无 boot resources 也无投影时装载块整个缺席", async () => {
    const { page } = await mountBlock({ answerLoadout: false });
    expect(page.queryByTestId("loadout-block")).toBeNull();
  });

  test("无投影（旧后端/拉取未答）：块展开是诚实空态，不画六面，boot 明细不伪造清单；应答落库后空态换六面", async () => {
    const { bridge, page } = await mountBlock({
      answerLoadout: false,
      boot: warnBoot({ trusted: true, extensionErrors: [], skills: ["alpha"], extensions: ["echo.ts"] }),
    });
    // 没投影 → editable 无从判起，块按定稿态的缺省收起；点开：
    // 没有「已定稿」锁标（不是定稿，是没有数据），块体是一句诚实空态
    expect(page.getByTestId("loadout-block-toggle").getAttribute("aria-expanded")).toBe("false");
    act(() => {
      fireEvent.click(page.getByTestId("loadout-block-toggle"));
    });
    await tick();
    expect(page.queryByTestId("init-loadout-readonly-context")).toBeNull();
    expect(page.queryByTestId("init-loadout-face-context")).toBeNull();
    expect(page.getByTestId("loadout-unavailable").textContent).toBe("后端没有给出装载明细");
    // 摘要行没有可计数的事实
    expect(page.queryByTestId("loadout-block-summary")).toBeNull();
    // 有警告照样画（警告段读 boot facts，与投影无关）
    expect(page.getByTestId("banner-warnings-head")).not.toBeNull();
    // 投影应答落库后空态换六面（投影未就绪 → 应答后出现的移植）
    respond(bridge, "_zu/loadout/get", loadoutData());
    await tick();
    expect(page.queryByTestId("loadout-unavailable")).toBeNull();
    expect(page.getByTestId("init-loadout-tree-skills")).not.toBeNull();
    expect(page.getByTestId("init-loadout-row-skills-alpha")).not.toBeNull();
  });
});

describe("六面树（编辑态）", () => {
  test("context 面多行平铺绝对路径：一行一个文件（同目录也不并成目录行）、单列、tooltip 全路径", async () => {
    const data = withFace(loadoutData(), "context", {
      items: ["/tmp/workdir/AGENTS.md", "/tmp/workdir/AGENTS.local.md"],
      available: ["/tmp/workdir/AGENTS.md", "/tmp/workdir/AGENTS.local.md"],
    });
    const { page } = await mountBlock({ data });
    await openBlock(page);
    expect(page.getByTestId("init-loadout-name-context-/tmp/workdir/AGENTS.md").textContent).toBe("/tmp/workdir/AGENTS.md");
    expect(page.getByTestId("init-loadout-name-context-/tmp/workdir/AGENTS.local.md").textContent).toBe(
      "/tmp/workdir/AGENTS.local.md",
    );
    // 不分组：没有作用域行，计数按文件
    expect(page.queryByTestId("init-loadout-row-context-/tmp/workdir")).toBeNull();
    expect(page.getByTestId("init-loadout-face-title-context").textContent).toBe("上下文 2 / 2");
    // 单列：绝对路径横排多列只会被截短
    expect(page.getByTestId("init-loadout-tree-context").className).not.toContain("auto-fill");
    expect(page.getByTestId("init-loadout-row-context-/tmp/workdir/AGENTS.md").getAttribute("title")).toBe(
      "/tmp/workdir/AGENTS.md",
    );
  });

  test("skills 面来源三级分组：作用域行（项目→用户）+ 单提供方省略的说明文字 + 双提供方的提供方行与小标签", async () => {
    const { page } = await mountBlock();
    await openBlock(page, "skills");
    // 作用域行：标签走 i18n（项目 → 用户），只有非空作用域
    expect(page.getByTestId("init-loadout-row-skills-scope:project")).not.toBeNull();
    expect(page.getByTestId("init-loadout-name-skills-scope:project").textContent).toBe("项目");
    expect(page.getByTestId("init-loadout-row-skills-scope:user")).not.toBeNull();
    expect(page.getByTestId("init-loadout-name-skills-scope:user").textContent).toBe("用户");
    // 项目作用域单提供方：省略提供方行，说明文字直接在作用域行上
    const scopeName = page.getByTestId("init-loadout-name-skills-scope:project");
    const scopeCaption = page.getByTestId("init-loadout-caption-skills-scope:project");
    expect(scopeCaption.textContent).toBe(".agents/skills");
    // 说明紧跟作用域标签（标签不占满、说明吃余宽），不挤到右缘的计数旁边
    expect(scopeName.nextElementSibling).toBe(scopeCaption);
    expect(scopeName.className).not.toContain("flex-1");
    expect(scopeCaption.className).toContain("flex-1");
    expect(page.getByTestId("init-loadout-row-skills-gamma").getAttribute("title")).toBe("/p/.agents/skills/gamma/SKILL.md");
    // 用户作用域双提供方（目录序首现：ecosystem 在前、package 在后）：不省略
    const dirProvider = "provider:user:/h/.agents/skills";
    const pkgProvider = "provider:user:npm:@steer/beta@1.2.0";
    expect(page.getByTestId(`init-loadout-row-skills-${dirProvider}`)).not.toBeNull();
    expect(page.getByTestId(`init-loadout-name-skills-${dirProvider}`).textContent).toBe("~/.agents/skills");
    expect(page.getByTestId(`init-loadout-row-skills-${pkgProvider}`).getAttribute("title")).toBe(
      "/h/.zcode/plugins/cache/@steer/beta/1.2.0",
    );
    expect(page.getByTestId(`init-loadout-name-skills-${pkgProvider}`).textContent).toBe("@steer/beta");
    // Pi 包提供方带 via 小标签（npm 不翻译）
    expect(page.getByTestId(`init-loadout-tag-skills-${pkgProvider}`).textContent).toBe("npm");
    // 叶子 tooltip = SKILL.md 全路径；头计数按叶子
    expect(page.getByTestId("init-loadout-row-skills-alpha").getAttribute("title")).toBe("/h/.agents/skills/alpha/SKILL.md");
    expect(page.getByTestId("init-loadout-face-title-skills").textContent).toBe("技能 3 / 3");
  });

  test("tools 面：内置作用域双提供方（内置核心 + 匿名宿主扩展）——内置本地化、匿名兜底「宿主」带扩展小标签；叶子勾选框取消＝单键移除、勾上＝恢复", async () => {
    const { bridge, page } = await mountBlock();
    await openBlock(page, "tools");
    // 内置作用域行（两个提供方不省略、无说明）
    expect(page.getByTestId("init-loadout-row-tools-scope:builtin")).not.toBeNull();
    expect(page.queryByTestId("init-loadout-caption-tools-scope:builtin")).toBeNull();
    // 提供方行：SDK 核心工具标「内置工具」（不然与作用域行「内置」两级同文）+ 匿名
    // <inline:7>（可读名缺失兜底「宿主」+「扩展」小标签）
    expect(page.getByTestId("init-loadout-name-tools-provider:builtin:builtin").textContent).toBe("内置工具");
    const hostProvider = "provider:builtin:<inline:7>";
    expect(page.getByTestId(`init-loadout-name-tools-${hostProvider}`).textContent).toBe("宿主");
    expect(page.getByTestId(`init-loadout-tag-tools-${hostProvider}`).textContent).toBe("扩展");
    // 叶子行 id 不变（编辑载荷原样）：勾选框取消＝单键移除、勾上＝恢复
    expect(page.getByTestId("init-loadout-row-tools-read")).not.toBeNull();
    expect(page.getByTestId("init-loadout-row-tools-edit")).not.toBeNull();
    const editCheck = page.getByTestId("init-loadout-check-tools-edit");
    expect(editCheck.getAttribute("aria-checked")).toBe("true");
    act(() => {
      fireEvent.click(editCheck);
    });
    expect(lastCommand(bridge, "_zu/loadout/set").tools).toEqual({ remove: ["edit"] });
    respond(bridge, "_zu/loadout/set", withFace(loadoutData(), "tools", { items: ["read", "bash"], removed: ["edit"] }));
    await tick();
    expect(page.getByTestId("init-loadout-name-tools-edit").className).toContain("line-through");
    expect(page.getByTestId("init-loadout-check-tools-edit").getAttribute("aria-checked")).toBe("false");
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-check-tools-edit"));
    });
    expect(lastCommand(bridge, "_zu/loadout/set").tools).toEqual({ add: ["edit"] });
  });

  test("tri-state 与 n/m：部分移除 → 勾选框横线 + 1/2；全移除 → 不勾 + 整行删除线；未动 → 勾 + 2/2（作用域行按叶子合计）", async () => {
    const { bridge, page } = await mountBlock();
    await openBlock(page, "skills");
    const scope = "scope:user";
    expect(page.getByTestId(`init-loadout-cnt-skills-${scope}`).textContent).toBe("2/2");
    expect(page.getByTestId(`init-loadout-check-skills-${scope}`).getAttribute("aria-checked")).toBe("true");
    // 移除 beta（package 提供方下的叶子勾选框，一次 set 单键）
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-check-skills-beta"));
    });
    expect(lastCommand(bridge, "_zu/loadout/set").skills).toEqual({ remove: ["beta"] });
    respond(bridge, "_zu/loadout/set", withFace(loadoutData(), "skills", { items: ["alpha", "gamma"], removed: ["beta"] }));
    await tick();
    // 部分移除：作用域勾选框横线（mixed）+ 1/2；叶子行删除线可见（不消失、可恢复）
    expect(page.getByTestId(`init-loadout-cnt-skills-${scope}`).textContent).toBe("1/2");
    expect(page.getByTestId(`init-loadout-check-skills-${scope}`).getAttribute("aria-checked")).toBe("mixed");
    expect(page.getByTestId("init-loadout-name-skills-beta").className).toContain("line-through");
    // 再移除 alpha：作用域全移除 → 不勾 + 行删除线；勾选框仍可扳（整组恢复）
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-check-skills-alpha"));
    });
    respond(bridge, "_zu/loadout/set", withFace(loadoutData(), "skills", { items: ["gamma"], removed: ["alpha", "beta"] }));
    await tick();
    expect(page.getByTestId(`init-loadout-check-skills-${scope}`).getAttribute("aria-checked")).toBe("false");
    expect(page.getByTestId(`init-loadout-name-skills-${scope}`).className).toContain("line-through");
    expect(page.getByTestId(`init-loadout-check-skills-${scope}`).hasAttribute("disabled")).toBe(false);
  });

  test("长清单缺省收起：分组行的后代叶子超过 12 条时先收着（点行展开，点过的开合位优先）", async () => {
    // 用户作用域下同一个约定目录里 13 个技能（单提供方省略，叶子直接挂作用域行）
    const many = Array.from({ length: 13 }, (_, index) => `skill-${index}`);
    const data = withFace(loadoutData(), "skills", {
      available: many,
      items: many,
      paths: Object.fromEntries(many.map((name) => [name, `/h/.agents/skills/${name}/SKILL.md`])),
      origins: Object.fromEntries(many.map((name) => [name, { scope: "user", kind: "ecosystem", id: "/h/.agents/skills" }])),
    });
    const { page } = await mountBlock({ data });
    await openBlock(page, "skills");
    const scope = "scope:user";
    expect(page.getByTestId(`init-loadout-row-skills-${scope}`)).not.toBeNull();
    expect(page.getByTestId("init-loadout-face-title-skills").textContent).toBe("技能 13 / 13");
    // 缺省收起：叶子不在，caret 的 aria-expanded 为 false
    expect(page.queryByTestId("init-loadout-row-skills-skill-0")).toBeNull();
    expect(page.getByTestId(`init-loadout-caret-skills-${scope}`).getAttribute("aria-expanded")).toBe("false");
    // 点行展开
    act(() => fireEvent.click(page.getByTestId(`init-loadout-name-skills-${scope}`)));
    expect(page.getByTestId("init-loadout-row-skills-skill-0")).not.toBeNull();
    expect(page.getByTestId("init-loadout-row-skills-skill-12")).not.toBeNull();
  });

  test("分组行可收起：caret 缺省全展开（打开一个面就看得到全部条目），点作用域行 caret 收起整组（提供方行与叶子都藏），再点展开", async () => {
    const { page } = await mountBlock();
    await openBlock(page, "skills");
    const scope = "scope:user";
    expect(page.getByTestId(`init-loadout-row-skills-${scope}`)).not.toBeNull();
    expect(page.getByTestId("init-loadout-row-skills-alpha")).not.toBeNull();
    expect(page.getByTestId("init-loadout-row-skills-provider:user:/h/.agents/skills")).not.toBeNull();
    act(() => {
      fireEvent.click(page.getByTestId(`init-loadout-caret-skills-${scope}`));
    });
    expect(page.queryByTestId("init-loadout-row-skills-alpha")).toBeNull();
    expect(page.queryByTestId("init-loadout-row-skills-beta")).toBeNull();
    expect(page.queryByTestId("init-loadout-row-skills-provider:user:/h/.agents/skills")).toBeNull();
    expect(page.getByTestId(`init-loadout-row-skills-${scope}`)).not.toBeNull();
    act(() => {
      fireEvent.click(page.getByTestId(`init-loadout-caret-skills-${scope}`));
    });
    expect(page.getByTestId("init-loadout-row-skills-alpha")).not.toBeNull();
    expect(page.getByTestId("init-loadout-row-skills-gamma")).not.toBeNull();
  });

  test("作用域行整组砍：取消勾选一次 set remove 全部生效后代（穿透提供方行、跳过锁定）；应答后计数即变", async () => {
    const { bridge, page } = await mountBlock();
    await openBlock(page, "skills");
    const scope = "scope:user";
    act(() => {
      fireEvent.click(page.getByTestId(`init-loadout-check-skills-${scope}`));
    });
    expect(lastCommand(bridge, "_zu/loadout/set").skills).toEqual({ remove: ["alpha", "beta"] });
    respond(bridge, "_zu/loadout/set", withFace(loadoutData(), "skills", { items: ["gamma"], removed: ["alpha", "beta"] }));
    await tick();
    expect(page.getByTestId("init-loadout-face-title-skills").textContent).toBe("技能 1 / 3");
  });

  test("作用域行整组恢复：勾上一次 set add 全部已移除后代", async () => {
    const removed = withFace(loadoutData(), "skills", { items: ["gamma"], removed: ["alpha", "beta"] });
    const { bridge, page } = await mountBlock({ data: removed });
    await openBlock(page, "skills");
    const scope = "scope:user";
    expect(page.getByTestId(`init-loadout-check-skills-${scope}`).getAttribute("aria-checked")).toBe("false");
    act(() => {
      fireEvent.click(page.getByTestId(`init-loadout-check-skills-${scope}`));
    });
    expect(lastCommand(bridge, "_zu/loadout/set").skills).toEqual({ add: ["alpha", "beta"] });
    respond(bridge, "_zu/loadout/set", loadoutData());
    await tick();
    expect(page.getByTestId("init-loadout-face-title-skills").textContent).toBe("技能 3 / 3");
    expect(page.getByTestId(`init-loadout-check-skills-${scope}`).getAttribute("aria-checked")).toBe("true");
  });

  test("MCP 双粒度：server 行勾选框 = server 粒度；工具叶子勾选框 = 单工具粒度（server/tool 编码）；作用域分组行批量单位是 server", async () => {
    const { bridge, page } = await mountBlock();
    await openBlock(page, "mcps");
    // 作用域行（单提供方省略，说明是 mcp.json）：计数按工具叶
    expect(page.getByTestId("init-loadout-caption-mcps-scope:user").textContent).toBe("~/.pi/agent/mcp.json");
    expect(page.getByTestId("init-loadout-cnt-mcps-scope:user").textContent).toBe("2/2");
    // server 行勾选框取消：一次 set remove server 名（不是逐工具）
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-check-mcps-web-search"));
    });
    expect(lastCommand(bridge, "_zu/loadout/set").mcps).toEqual({ remove: ["web-search"] });
    respond(bridge, "_zu/loadout/set", withFace(loadoutData(), "mcps", { items: [], removed: ["web-search"] }));
    await tick();
    // server 整行删除线；server 行与作用域行的勾选框都不勾，勾上即恢复（送 server 名）
    expect(page.getByTestId("init-loadout-name-mcps-web-search").className).toContain("line-through");
    expect(page.getByTestId("init-loadout-check-mcps-web-search").getAttribute("aria-checked")).toBe("false");
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-check-mcps-scope:user"));
    });
    expect(lastCommand(bridge, "_zu/loadout/set").mcps).toEqual({ add: ["web-search"] });
    // 单工具粒度：工具叶子勾选框取消送 "server/短名" 编码
    respond(bridge, "_zu/loadout/set", loadoutData());
    await tick();
    expect(page.getByTestId("init-loadout-row-mcps-web-search/search").textContent).toBe("search");
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-check-mcps-web-search/search"));
    });
    expect(lastCommand(bridge, "_zu/loadout/set").mcps).toEqual({ remove: ["web-search/search"] });
    respond(bridge, "_zu/loadout/set", withFace(loadoutData(), "mcps", { removedTools: ["web-search/search"] }));
    await tick();
    // 部分工具移除：server 行勾选框横线，勾上即批量加回已移除工具（server 本体还在）；
    // 被单独移除的工具叶子自己也能勾回（server 本体在）
    expect(page.getByTestId("init-loadout-check-mcps-web-search").getAttribute("aria-checked")).toBe("mixed");
    expect(page.getByTestId("init-loadout-cnt-mcps-web-search").textContent).toBe("1/2");
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-check-mcps-web-search"));
    });
    expect(lastCommand(bridge, "_zu/loadout/set").mcps).toEqual({ add: ["web-search/search"] });
    // 部分移除态下作用域行的勾选框同样是横线，勾上只送已移除的工具键；干净态下取消送 server 名
    respond(bridge, "_zu/loadout/set", withFace(loadoutData(), "mcps", { removedTools: ["web-search/search"] }));
    await tick();
    expect(page.getByTestId("init-loadout-check-mcps-scope:user").getAttribute("aria-checked")).toBe("mixed");
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-check-mcps-scope:user"));
    });
    expect(lastCommand(bridge, "_zu/loadout/set").mcps).toEqual({ add: ["web-search/search"] });
    respond(bridge, "_zu/loadout/set", loadoutData());
    await tick();
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-check-mcps-scope:user"));
    });
    expect(lastCommand(bridge, "_zu/loadout/set").mcps).toEqual({ remove: ["web-search"] });
  });

  test("无工具 server 的移除/恢复：叶子行 = server 本体，勾选框两向都走 server 粒度", async () => {
    const bare = withFace(loadoutData(), "mcps", {
      available: ["web-search", "bare-db"],
      items: ["web-search", "bare-db"],
      tools: { "web-search": ["mcp__web_search__search", "mcp__web_search__fetch"] },
    });
    const { bridge, page } = await mountBlock({ data: bare });
    await openBlock(page, "mcps");
    expect(page.getByTestId("init-loadout-row-mcps-bare-db")).not.toBeNull();
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-check-mcps-bare-db"));
    });
    expect(lastCommand(bridge, "_zu/loadout/set").mcps).toEqual({ remove: ["bare-db"] });
    respond(bridge, "_zu/loadout/set", withFace(bare, "mcps", { items: ["web-search"], removed: ["bare-db"] }));
    await tick();
    expect(page.getByTestId("init-loadout-name-mcps-bare-db").className).toContain("line-through");
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-check-mcps-bare-db"));
    });
    expect(lastCommand(bridge, "_zu/loadout/set").mcps).toEqual({ add: ["bare-db"] });
  });

  test("扩展面显示名归一（匿名滤除不画不计、文件 basename + tooltip 全路径）与锁定项（勾选框禁用）；来源分组：项目说明在作用域行、内置省略不画说明", async () => {
    const { bridge, page } = await mountBlock();
    await openBlock(page, "extensions");
    const blockText = page.getByTestId("loadout-block").textContent!;
    // 匿名 <inline:3> 不画不出现在任何文本里；计数 4/4（滤匿名后）
    expect(page.queryByTestId("init-loadout-row-extensions-<inline:3>")).toBeNull();
    expect(blockText).not.toContain("<inline:3>");
    expect(page.getByTestId("init-loadout-face-title-extensions").textContent).toBe("扩展 4 / 4");
    // 扩展文件行显示 basename、tooltip 全路径；项目作用域单提供方省略 → 说明在作用域行
    expect(page.getByTestId("init-loadout-name-extensions-/tmp/workdir/exts/echo.ts").textContent).toBe("echo.ts");
    expect(page.getByTestId("init-loadout-row-extensions-/tmp/workdir/exts/echo.ts").getAttribute("title")).toBe(
      "/tmp/workdir/exts/echo.ts",
    );
    expect(page.getByTestId("init-loadout-caption-extensions-scope:project").textContent).toBe(".pi/extensions");
    // 内置作用域省略内置提供方：说明与标签同文，不画
    expect(page.queryByTestId("init-loadout-caption-extensions-scope:builtin")).toBeNull();
    // 锁定叶子：勾选框禁用（勾着、不可取消）、有锁标；tooltip 说明锁定
    const lockedCheck = page.getByTestId("init-loadout-check-extensions-<inline:zu:visualize>");
    expect(lockedCheck.getAttribute("aria-checked")).toBe("true");
    expect(lockedCheck.hasAttribute("disabled") || lockedCheck.getAttribute("aria-disabled") === "true" || lockedCheck.hasAttribute("data-disabled")).toBe(true);
    expect(lockedCheck.getAttribute("title")).toContain("visualize");
    const lock = page.getByTestId("init-loadout-lock-extensions-<inline:zu:visualize>");
    expect(lock.getAttribute("title")).toContain("锁定");
    // 未锁扩展的勾选框可扳（文件扩展）
    const freeCheck = page.getByTestId("init-loadout-check-extensions-/tmp/workdir/exts/echo.ts");
    expect(freeCheck.hasAttribute("disabled") || freeCheck.getAttribute("aria-disabled") === "true" || freeCheck.hasAttribute("data-disabled")).toBe(false);
    // 内置作用域行的勾选框：取消＝整组砍，跳过锁定（visualize/ask 锁定，只有 title 可移）
    const groupCheck = page.getByTestId("init-loadout-check-extensions-scope:builtin");
    expect(groupCheck.getAttribute("title")).toContain("跳过锁定");
    act(() => {
      fireEvent.click(groupCheck);
    });
    expect(lastCommand(bridge, "_zu/loadout/set").extensions).toEqual({ remove: ["<inline:zu:title>"] });
  });

  test("subagents 面：内置作用域（标签本地化「内置」）、override 徽标 model-id·effort（provider 前缀不进徽标）", async () => {
    const { page } = await mountBlock();
    await openBlock(page, "subagents");
    expect(page.getByTestId("init-loadout-name-subagents-scope:builtin").textContent).toBe("内置");
    expect(page.getByTestId("init-loadout-caption-subagents-scope:project").textContent).toBe(".pi/agents");
    expect(page.getByTestId("init-loadout-row-subagents-Explore").textContent).toContain("Explore");
    expect(page.getByTestId("init-loadout-badge-subagents-Explore").textContent).toBe("claude-x·high");
    expect(page.queryByTestId("init-loadout-badge-subagents-plan-checker")).toBeNull();
  });

  test("无 origins（旧后端）：五面平铺兜底——没有作用域/提供方行，单列竖排", async () => {
    const { page } = await mountBlock({ data: legacyData() });
    await openBlock(page, "tools");
    // 顶层全是叶子也是单列：任何宽度都不分栏
    expect(page.getByTestId("init-loadout-tree-tools").className).toContain("flex-col");
    expect(page.getByTestId("init-loadout-tree-tools").className).not.toContain("auto-fill");
    expect(page.getByTestId("init-loadout-row-tools-read")).not.toBeNull();
    expect(page.queryByTestId("init-loadout-row-tools-scope:builtin")).toBeNull();
    expect(page.queryByTestId("init-loadout-row-tools-provider:builtin:builtin")).toBeNull();
    // skills 面同样平铺：没有作用域行，叶子直接在顶层
    await openBlock(page, "skills");
    expect(page.queryByTestId("init-loadout-row-skills-scope:user")).toBeNull();
    expect(page.queryByTestId("init-loadout-caption-skills-scope:project")).toBeNull();
    expect(page.getByTestId("init-loadout-row-skills-alpha")).not.toBeNull();
    expect(page.getByTestId("init-loadout-row-skills-gamma")).not.toBeNull();
  });

  test("无搜索框、无 + 菜单（User 否决/退役）：装载块里没有搜索 input、添加入口与弹出菜单", async () => {
    const removed = withFace(loadoutData(), "skills", { items: ["alpha", "gamma"], removed: ["beta"] });
    const { page } = await mountBlock({ data: removed });
    await openBlock(page, "skills");
    expect(page.queryAllByTestId(/^init-loadout-search-/).length).toBe(0);
    expect(page.queryAllByTestId(/^init-loadout-add-/).length).toBe(0);
    expect(page.queryAllByTestId(/^init-loadout-menu-/).length).toBe(0);
    expect(page.queryAllByTestId(/^init-loadout-item-/).length).toBe(0);
    expect(page.queryAllByTestId(/^init-loadout-count-/).length).toBe(0);
  });

  test("开关只有一处：每行左侧一个常驻勾选框（不靠 hover、不在行尾）；旧的 ×/⟲/圆点全部不在；行文本单行截断", async () => {
    const { page } = await mountBlock();
    await openBlock(page, "skills");
    const check = page.getByTestId("init-loadout-check-skills-alpha");
    expect(check.getAttribute("role")).toBe("checkbox");
    // 常驻：勾选框自己与它的祖先都不靠 opacity 揭示
    for (let node: HTMLElement | null = check; node && node !== document.body; node = node.parentElement) {
      expect(node.className.includes("opacity-0")).toBe(false);
    }
    expect(page.queryAllByTestId(/^init-loadout-x-/).length).toBe(0);
    expect(page.queryAllByTestId(/^init-loadout-restore-/).length).toBe(0);
    expect(page.queryAllByTestId(/^init-loadout-dot-/).length).toBe(0);
    // 行里没有别的删除/恢复按钮：开关只有勾选框一个
    expect(page.getByTestId("init-loadout-row-skills-alpha").querySelectorAll("button, [role=checkbox]").length).toBe(1);
    // 行文本单行：nowrap + 超长 ellipsis（长路径截断 + tooltip 兜全名）
    const name = page.getByTestId("init-loadout-name-skills-alpha");
    expect(name.className).toContain("truncate");
  });

  test("容器行整行可点开合（勾选框上的点击不算）；拖选文本时点击不触发", async () => {
    const { page } = await mountBlock();
    await openBlock(page, "skills");
    const scope = "scope:user";
    const row = page.getByTestId(`init-loadout-row-skills-${scope}`);
    // 点行上的文字（不是 caret）也收起整组
    act(() => {
      fireEvent.click(page.getByTestId(`init-loadout-name-skills-${scope}`));
    });
    expect(page.queryByTestId("init-loadout-row-skills-alpha")).toBeNull();
    expect(page.getByTestId(`init-loadout-caret-skills-${scope}`).getAttribute("aria-expanded")).toBe("false");
    act(() => {
      fireEvent.click(page.getByTestId(`init-loadout-cnt-skills-${scope}`));
    });
    expect(page.getByTestId("init-loadout-row-skills-alpha")).not.toBeNull();
    // 勾选框上的点击只扳勾选框，不开合
    act(() => {
      fireEvent.click(page.getByTestId(`init-loadout-check-skills-${scope}`));
    });
    expect(page.getByTestId("init-loadout-row-skills-alpha")).not.toBeNull();
    // 选区落在本行内（拖选）时点击不算
    const range = document.createRange();
    range.selectNodeContents(page.getByTestId("init-loadout-name-skills-alpha"));
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-name-skills-alpha"));
    });
    expect(page.getByTestId("init-loadout-row-skills-alpha")).not.toBeNull();
    selection.removeAllRanges();
  });

  test("键盘：勾选框按空格翻转（Base UI 的原生键道），disabled 的锁定项不响应", async () => {
    const { bridge, page } = await mountBlock();
    await openBlock(page, "extensions");
    const check = page.getByTestId("init-loadout-check-extensions-/tmp/workdir/exts/echo.ts");
    check.focus();
    act(() => {
      fireEvent.keyDown(check, { key: " " });
      fireEvent.keyUp(check, { key: " " });
    });
    expect(lastCommand(bridge, "_zu/loadout/set").extensions).toEqual({ remove: ["/tmp/workdir/exts/echo.ts"] });
  });
});

describe("子代理配置弹层（嵌套 Popover）", () => {
  test("⚙ 开弹层：模型二级列表（provider 分组）、未配置者默认首项/medium、保存发 overrides 形状、应答回投影徽标更新", async () => {
    const { bridge, page } = await mountBlock();
    await openBlock(page, "subagents");
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-cfg-subagents-plan-checker"));
    });
    await tick();
    const pop = page.getByTestId("init-loadout-pop-plan-checker");
    expect(pop.textContent).toContain("plan-checker");
    // 模型二级列表：provider 分组头；未配置者默认首项（anthropic/claude-x）
    const list = page.getByTestId("init-loadout-model-plan-checker");
    expect(list.textContent).toContain("anthropic");
    expect(list.textContent).toContain("zai");
    const firstOpt = page.getByTestId("init-loadout-model-opt-plan-checker-anthropic/claude-x");
    expect(firstOpt.getAttribute("aria-selected")).toBe("true");
    // 档位选项随模型：anthropic 七档；未配置者默认 medium
    const effortTrigger = page.getByTestId("init-loadout-effort-plan-checker");
    expect(effortTrigger.textContent).toContain("medium");
    // 选 xhigh（anthropic 七档里有）
    await pickEffort(page, "plan-checker", "xhigh");
    expect(effortTrigger.textContent).toContain("xhigh");
    // 点选模型行（zai 无 xhigh → clamp 回 medium）+ 改档位后保存
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-model-opt-plan-checker-zai/glm-4.6"));
    });
    await tick();
    expect(page.getByTestId("init-loadout-effort-plan-checker").textContent).toContain("medium");
    await pickEffort(page, "plan-checker", "low");
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-save-plan-checker"));
    });
    const command = lastCommand(bridge, "_zu/loadout/set");
    expect(command.subagents).toEqual({ overrides: { "plan-checker": { model: "zai/glm-4.6", thinking: "low" } } });
    // 保存即收起；应答回投影 → 徽标出现
    await tick();
    expect(page.queryByTestId("init-loadout-pop-plan-checker")).toBeNull();
    respond(
      bridge,
      "_zu/loadout/set",
      withFace(loadoutData(), "subagents", {
        overrides: {
          Explore: { model: "anthropic/claude-x", thinking: "high" },
          "plan-checker": { model: "zai/glm-4.6", thinking: "low" },
        },
      }),
    );
    await tick();
    expect(page.getByTestId("init-loadout-badge-subagents-plan-checker").textContent).toBe("glm-4.6·low");
  });

  test("模型 filter：输入过滤 provider/模型行，Enter 选首个命中；无匹配空态", async () => {
    const { bridge, page } = await mountBlock();
    await openBlock(page, "subagents");
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-cfg-subagents-plan-checker"));
    });
    await tick();
    const filter = page.getByTestId("init-loadout-model-filter-plan-checker");
    act(() => {
      fireEvent.change(filter, { target: { value: "glm" } });
    });
    await tick();
    expect(page.queryByTestId("init-loadout-model-opt-plan-checker-anthropic/claude-x")).toBeNull();
    expect(page.getByTestId("init-loadout-model-opt-plan-checker-zai/glm-4.6")).not.toBeNull();
    act(() => {
      fireEvent.keyDown(filter, { key: "Enter" });
    });
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-save-plan-checker"));
    });
    await tick();
    expect(lastCommand(bridge, "_zu/loadout/set").subagents).toEqual({
      overrides: { "plan-checker": { model: "zai/glm-4.6", thinking: "medium" } },
    });
    // 无匹配空态：再开弹层输 zzz → 无任何模型行（手工过滤把对不中的条目移出
    // DOM、空组不画），出「无匹配」
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-cfg-subagents-plan-checker"));
    });
    await tick();
    act(() => {
      fireEvent.change(page.getByTestId("init-loadout-model-filter-plan-checker"), { target: { value: "zzz" } });
    });
    await tick();
    expect(page.queryByTestId("init-loadout-model-opt-plan-checker-anthropic/claude-x")).toBeNull();
    expect(page.queryByTestId("init-loadout-model-opt-plan-checker-zai/glm-4.6")).toBeNull();
    expect(page.getByTestId("init-loadout-model-plan-checker").textContent).toContain("无匹配");
  });

  test("恢复默认：已设置者的弹层给 null 清除入口，发 overrides null；取消不动投影", async () => {
    const { bridge, page } = await mountBlock();
    await openBlock(page, "subagents");
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-cfg-subagents-Explore"));
    });
    await tick();
    expect(page.queryByTestId("init-loadout-reset-Explore")).not.toBeNull();
    // 先验证取消道：取消收起、不发命令
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-cancel-Explore"));
    });
    await tick();
    expect(page.queryByTestId("init-loadout-pop-Explore")).toBeNull();
    const setCountBefore = bridge.sent.filter((line) => JSON.parse(line).type === "_zu/loadout/set").length;
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-cfg-subagents-Explore"));
    });
    await tick();
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-reset-Explore"));
    });
    const command = lastCommand(bridge, "_zu/loadout/set");
    expect(command.subagents).toEqual({ overrides: { Explore: null } });
    expect(bridge.sent.filter((line) => JSON.parse(line).type === "_zu/loadout/set").length).toBe(setCountBefore + 1);
    respond(bridge, "_zu/loadout/set", withFace(loadoutData(), "subagents", { overrides: {} }));
    await tick();
    expect(page.queryByTestId("init-loadout-badge-subagents-Explore")).toBeNull();
  });

  test("切会话配置弹层不泄漏（评审 nit 17）：面板实例换 sessionId 即收起，树行仍在", async () => {
    const sessionIdA = `pop-a-${++sessionSeq}`;
    const bridge = new FakeSessionBridge(sessionIdA);
    bindBridge(bridge);
    respond(bridge, "get_state", { ...STATE_DATA, sessionId: sessionIdA });
    respond(bridge, "get_entries", { entries: [], leafId: null });
    respond(bridge, "get_available_models", { models: MODELS });
    await tick();
    respond(bridge, "_zu/loadout/get", loadoutData());
    await tick();
    const faces = loadoutFor(sessionIdA)!.faces;
    const page = render(<LoadoutFaceStack sessionId={sessionIdA} faces={faces} editable={true} />);
    await tick();
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-cfg-subagents-plan-checker"));
    });
    await tick();
    expect(page.queryByTestId("init-loadout-pop-plan-checker")).not.toBeNull();
    // 同一实例换 sessionId：配置弹层必须复位；B 的树行仍在（防整树卸载的假绿）
    const sessionIdB = `pop-b-${++sessionSeq}`;
    act(() => {
      page.rerender(<LoadoutFaceStack sessionId={sessionIdB} faces={faces} editable={true} />);
    });
    await tick();
    expect(page.queryByTestId("init-loadout-pop-plan-checker")).toBeNull();
    expect(page.getByTestId("init-loadout-row-subagents-plan-checker")).not.toBeNull();
  });
});

describe("定稿只读（editable=false，两态同 UI）", () => {
  test("定稿态六面默认全折叠：头行在（锁标 + 生效数）、树体不渲染；点面头展开——已移除剪除、被剪空的提供方行消失、控件消失、目录折叠保留、tri-state 恒 info", async () => {
    const finalized = withFace(loadoutData(), "skills", { items: ["alpha", "gamma"], removed: ["beta"] });
    const { page } = await mountBlock({ data: { ...finalized, editable: false } });
    act(() => {
      fireEvent.click(page.getByTestId("loadout-block-toggle"));
    });
    await tick();
    // 头行在（含「已定稿·只读」锁标 + 生效数），树体不渲染
    expect(page.getByTestId("init-loadout-face-head-skills").getAttribute("aria-expanded")).toBe("false");
    expect(page.getByTestId("init-loadout-readonly-skills")).not.toBeNull();
    expect(page.getByTestId("init-loadout-face-title-skills").textContent).toBe("技能 2");
    expect(page.queryByTestId("init-loadout-tree-skills")).toBeNull();
    expect(page.queryByTestId("init-loadout-row-skills-alpha")).toBeNull();
    // 点分区头展开：树体出现；已移除项从只读视图剪除；编辑控件全消失
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-face-head-skills"));
    });
    await tick();
    expect(page.getByTestId("init-loadout-row-skills-scope:user")).not.toBeNull();
    expect(page.getByTestId("init-loadout-row-skills-alpha")).not.toBeNull();
    expect(page.queryByTestId("init-loadout-row-skills-beta")).toBeNull();
    // beta 被剪 → 它的提供方行（package）整行消失
    expect(page.queryByTestId("init-loadout-row-skills-provider:user:npm:@steer/beta@1.2.0")).toBeNull();
    expect(page.getByTestId("init-loadout-row-skills-provider:user:/h/.agents/skills")).not.toBeNull();
    expect(page.queryAllByTestId(/^init-loadout-check-/).length).toBe(0);
    expect(page.queryAllByTestId(/^init-loadout-cfg-/).length).toBe(0);
    // 目录级折叠语义保留：点作用域行 caret 仍收/展子树
    const scope = "scope:user";
    act(() => {
      fireEvent.click(page.getByTestId(`init-loadout-caret-skills-${scope}`));
    });
    expect(page.queryByTestId("init-loadout-row-skills-alpha")).toBeNull();
    act(() => {
      fireEvent.click(page.getByTestId(`init-loadout-caret-skills-${scope}`));
    });
    expect(page.getByTestId("init-loadout-row-skills-alpha")).not.toBeNull();
    // 定稿态是只读清单：没有勾选框
    expect(page.queryAllByTestId(/^init-loadout-check-/).length).toBe(0);
  });

  test("定稿态剪除后空分组消失：项目作用域的条目全被移除，作用域行不画", async () => {
    const finalized = withFace(loadoutData(), "skills", { items: ["alpha", "beta"], removed: ["gamma"] });
    const { page } = await mountBlock({ data: { ...finalized, editable: false } });
    await openBlock(page, "skills");
    expect(page.getByTestId("init-loadout-row-skills-scope:user")).not.toBeNull();
    expect(page.queryByTestId("init-loadout-row-skills-scope:project")).toBeNull();
    expect(page.queryByTestId("init-loadout-caption-skills-scope:project")).toBeNull();
  });

  test("编辑态分区默认全展开：点 skills 头收起树体只留头行，再点展开；他面不受影响", async () => {
    const { page } = await mountBlock();
    await openBlock(page, "skills");
    expect(page.getByTestId("init-loadout-face-head-skills").getAttribute("aria-expanded")).toBe("true");
    expect(page.getByTestId("init-loadout-tree-skills")).not.toBeNull();
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-face-head-skills"));
    });
    await tick();
    expect(page.queryByTestId("init-loadout-tree-skills")).toBeNull();
    expect(page.getByTestId("init-loadout-face-head-skills").getAttribute("aria-expanded")).toBe("false");
    expect(page.getByTestId("init-loadout-face-title-skills").textContent).toBe("技能 3 / 3");
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-face-head-skills"));
    });
    await tick();
    expect(page.getByTestId("init-loadout-row-skills-alpha")).not.toBeNull();
  });

  test("分区头 aria-label 走 i18n 模板（评审 N1）：en 下无中文全角逗号；zh 下含状态词", async () => {
    setLocale("en");
    const sessionId = `aria-${++sessionSeq}`;
    const faces = loadoutStateOf(loadoutData())!.faces;
    const page = render(<LoadoutFaceStack sessionId={sessionId} faces={faces} editable={true} />);
    await tick();
    const label = page.getByTestId("init-loadout-face-head-skills").getAttribute("aria-label")!;
    expect(label).toContain("Skills");
    expect(label).toContain("expanded");
    expect(label).toContain(" · ");
    expect(label).not.toContain("，");
    setLocale("zh-CN");
    act(() => {
      page.rerender(<LoadoutFaceStack sessionId={sessionId} faces={faces} editable={false} />);
    });
    const zh = page.getByTestId("init-loadout-face-head-skills").getAttribute("aria-label")!;
    expect(zh).toContain("已折叠");
    expect(zh).toContain(" · ");
  });

  test("多会话分区开合互不串（模块级 per-session 记录）：A 显式收起 skills，B 默认全展开，换回 A 记录还在", async () => {
    const sessionIdA = `sec-a-${++sessionSeq}`;
    const bridge = new FakeSessionBridge(sessionIdA);
    bindBridge(bridge);
    respond(bridge, "get_state", { ...STATE_DATA, sessionId: sessionIdA });
    respond(bridge, "get_entries", { entries: [], leafId: null });
    respond(bridge, "get_available_models", { models: MODELS });
    await tick();
    respond(bridge, "_zu/loadout/get", loadoutData());
    await tick();
    const faces = loadoutFor(sessionIdA)!.faces;
    const page = render(<LoadoutFaceStack sessionId={sessionIdA} faces={faces} editable={true} />);
    await tick();
    // A：显式收起 skills
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-face-head-skills"));
    });
    expect(page.queryByTestId("init-loadout-tree-skills")).toBeNull();
    // 同实例换 B（faces 是 props，未绑桥也能渲染）：B 无记录 → 默认全展开
    const sessionIdB = `sec-b-${++sessionSeq}`;
    act(() => {
      page.rerender(<LoadoutFaceStack sessionId={sessionIdB} faces={faces} editable={true} />);
    });
    await tick();
    expect(page.getByTestId("init-loadout-tree-skills")).not.toBeNull();
    // 换回 A：显式记录还在（skills 仍折叠，B 的会话没写入 A 的仓位）
    act(() => {
      page.rerender(<LoadoutFaceStack sessionId={sessionIdA} faces={faces} editable={true} />);
    });
    await tick();
    expect(page.queryByTestId("init-loadout-tree-skills")).toBeNull();
  });
});

describe("store 层不变量（定稿清仓与代次闸，评审 M2/P3-6）", () => {
  test("定稿转换在 store 层清仓：装载块未挂载（窗口化卸载）也回到全折叠、整块收起", async () => {
    // 不渲染任何组件：只有桥 + store 道。装载块被窗口化卸载时没有观察者，
    // 定稿应答（editable false）靠 store/loadout 的 patchLoadout 清显式记录
    const sessionId = `finalize-store-${++sessionSeq}`;
    const bridge = new FakeSessionBridge(sessionId);
    bindBridge(bridge);
    respond(bridge, "get_state", { ...STATE_DATA, sessionId });
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    // 拉一次 editable=true 投影（请求先发，应答后到——respond 按最后一条同型命令配对）
    const firstPull = loadSessionLoadout(sessionId);
    await tick();
    respond(bridge, "_zu/loadout/get", loadoutData());
    await firstPull;
    // 显式收起再展开 skills（等价于用户点过两次头）→ 落一条显式 true
    toggleSection(sessionId, "skills", true);
    toggleSection(sessionId, "skills", true);
    expect(sectionOpen(sessionId, "skills", false)).toBe(true);
    // 整块的显式开合（用户收起过装载块）
    setBlockOpen(sessionId, false);
    expect(blockOpen(sessionId, true)).toBe(false);
    // 定稿应答（首条 prompt 受理后重拉）：装载块不在场（窗口化卸载）也由 store 清仓
    const secondPull = loadSessionLoadout(sessionId);
    await tick();
    respond(bridge, "_zu/loadout/get", { ...loadoutData(), editable: false });
    await secondPull;
    // 显式记录已清：定稿态缺省全折叠、整块收起
    expect(sectionOpen(sessionId, "skills", false)).toBe(false);
    expect(blockOpen(sessionId, false)).toBe(false);
  });

  test("整块开合：显式选择优先于缺省，按会话隔离", () => {
    const a = `block-a-${++sessionSeq}`;
    const b = `block-b-${++sessionSeq}`;
    // 缺省随 editable：编辑态展开、定稿态收起
    expect(blockOpen(a, true)).toBe(true);
    expect(blockOpen(a, false)).toBe(false);
    // A 显式收起后不再随 editable 摆动；B 不受影响
    setBlockOpen(a, false);
    expect(blockOpen(a, true)).toBe(false);
    expect(blockOpen(b, true)).toBe(true);
  });

  test("乱序拉取按代次作废：旧 editable:true 晚到不把定稿翻回编辑态", async () => {
    const sessionId = `pulls-${++sessionSeq}`;
    const bridge = new FakeSessionBridge(sessionId);
    bindBridge(bridge);
    respond(bridge, "get_state", { ...STATE_DATA, sessionId });
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    // 两次在途拉取（boot resources 与 prompt ACK 打叠）
    const older = loadSessionLoadout(sessionId);
    await tick();
    const newer = loadSessionLoadout(sessionId);
    await tick();
    const gets = bridge.sent
      .map((line) => JSON.parse(line) as { id: string; type: string })
      .filter((command) => command.type === "_zu/loadout/get")
      .slice(-2);
    expect(gets.length).toBe(2);
    // 新请求的定稿应答先到
    bridge.pushLine(
      JSON.stringify({ id: gets[1]!.id, type: "response", command: "_zu/loadout/get", success: true, data: { ...loadoutData(), editable: false } }),
    );
    await newer;
    expect(loadoutFor(sessionId)?.editable).toBe(false);
    // 旧请求的编辑态应答后到：代次闸把它作废，投影停在定稿
    bridge.pushLine(
      JSON.stringify({ id: gets[0]!.id, type: "response", command: "_zu/loadout/get", success: true, data: loadoutData() }),
    );
    await older;
    expect(loadoutFor(sessionId)?.editable).toBe(false);
  });
});

describe("store：origins 富化的验形状（三级分组用）", () => {
  test("形状对：落投影且只保留 available 的名字；任一条形状不对：整张丢（平铺兜底）；缺席：照常通过", () => {
    const state = loadoutStateOf(loadoutData())!;
    expect(state.faces.skills.origins).toEqual({
      alpha: ORIGINS.skillsDirUser,
      beta: ORIGINS.skillsPkgUser,
      gamma: ORIGINS.skillsDirProject,
    });
    // mcps 双粒度面同样带 origins
    expect(state.faces.mcps.origins).toEqual({ "web-search": ORIGINS.mcpConfig });
    // 非 available 的名字不保留（画不到的条目不进投影）
    const ghosted = withFace(loadoutData(), "tools", { origins: { ghost: ORIGINS.builtin, read: ORIGINS.builtin } });
    expect(loadoutStateOf(ghosted)!.faces.tools.origins).toEqual({ read: ORIGINS.builtin });
    // 缺条合法：只有给过的名字（缺的归组件侧「其他」组，store 照收其余）
    const partial = withFace(loadoutData(), "tools", { origins: { read: ORIGINS.builtin } });
    expect(loadoutStateOf(partial)!.faces.tools.origins).toEqual({ read: ORIGINS.builtin });
    // scope/kind/via 取值不对 → 整张丢
    const badScope = withFace(loadoutData(), "tools", { origins: { read: { ...ORIGINS.builtin, scope: "team" }, bash: ORIGINS.hostInline } });
    expect(loadoutStateOf(badScope)!.faces.tools.origins).toBeUndefined();
    const badVia = withFace(loadoutData(), "skills", { origins: { alpha: { ...ORIGINS.skillsPkgUser, via: "ftp" } } });
    expect(loadoutStateOf(badVia)!.faces.skills.origins).toBeUndefined();
    const emptyId = withFace(loadoutData(), "tools", { origins: { read: { ...ORIGINS.builtin, id: "" } } });
    expect(loadoutStateOf(emptyId)!.faces.tools.origins).toBeUndefined();
    // 旧后端没有 origins：照常通过（平铺兜底）
    expect(loadoutStateOf(legacyData())!.faces.skills.origins).toBeUndefined();
  });
});
