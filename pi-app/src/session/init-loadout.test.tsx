/**
 * 初始化 loadout 六面树/列表（issue_24，批准原型 v2.1）的组件测试：分区长在
 * 会话横幅（SessionBanner）明细区（两态同 UI，无独立外壳/无聚合 head/无
 * banner chrome）。覆盖：六面分区与计数（「生效 / 全量」）、树形分组（skills
 * 双根、MCP server→工具、Tools 平铺、subagents 方案组）、扩展显示名归一
 *（issue #12：匿名滤除不画不计、文件 basename+tooltip 全路径；编辑仍送原始
 * path）、tri-state（目录点 info/warn/faint + n/m 计数）、目录整棵砍/恢复的
 * 一次 set 往返批量载荷、MCP 双粒度（server × / 单工具 ×/⟲）、锁定跳过
 * （全锁定组无 ×、整棵砍只带未锁者）、已移除叶子删除线可见可恢复、caret
 * 折叠（默认根展开一级）、子代理 ⚙ popover 保存/恢复默认（overrides 形状）、
 * 无搜索框无 + 菜单（User 否决/退役）、× 绝对定位与行单行的 CSS 契约
 *（issue_22）、定稿态同 UI 只读断言（控件消失/折叠在/已移除剪除/锁标/tri-
 * state 恒 info）、无投影原文本分支、分区头折叠（编辑态默认展开/定稿态默认
 * 全折叠/定稿转换 editable true→false 清显式记录/多会话互不串）、警告段可
 * 折叠（投影分支）、分区头 aria 走 i18n 模板（评审 N1）、定稿转换在 store 层清仓
 *（评审 M2：横幅未挂载或已被窗口化卸载时也清）、挂点生命周期（chat-view List header：
 * loaded+editable 在 scroll container 内、ACK 重拉转只读、历史会话只读树、
 * 投影未就绪不渲染应答后出现）。经假桥走完整链路，与
 * context-composition-panel.test 同款夹具纪律；session-banner 既有测试零
 * 回归由 session.test.tsx 守护（无 loadout 投影走原路径）。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { join } from "node:path";
import { FakeSessionBridge } from "../bridge/fake";
import { HistoryLoading } from "./history-loading";
import { ChatView } from "./chat-view";
import { SessionBanner } from "./session-banner";
import { LoadoutEditorFaces } from "./init-loadout";
import { sectionOpen, toggleSection } from "../store/loadout-view";
import { bindBridge, resetStore, send } from "../store/sessions";
import { loadoutFor, loadSessionLoadout, loadoutStateOf } from "../store/loadout";
import { setLocale } from "../ui/i18n";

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

/** 模型目录（get_available_models）：两个 provider，popover 的模型选项来源 */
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

/**
 * 默认 editable 投影：skills 带 paths（双根：用户全局 + 项目）；mcps 带双
 * 粒度工具目录；extensions 带核心锁定 + 匿名 inline（归一滤除的靶子）+ 全
 * 路径文件 + 可移的 title inline（整棵砍跳过锁定的靶子）；subagents 带
 * builtin + 文件定义与 Explore override。
 */
