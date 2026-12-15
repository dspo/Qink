/**
 * 会话页的骨架（v2）：转录在上、composer 在下，**没有会话头**（设计规格 §9）。
 *
 * 三层导出：
 * - `Conversation`：一个会话的对话面——转录（虚拟化列表、开头那块装载清单、
 *   导航 rail、批注编排层、回底浮标、页脚的安静话）加停靠区（composer-dock）。
 * - `SessionSurface`：按加载状态分派——replay 飞行中画加载页，快照都没拿到画失败
 *   面，之后是对话；外加扩展请求的对话框。样板页（dev/live.html）直接挂它。
 * - `PiSessionPage`：生产入口——绑定桥、主题绑定、跨 sheet 注意力、桥失败面。
 *
 * 状态分派照实映射：loading && !loaded 是加载页；interrupted 且没 loaded 是加载
 * 失败面（retrySession 重发 get_state / get_entries）；loaded 之后的 interrupted /
 * error 是转录页脚的安静话（转录活得比它久）。
 *
 * 只读形态（子代理转录页签，判据是 store 的 sessionReadOnly，即快照 get_state 的
 * readOnly 落在视图上的事实）：
 * composer 那一整块不渲染——不是 disabled、不留假输入框，只读性由无法输入本身
 * 表达；一并退场的是批注编排层、待答的卡（提问卡与扩展请求卡）与 pane 级
 * 图片 drop。转录侧全留。
 * 模型与档位在只读页没有 composer 可放，转录下方给一行安静的页脚。
 */
import { untracked, useSignal, useSignalEffect } from "@preact/signals-react";
import { useEffect, useRef, type ReactNode } from "react";
import { AlertCircle, ChevronDown } from "lucide-react";
import { effect } from "@preact/signals-core";
import { K, t } from "@/ui/i18n";
import { List, isFollowingBottom, type ListRef, type ListScrollEvent } from "@/ui/list";
import { useReactive } from "@/ui/reactive";
import { addComposerFiles } from "@/store/composer";
import { attentionRequest, bindBridgeFromHost, boundId, bridgeError, dark, pendingAnswerCount, retrySession, sessionReadOnly, viewFor } from "@/store/sessions";
import { transcriptRows, type Entry } from "@/store/transcript";
import { focusSession } from "@/bridge/shell";
import { Button } from "@/components/ui/button";
import { showToast, ToastHost } from "@/components/ui/toast";
import { cn } from "cn";
import { EntryRow, Caret, turnFinalReplyIds } from "@/session/transcript/entry-row";
import { MessageRail } from "@/session/rail/message-rail";
import { SelectionCommentLayer } from "@/session/selection/layer";
import { AskCard } from "@/session/elicitation/ask-card";
import { ElicitationCard } from "@/session/elicitation/elicitation-card";
import { imageFilesFromDrop } from "@/session/attachments";
import { LoadoutBlock } from "@/session/loadout/loadout-block";
import { ComposerDock } from "./composer-dock";
import { HistoryLoading } from "./loading";
import { CompactingLine, QuietLine } from "./status-lines";

const TRANSCRIPT_ID = "session-transcript";

/** 只读页的页脚：没有 composer，模型与档位放这里（一行安静话） */
function ReadOnlyFooter(props: { id: string }) {
  const view = viewFor(props.id);
  const parts = [view?.model?.id, view?.thinkingLevel && view.thinkingLevel !== "off" ? `${t(K.session.thinking)} ${view.thinkingLevel}` : ""].filter(Boolean);
  if (parts.length === 0) return null;
  return (
    <div data-testid="session-readonly-footer" className="mx-auto flex w-full max-w-[820px] flex-wrap gap-x-1.5 px-4 pb-3 text-xs leading-4 text-faint @lg:px-6 @2xl:px-8">
      {parts.map((part) => (
        <span key={part} className="font-mono">
          {part}
        </span>
      ))}
    </div>
  );
}

