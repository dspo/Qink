/**
 * 用户自己的话（与 subagent 交付共用）：整宽横幅 + 左侧 3px 色条——user 是
 * primary，subagent 交付是 success 绿（issue_7，与名册「已交付」同色）。
 * 表面是既有裁决（设计规格 §8）：muted 底、4px 圆角、内边距 8×12、保留用户
 * 敲的换行；气泡内文字随新排版（Markdown 14/24、flush 贴边挂载）。
 *
 * 能力面照 v1：
 * - 图片缩略行在正文上方（本地 base64 data URI，不经 Markdown 管线）；
 *   点一张就地展开看图面（image-viewer：pi-app 不设对话框，查看器开在缩略图行
 *   下方，不盖住页面），缩略图按下先聚焦自己、收起时焦点还原；
 * - 批注引用块（历史只读）：编号 + 引用原文 + 评论（用户自己的话，加重）；
 * - skill 调用（设计规格 §6）：气泡顶部一行技能标签（样式同子代理来源签），
 *   正文是用户敲的参数；标签可临时展开 skill 全文，展开区 select-none——
 *   浏览器选不中、锚点绘制跳过（anchor.ts 的 lineRectsOf 只认可选中文字），
 *   选区批注因此锚不到它；
 * - 正文默认 20 行钳制（1207 issue_4，BannerClamp）：只钳正文——图片/引用行
 *   在钳制区外；复制钮始终全文（带批注的复制可见正文＋userselect 尾块；
 *   skill 调用复制 `/skill:<name> <args>`，与 rail 预览同口径）。纯图片的
 *   消息没有可复制内容：复制按钮不画。
 */
import { useLayoutEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { useSignal } from "@preact/signals-react";
import { ChevronsDown, ChevronsUp, WandSparkles } from "lucide-react";
import { appendUserSelectTail, skillCommandText, type UserSelectQuote } from "@steer/pi-contracts";
import { K, t } from "@/ui/i18n";
import { useReactive } from "@/ui/reactive";
import { Markdown } from "@/components/markdown";
import { imageDataUri } from "@/session/attachments";
import type { SubagentEntry, UserEntry } from "@/store/transcript";
import { NumberBadge, annotationVariantOf } from "@/session/selection/number-badge";
import { CopyButton } from "./copy-button";
import { ImageViewer, setViewerIndex, viewerIndexFor } from "./image-viewer";
import "./banner-clamp.css";

/**
 * user 横幅 20 行钳制（1207 issue_4）：默认只显示前 20 渲染视觉行，二次交互
 * 展开（并可收起回钳）；短消息（≤20 行）像素级现状零变化。只有横幅正文走本
 * 组件——图片缩略行、批注引用行由调用方放在钳制区外；复制按钮始终复制全文。
 * 助手回复/思考泳道不钳。
 *
 * 钳制技术（禁止固定 px 高度钳制）：wrapper display:-webkit-box +
 * -webkit-line-clamp:20 + box-orient:vertical + overflow:hidden；钳制态
 * md-root 与 flex 内容根切 display:contents，各块的行盒直接进 box 计数
 * （跨块精确 20 视觉行，含代码块行；布局道见 banner-clamp.css）。20 行 =
 * 当前容器宽度下的渲染视觉行：line-clamp 按行盒计数，宽度重排天然自适应。
 *
 * 溢出判定「先探后决」：首挂载/宽度变化/重新收起时先套钳制 CSS 量
 * scrollHeight>clientHeight，≤20 行即撤钳（盒落回 contents）；ResizeObserver
 * 监听宿主重估——只认宽度变化与「平铺态长高」（图片解码完成）：钳制/平铺
 * 切换本身改宿主高度，不得触发再探（否则死循环）。展开态不钳、全文 DOM
 * 保留（选择/复制/锚点可用），不因 resize 复位；开合位是组件内 local
 * signal：卸载复位，不跨会话持久化。
 *
 * 二次交互（去文本化）：底部 44px 渐隐（明暗随 --muted、pointer-events:none
 * 不挡选择、无过渡）＋居中图标-only pill chip：展开=双 chevron 下、收起=双
 * chevron 上；tooltip/aria-label 保留「展开全文」「收起」，aria-expanded 报开合。
 */
export function BannerClamp(props: {
  /** 横幅正文（Markdown 全文）：DOM 始终完整，钳制只作用于布局 */
  children: ReactNode;
  /** 测试注入：溢出测量结果（happy-dom 没有布局；List viewportHeight 注入同款纪律） */
  testHooks?: { overflow?: boolean };
}) {
  useReactive();
  const expanded = useSignal(false);
  const overflow = useSignal(false);
  const probing = useSignal(true);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);

  // 钳制态 = 未展开且（探测中或已确认溢出）：≤20 行探完即撤钳回到现状布局
  const clamped = () => !expanded.value && (probing.value || overflow.value);
  const label = () => t(expanded.value ? K.session.bannerCollapse : K.session.bannerExpand);
  const toggle = () => {
    expanded.value = !expanded.value;
    // 重新收起要再探：展开期间宽度可能已跨过临界点
    if (!expanded.value) probing.value = true;
  };

  // 溢出测量只在探测相位做（layoutEffect：paint 前量完，短消息不闪钳制帧）。
  // children 进依赖：正文重渲染后若还在探测相位跟着量；稳态早退不重复量
  useLayoutEffect(() => {
    const hook = props.testHooks?.overflow;
    if (hook !== undefined) {
      overflow.value = hook;
      probing.value = false;
      return;
    }
    if (expanded.value || !probing.value) return;
    const box = boxRef.current;
    if (!box) return;
    overflow.value = box.scrollHeight > box.clientHeight;
    probing.value = false;
  }, [probing.value, expanded.value, props.testHooks?.overflow, props.children]);

  // 宽度重估：RO 认宽度变化；平铺态的高度变化也再探（内容长高，如图片解码
  // 完成）——钳制态的高度变化是自家钳制/chip 切换的结果，不得回授（否则死循环）。
  // 测试注入在场时跳过真实测量道（happy-dom 的 RO 是永不回调的桩）
  useLayoutEffect(() => {
    if (props.testHooks?.overflow !== undefined) return;
    const host = hostRef.current;
    if (!host || typeof ResizeObserver === "undefined") return;
    let lastWidth = -1;
    let lastHeight = -1;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      const width = rect?.width ?? 0;
      const height = rect?.height ?? 0;
      const widthChanged = width !== lastWidth;
      const heightChanged = height !== lastHeight;
      lastWidth = width;
      lastHeight = height;
      if (expanded.value) return;
      // rAF 让一帧再进探测相位（照 ui/list 先例）：回调内同步写 signal 触发
      // 重渲染会级联成「ResizeObserver loop completed with undelivered
      // notifications」控制台错误；尺寸比较已在回调内做完，晚一帧无感
      if (widthChanged || (heightChanged && !overflow.value)) requestAnimationFrame(() => (probing.value = true));
    });
    observer.observe(host);
    return () => observer.disconnect();
  }, [props.testHooks?.overflow]);

  return (
    <div ref={hostRef} data-testid="banner-clamp" className="min-w-0">
      {/* 渐隐的定位上下文：只罩钳制盒，chip 行压在它下缘之外 */}
      <div className="relative">
        <div
          ref={boxRef}
          data-testid="banner-clamp-box"
          className={clamped() ? "banner-clamp-box" : "banner-clamp-plain"}
        >
          {props.children}
        </div>
        {!expanded.value && overflow.value ? <div data-testid="banner-clamp-fade" className="banner-clamp-fade" /> : null}
      </div>
      {expanded.value || overflow.value ? (
        <>
          {/* 钳制态 marginTop:-14 压渐隐上缘；展开态无渐隐，4px 正常间距 */}
          <div className="banner-clamp-chiprow" style={{ marginTop: expanded.value ? 4 : -14 }}>
            <button
              type="button"
              data-testid="banner-clamp-chip"
              className="banner-clamp-chip focus-visible:bg-hover focus-visible:outline-none motion-reduce:transition-none"
              title={label()}
              aria-label={label()}
              aria-expanded={expanded.value}
              onClick={toggle}
            >
              {expanded.value ? <ChevronsUp className="size-3" /> : <ChevronsDown className="size-3" />}
            </button>
          </div>
        </>
      ) : null}
    </div>
  );
}

/**
 * 用户的话：整宽横幅 + 色条横幅。文字与助手回复走同一条 Markdown 管线
 * （原始 HTML 落为文本、消毒不绕过），breaks 保留用户自己敲的单换行；复制
 * 按钮复制原始文本。subagent 交付（issue_7）复用同一横幅：能力同款
 * （Markdown/复制/图片），仅左缘竖条改绿区分来源，正文上方带一行来源签。
 * 批注引用是用户发送道的事实，subagent 行没有 quotes。
 */
