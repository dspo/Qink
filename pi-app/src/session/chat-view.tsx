/**
 *  chat-view.tsx 的移植（issue #20）：对话列，转录语言——agent 转录以
 * TUI 密度呈现：会话横幅是列表的 header，用户的话是带 vivid 左竖条的整宽
 * 横幅，工具调用是带底纹的文本块，回复是 Markdown，composer 的页脚是唯一的
 * 边界。空会话就是同一个对话页（Q121），不是单独的起始页。
 *
 * 状态分派照实映射（本线没有  的 startingPhase/startingError：本线的
 * 会话由宿主按需拉起，没有页内启动阶段）——
 * - nsh 的 starting / SessionStarting（issue #56）：这条线上不存在，缝不画；
 * - loading && !loaded：HistoryLoading（replay 飞行中）；
 * - interrupted / error（快照都没拿到的）：加载失败面 + retrySession；
 * - loaded 之后的 interrupted / error：转录的页脚 QuietLine（转录活得比它久）。
 *
 * 停靠区：nsh 是 PlanBanner + AskCard + ChatComposer 的固定顺序（计划是
 * 上下文、ask 阻塞模型；工具审批卡一条已随审批门整体移除）。PlanBanner
 * （plan-banner.tsx）读会话的计划投影（`_zu/todos/*` 通道），点击开计划
 * 面板——面板本体（plan-panel.tsx）是非模态覆盖层，挂在转录容器里
 * （inspector 形态，不占停靠缝也不盖停靠栈）；AskCard（ask-card.tsx）读
 * 待答的结构化提问，ElicitationDialog（elicitation.tsx）与 ChatComposer
 * （composer.tsx）都是完整实现。
 *
 * 只读形态（子代理转录页签，判据是 store 的 sessionReadOnly，即桥的 readOnly）：
 * composer 那一整块**不渲染**——不是 disabled、不留假输入框、不画「只读」横幅，
 * 只读性由无法输入本身表达。一并退场的是 elicitation 弹层与 pane 级图片 drop
 * （两者都汇入 composer 的附件管线）。转录侧全留：富投影、会话横幅、导航 rail、
 * 回底浮标、QuietLine、跟随滚动、文本选择与复制；加载失败面与重试语义不改。
 */
import { useSignal, useSignalEffect } from "@preact/signals-react";
import { useEffect, useRef } from "react";
import { If, Text, View } from "../ui/nsh";
import { Glyph, shadowRaised } from "../ui/glyphs";
import { SHEET_FONT } from "../ui/fonts";
import { K, t } from "../ui/i18n";
import { token } from "../ui/tokens";
import { List, type ListRef, type ListScrollEvent, isFollowingBottom } from "../ui/list";
import { retrySession, sessionReadOnly, viewFor } from "../store/sessions";
import { transcriptRows, type Entry } from "../store/transcript";
import { EntryRow, Caret } from "./entry-row";
import { ChatComposer, type ChatComposerHandle } from "./composer";
import { ElicitationDialog } from "./elicitation";
import { AskCard } from "./ask-card";
import { QueueDock } from "./queue-dock";
import { PlanBanner } from "./plan-banner";
import { PlanPanel } from "./plan-panel";
import { SubagentBanner, SubagentRoster } from "./subagent-roster";
import { MessageRail } from "./message-rail";
import { SessionBanner } from "./session-banner";
import { HistoryLoading } from "./history-loading";
import { imageFilesFromDrop } from "./attachments";
import { useReactive } from "../ui/reactive";

/** 回底滚动意图的寿命上限（ms）：正常由落底那一帧的 onScroll 提前清掉；
 * 只是兜底，不能让意图粘住、吞掉用户真实的上滚 */
const BOTTOM_SCROLL_INTENT_MS = 600;

/**
 * 转录活得比它久的状态的一行安静话：中断的一轮或失败的请求。没有横幅、没有
 * 表面——一个 glyph 和 faint 文案。`onRetry` 是本线的增补（nsh 的 QuietLine
 * 没有）：快照失败面与页脚错误行都要有回去的路，重试走 retrySession。
 */