/** 对话列，composer 是它的页脚 */
export function Conversation(props: { id: string }) {
  useReactive();
  const view = () => viewFor(props.id);
  const entries = () => transcriptRows(view()?.transcript);
  const streaming = () => view()?.streaming ?? false;
  const last = () => entries()[entries().length - 1];
  // 待答的卡（ask_user_question 的提问卡、扩展的界面请求卡）是对话的最后
  // 一句：挂在转录末尾、状态行之前，排在计划面板与输入区之上
  const prompts = () => pendingAnswerCount(props.id) > 0;
  const waitingForWords = () => {
    const tail = last();
    // settle 过的转录什么都不写：一轮结束了就没有光标
    if (!streaming()) return false;
    // 等的是用户不是出词：待答期间不画「等待出词」的光标
    if (prompts()) return false;
    if (!tail) return true;
    // 工具卡还不是回复：下一句话仍在等待
    if (tail.kind !== "assistant") return true;
    return !tail.text && !tail.thoughts;
  };
  let list: ListRef | null = null;
  // 跟随位：贴着底部时，新内容跟着走（钉底在 List 里）；离开底部即解除，
  // 回到底部恢复。滚动事件按落点重判——滚轮、触控板、拖拽、程序化的滚动
  // 一视同仁
  const following = useSignal(true);
  // 新的待答卡出现时回到对话末尾：提问与扩展的界面请求是阻塞式的，此刻最要紧
  // 的就是这一句。流式内容不强行跳底（见 onWheel 的注释——那是不打断阅读）；
  // 待答的卡相反：不带到眼前，用户只能去 composer 的等待行里找「去回答」
  const pendingSeen = useRef(0);
  useSignalEffect(() => {
    const pending = pendingAnswerCount(props.id);
    const previous = untracked(() => pendingSeen.current);
    pendingSeen.current = pending;
    if (pending > previous) following.value = true;
  });
  // 导航 rail：滚动事件喂它的 scroll-spy；启用位回来时内容左内边距让出 12px
  const railScroll = useSignal<ListScrollEvent | null>(null);
  const railOn = useSignal(false);
  // 批注编排层的转录根（选区门禁与正文标记都锚在它身上）
  const transcriptRef = useRef<HTMLDivElement | null>(null);
  // 跟着流时的手指起点：下移（内容上翻）即解除跟随
  const touchY = useRef<number | null>(null);
  /** 转录视口此刻能不能往上滚：内容没溢出时滚轮、手指都不产生滚动，也就
   * 不该解除跟随（否则回底浮标凭空出现，之后也没有滚动事件来收它） */
  const canScrollUp = () => {
    const scroller = transcriptRef.current?.querySelector<HTMLElement>(`[data-testid="${TRANSCRIPT_ID}"]`);
    return !!scroller && scroller.scrollTop > 0;
  };
  // 文件 drop 的唯一入口是对话 pane 的根：转录区、composer 同一 drop surface
  const paneRef = useRef<HTMLDivElement | null>(null);
  // drop 监听只装一次：会话 id 现取（同实例可能换 id，bind 过渡）
  const dropIdRef = useRef(props.id);
  dropIdRef.current = props.id;
  const dropActive = useSignal(false);
  const readOnly = () => sessionReadOnly.value;
  useEffect(() => {
    const node = paneRef.current;
    if (!node) return;
    // 拖文件进只读页：不留监听、也不亮悬停提示
    if (sessionReadOnly.value) return;
    const hasFiles = (data: DataTransfer | null) => !!data && Array.from(data.types).includes("Files");
    const onDragOver = (event: DragEvent) => {
      if (!hasFiles(event.dataTransfer)) return;
      event.preventDefault();
      // 复制而非移动：拖进来的文件不从来源处消失
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      dropActive.value = true;
    };
    const onDragLeave = (event: DragEvent) => {
      const next = event.relatedTarget;
      if (next instanceof Node && node.contains(next)) return;
      dropActive.value = false;
    };
    const onDrop = (event: DragEvent) => {
      dropActive.value = false;
      // 任何文件都不让浏览器接管（否则它会把文件当导航打开）；只有图片进管线
      if ((event.dataTransfer?.files.length ?? 0) > 0) event.preventDefault();
      const files = imageFilesFromDrop(event.dataTransfer);
      if (files.length > 0) {
        const id = dropIdRef.current;
        const input = viewFor(id)?.model?.input;
        void addComposerFiles(id, files, { acceptsImages: !input || input.includes("image") });
      }
    };
    // 拖出窗口的三路兜底，杜绝悬停提示残留
    const onDocumentDragLeave = (event: DragEvent) => {
      if (!event.relatedTarget) dropActive.value = false;
    };
    const onBlur = () => (dropActive.value = false);
    const onDragEnd = () => (dropActive.value = false);
    node.addEventListener("dragover", onDragOver);
    node.addEventListener("dragleave", onDragLeave);
    node.addEventListener("drop", onDrop);
    document.addEventListener("dragleave", onDocumentDragLeave);
    window.addEventListener("blur", onBlur);
    window.addEventListener("dragend", onDragEnd);
    return () => {
      node.removeEventListener("dragover", onDragOver);
      node.removeEventListener("dragleave", onDragLeave);
      node.removeEventListener("drop", onDrop);
      document.removeEventListener("dragleave", onDocumentDragLeave);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("dragend", onDragEnd);
    };
  }, []);

  const footer: ReactNode = (
    <div className="flex flex-col gap-2.5">
      {/* 只读形态没有应答出口，待答的卡不挂 */}
      {readOnly() ? null : (
        <>
          <AskCard sessionId={props.id} />
          <ElicitationCard sessionId={props.id} />
        </>
      )}
      {view()?.compacting ? <CompactingLine /> : null}
      {waitingForWords() ? (
        <div className="flex h-[22px] items-center">
          <Caret />
        </div>
      ) : null}
      {view()?.interrupted ? <QuietLine testID="session-interrupted" glyph="stop" text={t(K.session.interrupted)} /> : null}
      {view()?.error ? (
        <QuietLine testID="session-error" glyph="alert" text={t(K.session.error, { error: view()?.error ?? "" })} onRetry={() => void retrySession(props.id)} />
      ) : null}
    </div>
  );

  return (
    <div ref={paneRef} data-testid="session-pane" className="@container relative flex min-h-0 flex-1 flex-col bg-background">
      <div
        ref={transcriptRef}
        data-testid="transcript"
        className="relative min-h-0 flex-1"
        // 滚轮上滚、手指下翻 = 往历史走：在滚动发生的那一刻先解除跟随。滚动
        // 事件要到下一帧的渲染步骤才派发，中间若赶上一次钉底，用户这一下就
        // 被按回底部。被别的部件消费掉的滚轮（看图面的缩放）不算；ctrl+滚轮
        // 是缩放手势，不滚动列表
        onWheel={(event) => {
          if (event.deltaY < 0 && !event.defaultPrevented && !event.ctrlKey && canScrollUp()) following.value = false;
        }}
        onTouchStart={(event) => {
          touchY.current = following.value ? (event.touches?.[0]?.clientY ?? null) : null;
        }}
        onTouchMove={(event) => {
          const y = event.touches?.[0]?.clientY;
          if (touchY.current !== null && y !== undefined && y > touchY.current && canScrollUp()) following.value = false;
        }}
      >
        {/* 批注编排层：选区工具条 / 编辑卡 / 正文标记。只读页没有 composer，批注没有发送出口 */}
        {!readOnly() ? <SelectionCommentLayer sessionId={props.id} rootRef={transcriptRef} entries={entries} /> : null}
        <MessageRail
          entries={entries}
          streaming={streaming}
          list={() => list}
          scroll={() => railScroll.value}
          onEnabled={(on) => {
            railOn.value = on;
          }}
        />
        <List
          testID={TRANSCRIPT_ID}
          ref={(node) => {
            list = node;
          }}
          each={entries()}
          keyExtractor={(entry: Entry) => entry.id}
          estimatedItemSize={72}
          class="h-full"
          fadeSurface="var(--background)"
          // 会话开头的一块内容：装载清单（有事实才画）
          header={<LoadoutBlock sessionId={props.id} />}
          // 转录区的列最宽 880px 居中（944 = 880 + 两侧 32px 内边距：宽屏下长行不难读，
          // 窄 sheet 下随容器收）。停靠区与只读页脚的列是 820px，比这里窄——两者
          // 不等是有意设计，不要统一。gap 必须是数字字面量（List.rowOffsets 把它加进行距）。
          // 轮内（同一条用户消息之后的文字、工具调用之间）8px；一轮从用户消息或
          // 子代理交付开始，那一行自带 8px 上内边距，轮间合计 16px
          contentStyle={{ gap: 8 }}
          contentClass={cn("mx-auto flex w-full max-w-[944px] flex-col px-4 py-4 @lg:px-6 @2xl:px-8", railOn.value && "pl-7 @lg:pl-9 @2xl:pl-11")}
          footer={footer}
          // 虚拟化列表：只有视口附近的行存在。跟着流时由列表钉在底部；空转录
          // 不钉（新会话从头看装载块，不从它的尾巴看起）
          stickToBottom={following.value && entries().length > 0}
          onScroll={(event) => {
            following.value = isFollowingBottom(event.offset.y, event.size.height, event.contentSize.height);
            railScroll.value = event;
          }}
        >
          {(entry, index) => (
            <EntryRow
              sessionId={props.id}
              entry={entry}
              streaming={() => streaming() && index() === entries().length - 1 && entry().kind === "assistant"}
              isLast={() => index() === entries().length - 1}
              // 复制钮只给每一轮的轮末回复：中间文字要拷贝就直接选中，进行中的
              // 一轮等结束才给
              copyable={() => turnFinalReplyIds(entries(), streaming()).has(entry().id)}
            />
          )}
        </List>
        {/* 回底浮标：只在有内容且脱离贴底时出现。翻开跟随位，列表自己钉回底部 */}
        {!following.value && entries().length > 0 ? (
          <Button
            variant="outline"
            size="icon-sm"
            data-testid="session-back-to-bottom"
            aria-label={t(K.session.backToBottom)}
            title={t(K.session.backToBottom)}
            className="absolute bottom-3.5 left-1/2 z-20 -translate-x-1/2 rounded-full shadow-md"
            onClick={() => (following.value = true)}
          >
            <ChevronDown className="text-faint" />
          </Button>
        ) : null}
      </div>
      {/* 停靠区：只读形态整块不渲染。发送即回底：新消息与回复要出现在眼前 */}
      {readOnly() ? (
        <ReadOnlyFooter id={props.id} />
      ) : (
        <ComposerDock sessionId={props.id} onSubmitted={() => (following.value = true)} />
      )}
      {/* pane 级 drop 反馈：悬停时一条安静的虚线提示 */}
      {dropActive.value && !readOnly() ? (
        <div
          data-testid="session-image-drop"
          className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-lg border border-dashed border-line"
        >
          <div className="rounded-sm border border-line bg-background px-2.5 py-1 text-xs leading-4 text-faint">{t(K.session.imageDrop)}</div>
        </div>
      ) : null}
    </div>
  );
}