export function UserBanner(props: { entry: () => (UserEntry | SubagentEntry) }): ReactNode {
  useReactive();
  const entry = () => props.entry();
  const subagent = () => entry().kind === "subagent";
  const images = () => (entry().images ?? []).filter((image) => imageDataUri(image));
  const quotes = (): UserSelectQuote[] => {
    const row = entry();
    return row.kind === "user" ? (row.quotes ?? []) : [];
  };
  const invocation = () => {
    const row = entry();
    return row.kind === "user" ? row.invocation : undefined;
  };
  // 来源签：单运行给运行 id（正文标题里有代理名），批交付给运行数；旧消息无 details 只落来源词
  const sourceLabel = () => {
    const row = entry();
    const runs = row.kind === "subagent" ? (row.runs ?? []) : [];
    if (runs.length === 1) return `${t(K.session.subagentSource)} · ${runs[0]}`;
    if (runs.length > 1) return t(K.session.subagentSourceRuns, { count: runs.length });
    return t(K.session.subagentSource);
  };
  // 复制口径：skill 调用给 `/skill:<name> <args>`（§6；skillCommandText 是契约层的
  // 呈现口径，导航 rail 的预览走同一个函数）；
  // 带批注的复制全文（可见正文＋userselect 尾块，与线上文本同构）；
  // quotes-only 亦有可复制内容，复制钮照画（纯图片才不画）
  const copyText = () => {
    const visible = invocation() ? skillCommandText(invocation()!) : entry().text;
    return quotes().length > 0 ? appendUserSelectTail(visible, quotes()) : visible;
  };
  // 看图面开合位按消息 id 记在 image-viewer 的模块 signal 里（行回收不丢）
  const enlarged = () => viewerIndexFor(entry().id);
  // 缩略图行：看图面收起时按序号在这里找缩略图还焦点
  const thumbsRef = useRef<HTMLDivElement | null>(null);
  return (
    <div
      data-testid={subagent() ? "subagent-message" : "user-message"}
      aria-label={
        entry().text ||
        (images().length > 0 ? t(K.session.imageAttachment) : quotes().length > 0 ? t(K.selections.historyTitle) : "")
      }
      className={
        subagent()
          ? "relative flex flex-col gap-2 rounded-xs border-l-[3px] border-l-success bg-muted px-3 py-2"
          : "relative flex flex-col gap-2 rounded-xs border-l-[3px] border-l-primary bg-muted px-3 py-2"
      }
    >
      {subagent() ? (
        <div data-testid="subagent-source" className="text-2xs leading-4 text-faint">
          {sourceLabel()}
        </div>
      ) : null}
      {invocation() ? <SkillTag invocation={invocation()!} /> : null}
      {images().length > 0 ? (
        <div ref={thumbsRef} data-testid="user-images" className="flex flex-wrap items-start gap-1.5">
          {images().map((image, index) => (
            <ImageThumb
              key={`${image.mimeType}:${index}`}
              testID={`user-image-${index}`}
              src={imageDataUri(image)}
              label={t(K.session.imageAttachment)}
              onOpen={() => setViewerIndex(entry().id, index)}
            />
          ))}
        </div>
      ) : null}
      {/* 看图面就地展开：缩略图行下方，是对话的一部分 */}
      {enlarged() !== null ? (
        <ImageViewer
          entryId={entry().id}
          images={images()}
          index={enlarged() ?? 0}
          onIndexChange={(index) => setViewerIndex(entry().id, index)}
          onClose={() => setViewerIndex(entry().id, null)}
          // 现取：行被回收重挂后，先前打开它的那枚旧缩略图已脱离文档
          restoreTo={(index) => thumbsRef.current?.querySelector<HTMLElement>(`[data-testid="user-image-${index}"]`) ?? undefined}
        />
      ) : null}
      <UserQuotes quotes={quotes} />
      {!!entry().text ? (
        /* 20 行钳制（1207 issue_4）：只钳正文——图片/引用行在钳制区外，复制钮始终全文 */
        <BannerClamp>
          <Markdown
            markdown={entry().text}
            // 用户的话保留自己敲的换行（breaks）：单换行即换行，不做 CommonMark 的软换行折叠
            options={{ breaks: true }}
            selectable
            flush
          />
        </BannerClamp>
      ) : null}
      {/* skill 调用即使裸命令（无参数）也有可复制内容（`/skill:<name>`） */}
      {!!entry().text || quotes().length > 0 || !!invocation() ? (
        <CopyButton
          testID={subagent() ? "subagent-copy" : "user-copy"}
          flashKey={() => `${entry().kind}:${entry().id}`}
          label={t(K.session.copy)}
          text={copyText}
          // 表面照 v1：正文下方一行、靠左（图标墨线与正文左缘对齐）
          className="-ml-0.5 size-5 self-start"
        />
      ) : null}
    </div>
  );
}

