/**
 * 样板页的会话文档（dev/live.html）：v2 的产品页面（SessionSurface）跑在页面进程内
 * 的脚本化后端上（../gallery/mock-backend.ts）——这里跑的就是产品代码，只有数据
 * 是假的。
 *
 * 被样板页（gallery.html）用 iframe 承载时，这里只有页面本体：剧本、重置、主题、
 * 语言都在 iframe 外面的控制条上，经 postMessage 递进来（协议见 ../gallery/shared.ts）；
 * 单独打开时自带一条同款工具栏。放 iframe 而不是直接挂进样板页，是为了让
 * window.innerHeight 就是 sheet 的高，停靠区预算、rail 的高度帽这些依赖窗口尺寸的
 * 逻辑与真机同形（设计规格 §13）。
 *
 * URL 参数：?session= 会话 id（缺省 gallery——脚本化后端对它给富转录预设）；
 * ?dark=1|0 初始主题；?toolbar=1|0 工具栏（缺省：被 iframe 承载时不画，单独打开时画）；
 * ?lang=zh-CN|en。
 */
import { useEffect, useReducer, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { computed, effect } from "@preact/signals-core";
import { SessionSurface } from "@/session/page/session-page";
import { createMockBackend, type MockBackend } from "../gallery/mock-backend";
import { GALLERY_SOURCE, LIVE_SOURCE, type GalleryToLive, type LiveToGallery } from "../gallery/shared";
import { ScenarioMenu } from "../gallery/scenario-menu";
import { bindBridge, dark, resetStore, send, viewFor } from "@/store/sessions";
import { Button } from "@/components/ui/button";
import { configureMarkdownHost, primeHighlighter } from "@/components/markdown";
import { setLocale, type Locale } from "@/ui/i18n";
import { useReactive } from "@/ui/reactive";
import "@/styles/globals.css";
import "@/styles/base.css";

const params = new URLSearchParams(window.location.search);
const SESSION_ID = params.get("session") ?? "gallery";
const EMBEDDED = window.parent !== window;
const DARK_OVERRIDE = params.get("dark") === "1" ? true : params.get("dark") === "0" ? false : null;
const SHOW_TOOLBAR = params.get("toolbar") === null ? !EMBEDDED : params.get("toolbar") === "1";

// 与应用入口同款宿主接线：链接只打日志（样板页没有宿主），mermaid 主题跟随深浅
configureMarkdownHost({
  openLink: (url, modifiers) => console.log("[live] openLink", url, modifiers),
  theme: { get: () => (dark.value ? "dark" : "default"), subscribe: (cb) => dark.subscribe(cb) },
});
primeHighlighter();

/** 单独打开时的工具栏：与样板页控制条同一组动作，一行放得下 420 宽 */
function Toolbar(props: { streaming: boolean; onReset: (slow: boolean) => void; onLocale: () => void; locale: Locale }) {
  return (
    <div data-testid="dev-toolbar" className="flex shrink-0 items-center gap-1 border-b border-line bg-sidebar px-2 py-1.5">
      <ScenarioMenu disabled={props.streaming} onRun={send} />
      <Button variant="ghost" size="sm" onClick={() => props.onReset(false)}>
        重置
      </Button>
      <Button variant="ghost" size="sm" onClick={() => props.onReset(true)}>
        慢速附着
      </Button>
      <Button variant="ghost" size="sm" className="ml-auto" onClick={props.onLocale}>
        {props.locale === "zh-CN" ? "English" : "中文"}
      </Button>
    </div>
  );
}

function LiveDocument() {
  useReactive();
  // 每轮（首次、重置、慢速附着）换一个干净的后端：SessionSurface 随 key 重挂
  const [epoch, bump] = useReducer((count: number) => count + 1, 0);
  const slowRef = useRef(false);
  const bridgeRef = useRef<MockBackend["bridge"] | null>(null);
  const [theme, setTheme] = useState(DARK_OVERRIDE ?? false);
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const [locale, setLocaleState] = useState<Locale>((params.get("lang") as Locale | null) ?? "zh-CN");
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let disposed = false;
    let backend: MockBackend | null = null;
    setReady(false);
    void (async () => {
      // 清上一轮的 store（含解绑）；页面先绑定并订阅，握手随后才走——进度是活到达的
      resetStore();
      const created = await createMockBackend({
        sessionId: SESSION_ID,
        cwd: "/Users/me/projects/steer-demo",
        attachDelayMs: slowRef.current ? 3000 : 0,
        // 富转录会话是既成事实的对话：装载按定稿给（收起成一行摘要）；其余会话
        // 名是新会话，装载停在编辑态——两种形态样板页都看得到
        loadoutFinal: SESSION_ID.startsWith("gallery"),
      });
      slowRef.current = false;
      if (disposed) {
        created.dispose();
        return;
      }
      backend = created;
      bridgeRef.current = created.bridge;
      created.bridge.dark = themeRef.current;
      bindBridge(created.bridge);
      setReady(true);
      void created.attach();
    })();
    return () => {
      disposed = true;
      backend?.dispose();
      bridgeRef.current = null;
    };
  }, [epoch]);

  // 主题：桥的 dark 是真源（页面只读桥），这里的钮与样板页的消息都去拨桥
  const applyTheme = (next: boolean) => {
    setTheme(next);
    themeRef.current = next;
    const bridge = bridgeRef.current;
    if (bridge) {
      bridge.dark = next;
      bridge.emitDarkChanged();
    }
  };
  // 换语言（v1 纪律：话不在指针下变语言）——整页重挂
  const applyLocale = (next: Locale) => {
    if (next === localeRef.current) return;
    setLocale(next);
    setLocaleState(next);
    bump();
  };
  // 消息监听只挂一次：两个动作经 latest ref 调（它们每渲染换闭包）
  const applyThemeRef = useRef(applyTheme);
  applyThemeRef.current = applyTheme;
  const applyLocaleRef = useRef(applyLocale);
  applyLocaleRef.current = applyLocale;

  useEffect(() => {
    if (!EMBEDDED) return;
    const post = (message: LiveToGallery) => window.parent.postMessage(message, "*");
    // 握手：监听就位后报一声，样板页据此把当前主题与语言补发过来
    post({ source: LIVE_SOURCE, type: "ready" });
    // views 是粗粒度信号：流式期间每个词都在换它。先收成布尔再订阅——computed 只在
    // 值真的翻了才通知，不给外层刷屏
    const streaming = computed(() => viewFor(SESSION_ID)?.streaming === true);
    const dispose = effect(() => {
      post({ source: LIVE_SOURCE, type: "streaming", value: streaming.value });
    });
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window.parent) return;
      const data = event.data as Partial<GalleryToLive> | null;
      if (data?.source !== GALLERY_SOURCE) return;
      if (data.type === "theme" && typeof data.dark === "boolean") applyThemeRef.current(data.dark);
      else if (data.type === "scenario" && typeof data.message === "string") send(data.message);
      else if (data.type === "reset" && typeof data.slow === "boolean") {
        slowRef.current = data.slow;
        bump();
      } else if (data.type === "locale" && (data.locale === "zh-CN" || data.locale === "en")) applyLocaleRef.current(data.locale);
    };
    window.addEventListener("message", onMessage);
    return () => {
      dispose();
      window.removeEventListener("message", onMessage);
    };
  }, []);
  useEffect(() => {
    const html = document.documentElement;
    const dispose = effect(() => {
      html.dataset.theme = dark.value ? "dark" : "light";
    });
    return dispose;
  }, []);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {SHOW_TOOLBAR ? (
        <Toolbar
          streaming={viewFor(SESSION_ID)?.streaming === true}
          onReset={(slow) => {
            slowRef.current = slow;
            bump();
          }}
          onLocale={() => applyLocale(locale === "zh-CN" ? "en" : "zh-CN")}
          locale={locale}
        />
      ) : null}
      {ready ? <SessionSurface key={epoch} id={SESSION_ID} /> : null}
    </div>
  );
}

// 与应用入口同一处：语言在挂载前定一次
setLocale((params.get("lang") as Locale | null) ?? "zh-CN");

// 不包 StrictMode（设计规格 §4）：Base UI 1.9 在开发模式的双重挂载下会把对话框的
// 嵌套计数算错；样板页以真实行为为准
createRoot(document.getElementById("root")!).render(<LiveDocument />);