/** 加载失败面：快照从没投影出来，原因 + 重试 */
function SessionErrorFace(props: { error: string; id: string }) {
  return (
    <div data-testid="session-error" className="flex flex-1 flex-col items-center justify-center gap-2">
      <div className="flex items-start gap-1.5">
        <AlertCircle className="mt-0.5 size-3.5 shrink-0 text-faint" />
        <span className="text-xs leading-4 text-faint">{t(K.session.error, { error: props.error })}</span>
      </div>
      <Button variant="outline" size="sm" data-testid="session-retry" onClick={() => void retrySession(props.id)}>
        {t(K.session.startRetry)}
      </Button>
    </div>
  );
}

/** 一个会话的表面：replay 飞行中画加载页，之后是对话——空或不空，都是同一页 */
export function SessionSurface(props: { id: string }) {
  useReactive();
  const view = () => viewFor(props.id);
  const loadFailed = () => {
    const current = view();
    return !!current && current.sessionState === "interrupted" && !current.loaded;
  };
  const loading = () => {
    const current = view();
    return current ? !current.loaded && !loadFailed() : true;
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      {loadFailed() ? <SessionErrorFace id={props.id} error={view()?.error ?? ""} /> : null}
      {!loadFailed() && loading() ? <HistoryLoading id={props.id} /> : null}
      {!loadFailed() && !loading() ? <Conversation id={props.id} /> : null}
      <ToastHost />
    </div>
  );
}