/**
 * skill 调用的技能标签（设计规格 §6）：气泡顶部一行（样式同子代理来源签的
 * 分量——accent 小签），正文（参数）在下方由调用方渲染。落盘文本解析出的
 * body（SKILL.md 全文）可临时展开：展开区 select-none——批注的选区门禁、
 * 锚点绘制都只认可选中的文字（anchor.ts 的 lineRectsOf 跳过
 * user-select:none 的面），skill 全文因此不参与选区批注。
 */
function SkillTag(props: { invocation: NonNullable<UserEntry["invocation"]> }): ReactNode {
  useReactive();
  const body = () => props.invocation.body ?? "";
  const expanded = useSignal(false);
  const label = () => t(expanded.value ? K.session.skillCollapse : K.session.skillExpand);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1.5">
        <span
          data-testid="user-skill-tag"
          className="inline-flex h-5 items-center gap-1 rounded-xs bg-accent px-1.5 text-2xs font-medium text-accent-foreground"
          title={props.invocation.location ? `/skill:${props.invocation.name} · ${props.invocation.location}` : undefined}
        >
          <WandSparkles className="size-3" aria-hidden="true" />
          {`/skill:${props.invocation.name}`}
        </span>
        {body() ? (
          <button
            type="button"
            data-testid="user-skill-toggle"
            aria-expanded={expanded.value}
            aria-label={label()}
            title={label()}
            onClick={() => (expanded.value = !expanded.value)}
            className="rounded-xs font-mono text-3xs text-faint hover:text-foreground focus-visible:outline-none focus-visible:text-foreground"
          >
            {label()}
          </button>
        ) : null}
      </div>
      {expanded.value && body() ? (
        /* 展开区不参与选区批注锚定（§6）：select-none 双保险——浏览器选不中、
           锚点矩形绘制跳过。小一档的阅读排版（思考泳道同款换法） */
        <div data-testid="user-skill-body" className="max-h-60 overflow-y-auto rounded-xs bg-background/60 p-2 select-none">
          <div className="[--md-size:13px] [--md-leading:20px] [--md-mono-size:12px]">
            <Markdown markdown={body()} flush />
          </div>
        </div>
      ) : null}
    </div>
  );
}

/**
 * 用户横幅里的批注引用块（历史渲染惯例与图片同款：附着物在正文上方）：
 * 编号（=发送时的作用域位置）+ 引用原文 + 评论（用户自己的话，加重）。
 * 历史只读：编辑只发生在发送前（composer chip 行），历史行不再提供编辑入口。
 */
function UserQuotes(props: { quotes: () => UserSelectQuote[] }): ReactNode {
  useReactive();
  const quotes = props.quotes();
  if (quotes.length === 0) return null;
  return (
    <div data-testid="user-quotes" className="flex flex-col gap-1">
      <div data-testid="user-quotes-title" className="text-2xs leading-4 text-faint">
        {t(K.selections.historyTitle)}
      </div>
      {quotes.map((quote, index) => (
        <div
          key={`${index}:${quote.text.slice(0, 16)}`}
          data-testid={`user-quote-${index + 1}`}
          title={quote.text}
          className="flex items-start gap-1.5 rounded-xs bg-background px-2 py-1.5"
        >
          <NumberBadge value={index + 1} variant={annotationVariantOf(quote.comment)} />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <span
              className="line-clamp-3 text-2xs leading-4 break-words whitespace-pre-wrap"
              style={{ color: quote.comment ? "var(--muted-foreground)" : "var(--foreground)" }}
            >
              {quote.text}
            </span>
            {quote.comment ? (
              <span className="line-clamp-4 text-2xs font-medium leading-4 break-words whitespace-pre-wrap text-foreground">
                {quote.comment}
              </span>
            ) : null}
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * 用户横幅里的一张缩略图。按下先聚焦自己：看图面关闭时焦点还原到打开它的
 * 元素——就是这张缩略图（键盘用户不会掉到文档开头）。
 */
function ImageThumb(props: { testID: string; src: string; label: string; onOpen: () => void }): ReactNode {
  const ref = useRef<HTMLButtonElement | null>(null);
  return (
    <button
      ref={ref}
      type="button"
      data-testid={props.testID}
      aria-label={props.label}
      title={props.label}
      onClick={() => {
        ref.current?.focus();
        props.onOpen();
      }}
      className="overflow-hidden rounded-xs border border-line bg-background hover:opacity-80 active:opacity-70 focus-visible:outline-none"
      style={{ maxWidth: 240, maxHeight: 180 } as CSSProperties}
    >
      <img
        src={props.src}
        alt={props.label}
        style={{ display: "block", maxWidth: 240, maxHeight: 180, objectFit: "contain" } as CSSProperties}
      />
    </button>
  );
}