function QuietLine(props: { testID: string; glyph: "stop" | "alert"; text: string; onRetry?: () => void }) {
  return (
    <View testID={props.testID} class="flex-row items-start gap-1.5 self-start px-0.5">
      <View style={{ paddingTop: 2 }}>
        <Glyph name={props.glyph} size={10} tint={token("faint")} />
      </View>
      <Text class="text-[11px] leading-[16px] text-faint" style={{ flex: 1, fontFamily: SHEET_FONT }}>
        {props.text}
      </Text>
      {props.onRetry ? (
        <View
          role="button"
          testID="session-retry"
          accessibilityLabel={t(K.session.startRetry)}
          class="h-5 items-center justify-center rounded-md border border-line px-2 hover:bg-hover active:opacity-70"
          onPress={props.onRetry}
        >
          <Text class="text-[11px] text-foreground">{t(K.session.startRetry)}</Text>
        </View>
      ) : null}
    </View>
  );
}

/** 加载失败面：快照从没投影出来，原因 + 重试（重发 get_state/get_entries） */
function SessionErrorFace(props: { error: string; id: string }) {
  return (
    <View testID="session-error" class="flex-1 items-center justify-center" style={{ gap: 8 }}>
      <View class="flex-row items-start gap-1.5">
        <Glyph name="alert" size={10} tint={token("faint")} />
        <Text class="text-[11px] text-faint">{t(K.session.error, { error: props.error })}</Text>
      </View>
      <View
        role="button"
        testID="session-retry"
        accessibilityLabel={t(K.session.startRetry)}
        class="h-7 items-center justify-center rounded-lg border border-line px-3 hover:bg-hover active:opacity-70"
        onPress={() => void retrySession(props.id)}
      >
        <Text class="text-[11.5px] text-foreground">{t(K.session.startRetry)}</Text>
      </View>
    </View>
  );
}

