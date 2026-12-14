/**
 * 样板页的「会话页」一节：一张 iframe 承载 dev/live.html——v2 的产品页面跑在页面
 * 进程内的脚本化后端上（设计规格 §13）。控制条在 iframe 外面：剧本（可搜索的
 * 菜单）、重置、慢速附着在左，宽度、语言、单独打开在右，sheet 的整幅高度留给页面
 * 本体。宽度可切，模拟 sheet 被挤窄。主题与动作经 postMessage 递给 iframe（协议见
 * shared.ts）；iframe 里的页面只读桥的 dark，样板页去拨那座桥。
 */
import { ExternalLink } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { setLocale as setAppLocale, type Locale } from "@/ui/i18n";
import { ScenarioMenu } from "./scenario-menu";
import { GALLERY_SOURCE, LIVE_SOURCE, type GalleryToLive, type LiveToGallery } from "./shared";

/** ToggleGroup 的值是字符串；像素宽另放一项 */
const WIDTHS = [
  { label: "窄 420", value: "420", px: 420 },
  { label: "中 560", value: "560", px: 560 },
  { label: "宽 820", value: "820", px: 820 },
];

export function LiveSession(props: { dark: boolean }) {
  const [width, setWidth] = useState(560);
  const widthValue = String(width);
  const [streaming, setStreaming] = useState(false);
  const [locale, setLocale] = useState<Locale>("zh-CN");
  // 初始主题走 URL（免得先亮一下浅色）；之后的切换只发消息——src 跟着主题变会让
  // iframe 整个重载，会话就没了
  const [src] = useState(() => `/dev/live.html?dark=${props.dark ? 1 : 0}`);
  const frame = useRef<HTMLIFrameElement | null>(null);
  // 握手（ready）回来时要补发的是「此刻」的主题与语言
  const current = useRef({ dark: props.dark, locale });
  current.current = { dark: props.dark, locale };
  const post = (message: GalleryToLive) => frame.current?.contentWindow?.postMessage(message, "*");

  useEffect(() => {
    post({ source: GALLERY_SOURCE, type: "theme", dark: props.dark });
  }, [props.dark]);
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow) return;
      const data = event.data as LiveToGallery | null;
      if (data?.source !== LIVE_SOURCE) return;
      if (data.type === "ready") {
        post({ source: GALLERY_SOURCE, type: "theme", dark: current.current.dark });
        post({ source: GALLERY_SOURCE, type: "locale", locale: current.current.locale });
      } else if (data.type === "streaming") setStreaming(data.value);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const switchLocale = (next: Locale) => {
    setLocale(next);
    // 样板页自己的产品组件（user 气泡一节）跟着换语言
    setAppLocale(next);
    post({ source: GALLERY_SOURCE, type: "locale", locale: next });
  };

  return (
    <div className="flex flex-col gap-3" data-testid="gallery-live-session">
      <div className="flex flex-wrap items-center gap-2">
        <ScenarioMenu disabled={streaming} onRun={(message) => post({ source: GALLERY_SOURCE, type: "scenario", message })} />
        <Button variant="ghost" size="sm" onClick={() => post({ source: GALLERY_SOURCE, type: "reset", slow: false })}>
          重置
        </Button>
        <Button variant="ghost" size="sm" onClick={() => post({ source: GALLERY_SOURCE, type: "reset", slow: true })}>
          慢速附着
        </Button>
        <div className="ml-auto flex items-center gap-2">
          <ToggleGroup
            variant="outline"
            size="sm"
            aria-label="容器宽度"
            value={[widthValue]}
            onValueChange={(group) => {
              const next = WIDTHS.find((option) => option.value === group[0]);
              if (next) setWidth(next.px);
            }}
          >
            {WIDTHS.map((option) => (
              <ToggleGroupItem key={option.value} value={option.value} className="font-mono text-2xs font-normal">
                {option.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <Button variant="ghost" size="sm" onClick={() => switchLocale(locale === "zh-CN" ? "en" : "zh-CN")}>
            {locale === "zh-CN" ? "English" : "中文"}
          </Button>
          <a
            href="/dev/live.html"
            target="_blank"
            rel="noreferrer"
            className="inline-flex h-8 items-center gap-1 px-2.5 text-xs text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline"
          >
            单独打开
            <ExternalLink className="size-3" />
          </a>
        </div>
      </div>
      <div className="flex justify-center">
        <iframe
          ref={frame}
          title="会话页"
          src={src}
          style={{ width, height: "max(480px, calc(100vh - 180px))" }}
          className="rounded-lg border border-line bg-background shadow-sm"
        />
      </div>
    </div>
  );
}