/** 主题绑定：<html data-theme> 由桥的 dark 决定，页面不读 prefers-color-scheme */
function useThemeBinding(): void {
  useEffect(() => {
    const html = document.documentElement;
    const dispose = effect(() => {
      html.dataset.theme = dark.value ? "dark" : "light";
    });
    return dispose;
  }, []);
}

/** 绑定一次：页面在功能上不依赖路由参数——桥才是地址 */
function useBindOnce(): void {
  useEffect(() => {
    void bindBridgeFromHost();
  }, []);
}

/**
 * 跨 sheet 注意力 toast（issue_14）：另一会话进入阻塞待答且其页签非聚焦时，
 * 宿主挑本页递来 attentionRequest。点击经 shell.focusSession 回去。同会话连续
 * 提醒只是换文案并从头重置计时——单横幅顶替，横幅节点复用，不连闪两遍。
 */
function useAttentionToast(): void {
  useEffect(() => {
    let lastSeq = 0;
    return effect(() => {
      const request = attentionRequest.value;
      if (!request || request.seq === lastSeq) return;
      lastSeq = request.seq;
      showToast({
        message: t(K.session.attentionWaiting, { name: request.title || request.sessionId }),
        actionLabel: t(K.session.attentionAction),
        onAction: () => void focusSession(request.sessionId),
        durationMs: 8000,
      });
    });
  }, []);
}

