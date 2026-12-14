/**
 * 用户横幅与 subagent 交付横幅的组件测试（v1 的 session.test.tsx 相关用例 +
 * image-transcript.test.tsx 的移植，设计规格 §6/§8）：Markdown 管线
 * （breaks/围栏/原始 HTML）、图片缩略、批注引用块、skill 调用的呈现
 * （标签/展开/复制口径）、20 行钳制的集成面（图片/引用行在钳制区外、复制
 * 始终全文）、subagent 的绿缘横幅与来源签。行是普通组件：直接 render，
 * 条目手工构造（store 归约自身的接线归 store 测试）。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { appendUserSelectTail, type RpcImageContent } from "@steer/pi-contracts";
import { setLocale } from "@/ui/i18n";
import type { SubagentEntry, UserEntry } from "@/store/transcript";
import { UserBanner } from "./user-bubble";

const IMAGE: RpcImageContent = { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" };

function userEntry(overrides: Partial<UserEntry> & { text: string }): UserEntry {
  return { kind: "user", id: `user:${overrides.id ?? "test"}`, ...overrides } as UserEntry;
}

function subagentEntry(overrides: Partial<SubagentEntry> & { text: string }): SubagentEntry {
  return { kind: "subagent", id: `sub:${overrides.id ?? "test"}`, ...overrides } as SubagentEntry;
}

function banner(entry: UserEntry | SubagentEntry) {
  return render(<UserBanner entry={() => entry} />);
}

/** 一条 subagent 交付（快照 custom_message 同形的事实） */
const COMPLETION_TEXT = "Subagent results:\n\n## run-1 · scout · settled\nTask: find it\nOutput:\ndone";

/** 一条 skill 调用（SDK 展开形经 store 归约后的 UserEntry 形状） */
const SKILL_BODY = "按仓库规范评审这份改动，注意并发边界。";
function skillEntry(args = "列出风险点，重点是并发"): UserEntry {
  return userEntry({
    id: "skill-1",
    text: args,
    invocation: { name: "review", args, body: SKILL_BODY, location: "/tmp/skills/review/SKILL.md" },
  });
}

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** 剪贴板桩：捕获写入文本（copyText 走 navigator.clipboard.writeText） */
function stubClipboard(): { captured: { text: string | null }; restore: () => void } {
  const captured = { text: null as string | null };
  const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text: string) => void (captured.text = text) },
  });
  return {
    captured,
    restore: () => {
      if (original) Object.defineProperty(navigator, "clipboard", original);
      else Reflect.deleteProperty(navigator, "clipboard");
    },
  };
}

beforeEach(() => setLocale("zh-CN"));
afterEach(() => cleanup());

describe("用户消息的 Markdown（issue #3）", () => {
  test("多行纯文本保留单换行（breaks: true）", () => {
    const page = banner(userEntry({ text: "第一行\n第二行" }));
    const bannerRow = page.getByTestId("user-message");
    // 两行都在，且单换行落成 <br>（不是被 CommonMark 的软换行折成空格）
    expect(bannerRow.textContent).toContain("第一行");
    expect(bannerRow.textContent).toContain("第二行");
    expect(bannerRow.querySelector("br")).not.toBeNull();
  });

  test("代码围栏按代码块渲染", () => {
    const page = banner(userEntry({ text: "看这段：\n\n```js\nconst n = 1;\n```" }));
    const code = page.getByTestId("user-message").querySelector("pre code");
    expect(code).not.toBeNull();
    expect(code!.textContent).toContain("const n = 1;");
  });

  test("原始 HTML 只显示文本（消毒管线不被绕过）", () => {
    const page = banner(userEntry({ text: "<b>粗</b> 不是标签" }));
    const bannerRow = page.getByTestId("user-message");
    expect(bannerRow.querySelector("b")).toBeNull();
    expect(bannerRow.textContent).toContain("<b>粗</b>");
  });
});