function loadoutData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    editable: true,
    faces: {
      context: face(["/tmp/workdir/AGENTS.md"]),
      skills: face(["alpha", "beta", "gamma"], {
        paths: {
          alpha: "/h/.agents/skills/alpha/SKILL.md",
          beta: "/h/.agents/skills/beta/SKILL.md",
          gamma: "/p/.agents/skills/gamma/SKILL.md",
        },
      }),
      tools: face(["read", "edit", "bash"]),
      mcps: face(["web-search"], {
        tools: { "web-search": ["mcp__web_search__search", "mcp__web_search__fetch"] },
        removedTools: [],
      }),
      extensions: face(
        ["<inline:zu:visualize>", "<inline:zu:ask>", "<inline:zu:title>", "/tmp/workdir/exts/echo.ts", "<inline:3>"],
        { locked: ["<inline:zu:visualize>", "<inline:zu:ask>"] },
      ),
      subagents: face(["Explore", "plan-checker"], {
        paths: { Explore: "builtin:Explore", "plan-checker": "/tmp/w/.pi/agents/plan-checker.md" },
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

/** 绑定 + 快照 + loadout get 应答落投影，然后挂会话横幅（分区的宿主） */
async function mountBanner(data: unknown = loadoutData()): Promise<{ sessionId: string; bridge: FakeSessionBridge; page: ReturnType<typeof render> }> {
  const sessionId = `banner-${++sessionSeq}`;
  const bridge = new FakeSessionBridge(sessionId, "/tmp/workdir");
  bindBridge(bridge);
  respond(bridge, "get_state", { ...STATE_DATA, sessionId });
  respond(bridge, "get_entries", { entries: [], leafId: null });
  respond(bridge, "get_available_models", { models: MODELS });
  await tick();
  respond(bridge, "_zu/loadout/get", data);
  await tick();
  const page = render(<SessionBanner sessionId={sessionId} />);
  await tick();
  return { sessionId, bridge, page };
}

beforeEach(() => {
  resetStore();
  setLocale("zh-CN");
});

afterEach(() => {
  cleanup();
  resetStore();
});

describe("初始化 loadout 树/列表分区（SessionBanner 明细）", () => {
  test("六面分区按 contracts 键序渲染在横幅内：树行/计数/徽标齐全；扩展显示名归一（匿名滤除、文件 basename）", async () => {
    const { page } = await mountBanner();
    const banner = page.getByTestId("session-banner");
    const sections = (["context", "skills", "tools", "mcps", "extensions", "subagents"] as const).map((faceId) =>
      page.getByTestId(`init-loadout-face-${faceId}`),
    );
    for (const section of sections) expect(banner.contains(section)).toBe(true);
    // 树行：skills 双根（用户全局/项目各一）；tools 平铺；mcps server→工具
    expect(page.getByTestId("init-loadout-row-skills-/h/.agents/skills")).not.toBeNull();
    expect(page.getByTestId("init-loadout-row-skills-/p/.agents/skills")).not.toBeNull();
    expect(page.getByTestId("init-loadout-row-skills-alpha")).not.toBeNull();
    expect(page.getByTestId("init-loadout-row-tools-read")).not.toBeNull();
    expect(page.getByTestId("init-loadout-row-mcps-web-search")).not.toBeNull();
    expect(page.getByTestId("init-loadout-row-mcps-web-search/search")).not.toBeNull();
    expect(page.getByTestId("init-loadout-row-mcps-web-search/search").textContent).toBe("search");
    // 技能叶子 tooltip = SKILL.md 全路径（行 tooltip 兜全 path）
    expect(page.getByTestId("init-loadout-row-skills-alpha").getAttribute("title")).toBe("/h/.agents/skills/alpha/SKILL.md");
    // 分区标题「生效 / 全量」（扩展滤匿名后计 4/4）
    expect(page.getByTestId("init-loadout-face-title-skills").textContent).toBe("技能 3 / 3");
    expect(page.getByTestId("init-loadout-face-title-extensions").textContent).toBe("扩展 4 / 4");
    // 匿名 <inline:3> 不画不出现在任何文本里
    expect(page.queryByTestId("init-loadout-row-extensions-<inline:3>")).toBeNull();
    expect(banner.textContent).not.toContain("<inline:3>");
    // 扩展文件行显示 basename、tooltip 全路径
    expect(page.getByTestId("init-loadout-name-extensions-/tmp/workdir/exts/echo.ts").textContent).toBe("echo.ts");
    expect(page.getByTestId("init-loadout-row-extensions-/tmp/workdir/exts/echo.ts").getAttribute("title")).toBe(
      "/tmp/workdir/exts/echo.ts",
    );
    // 子代理徽标：override 的 model-id·effort（provider 前缀不进徽标）
    expect(page.getByTestId("init-loadout-badge-subagents-Explore").textContent).toBe("claude-x·high");
    expect(page.queryByTestId("init-loadout-badge-subagents-plan-checker")).toBeNull();
    // subagents 方案组：builtin 定义归「内置定义」组根
    expect(page.getByTestId("init-loadout-name-subagents-builtin:").textContent).toBe("内置定义");
    expect(page.getByTestId("init-loadout-row-subagents-Explore").textContent).toContain("Explore");
  });

  test("无搜索框、无 + 菜单（User 否决/退役）：六面都没有搜索 input、添加入口与弹出菜单", async () => {
    const removed = withFace(loadoutData(), "skills", { items: ["alpha", "gamma"], removed: ["beta"] });
    const { page } = await mountBanner(removed);
    expect(page.queryAllByTestId(/^init-loadout-search-/).length).toBe(0);
    expect(page.queryAllByTestId(/^init-loadout-add-/).length).toBe(0);
    expect(page.queryAllByTestId(/^init-loadout-menu-/).length).toBe(0);
    expect(page.queryAllByTestId(/^init-loadout-item-/).length).toBe(0);
    expect(page.queryAllByTestId(/^init-loadout-count-/).length).toBe(0);
  });

  test("caret 折叠：默认根展开一级（叶子可见）；点根 caret 收起子树，再点展开", async () => {
    const { page } = await mountBanner();
    const root = "/h/.agents/skills";
    // 默认根展开一级：根行与根下叶子都在
    expect(page.getByTestId(`init-loadout-row-skills-${root}`)).not.toBeNull();
    expect(page.getByTestId("init-loadout-row-skills-alpha")).not.toBeNull();
    // 点根 caret：子树收起（叶子行离场），根行还在
    act(() => {
      fireEvent.click(page.getByTestId(`init-loadout-caret-skills-${root}`));
    });
    expect(page.queryByTestId("init-loadout-row-skills-alpha")).toBeNull();
    expect(page.getByTestId(`init-loadout-row-skills-${root}`)).not.toBeNull();
    // 再点展开恢复；别的根不受影响（gamma 一直在——另一根默认展开）
    act(() => {
      fireEvent.click(page.getByTestId(`init-loadout-caret-skills-${root}`));
    });
    expect(page.getByTestId("init-loadout-row-skills-alpha")).not.toBeNull();
    expect(page.getByTestId("init-loadout-row-skills-gamma")).not.toBeNull();
  });

  test("tri-state 与 n/m：部分移除 → warn 点 + 1/2；全移除 → faint + 整行删除线；未动 → info + 2/2", async () => {
    const { bridge, page } = await mountBanner();
    const root = "/h/.agents/skills";
    expect(page.getByTestId(`init-loadout-cnt-skills-${root}`).textContent).toBe("2/2");
    expect(page.getByTestId(`init-loadout-dot-skills-${root}`).style.background).toBe("var(--info)");
    // 移除 beta（叶子 ×，一次 set 单键）
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-x-skills-beta"));
    });
    expect(lastCommand(bridge, "_zu/loadout/set").skills).toEqual({ remove: ["beta"] });
    respond(
      bridge,
      "_zu/loadout/set",
      withFace(loadoutData(), "skills", { items: ["alpha", "gamma"], removed: ["beta"] }),
    );
    await tick();
    // 部分移除：warn 点 + 1/2；叶子行删除线可见（不消失、可恢复）
    expect(page.getByTestId(`init-loadout-cnt-skills-${root}`).textContent).toBe("1/2");
    expect(page.getByTestId(`init-loadout-dot-skills-${root}`).style.background).toBe("var(--warn)");
    const betaRow = page.getByTestId("init-loadout-row-skills-beta");
    expect(betaRow.className).toContain("loadout-row-off");
    expect(page.getByTestId("init-loadout-restore-skills-beta")).not.toBeNull();
    // 再移除 alpha：根全移除 → faint 点 + 行删除线 + ⟲（整棵恢复）
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-x-skills-alpha"));
    });
    respond(
      bridge,
      "_zu/loadout/set",
      withFace(loadoutData(), "skills", { items: ["gamma"], removed: ["alpha", "beta"] }),
    );
    await tick();
    expect(page.getByTestId(`init-loadout-dot-skills-${root}`).style.background).toBe("var(--faint)");
    expect(page.getByTestId(`init-loadout-row-skills-${root}`).className).toContain("loadout-row-off");
    expect(page.getByTestId(`init-loadout-restore-skills-${root}`)).not.toBeNull();
    // 目录 × 此刻不显示（没有生效后代可砍）
    expect(page.queryByTestId(`init-loadout-x-skills-${root}`)).toBeNull();
  });

  test("目录整棵砍：× 一次 set remove 全部生效后代（一次往返非逐叶 N 次）；应答后计数即变", async () => {
    const { bridge, page } = await mountBanner();
    const root = "/h/.agents/skills";
    act(() => {
      fireEvent.click(page.getByTestId(`init-loadout-x-skills-${root}`));
    });
    // 批量载荷：一个 set 带全部生效后代（跨目录的 alpha/beta 都在该根下）
    expect(lastCommand(bridge, "_zu/loadout/set").skills).toEqual({ remove: ["alpha", "beta"] });
    respond(
      bridge,
      "_zu/loadout/set",
      withFace(loadoutData(), "skills", { items: ["gamma"], removed: ["alpha", "beta"] }),
    );
    await tick();
    expect(page.getByTestId("init-loadout-face-title-skills").textContent).toBe("技能 1 / 3");
  });

  test("目录整棵恢复：⟲ 一次 set add 全部已移除后代", async () => {
    const removed = withFace(loadoutData(), "skills", { items: ["gamma"], removed: ["alpha", "beta"] });
    const { bridge, page } = await mountBanner(removed);
    const root = "/h/.agents/skills";
    act(() => {
      fireEvent.click(page.getByTestId(`init-loadout-restore-skills-${root}`));
    });
    expect(lastCommand(bridge, "_zu/loadout/set").skills).toEqual({ add: ["alpha", "beta"] });
    respond(bridge, "_zu/loadout/set", loadoutData());
    await tick();
    expect(page.getByTestId("init-loadout-face-title-skills").textContent).toBe("技能 3 / 3");
    expect(page.queryByTestId(`init-loadout-restore-skills-${root}`)).toBeNull();
  });

  test("扩展面：锁定项带锁无 ×；宿主 inline 组 × 只带未锁定后代（整棵砍跳过锁定并 tooltip）", async () => {
    const { bridge, page } = await mountBanner();
    // 锁定叶子：无 ×、有锁标；tooltip 说明锁定
    expect(page.queryByTestId("init-loadout-x-extensions-<inline:zu:visualize>")).toBeNull();
    const lock = page.getByTestId("init-loadout-lock-extensions-<inline:zu:visualize>");
    expect(lock.getAttribute("title")).toContain("锁定");
    expect(lock.getAttribute("title")).toContain("visualize");
    // 未锁扩展有 ×（文件扩展）
    expect(page.getByTestId("init-loadout-x-extensions-/tmp/workdir/exts/echo.ts")).not.toBeNull();
    // 宿主 inline 组根：× 只带未锁的 title（跳过锁定并 tooltip）
    const groupX = page.getByTestId(`init-loadout-x-extensions-<inline:`);
    expect(groupX.getAttribute("title")).toContain("跳过锁定");
    act(() => {
      fireEvent.click(groupX);
    });
    expect(lastCommand(bridge, "_zu/loadout/set").extensions).toEqual({ remove: ["<inline:zu:title>"] });
  });

  test("MCP 双粒度：server × = server 粒度（工具集排除映射）；工具叶子 ×/⟲ = 单工具粒度（server/tool 编码）", async () => {
    const { bridge, page } = await mountBanner();
    // server 行 ×：一次 set remove server 名（不是逐工具）
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-x-mcps-web-search"));
    });
    expect(lastCommand(bridge, "_zu/loadout/set").mcps).toEqual({ remove: ["web-search"] });
    respond(
      bridge,
      "_zu/loadout/set",
      withFace(loadoutData(), "mcps", { items: [], removed: ["web-search"] }),
    );
    await tick();
    // server 整行删除线；恢复入口是 server 级 ⟲
    expect(page.getByTestId("init-loadout-row-mcps-web-search").className).toContain("loadout-row-off");
    expect(page.getByTestId("init-loadout-restore-mcps-web-search")).not.toBeNull();
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-restore-mcps-web-search"));
    });
    expect(lastCommand(bridge, "_zu/loadout/set").mcps).toEqual({ add: ["web-search"] });
    // 单工具粒度：工具叶子 × 送 "server/短名" 编码
    respond(bridge, "_zu/loadout/set", loadoutData());
    await tick();
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-x-mcps-web-search/search"));
    });
    expect(lastCommand(bridge, "_zu/loadout/set").mcps).toEqual({ remove: ["web-search/search"] });
    respond(
      bridge,
      "_zu/loadout/set",
      withFace(loadoutData(), "mcps", { removedTools: ["web-search/search"] }),
    );
    await tick();
    // 部分工具移除：server 行 ⟲ 批量加回已移除工具（server 本体还在）
    expect(page.getByTestId(`init-loadout-dot-mcps-web-search`).style.background).toBe("var(--warn)");
    expect(page.getByTestId(`init-loadout-cnt-mcps-web-search`).textContent).toBe("1/2");
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-restore-mcps-web-search"));
    });
    expect(lastCommand(bridge, "_zu/loadout/set").mcps).toEqual({ add: ["web-search/search"] });
  });

  test("Tools 平铺列表行：叶子 × 单键移除、⟲ 恢复", async () => {
    const { bridge, page } = await mountBanner();
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-x-tools-edit"));
    });
    expect(lastCommand(bridge, "_zu/loadout/set").tools).toEqual({ remove: ["edit"] });
    respond(bridge, "_zu/loadout/set", withFace(loadoutData(), "tools", { items: ["read", "bash"], removed: ["edit"] }));
    await tick();
    expect(page.getByTestId("init-loadout-row-tools-edit").className).toContain("loadout-row-off");
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-restore-tools-edit"));
    });
    expect(lastCommand(bridge, "_zu/loadout/set").tools).toEqual({ add: ["edit"] });
  });

  test("子代理 ⚙ popover：模型/effort select，保存发 overrides 形状、应答回投影徽标更新", async () => {
    const { bridge, page } = await mountBanner();
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-cfg-subagents-plan-checker"));
    });
    const pop = page.getByTestId("init-loadout-pop-plan-checker");
    expect(pop.textContent).toContain("plan-checker");
    // 模型二级列表：provider 分组头 + 模型行（filter 另例）；未配置者默认首项/medium
    const list = page.getByTestId("init-loadout-model-plan-checker");
    expect(list.textContent).toContain("anthropic");
    expect(list.textContent).toContain("zai");
    const firstOpt = page.getByTestId("init-loadout-model-opt-plan-checker-anthropic/claude-x");
    expect(firstOpt.getAttribute("aria-selected")).toBe("true");
    const effortSelect = page.getByTestId("init-loadout-effort-plan-checker") as HTMLSelectElement;
    expect(effortSelect.value).toBe("medium");
    // 档位选项随模型：anthropic 七档；先选 xhigh 再切 zai → clamp 到 medium（zai 无 xhigh）
    const effortOpts = () => Array.from((page.getByTestId("init-loadout-effort-plan-checker") as HTMLSelectElement).options).map((o) => o.value);
    expect(effortOpts()).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
    act(() => {
      fireEvent.change(page.getByTestId("init-loadout-effort-plan-checker"), { target: { value: "xhigh" } });
    });
    // 点选模型行 + 改档位后保存
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-model-opt-plan-checker-zai/glm-4.6"));
    });
    expect(effortOpts()).toEqual(["off", "minimal", "low", "medium", "high"]);
    expect((page.getByTestId("init-loadout-effort-plan-checker") as HTMLSelectElement).value).toBe("medium");
    act(() => {
      fireEvent.change(effortSelect, { target: { value: "low" } });
    });
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-save-plan-checker"));
    });
    const command = lastCommand(bridge, "_zu/loadout/set");
    expect(command.subagents).toEqual({ overrides: { "plan-checker": { model: "zai/glm-4.6", thinking: "low" } } });
    // 保存即收起；应答回投影 → 徽标出现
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
    const { bridge, page } = await mountBanner();
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-cfg-subagents-plan-checker"));
    });
    const filter = page.getByTestId("init-loadout-model-filter-plan-checker");
    act(() => {
      fireEvent.input(filter, { target: { value: "glm" } });
    });
    expect(page.queryByTestId("init-loadout-model-opt-plan-checker-anthropic/claude-x")).toBeNull();
    expect(page.getByTestId("init-loadout-model-opt-plan-checker-zai/glm-4.6")).not.toBeNull();
    act(() => {
      fireEvent.keyDown(filter, { key: "Enter" });
    });
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-save-plan-checker"));
    });
    expect(lastCommand(bridge, "_zu/loadout/set").subagents).toEqual({
      overrides: { "plan-checker": { model: "zai/glm-4.6", thinking: "medium" } },
    });
    // 无匹配空态：再开 popover 输 zzz → 无任何模型行
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-cfg-subagents-plan-checker"));
    });
    act(() => {
      fireEvent.input(page.getByTestId("init-loadout-model-filter-plan-checker"), { target: { value: "zzz" } });
    });
    const list = page.getByTestId("init-loadout-model-plan-checker");
    expect(list.textContent).not.toContain("anthropic");
    expect(list.textContent).not.toContain("glm-4.6");
  });

  test("恢复默认：已设置者的 popover 给 null 清除入口，发 overrides null", async () => {
    const { bridge, page } = await mountBanner();
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-cfg-subagents-Explore"));
    });
    expect(page.queryByTestId("init-loadout-reset-Explore")).not.toBeNull();
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-reset-Explore"));
    });
    const command = lastCommand(bridge, "_zu/loadout/set");
    expect(command.subagents).toEqual({ overrides: { Explore: null } });
    respond(bridge, "_zu/loadout/set", withFace(loadoutData(), "subagents", { overrides: {} }));
    await tick();
    expect(page.queryByTestId("init-loadout-badge-subagents-Explore")).toBeNull();
  });

  test("定稿态同 UI 只读（editable=false）：默认全折叠，点开即树（已移除剪除、控件消失、锁标）、目录折叠语义保留", async () => {
    const finalized = withFace(loadoutData(), "skills", { items: ["alpha", "gamma"], removed: ["beta"] });
    const data = { ...finalized, editable: false };
    const { page } = await mountBanner(data);
    // 定稿默认全折叠：头行在（含「已定稿·只读」锁标 + 生效数），树体不渲染
    expect(page.getByTestId("init-loadout-face-head-skills")).not.toBeNull();
    expect(page.getByTestId("init-loadout-readonly-skills")).not.toBeNull();
    expect(page.getByTestId("init-loadout-face-title-skills").textContent).toBe("技能 2");
    expect(page.queryByTestId("init-loadout-tree-skills")).toBeNull();
    expect(page.queryByTestId("init-loadout-row-skills-alpha")).toBeNull();
    // 点分区头展开：树体出现；已移除项从只读视图剪除；编辑控件全消失
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-face-head-skills"));
    });
    expect(page.getByTestId(`init-loadout-row-skills-/h/.agents/skills`)).not.toBeNull();
    expect(page.getByTestId("init-loadout-row-skills-alpha")).not.toBeNull();
    expect(page.queryByTestId("init-loadout-row-skills-beta")).toBeNull();
    expect(page.queryAllByTestId(/^init-loadout-x-/).length).toBe(0);
    expect(page.queryAllByTestId(/^init-loadout-restore-/).length).toBe(0);
    expect(page.queryAllByTestId(/^init-loadout-cfg-/).length).toBe(0);
    // 目录级折叠语义保留：点根 caret 仍收/展子树
    const root = "/h/.agents/skills";
    act(() => {
      fireEvent.click(page.getByTestId(`init-loadout-caret-skills-${root}`));
    });
    expect(page.queryByTestId("init-loadout-row-skills-alpha")).toBeNull();
    act(() => {
      fireEvent.click(page.getByTestId(`init-loadout-caret-skills-${root}`));
    });
    expect(page.getByTestId("init-loadout-row-skills-alpha")).not.toBeNull();
    // tri-state 恒 info：定稿态所有点都是 info（beta 被剪后无 warn 源）
    for (const dot of page.queryAllByTestId(/^init-loadout-dot-/)) {
      expect((dot as HTMLElement).style.background).toBe("var(--info)");
    }
  });

  test("分区头折叠（编辑态默认全展开）：点 skills 头收起树体只留头行，再点展开；他面不受影响", async () => {
    const { page } = await mountBanner();
    // 编辑态默认全展开：六面树体都在、头 aria-expanded 全真
    for (const faceId of ["context", "skills", "tools", "mcps", "extensions", "subagents"] as const) {
      expect(page.getByTestId(`init-loadout-tree-${faceId}`)).not.toBeNull();
      expect(page.getByTestId(`init-loadout-face-head-${faceId}`).getAttribute("aria-expanded")).toBe("true");
    }
    // 点 skills 分区头：树体消失，头行保留（label+计数还在）
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-face-head-skills"));
    });
    expect(page.queryByTestId("init-loadout-tree-skills")).toBeNull();
    expect(page.getByTestId("init-loadout-face-head-skills").getAttribute("aria-expanded")).toBe("false");
    expect(page.getByTestId("init-loadout-face-title-skills").textContent).toBe("技能 3 / 3");
    // 再点展开恢复
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-face-head-skills"));
    });
    expect(page.getByTestId("init-loadout-row-skills-alpha")).not.toBeNull();
    // 他面不受影响（context 树体一直在）
    expect(page.getByTestId("init-loadout-tree-context")).not.toBeNull();
  });

  test("定稿态默认全折叠（User 定案，含历史会话）：六面各剩头行，点谁开谁", async () => {
    const { page } = await mountBanner({ ...loadoutData(), editable: false });
    for (const faceId of ["context", "skills", "tools", "mcps", "extensions", "subagents"] as const) {
      expect(page.queryByTestId(`init-loadout-tree-${faceId}`)).toBeNull();
      expect(page.getByTestId(`init-loadout-face-head-${faceId}`).getAttribute("aria-expanded")).toBe("false");
    }
    // 点 skills 展开，其余仍折叠
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-face-head-skills"));
    });
    expect(page.getByTestId("init-loadout-tree-skills")).not.toBeNull();
    expect(page.queryByTestId("init-loadout-tree-tools")).toBeNull();
  });

  test("× 绝对定位与行单行的 CSS 契约（issue_22）：ops absolute+visibility/opacity、无 display 切换、行内 row 不换行", async () => {
    const { page } = await mountBanner();
    // DOM 侧：控件只带契约类、无内联 display；文本节点带单行类
    const x = page.getByTestId("init-loadout-x-skills-alpha");
    expect(x.className).toBe("loadout-op");
    expect((x as HTMLElement).style.display).toBe("");
    expect(page.getByTestId("init-loadout-name-skills-alpha").className).toContain("loadout-row-name");
    // 样式表侧：读 theme.css 源文本断言规则形状（happy-dom 无布局，
    // 与 chrome.test 的 CSS 审查断言同纪律；扁平化后空格收掉）
    const css = (await Bun.file(join(import.meta.dir, "../ui/theme.css")).text())
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\s+/g, "");
    // ops：绝对定位右缘 + 垂直居中 + visibility/opacity 隐藏（不占布局槽）；
    // 显式 row 覆盖 nsh 基础层 column（×/⟲/⚙ 上下堆叠的真机缺陷修复）
    expect(css).toContain(
      ".loadout-ops{position:absolute;right:var(--space-2);top:50%;transform:translateY(-50%);display:inline-flex;flex-direction:row;align-items:center;gap:var(--space-2);visibility:hidden;opacity:0;}",
    );
    // hover 揭示只切 visibility/opacity；行 hover 反色
    expect(css).toContain(".loadout-row:hover.loadout-ops{visibility:visible;opacity:1;}");
    // 控件钮：不透明底（--card）+ 描边 + 轻 shadow 保证压字可读
    expect(css).toContain(
      ".loadout-op{width:16px;height:16px;border-radius:var(--radius-control);border:1pxsolidvar(--line);background:var(--card);color:var(--muted-foreground);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;box-shadow:var(--elevation-1);}",
    );
    // ops 规则块内无 display:none↔inline-flex 的尺寸切换（issue_22 要消灭的抖动源）
    const opsBlock = css.slice(css.indexOf(".loadout-ops{"), css.indexOf("}", css.indexOf(".loadout-ops{")));
    expect(opsBlock).not.toContain("display:none");
    // 行锚：relative（绝对定位包含块）+ 显式 row（覆盖 data-nsh-view 基础层
    // 的 column）+ 单行 nowrap（换行只属于行内截断，不属于整行）
    const rowBlock = css.slice(css.indexOf(".loadout-row{"), css.indexOf("}", css.indexOf(".loadout-row{")));
    expect(rowBlock).toContain("position:relative;");
    expect(rowBlock).toContain("flex-direction:row;");
    expect(rowBlock).toContain("align-items:center;");
    expect(rowBlock).toContain("white-space:nowrap;");
    // 行文本单行：nowrap + 超长 ellipsis（长路径截断 + tooltip 兜全名）
    expect(css).toContain(
      ".loadout-row-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;",
    );
    // 已移除行：faint + 删除线（可见可恢复）
    expect(css).toContain(".loadout-row-off.loadout-row-name{color:var(--faint);text-decoration:line-through;}");
  });

  test("没有投影（get 未答/旧后端）就没有树分区——横幅照常渲染", async () => {
    const sessionId = `bare-${++sessionSeq}`;
    const bridge = new FakeSessionBridge(sessionId, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", { ...STATE_DATA, sessionId });
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    const page = render(<SessionBanner sessionId={sessionId} />);
    expect(page.queryByTestId("session-banner")).not.toBeNull();
    expect(page.queryAllByTestId(/^init-loadout-face-/).length).toBe(0);
  });

  test("无投影 + boot 资源到位：原文本分支一字不改（警告/未信任区照旧）", async () => {
    const sessionId = `text-${++sessionSeq}`;
    const bridge = new FakeSessionBridge(sessionId, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", { ...STATE_DATA, sessionId });
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    const page = render(<SessionBanner sessionId={sessionId} />);
    act(() => {
      bridge.emitBootProgress({
        phase: "resources",
        contextFiles: ["/tmp/workdir/AGENTS.md"],
        skills: ["alpha", "beta"],
        skillWarnings: [{ path: "/tmp/w/SKILL.md", message: "bad name" }],
        extensions: ["<inline:zu:visualize>", "<inline:3>", "/tmp/workdir/exts/echo.ts"],
        extensionErrors: [],
        trusted: true,
        elapsedMs: 5,
      });
    });
    await tick();
    const detail = page.getByTestId("session-banner-detail");
    // 原文本：扩展归一名单 join（issue #12 两态都不得画原始 path）
    expect(detail.textContent).toContain("AGENTS.md");
    expect(detail.textContent).toContain("alpha · beta");
    expect(detail.textContent).toContain("visualize · echo.ts");
    expect(detail.textContent).not.toContain("<inline");
    expect(page.queryAllByTestId(/^init-loadout-face-/).length).toBe(0);
  });

  test("警告段可折叠（loadout 投影分支）：点警告头收/展正文，正文 path/message 逐条；编辑态默认展开", async () => {
    const { bridge, page } = await mountBanner();
    emitWarnings(bridge);
    await tick();
    // 编辑态默认展开：正文在（path 与 message 都可见）
    const detail = () => page.getByTestId("session-banner-detail").textContent!;
    expect(page.getByTestId("banner-warnings-head").getAttribute("aria-expanded")).toBe("true");
    expect(detail()).toContain("/tmp/w/SKILL.md");
    expect(detail()).toContain("bad name");
    expect(detail()).toContain("无出处警告");
    // 折叠：正文消失，头行保留（计数在）
    act(() => {
      fireEvent.click(page.getByTestId("banner-warnings-head"));
    });
    expect(page.getByTestId("banner-warnings-head").getAttribute("aria-expanded")).toBe("false");
    expect(page.getByTestId("banner-warnings-head").textContent).toContain("2 条警告");
    expect(page.queryByTestId("banner-warnings-body")).toBeNull();
    expect(detail()).not.toContain("bad name");
    // 再展开恢复
    act(() => {
      fireEvent.click(page.getByTestId("banner-warnings-head"));
    });
    expect(page.getByTestId("banner-warnings-body").textContent).toContain("bad name");
  });

  test("定稿态警告段默认折叠：只剩头行，点开展开正文", async () => {
    const { bridge, page } = await mountBanner({ ...loadoutData(), editable: false });
    emitWarnings(bridge);
    await tick();
    expect(page.getByTestId("banner-warnings-head").getAttribute("aria-expanded")).toBe("false");
    expect(page.getByTestId("banner-warnings-head").textContent).toContain("2 条警告");
    expect(page.queryByTestId("banner-warnings-body")).toBeNull();
    act(() => {
      fireEvent.click(page.getByTestId("banner-warnings-head"));
    });
    expect(page.getByTestId("banner-warnings-body").textContent).toContain("bad name");
  });

  test("无 boot 明细有投影（review 修复统一判据）：摘要行可折叠且键盘可达——role/tabIndex/caret/点击同用 expandable", async () => {
    // mountBanner 只答 get_state/models/loadout、不发 boot resources：hasDetail
    // 为假，修复前摘要行无 role/无 onPress/无 caret，点击无响应
    const { page } = await mountBanner();
    const toggle = page.getByTestId("session-banner-toggle");
    expect(toggle.getAttribute("role")).toBe("button");
    expect(toggle.getAttribute("tabindex")).toBe("0");
    expect(toggle.querySelector("svg")).not.toBeNull(); // caret 可见
    // 点击收起 → 再点展开
    expect(page.queryByTestId("session-banner-detail")).not.toBeNull();
    act(() => {
      fireEvent.click(toggle);
    });
    expect(page.queryByTestId("session-banner-detail")).toBeNull();
    act(() => {
      fireEvent.click(toggle);
    });
    expect(page.queryByTestId("session-banner-detail")).not.toBeNull();
    // 键盘道：Enter 触发折叠（role=button 的 Tab 停驻 + Enter/Space）
    act(() => {
      fireEvent.keyDown(toggle, { key: "Enter" });
    });
    expect(page.queryByTestId("session-banner-detail")).toBeNull();
    act(() => {
      fireEvent.keyDown(toggle, { key: " " });
    });
    expect(page.queryByTestId("session-banner-detail")).not.toBeNull();
  });

  test("无工具 server 的移除/恢复（review 修复 serverOf）：叶子行 = server 本体，×/⟲ 都走 server 粒度", async () => {
    const bare = withFace(loadoutData(), "mcps", {
      available: ["web-search", "bare-db"],
      items: ["web-search", "bare-db"],
      tools: { "web-search": ["mcp__web_search__search", "mcp__web_search__fetch"] },
    });
    const { bridge, page } = await mountBanner(bare);
    // 无工具 server 是叶子行（无斜杠 key）
    expect(page.getByTestId("init-loadout-row-mcps-bare-db")).not.toBeNull();
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-x-mcps-bare-db"));
    });
    expect(lastCommand(bridge, "_zu/loadout/set").mcps).toEqual({ remove: ["bare-db"] });
    const removed = withFace(bare, "mcps", { items: ["web-search"], removed: ["bare-db"] });
    respond(bridge, "_zu/loadout/set", removed);
    await tick();
    // 整行删除线可见，⟲ 恢复入口在场（修复前 serverOf 砍尾成 "bare-d"，判据永不命中）
    expect(page.getByTestId("init-loadout-row-mcps-bare-db").className).toContain("loadout-row-off");
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-restore-mcps-bare-db"));
    });
    expect(lastCommand(bridge, "_zu/loadout/set").mcps).toEqual({ add: ["bare-db"] });
  });

  test("切会话 popover 不泄漏（review nit）：LoadoutEditorFaces 实例换 sessionId 即收起", async () => {
    // store 是单会话桥（换会话 = 换桥重绑），横幅层无法持有两个会话的投影——
    // 直接挂 LoadoutEditorFaces 用 props 驱动「同一实例换 sessionId」的真实
    // 窗口（对话页切会话重渲染、新投影未到前组件不卸载）
    const sessionIdA = `pop-a-${++sessionSeq}`;
    const bridge = new FakeSessionBridge(sessionIdA, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", { ...STATE_DATA, sessionId: sessionIdA });
    respond(bridge, "get_entries", { entries: [], leafId: null });
    respond(bridge, "get_available_models", { models: MODELS });
    await tick();
    respond(bridge, "_zu/loadout/get", loadoutData());
    await tick();
    const faces = loadoutFor(sessionIdA)!.faces;
    const page = render(<LoadoutEditorFaces sessionId={sessionIdA} faces={faces} editable={true} />);
    await tick();
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-cfg-subagents-plan-checker"));
    });
    expect(page.queryByTestId("init-loadout-pop-plan-checker")).not.toBeNull();
    // 同一实例换 sessionId：popover 必须复位；B 的树行仍在（防整树卸载的假绿）
    const sessionIdB = `pop-b-${++sessionSeq}`;
    act(() => {
      page.rerender(<LoadoutEditorFaces sessionId={sessionIdB} faces={faces} editable={true} />);
    });
    await tick();
    expect(page.queryByTestId("init-loadout-pop-plan-checker")).toBeNull();
    expect(page.getByTestId("init-loadout-row-subagents-plan-checker")).not.toBeNull();
  });

  test("多会话分区开合互不串（模块级 per-session 记录）：A 显式收起 skills，B 默认全展开，换回 A 记录还在", async () => {
    const sessionIdA = `sec-a-${++sessionSeq}`;
    const bridge = new FakeSessionBridge(sessionIdA, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", { ...STATE_DATA, sessionId: sessionIdA });
    respond(bridge, "get_entries", { entries: [], leafId: null });
    respond(bridge, "get_available_models", { models: MODELS });
    await tick();
    respond(bridge, "_zu/loadout/get", loadoutData());
    await tick();
    const faces = loadoutFor(sessionIdA)!.faces;
    const page = render(<LoadoutEditorFaces sessionId={sessionIdA} faces={faces} editable={true} />);
    await tick();
    // A：显式收起 skills
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-face-head-skills"));
    });
    expect(page.queryByTestId("init-loadout-tree-skills")).toBeNull();
    // 同实例换 B（faces 是 props，未绑桥也能渲染）：B 无记录 → 默认全展开
    const sessionIdB = `sec-b-${++sessionSeq}`;
    act(() => {
      page.rerender(<LoadoutEditorFaces sessionId={sessionIdB} faces={faces} editable={true} />);
    });
    await tick();
    expect(page.getByTestId("init-loadout-tree-skills")).not.toBeNull();
    // 换回 A：显式记录还在（skills 仍折叠，B 的会话没写入 A 的仓位）
    act(() => {
      page.rerender(<LoadoutEditorFaces sessionId={sessionIdA} faces={faces} editable={true} />);
    });
    await tick();
    expect(page.queryByTestId("init-loadout-tree-skills")).toBeNull();
    expect(page.getByTestId("init-loadout-tree-tools")).not.toBeNull();
  });
});