/** 对话列，composer 是它的页脚 */
export function Conversation(props: { id: string }) {
  useReactive();
  const view = () => viewFor(props.id);
  const entries = () => transcriptRows(view()?.transcript);
  const streaming = () => view()?.streaming ?? false;
  const last = () => entries()[entries().length - 1];
  const waitingForWords = () => {
    const tail = last();
    // settle 过的转录什么都不写：一轮结束了就没有光标
    if (!streaming()) return false;
    if (!tail) return true;
    // 工具卡还不是回复：下一句话仍在等待
    if (tail.kind !== "assistant") return true;
    return !tail.text && !tail.thoughts;
  };
  let list: ListRef | null = null;
  // 视口是否贴底：贴着，新内容就跟着走。上滑——滚轮或拖拽——立即解除；回到底部恢复跟随
  const following = useSignal(true);
  // 程序化回底的滚动意图：smooth 滚动途中会连发几帧「还没到底」的 onScroll，
  // 不能把它们当成用户上滚（否则跟随刚置位又被自己打回 false）。落底事件
  // 或短寿命兜底清掉意图，用户真实的上滚仍照常解除跟随。
  const scrollIntent = useRef(false);
  const intentTimer = useRef<number | null>(null);
  const clearScrollIntent = () => {
    scrollIntent.current = false;
    if (intentTimer.current !== null) {
      window.clearTimeout(intentTimer.current);
      intentTimer.current = null;
    }
  };
  /** 发起一次回底滚动（follow 时空闲发送/点浮标都走这里） */
  const backToBottom = (follow: boolean) => {
    if (follow) following.value = true;
    scrollIntent.current = true;
    if (intentTimer.current !== null) window.clearTimeout(intentTimer.current);
    intentTimer.current = window.setTimeout(() => {
      intentTimer.current = null;
      scrollIntent.current = false;
    }, BOTTOM_SCROLL_INTENT_MS);
    queueMicrotask(() => list?.scrollToEnd({ animated: true }));
  };
  useEffect(() => clearScrollIntent, []);
  // 导航 rail：滚动事件喂它的 scroll-spy；启用位回来时内容左内边距让出 12px
  const railScroll = useSignal<ListScrollEvent | null>(null);
  const railOn = useSignal(false);
  // 文件 drop 的唯一入口是对话 pane 的根：转录区、空态、composer 同一 drop
  // surface。附件状态仍住 composer，经它的命令式入口交进去
  const paneRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<ChatComposerHandle | null>(null);
  const dropActive = useSignal(false);
  // 只读形态（桥的 readOnly）：composer 那一整块不渲染，pane 级 drop 也一并让位
  // ——它的唯一出口是 composer 的附件入口，挂着监听只会给用户一个按下去什
  // 么都不发生的投放面
  const readOnly = () => sessionReadOnly.value;
  useEffect(() => {
    const node = paneRef.current;
    if (!node) return;
    // 拖文件进只读页：不留监听、也不亮悬停提示（dropActive 恒 false）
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
      if (files.length > 0) composerRef.current?.addFiles(files);
    };
    // 拖出窗口的三路兜底，杜绝悬停提示残留：离开文档（relatedTarget 为空）、
    // 窗口失焦、拖拽本身结束（源节点被移除时不会补 dragleave）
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

  // 虚拟化列表：只有视口附近的行存在，长转录的成本是可见高度而不是全部历史。
  // 用户停在底部时列表跟着流式走。
  useSignalEffect(() => {
    const count = entries().length;
    const tail = (() => {
      const entry = last();
      return entry?.kind === "assistant" ? entry.text.length : 0;
    })();
    if (following.value && (count > 0 || tail > 0)) {
      queueMicrotask(() => list?.scrollToEnd({ animated: true }));
    }
  });

  const footer = (
    <View style={{ gap: 10 }}>
      <If when={waitingForWords()}>
        <View class="flex-row items-center" style={{ height: 22 }}>
          <Caret />
        </View>
      </If>
      <If when={view()?.interrupted ?? false}>
        <QuietLine testID="session-interrupted" glyph="stop" text={t(K.session.interrupted)} />
      </If>
      <If when={!!view()?.error}>
        <QuietLine
          testID="session-error"
          glyph="alert"
          text={t(K.session.error, { error: view()?.error ?? "" })}
          onRetry={() => void retrySession(props.id)}
        />
      </If>
    </View>
  );

  return (
    <View
      ref={paneRef}
      testID="session-pane"
      class="flex-1 bg-background"
      style={{ minHeight: 0, position: "relative" }}
    >
      <View testID="transcript" class="flex-1 bg-background" style={{ minHeight: 0, position: "relative" }}>
        {/* 计划面板与非模态的子代理名册（inspector 形态）：挂在转录容器里，纵向
            被它约束——底部不压 composer 上方的停靠栈；开着不影响对话交互 */}
        <PlanPanel sessionId={props.id} />
        <SubagentRoster sessionId={props.id} />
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
          testID="session-transcript"
          ref={(node) => {
            list = node;
          }}
          each={entries()}
          keyExtractor={(entry: Entry) => entry.id}
          estimatedItemSize={72}
          style={{ flex: 1 }}
          contentStyle={{ paddingHorizontal: 24, paddingLeft: railOn.value ? 36 : 24, paddingVertical: 20, gap: 10 }}
          header={<SessionBanner sessionId={props.id} />}
          footer={footer}
          onScroll={(event) => {
            // 任何滚动——滚轮、触控板或拖拽——都更新跟随位。旧的 dragging 门
            // 无视滚轮，流式一轮会把视图硬拉到底，用户想往上看都看不成了。
            if (isFollowingBottom(event.offset.y, event.size.height, event.contentSize.height)) {
              following.value = true;
              // 程序化回底走完：意图到此结束（跟随位由这一帧的真实落底恢复）
              clearScrollIntent();
            } else if (!scrollIntent.current) {
              following.value = false;
            }
            railScroll.value = event;
          }}
        >
          {(entry, index) => (
            <EntryRow
              entry={entry}
              streaming={() => streaming() && index() === entries().length - 1 && entry().kind === "assistant"}
              isLast={() => index() === entries().length - 1}
            />
          )}
        </List>
        {/* 回到底部浮标（issue #7）：只在有内容且脱离贴底时出现。点它只发起
            滚底，跟随位由落底那一帧的 onScroll 自然恢复；浮在转录容器内，
            不压 composer（composer 是转录容器的兄弟，不在覆盖范围内） */}
        <If when={!following.value && entries().length > 0}>
          <View
            role="button"
            testID="session-back-to-bottom"
            accessibilityLabel={t(K.session.backToBottom)}
            tooltip={t(K.session.backToBottom)}
            class="absolute items-center justify-center rounded-full border border-line bg-popover hover:bg-hover active:opacity-70"
            style={{ bottom: 14, left: "50%", marginLeft: -14, width: 28, height: 28, zIndex: 20, boxShadow: shadowRaised() }}
            onPress={() => backToBottom(false)}
          >
            <Glyph name="caret-down" size={11} tint={token("faint")} />
          </View>
        </If>
      </View>
      {/* composer 自己画发丝线，正好是它自己的宽度。只读形态整块不渲染（
          定案）：不是 disabled、不留假输入框、不画「只读」横幅——无法输入本身就是
          结论，多一句横幅只是把一个坏掉的输入框摆在用户面前 */}
      {readOnly() ? null : (
        <View testID="composer" class="bg-background" style={{ paddingHorizontal: 24, paddingTop: 8, paddingBottom: 10, gap: 8 }}>
          {/* nsh 的固定停靠顺序是 PlanBanner → AskCard → ChatComposer（计划
              是上下文、ask 阻塞模型；审批卡一条已随审批门移除）；横幅无计划
              不画，面板本体在 ChatView 的抽屉里。子代理名册的入口加了同一
              条件——有运行才画（上下文的上下文，排在计划之后）。只读形态下
              整块已在上面让位，名册入口自然也不在 */}
          <PlanBanner sessionId={props.id} />
          <SubagentBanner sessionId={props.id} />
          <AskCard sessionId={props.id} />
          <QueueDock sessionId={props.id} onEdit={(text, images) => composerRef.current?.appendDraft(text, images)} />
          <ChatComposer ref={composerRef} sessionId={props.id} autofocus onSubmitted={() => backToBottom(true)} />
        </View>
      )}
      {/* pane 级 drop 反馈：整个对话面都是投放目标，悬停时一条安静的虚线提示 */}
      <If when={dropActive.value && !readOnly()}>
        <View
          testID="session-image-drop"
          class="absolute items-center justify-center rounded-lg border border-dashed border-line"
          style={{ inset: 0, pointerEvents: "none", zIndex: 20 }}
        >
          <View class="rounded-md border border-line bg-background px-2.5 py-1">
            <Text class="text-[11px] leading-[16px] text-faint">{t(K.session.imageDrop)}</Text>
          </View>
        </View>
      </If>
    </View>
  );
}

/** 一个会话的表面：replay 飞行中画加载页，之后是对话——空或不空，都是同一页 */
export function ChatView(props: { id: string }) {
  useReactive();
  const view = () => viewFor(props.id);
  // 视图还不存在是恢复中的会话正在 hydration 途中（本线没有 nsh 的
  // "pending" sheet——桥就是地址），画加载页。
  const loadFailed = () => {
    const current = view();
    return !!current && current.sessionState === "interrupted" && !current.loaded;
  };
  const loading = () => {
    const current = view();
    return current ? !current.loaded && !loadFailed() : true;
  };
  return (
    <View class="flex-1 bg-background" style={{ minHeight: 0 }}>
      <If when={loadFailed()}>
        <SessionErrorFace id={props.id} error={view()?.error ?? ""} />
      </If>
      <If when={!loadFailed() && loading()}>
        <HistoryLoading id={props.id} />
      </If>
      <If when={!loadFailed() && !loading()}>
        <Conversation id={props.id} />
      </If>
      {/* 扩展的 elicitation 表单是输入面：只读形态不挂（镜像侧的界面请求本来
          也不会来——写面逐条拒，这里只是不让一个填不进去的表单浮在转录上） */}
      <If when={!sessionReadOnly.value}>
        <ElicitationDialog sessionId={props.id} />
      </If>
    </View>
  );
}