describe("随消息的图片", () => {
  test("图片渲染成 data URI 缩略图；不进 Markdown 管线", () => {
    const page = banner(userEntry({ text: "看这张", images: [IMAGE] }));
    const thumb = page.getByTestId("user-image-0");
    expect(thumb.querySelector("img")!.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
    // 图片是行里的直接 <img>，没有 Markdown 的槽位
    expect(page.container.querySelector("[data-md-slot]")).toBeNull();
    expect(page.getByTestId("user-message").textContent).toContain("看这张");
  });

  test("纯图片行也成立：无正文、无复制钮，无障碍名给图片附件", () => {
    const page = banner(userEntry({ id: "img-only", text: "", images: [IMAGE] }));
    expect(page.getByTestId("user-image-0")).not.toBeNull();
    expect(page.queryByTestId("user-copy")).toBeNull();
    expect(page.getByTestId("user-message").getAttribute("aria-label")).toBe("图片附件");
  });

  test("点缩略图开看图面；关闭按钮收起（焦点回缩略图）", async () => {
    const page = banner(userEntry({ id: "img-open", text: "看这张", images: [IMAGE] }));
    expect(screen.queryByTestId("image-viewer")).toBeNull();
    act(() => fireEvent.click(page.getByTestId("user-image-0")));
    expect(await screen.findByTestId("image-viewer")).not.toBeNull();
    expect(screen.queryByTestId("image-viewer-image")!.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
    act(() => fireEvent.click(screen.getByTestId("image-viewer-close")));
    await tick();
    expect(screen.queryByTestId("image-viewer")).toBeNull();
    expect(document.activeElement).toBe(page.getByTestId("user-image-0"));
  });
});

describe("quotes-only 用户横幅", () => {
  test("无可见正文仅批注：引用块渲染，复制钮照画（纯图片才不画）", () => {
    const page = banner(userEntry({ id: "quotes-only", text: "", quotes: [{ text: "被选原文", comment: "这里要改" }] }));
    expect(page.queryByTestId("user-quotes")).not.toBeNull();
    expect(page.getByTestId("user-quote-1").textContent).toContain("被选原文");
    expect(page.getByTestId("user-quotes-title").textContent).toContain("随这条消息发送的引用");
    expect(page.queryByTestId("user-copy")).not.toBeNull();
  });

  test("引用块：原文三行钳制、评论加重四行、编号气泡（有评论实心）", () => {
    const page = banner(
      userEntry({
        id: "quotes-style",
        text: "正文",
        quotes: [{ text: "只有引用" }, { text: "带评论的引用", comment: "这里要改" }],
      }),
    );
    const first = page.getByTestId("user-quote-1");
    const second = page.getByTestId("user-quote-2");
    // 编号气泡是批注三处共用的 NumberBadge：仅引用空心（细边、透明底），有评论实心（info 底、无边）
    const firstBadge = first.querySelector<HTMLElement>("span[aria-hidden]")!;
    const secondBadge = second.querySelector<HTMLElement>("span[aria-hidden]")!;
    // （happy-dom 不拆含 var() 的 border 简写，只断言它能稳定给出的部分）
    expect(firstBadge.style.border).toContain("solid");
    expect(firstBadge.style.backgroundColor).toBe("transparent");
    expect(secondBadge.style.border).toContain("none");
    expect(secondBadge.style.backgroundColor).toContain("--info");
    expect(second.textContent).toContain("这里要改");
  });
});

describe("skill 调用的呈现（设计规格 §6）", () => {
  test("气泡顶部一行技能标签；正文只是用户敲的参数（全文不露出）", () => {
    const page = banner(skillEntry());
    const tag = page.getByTestId("user-skill-tag");
    expect(tag.textContent).toContain("/skill:review");
    const row = page.getByTestId("user-message");
    expect(row.textContent).toContain("列出风险点，重点是并发");
    // SKILL.md 全文只在展开后出现
    expect(row.textContent).not.toContain(SKILL_BODY);
    expect(page.queryByTestId("user-skill-body")).toBeNull();
  });

  test("标签可临时展开全文：aria-expanded 翻转、展开区 select-none（不参与选区批注锚定）", () => {
    const page = banner(skillEntry());
    const toggle = page.getByTestId("user-skill-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    act(() => fireEvent.click(toggle));
    const body = page.getByTestId("user-skill-body");
    expect(body.textContent).toContain("按仓库规范评审这份改动");
    // 锚点跳过标记：user-select:none——浏览器选不中，anchor.ts 的绘制也跳过
    expect(body.className).toContain("select-none");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    act(() => fireEvent.click(toggle));
    expect(page.queryByTestId("user-skill-body")).toBeNull();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  test("复制得到 `/skill:<name> <args>`（§6 口径），闪成已复制", async () => {
    const page = banner(skillEntry());
    const stub = stubClipboard();
    try {
      fireEvent.click(page.getByTestId("user-copy"));
      await act(async () => {
        await tick();
      });
      expect(stub.captured.text).toBe("/skill:review 列出风险点，重点是并发");
      expect(page.getByTestId("user-copy").getAttribute("aria-label")).toBe("已复制");
    } finally {
      stub.restore();
    }
  });

  test("无 invocation 的普通消息没有技能标签", () => {
    const page = banner(userEntry({ id: "plain", text: "普通一条" }));
    expect(page.queryByTestId("user-skill-tag")).toBeNull();
    expect(page.queryByTestId("user-skill-toggle")).toBeNull();
  });

  test("裸命令（无参数）：标签照画、复制给 `/skill:<name>`", async () => {
    const page = banner(skillEntry(""));
    expect(page.getByTestId("user-skill-tag").textContent).toContain("/skill:review");
    const stub = stubClipboard();
    try {
      fireEvent.click(page.getByTestId("user-copy"));
      await act(async () => {
        await tick();
      });
      expect(stub.captured.text).toBe("/skill:review");
    } finally {
      stub.restore();
    }
  });
});

describe("subagent 交付横幅（issue_7）", () => {
  test("交付成绿缘横幅——Markdown 管线、来源签、复制钮齐备，与 user 蓝紫缘一眼可分", () => {
    const page = render(
      <>
        <UserBanner entry={() => userEntry({ id: "u", text: "问题" })} />
        <UserBanner entry={() => subagentEntry({ id: "s", text: COMPLETION_TEXT, runs: ["run-1"] })} />
      </>,
    );
    const delivery = page.getByTestId("subagent-message");
    // 左缘绿（success）；user 横幅仍是 primary——现状不变
    expect(delivery.className).toContain("border-l-success");
    expect(page.getByTestId("user-message").className).toContain("border-l-primary");
    // 来源签：来源词 + 运行 id
    const source = page.getByTestId("subagent-source");
    expect(source.textContent).toContain("子代理");
    expect(source.textContent).toContain("run-1");
    // Markdown 管线：## 段落标题渲染成 h2（不是纯文本细行）
    expect(delivery.querySelector("h2")?.textContent).toContain("run-1 · scout · settled");
    // 长 URL 折行契约同享：根容器 overflow-wrap anywhere
    expect(delivery.querySelector<HTMLElement>(".md-root")!.style.overflowWrap).toBe("anywhere");
    // 复制钮就位
    expect(page.queryByTestId("subagent-copy")).not.toBeNull();
    // 行序：user → subagent 横幅
    const rows = page.container.querySelectorAll("[data-testid=user-message],[data-testid=subagent-message]");
    expect(Array.from(rows).map((row) => row.getAttribute("data-testid"))).toEqual(["user-message", "subagent-message"]);
  });

  test("长 URL 折行契约同享：不可断行长 URL 在横幅内成链接且根容器声明 anywhere", () => {
    const url = `https://example.invalid/${"a".repeat(240)}`;
    const page = banner(subagentEntry({ id: "long-url", text: `Output:\n${url}` }));
    expect(page.getByTestId("subagent-message").querySelector("a")?.getAttribute("href")).toBe(url);
    expect(page.getByTestId("subagent-message").querySelector<HTMLElement>(".md-root")!.style.overflowWrap).toBe("anywhere");
  });

  test("复制钮复制原始文本（Markdown 源码保真），闪成已复制", async () => {
    const page = banner(subagentEntry({ id: "copy-me", text: COMPLETION_TEXT, runs: ["run-1"] }));
    const stub = stubClipboard();
    try {
      fireEvent.click(page.getByTestId("subagent-copy"));
      await act(async () => {
        await tick();
      });
      expect(stub.captured.text).toBe(COMPLETION_TEXT);
      expect(page.getByTestId("subagent-copy").getAttribute("aria-label")).toBe("已复制");
    } finally {
      stub.restore();
    }
  });

  test("批交付来源签给运行数；旧消息无 details 只落来源词", () => {
    const page = render(
      <>
        <UserBanner entry={() => subagentEntry({ id: "batch", text: "## run-1\n\n## run-2", runs: ["run-1", "run-2"] })} />
        <UserBanner entry={() => subagentEntry({ id: "legacy", text: "旧消息" })} />
      </>,
    );
    const sources = page.getAllByTestId("subagent-source");
    expect(sources.length).toBe(2);
    expect(sources[0]!.textContent).toBe("子代理 · 2 个运行");
    expect(sources[1]!.textContent).toBe("子代理");
  });

  test("交付横幅无批注引用块（quotes 是用户发送道的事实）", () => {
    const page = banner(subagentEntry({ id: "no-quotes", text: "交付正文" }));
    expect(page.queryByTestId("user-quotes")).toBeNull();
  });
});

describe("user 横幅 20 行钳制（1207 issue_4，集成面）", () => {
  const LONG_TEXT = Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 行`).join("\n");

  /** happy-dom 没有布局：把钳制盒的 scrollHeight/clientHeight mock 成溢出值
   * （按类名 scoped，其余元素走原 getter）。跨 await 保持到用例结束再还原 */
  async function withClampLayout<T>(run: () => Promise<T>): Promise<T> {
    const shProto = Element.prototype;
    const chProto = HTMLElement.prototype;
    const sh = Object.getOwnPropertyDescriptor(shProto, "scrollHeight");
    const ch = Object.getOwnPropertyDescriptor(chProto, "clientHeight");
    if (!sh?.get || !ch?.get) throw new Error("happy-dom 的 scrollHeight/clientHeight getter 不在预期原型上");
    const scoped = (original: PropertyDescriptor, value: number): PropertyDescriptor => ({
      configurable: true,
      get(this: Element) {
        return this.classList.contains("banner-clamp-box") ? value : ((original.get!.call(this) as number) ?? 0);
      },
    });
    Object.defineProperty(shProto, "scrollHeight", scoped(sh, 900));
    Object.defineProperty(chProto, "clientHeight", scoped(ch, 360));
    try {
      return await run();
    } finally {
      Object.defineProperty(shProto, "scrollHeight", sh);
      Object.defineProperty(chProto, "clientHeight", ch);
    }
  }

  test("溢出长消息：钳制盒罩正文，图片/引用行在钳制区外；展开见全文；复制始终全文", async () => {
    await withClampLayout(async () => {
      const quotes = [{ text: "被选原文", comment: "这里要改" }];
      const page = banner(
        userEntry({ id: "clamp-full", text: appendUserSelectTail(LONG_TEXT, quotes), quotes, images: [IMAGE] }),
      );
      const bannerRow = page.getByTestId("user-message");
      const box = page.getByTestId("banner-clamp-box");
      // 钳制态：盒罩 Markdown 正文，渐隐＋chip 齐备
      expect(box.className).toContain("banner-clamp-box");
      expect(bannerRow.contains(box)).toBe(true);
      expect(box.querySelector(".md-root")).not.toBeNull();
      expect(page.queryByTestId("banner-clamp-fade")).not.toBeNull();
      const chip = page.getByTestId("banner-clamp-chip");
      expect(chip.getAttribute("aria-label")).toBe("展开全文");
      // 全文 DOM 保留：第 30 行在钳制盒里（钳制只作用于布局）
      expect(box.textContent).toContain("第 30 行");
      // 图片缩略行、批注引用行在钳制区外（横幅内、盒外）
      const images = page.getByTestId("user-images");
      const quotesRow = page.getByTestId("user-quotes");
      expect(bannerRow.contains(images)).toBe(true);
      expect(box.contains(images)).toBe(false);
      expect(bannerRow.contains(quotesRow)).toBe(true);
      expect(box.contains(quotesRow)).toBe(false);
      // 点击展开：撤钳、渐隐退场、chip 变收起
      act(() => fireEvent.click(chip));
      expect(box.className).toContain("banner-clamp-plain");
      expect(page.queryByTestId("banner-clamp-fade")).toBeNull();
      expect(chip.getAttribute("aria-label")).toBe("收起");
      // 复制钮始终复制全文（可见正文＋批注尾），不因钳制/展开改变
      const stub = stubClipboard();
      try {
        fireEvent.click(page.getByTestId("user-copy"));
        await act(async () => {
          await tick();
        });
        expect(stub.captured.text).toContain("第 30 行");
        expect(stub.captured.text).toContain("被选原文");
        expect(stub.captured.text).toContain("这里要改");
      } finally {
        stub.restore();
      }
    });
  });

  test("短消息现状零变化：无 chip 无渐隐、盒落回 contents；长 URL 折行契约同享", () => {
    const page = banner(userEntry({ id: "clamp-short", text: `短消息\nhttps://example.invalid/${"a".repeat(200)}` }));
    const box = page.getByTestId("banner-clamp-box");
    expect(box.className).toContain("banner-clamp-plain");
    expect(page.queryByTestId("banner-clamp-chip")).toBeNull();
    expect(page.queryByTestId("banner-clamp-fade")).toBeNull();
    // overflow-wrap:anywhere 根契约（17fe7f4）不回归
    expect(page.getByTestId("user-message").querySelector<HTMLElement>(".md-root")!.style.overflowWrap).toBe("anywhere");
  });

  test("subagent 交付横幅同享钳制（复用同一横幅形态）", async () => {
    await withClampLayout(async () => {
      const page = banner(subagentEntry({ id: "clamp-sub", text: COMPLETION_TEXT, runs: ["run-1"] }));
      const bannerRow = page.getByTestId("subagent-message");
      const box = bannerRow.querySelector('[data-testid="banner-clamp-box"]')!;
      expect(box.className).toContain("banner-clamp-box");
      expect(bannerRow.querySelector('[data-testid="banner-clamp-chip"]')).not.toBeNull();
    });
  });

  test("skill 调用的正文（参数）同样走钳制区；skill 全文展开区在钳制区外", async () => {
    await withClampLayout(async () => {
      const page = banner(skillEntry(`${Array.from({ length: 30 }, (_, i) => `参数 ${i + 1} 行`).join("\n")}`));
      const bannerRow = page.getByTestId("user-message");
      const box = page.getByTestId("banner-clamp-box");
      expect(box.className).toContain("banner-clamp-box");
      // 参数正文在钳制盒里
      expect(box.textContent).toContain("参数 30 行");
      // 技能标签与全文展开区在钳制区外
      expect(box.contains(page.getByTestId("user-skill-tag"))).toBe(false);
      act(() => fireEvent.click(page.getByTestId("user-skill-toggle")));
      expect(box.contains(page.getByTestId("user-skill-body"))).toBe(false);
      expect(bannerRow.contains(page.getByTestId("user-skill-body"))).toBe(true);
    });
  });
});