/** 发一次带两条警告的 boot resources（警告段折叠测试用：一条带 path、一条不带） */
function emitWarnings(bridge: FakeSessionBridge): void {
  act(() => {
    bridge.emitBootProgress({
      phase: "resources",
      contextFiles: [],
      skills: ["alpha"],
      skillWarnings: [{ path: "/tmp/w/SKILL.md", message: "bad name" }, { message: "无出处警告" }],
      extensions: [],
      extensionErrors: [],
      trusted: true,
      elapsedMs: 5,
    });
  });
}

describe("boot 三新面消费（issue_21）", () => {
  test("resources 载荷带 tools/mcps/subagents：播报三新行 + 到达即拉 _zu/loadout/get；加载屏无树分区", async () => {
    const sessionId = `boot-${++sessionSeq}`;
    const bridge = new FakeSessionBridge(sessionId, "/tmp/workdir");
    bindBridge(bridge);
    const page = render(<HistoryLoading id={sessionId} />);
    act(() => {
      bridge.emitBootProgress({
        phase: "resources",
        contextFiles: [],
        skills: ["alpha"],
        skillWarnings: [],
        extensions: [],
        extensionErrors: [],
        trusted: true,
        tools: ["read", "edit", "bash", "grep"],
        mcps: ["qt-docs", "dingtalk"],
        subagents: ["Explore", "plan-checker"],
        elapsedMs: 5,
      });
    });
    expect(page.getByTestId("boot-phase-tools").textContent).toContain("工具");
    expect(page.getByTestId("boot-phase-tools").textContent).toContain("4");
    expect(page.getByTestId("boot-phase-mcps").textContent).toContain("2");
    expect(page.getByTestId("boot-phase-subagents").textContent).toContain("2");
    // resources 到达即拉 loadout 投影（横幅分区的数据源）
    expect(bridge.sent.some((line) => JSON.parse(line).type === "_zu/loadout/get")).toBe(true);
    // 投影应答落库，但加载屏不画分区（分区长在对话页的横幅明细里）
    respond(bridge, "_zu/loadout/get", loadoutData());
    await tick();
    expect(page.queryAllByTestId(/^init-loadout-face-/).length).toBe(0);
    expect(page.getByTestId("boot-checklist")).not.toBeNull();
  });

  test("payload 缺新三面（旧宿主/既有测试形状）：三行不画，播报不回归", async () => {
    const sessionId = `boot-old-${++sessionSeq}`;
    const bridge = new FakeSessionBridge(sessionId, "/tmp/workdir");
    bindBridge(bridge);
    const page = render(<HistoryLoading id={sessionId} />);
    act(() => {
      bridge.emitBootProgress({
        phase: "resources",
        contextFiles: ["/tmp/workdir/AGENTS.md"],
        skills: ["alpha", "beta"],
        skillWarnings: [],
        extensions: ["<inline:zu:visualize>"],
        extensionErrors: [],
        trusted: true,
        elapsedMs: 5,
      });
    });
    expect(page.queryByTestId("boot-phase-tools")).toBeNull();
    expect(page.queryByTestId("boot-phase-mcps")).toBeNull();
    expect(page.queryByTestId("boot-phase-subagents")).toBeNull();
    // 既有播报照常
    expect(page.getByTestId("boot-checklist").textContent).toContain("alpha · beta");
  });
});

