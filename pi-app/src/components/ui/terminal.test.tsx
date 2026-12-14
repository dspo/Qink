/**
 * 输出预览终端的文案契约：加载占位、加载失败、回到最新的跳转钮——三处可见
 * 文案都经 t(K.ui.*) 取（zh-CN 源语言、en 跟随），英文 locale 下不露中文；
 * 失败原因经 %{error} 填进文案。xterm 在 happy-dom 里跑不了，终端经
 * setTerminalLoader 换成替身。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { OutputTerminal, setTerminalLoader, type TerminalModule } from "./terminal";
import { K, setLocale, t } from "@/ui/i18n";

const node = (testID: string): HTMLElement | null => document.body.querySelector(`[data-testid=${testID}]`);

/** 记录 onScroll 回调的替身：测试里推一次「往上翻」来叫出跳转钮 */
class FakeTerminal {
  static onScrollCallback: (() => void) | null = null;
  /** 往上翻：视口顶低于缓冲底（viewportY < baseY）＝没贴着底部 */
  static scrolledUp = false;
  buffer = {
    active: {
      get viewportY(): number {
        return 0;
      },
      get baseY(): number {
        return FakeTerminal.scrolledUp ? 5 : 0;
      },
    },
  };
  options: Record<string, unknown>;
  constructor(options: Record<string, unknown>) {
    this.options = options;
  }
  loadAddon(): void {}
  open(): void {}
  write(_data: string, callback?: () => void): void {
    callback?.();
  }
  onScroll(callback: () => void): void {
    FakeTerminal.onScrollCallback = callback;
  }
  scrollToBottom(): void {}
  dispose(): void {}
}

class FakeFitAddon {
  fit(): void {}
}

/** 推一次「往上翻」：跟随暂停，跳转钮该出来 */
function scrollUp(): void {
  FakeTerminal.scrolledUp = true;
  act(() => {
    FakeTerminal.onScrollCallback!();
  });
}

const fakeModule = async (): Promise<TerminalModule> => ({ Terminal: FakeTerminal as never, FitAddon: FakeFitAddon as never });
const theme = { get: () => "dark" as const, subscribe: () => () => {} };
const mount = () => <OutputTerminal read={async () => null} live={() => false} theme={theme} testID="term" />;
/** 只冲微任务：加载器的应答、预读与状态落定都在微任务里完成，不占宏任务——
 *  语言信号全进程共享（bun 并行跑测试文件），切 en 的窗口能多短就多短 */
const settle = () => act(async () => {});

/** 按当前 locale 走一遍三个状态，读回各自的可见文案 */
async function copyOfStates(): Promise<{ loading: string; failed: string; latest: string }> {
  // 加载占位：加载器悬着不应答，占位一直在
  let release: (mod: TerminalModule) => void = () => {};
  setTerminalLoader(() => new Promise<TerminalModule>((resolve) => (release = resolve)));
  const pending = render(mount());
  const loading = node("term-loading")!.textContent ?? "";
  release(await fakeModule());
  await settle();
  pending.unmount();
  // 加载失败：加载器拒绝，原因进文案
  setTerminalLoader(async () => {
    throw new Error("xterm unavailable");
  });
  const failedView = render(mount());
  await settle();
  const failed = node("term-failed")!.textContent ?? "";
  failedView.unmount();
  // 跳转钮：终端就绪后贴底跟随不出钮；往上翻才出
  setTerminalLoader(fakeModule);
  render(mount());
  await settle();
  expect(node("term-jump")).toBeNull();
  expect(FakeTerminal.onScrollCallback).not.toBeNull();
  scrollUp();
  const latest = node("term-jump")!.textContent ?? "";
  return { loading, failed, latest };
}

beforeEach(() => {
  cleanup();
  setLocale("zh-CN");
  FakeTerminal.scrolledUp = false;
});

afterEach(() => {
  cleanup();
  setTerminalLoader(null);
  setLocale("zh-CN");
});

describe("输出预览终端的文案", () => {
  test("zh-CN：加载占位 / 加载失败（原因入句）/ 回到最新的跳转钮", async () => {
    const copy = await copyOfStates();
    expect(copy.loading).toBe("正在加载终端…");
    expect(copy.failed).toBe("终端加载失败：xterm unavailable");
    expect(copy.latest).toBe("↓ 最新输出");
  });

  test("en：三处都跟随英文，不露中文；失败原因同样入句", async () => {
    setLocale("en");
    let copy: { loading: string; failed: string; latest: string };
    try {
      copy = await copyOfStates();
    } finally {
      // 语言信号全进程共享：读完立刻还回去，不让 en 多停留一个宏任务
      setLocale("zh-CN");
    }
    expect(copy.loading).toBe(t(K.ui.terminalLoading, { locale: "en" }));
    expect(copy.failed).toBe(t(K.ui.terminalFailed, { error: "xterm unavailable", locale: "en" }));
    expect(copy.latest).toBe(t(K.ui.terminalLatest, { locale: "en" }));
    expect(copy.failed).toContain("xterm unavailable");
    for (const text of Object.values(copy)) expect(text).not.toMatch(/[\u4e00-\u9fff]/);
  });

  test("跳转钮点下去恢复跟随：钮退场", async () => {
    setTerminalLoader(fakeModule);
    render(mount());
    await settle();
    scrollUp();
    expect(node("term-jump")).not.toBeNull();
    act(() => fireEvent.click(node("term-jump")!));
    expect(node("term-jump")).toBeNull();
  });
});