/** 桥连不上（不在 Qt 宿主里等）：页面只给原因与重试 */
function BridgeErrorFace(props: { reason: string; onRetry: () => void }) {
  return (
    <div data-testid="bridge-error" className="flex flex-1 flex-col items-center justify-center gap-4">
      <AlertCircle className="size-5 text-faint" />
      <span className="text-sm font-semibold text-foreground">桥未连接</span>
      <span className="px-6 text-center text-xs leading-4 text-faint">{props.reason}</span>
      <Button variant="outline" size="sm" data-testid="bridge-retry" onClick={props.onRetry}>
        {t(K.session.startRetry)}
      </Button>
    </div>
  );
}

/** 会话页：桥在就进对话（加载页 / 错误面 / 对话页由 SessionSurface 分派） */
export function PiSessionPage() {
  useReactive();
  useThemeBinding();
  useBindOnce();
  useAttentionToast();
  const bridgeFailure = bridgeError.value;
  const id = boundId.value;
  const retry = () => void bindBridgeFromHost();
  return (
    <div data-testid="session-page" className="flex min-h-0 flex-1 flex-col bg-background">
      {!id && bridgeFailure ? <BridgeErrorFace reason={bridgeFailure} onRetry={retry} /> : <SessionSurface id={id ?? ""} />}
    </div>
  );
}