describe("挂点生命周期（chat-view，issue_21 挂点 + issue_24 两态）", () => {
  /** 绑定 + 快照 + loadout 投影应答，挂 ChatView（loaded 对话页） */
  async function mountConversation(data: unknown): Promise<{ sessionId: string; bridge: FakeSessionBridge; page: ReturnType<typeof render> }> {
    const sessionId = `chat-${++sessionSeq}`;
    const bridge = new FakeSessionBridge(sessionId, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", { ...STATE_DATA, sessionId });
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    respond(bridge, "_zu/loadout/get", data);
    await tick();
    const page = render(<ChatView id={sessionId} />);
    await tick();
    return { sessionId, bridge, page };
  }

  test("loaded + editable：六面树分区在 List scroll container（header）内，随转录滚动", async () => {
    const { page } = await mountConversation(loadoutData());
    expect(page.queryByTestId("session-loading")).toBeNull();
    const scroll = page.getByTestId("session-transcript");
    // 分区是 List scroll container 的后代（header 流内容），不是 dock 之上的独立块
    expect(scroll.contains(page.getByTestId("init-loadout-face-skills"))).toBe(true);
    expect(scroll.contains(page.getByTestId("init-loadout-face-subagents"))).toBe(true);
    expect(page.queryByTestId("init-loadout-face-context")).not.toBeNull();
  });

  test("首条 prompt 受理：ACK 后重拉投影，editable=false 应答回来 → 同套 UI 转只读（结构保留、控件消失）", async () => {
    const { bridge, page } = await mountConversation(loadoutData());
    expect(page.getByTestId("init-loadout-row-skills-alpha")).not.toBeNull();
    act(() => {
      send("你好");
    });
    // prompt 受理（ACK）即定稿：重拉在此刻发出（线上在 prompt 之后）
    respond(bridge, "prompt", { disposition: "started" });
    await tick();
    const types = bridge.sent.map((line) => JSON.parse(line).type);
    expect(types).toContain("prompt");
    expect(types.lastIndexOf("_zu/loadout/get")).toBeGreaterThan(types.indexOf("prompt"));
    // 定稿后的 get 应答是 editable:false 投影 → 同套 UI 转只读（不再卸载）
    respond(bridge, "_zu/loadout/get", { ...loadoutData(), editable: false });
    await tick();
    expect(page.getByTestId("init-loadout-face-skills")).not.toBeNull();
    expect(page.getByTestId("init-loadout-readonly-skills")).not.toBeNull();
    expect(page.queryAllByTestId(/^init-loadout-x-/).length).toBe(0);
    // 对话页健在
    expect(page.queryByTestId("session-transcript")).not.toBeNull();
  });

  test("定稿转换（editable true→false）：显式分区开合记录被清，全部分区回到默认折叠", async () => {
    const { bridge, page } = await mountConversation(loadoutData());
    // 编辑态默认全展开；显式收起再展开 skills——落一条显式 true 记录
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-face-head-skills"));
    });
    expect(page.queryByTestId("init-loadout-tree-skills")).toBeNull();
    act(() => {
      fireEvent.click(page.getByTestId("init-loadout-face-head-skills"));
    });
    expect(page.getByTestId("init-loadout-tree-skills")).not.toBeNull();
    // prompt 受理（ACK）→ 重拉 → editable:false 应答 = 定稿（先 tick 让重拉发出，
    // 应答才不会错配到挂载时的旧 get——同「首条 prompt 受理」测试的节奏）
    act(() => {
      send("你好");
    });
    respond(bridge, "prompt", { disposition: "started" });
    await tick();
    respond(bridge, "_zu/loadout/get", { ...loadoutData(), editable: false });
    await tick();
    // 记录被清：显式 true 若还在，skills 会保持展开——全折叠才证明清除发生
    for (const faceId of ["context", "skills", "tools", "mcps", "extensions", "subagents"] as const) {
      expect(page.queryByTestId(`init-loadout-tree-${faceId}`)).toBeNull();
      expect(page.getByTestId(`init-loadout-face-head-${faceId}`).getAttribute("aria-expanded")).toBe("false");
    }
    expect(page.getByTestId("init-loadout-readonly-skills")).not.toBeNull();
  });

  test("定稿转换在 store 层清仓（评审 M2）：横幅未挂载（窗口化卸载）也回到全折叠", async () => {
    // 不渲染任何组件：只有桥 + store 道。横幅被窗口化卸载时没有观察者，
    // 定稿应答（editable false）靠 store/loadout 的 patchLoadout 清显式记录
    const sessionId = `finalize-store-${++sessionSeq}`;
    const bridge = new FakeSessionBridge(sessionId, "/tmp/workdir");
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
    // 定稿应答（首条 prompt 受理后重拉）：横幅不在场也由 store 清仓
    const secondPull = loadSessionLoadout(sessionId);
    await tick();
    respond(bridge, "_zu/loadout/get", { ...loadoutData(), editable: false });
    await secondPull;
    // 显式记录已清：定稿态缺省全折叠
    expect(sectionOpen(sessionId, "skills", false)).toBe(false);
  });

  test("乱序拉取按代次作废（评审 P3-6）：旧 editable:true 晚到不把定稿翻回编辑态", async () => {
    const sessionId = `pulls-${++sessionSeq}`;
    const bridge = new FakeSessionBridge(sessionId, "/tmp/workdir");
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

  test("分区头 aria-label 走 i18n 模板（评审 N1）：en 下无中文全角逗号", async () => {
    setLocale("en");
    const sessionId = `aria-${++sessionSeq}`;
    const faces = loadoutStateOf(loadoutData())!.faces;
    const page = render(<LoadoutEditorFaces sessionId={sessionId} faces={faces} editable={true} />);
    await tick();
    const label = page.getByTestId("init-loadout-face-head-skills").getAttribute("aria-label")!;
    expect(label).toContain("Skills");
    expect(label).toContain("expanded");
    expect(label).toContain(" · ");
    expect(label).not.toContain("，");
    // 警告段同套模板（同模板键）
    setLocale("zh-CN");
    act(() => {
      page.rerender(<LoadoutEditorFaces sessionId={sessionId} faces={faces} editable={false} />);
    });
    const zh = page.getByTestId("init-loadout-face-head-skills").getAttribute("aria-label")!;
    expect(zh).toContain("已折叠");
    expect(zh).toContain(" · ");
  });

  test("历史会话（投影 editable=false）：loaded 对话页有只读树分区（同 UI）", async () => {
    const { page } = await mountConversation({ ...loadoutData(), editable: false });
    expect(page.queryByTestId("session-transcript")).not.toBeNull();
    expect(page.getByTestId("init-loadout-face-skills")).not.toBeNull();
    expect(page.getByTestId("init-loadout-readonly-context")).not.toBeNull();
    expect(page.queryAllByTestId(/^init-loadout-x-/).length).toBe(0);
  });

  test("投影未就绪（get 未答）：loaded 无分区；editable 投影应答后出现", async () => {
    const sessionId = `chat-late-${++sessionSeq}`;
    const bridge = new FakeSessionBridge(sessionId, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", { ...STATE_DATA, sessionId });
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    const page = render(<ChatView id={sessionId} />);
    await tick();
    expect(page.queryByTestId("session-transcript")).not.toBeNull();
    expect(page.queryAllByTestId(/^init-loadout-face-/).length).toBe(0);
    respond(bridge, "_zu/loadout/get", loadoutData());
    await tick();
    expect(page.getByTestId("init-loadout-face-skills")).not.toBeNull();
  });
});
