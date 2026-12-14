/**
 * 输入道（会话 composer）：无边框、只有上方一条发丝线的输入列（设计规格
 * §9.4，W5 定稿）。自上而下：提问卡、无模型行、等待行、图片提示、扩展状态
 * 行、扩展 widget、批注 chip 行、附件条、CM6 编辑器（无框）、widget、页脚。
 * 页脚一行：右侧依次上下文环、档位、模型、发送/停止（左侧不设钮）。
 *
 * v1 的 session/composer/input.tsx 是行为规格：canSubmit 与三发送道（排队/
 * 引导/打断）、submitRef 每渲染现写、图片在途的 pendingSubmit、fast-track
 * （流式中空草稿 Enter 发队首）、发送清框同步、takeEditorText 一次性信箱、
 * 占位随 streaming 切换、草稿同步的 IME 门（store→doc 组合期延后）——逐条
 * 照旧。页脚的三个选择器（模型/档位/上下文环）是独立组件，内部不归本文件。
 *
 * 数据层：草稿/附件/提示/在途/排队发送住 store/composer（per-session，独立
 * 信号根——绝不落 views）；CM6 是草稿的 view（doc→store 经 onDraftChange，
 * store→doc 经同步 effect，setText 写前比对防回环）。图片粘贴在编辑器捕获
 * （arbitratePaste 仲裁），文件拖拽由对话 pane 的根统一接管后写
 * addComposerFiles；模型能力门控（input 不含 image 只留提示）照旧。
 */
import { useSignal, useSignalEffect } from "@preact/signals-react";
import { useEffect, useRef } from "react";
import { ArrowUp, ChevronDown, Square } from "lucide-react";
import { K, t } from "@/ui/i18n";
import { isMacPlatform } from "@/ui/platform";
import { useReactive } from "@/ui/reactive";
import { cn } from "cn";
import { Button, buttonVariants } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuShortcut, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import {
  chooseSessionModel,
  fastTrackFirst,
  interruptMessage,
  loadSessionModels,
  queueMessage,
  sessionModels,
  stagingFor,
  steerMessage,
  stop,
  suggestSessionFiles,
  takeEditorText,
  viewFor,
} from "@/store/sessions";
import {
  addComposerFiles,
  clearComposerPendingSubmit,
  composerFor,
  removeComposerAttachment,
  retryComposerAttachment,
  setComposerDraft,
  setComposerPendingSubmit,
  takeComposerPayload,
  type SubmitModifiers,
} from "@/store/composer";
import { selectionCommentsFor, takeSelectionComments } from "@/store/selection-comments";
import { formatTokens } from "@/session/token-format";
import { arbitratePaste, prepareImageAttachment, readyAttachments, type PreparedResult } from "@/session/attachments";
import { openModelMenuRequest, runSlash, slashCommands, thinkingLevels } from "@/session/slash";
import { candidateInfoNode, createComposerView, type ComposerEditor } from "@/session/composer-editor";
import type { Completion } from "@steer/editor/autocomplete";
import { ModelPicker } from "@/session/composer/model-picker";
import { EffortControl } from "@/session/composer/thinking-picker";
import { ContextUsageTrigger } from "@/session/composer/context-usage";
import { SelectionCommentChipRow } from "@/session/selection/chips";
import { AttachmentStrip } from "./attachments";
import { lastInteractionWasKeyboard, shouldReturnFocusToComposer, trackInteractionModality } from "./focus-return";
import { ImageNotice, NoModelRow, StatusLine, WaitingRow, WidgetBlock } from "./status";

/** 发送道的快捷键标注（平台归一：mac ⌘/⇧，Win/Linux Ctrl/Shift） */
function laneKeys(): { queue: string; steer: string; interrupt: string } {
  return isMacPlatform()
    ? { queue: "Enter", steer: "⌘ Enter", interrupt: "⇧ ⌘ Enter" }
    : { queue: "Enter", steer: "Ctrl Enter", interrupt: "Shift Ctrl Enter" };
}

/**
 * 运行中＋可提交时的 split 发送：左半向上箭头＝默认排队，右半 caret 拉出三条
 * 道（排队/引导/打断）各带快捷键标注。非模态菜单，Esc 关闭并把焦点还回触发器。
 */
function SendSplitButton(props: { onQueue: () => void; onSteer: () => void; onInterrupt: () => void }) {
  useReactive();
  const open = useSignal(false);
  const keys = laneKeys();
  // 条目用 onClick（Base UI 的菜单条目没有 Radix 的 onSelect）
  const items: Array<{ testID: string; label: string; keys: string; run: () => void }> = [
    { testID: "session-lane-queue", label: t(K.session.queue), keys: keys.queue, run: props.onQueue },
    { testID: "session-lane-steer", label: t(K.session.steer), keys: keys.steer, run: props.onSteer },
    { testID: "session-lane-interrupt", label: t(K.session.interrupt), keys: keys.interrupt, run: props.onInterrupt },
  ];
  return (
    <ButtonGroup>
      <Button
        data-testid="session-send"
        variant="default"
        size="icon-sm"
        aria-label={`${t(K.session.send)} · ${t(K.session.queue)}`}
        title={`${t(K.session.send)} · ${t(K.session.queue)} (${keys.queue})`}
        onClick={props.onQueue}
      >
        <ArrowUp />
      </Button>
      <DropdownMenu
        open={open.value}
        onOpenChange={(next) => (open.value = next)}
      >
        <DropdownMenuTrigger
          data-testid="session-send-caret"
          aria-label={t(K.session.more)}
          title={t(K.session.more)}
          className={cn(buttonVariants({ variant: "default", size: "icon-sm" }))}
        >
          <ChevronDown />
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="end">
          {items.map((item) => (
            <DropdownMenuItem key={item.testID} data-testid={item.testID} onClick={() => item.run()}>
              <span className="flex-1">{item.label}</span>
              <DropdownMenuShortcut className="font-mono tracking-wide">{item.keys}</DropdownMenuShortcut>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </ButtonGroup>
  );
}

/**
 * 会话 composer。图片：粘贴在输入区捕获（clipboardData.items）；文件拖拽由
 * 对话 pane 的根统一接管后写 store/composer 的 addComposerFiles。图片先经
 * attachments.ts 的降采样管线：从进入管线起就有可见占位，落地换成缩略图，
 * 失败留在条上可重试；发送时随 prompt/steer/follow_up 的 images 字段一起走。
 * 当前模型的 input 不接受 image 时，粘贴不挂附件，只留一条安静提示。
 */
export function ChatComposer(props: {
  sessionId: string;
  autofocus?: boolean;
  /** 图片归一化的注入点（单测给假实现；生产走 attachments.ts 的真管线） */
  prepareImage?: (file: Blob) => Promise<PreparedResult>;
  /** 渲染计数探针（渲染隔离回归用）：composer 函数体每被 React 调起一次计一次 */
  renderProbe?: () => void;
  /** 同上，但计的是上下文触发器（usage 专线唯一订阅面）的重渲染 */
  contextRenderProbe?: () => void;
  /** 空闲直发成功（走 send，不是排队/引导）时上报：会话页据此滚底并恢复跟随 */
  onSubmitted?: () => void;
}) {
  useReactive();
  props.renderProbe?.();
  // 草稿/附件/提示/在途/排队发送全住 store/composer（per-session，独立信号根）
  const composerState = () => composerFor(props.sessionId);
  // CM6 编辑器句柄与挂载点
  const editorRef = useRef<ComposerEditor | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const prepare = props.prepareImage ?? prepareImageAttachment;
  // CM6 键道只装一次：submit 现写 ref 避免闭包过期（组件内部细节）
  const submitRef = useRef<(modifiers?: SubmitModifiers) => void>(() => {});
  // store→doc 同步在 IME 组合期间的延后写（compositionend flush）
  const pendingWrite = useRef<string | null>(null);
  // CM6 编辑器只装一次：回调经 ref 现取。草稿真源是 store/composer；sessionId
  // 也经 ref 现取（宿主不带 key，同实例可能换 id）
  const sessionIdRef = useRef(props.sessionId);
  sessionIdRef.current = props.sessionId;
  /**
   * 斜杠参数的候选解析器（composer-editor 的 slashArgumentSource 消费）：
   * model → 模型目录展平成 provider/id 全名（await loadSessionModels，
   * force=false 就绪即缓存命中；async resolve 由 CM6 原生接住）；thinking →
   * 会话档位梯（configOptions 优先，缺省固定梯）；其余命令 null。只读 store
   * 现值与 ref，不经渲染闭包。
   */
  const resolveSlashArguments = (command: string): Completion[] | Promise<Completion[]> | null => {
    const sessionId = sessionIdRef.current;
    if (command === "model") {
      return loadSessionModels(sessionId).then(() => {
        const providers = sessionModels.value[sessionId]?.data?.providers ?? [];
        return providers.flatMap((provider) =>
          provider.models.map((model): Completion => {
            const label = `${model.provider}/${model.id}`;
            const detail = [model.name, model.contextWindow ? formatTokens(model.contextWindow) : ""].filter(Boolean).join(" · ");
            return {
              label,
              detail,
              type: "model",
              section: { name: t(K.slash.sectionModels) },
              info: () => candidateInfoNode(label, detail),
            };
          }),
        );
      });
    }
    if (command === "thinking") {
      return thinkingLevels(sessionId).map((level): Completion => ({
        label: level,
        section: { name: t(K.slash.sectionThinking) },
      }));
    }
    return null;
  };
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const editor = createComposerView({
      parent: host,
      commands: () => slashCommands(sessionIdRef.current),
      resolveArguments: resolveSlashArguments,
      // @ 文件补全的候选拉取：会话路由自带 cwd（suggestSessionFiles 读绑定桥），
      // 失败回 null 由源按无候选落定
      suggestFiles: (query) => suggestSessionFiles(query),
      onDraftChange: (text) => setComposerDraft(sessionIdRef.current, text),
      onSubmit: (modifiers) => submitRef.current(modifiers),
      // 粘贴仲裁贴在 CM contentDOM 的用户级 handler（先于 CM 内建粘贴道）：
      // 有表格文本证据时放行默认（文本落输入框），没证据的截图/图片复制才拦
      // 下来进附件管线；与图片同在的纯文字不随拦截丢掉，补插到光标处。
      // 拖拽由 pane 的 drop 面接管。
      onPaste: (event) => {
        const decision = arbitratePaste(event.clipboardData);
        if (decision.kind !== "attach") return false;
        event.preventDefault();
        if (decision.text.trim() !== "") editorRef.current?.insertText(decision.text);
        void addComposerFiles(sessionIdRef.current, decision.files, {
          acceptsImages: acceptsImagesRef.current(),
          prepare,
        });
        return true;
      },
      placeholder: t(K.session.placeholder),
    });
    editorRef.current = editor;
    // IME 组合结束的延后写 flush：组合期间 store 写进 pendingWrite，
    // compositionend 后落进编辑器（写前比对防回环）
    const onCompositionEnd = () => {
      const text = pendingWrite.current;
      pendingWrite.current = null;
      if (text !== null && editor.getText() !== text) editor.setText(text);
    };
    editor.view.contentDOM.addEventListener("compositionend", onCompositionEnd);
    if (props.autofocus) editor.focus();
    // 窗口重新获得焦点（从别的应用或系统浮层切回来）时把焦点还给输入框：系统
    // 剪贴板历史在重新激活应用后紧跟一次 ⌘V，不会等人先点输入框。判据见
    // focus-return.ts（别的文本输入处与键盘导航的落点不动）
    trackInteractionModality();
    const onWindowFocus = () => {
      const take = shouldReturnFocusToComposer({
        activeElement: document.activeElement,
        keyboardInteraction: lastInteractionWasKeyboard(),
      });
      if (take) editor.focus();
    };
    window.addEventListener("focus", onWindowFocus);
    return () => {
      window.removeEventListener("focus", onWindowFocus);
      editor.view.contentDOM.removeEventListener("compositionend", onCompositionEnd);
      editorRef.current = null;
      editor.destroy();
    };
    // 挂载效应只此一次；回调经 ref 现取，依赖为空是有意的
  }, []);
  // 流式占位文案跟随 streaming（Compartment 重配，不动草稿）
  useSignalEffect(() => {
    const streamingNow = (viewFor(props.sessionId)?.streaming ?? false) === true;
    editorRef.current?.setPlaceholder(streamingNow ? t(K.session.placeholderStreaming) : t(K.session.placeholder));
  });
  // set_editor_text 是命令（「此刻替换编辑框内容」）：预填从 store 取走即清，
  // 所以同一值重复到达会再次预填，组件重挂也不会把过期的预填再贴回来
  useSignalEffect(() => {
    if (viewFor(props.sessionId)?.editorText === undefined) return;
    const text = takeEditorText(props.sessionId) ?? "";
    setComposerDraft(props.sessionId, text);
    editorRef.current?.setText(text);
    editorRef.current?.focus();
  });
  // store→doc 同步：外部写（编辑移回/预填/drop 后的草稿变更）经这里落进编辑
  // 器；setText 写前比对防回环，IME 组合期间延后到 compositionend。doc→store
  // 投影在 onDraftChange，同值不写回——两方向同帧收敛。
  useSignalEffect(() => {
    const text = composerState().draft;
    const editor = editorRef.current;
    if (!editor || editor.getText() === text) return;
    if (editor.view.composing) {
      pendingWrite.current = text;
      return;
    }
    editor.setText(text);
  });
  // 聚焦请求（编辑移回/预填等 store 侧动作）：计数变化即聚焦
  useSignalEffect(() => {
    const seq = composerState().focusSeq;
    if (seq > 0) editorRef.current?.focus();
  });
  // 在途归零＋有排队的发送：补发（submit 住本组件，store 只记账）
  useSignalEffect(() => {
    const state = composerState();
    if (state.intakeBusy === 0 && state.pendingSubmit) {
      const { modifiers } = state.pendingSubmit;
      clearComposerPendingSubmit(props.sessionId);
      submitRef.current(modifiers);
    }
  });
  const view = () => viewFor(props.sessionId);
  const streaming = () => view()?.streaming ?? false;
  const models = () => sessionModels.value[props.sessionId];
  /** 这台机器没有模型可点名：目录就绪但空 */
  const modelsUnavailable = () => models()?.status === "ready" && (models()?.data?.providers.length ?? 0) === 0;
  const waiting = () => view()?.sessionState === "waiting_user";
  /** 有可发的内容（草稿、就绪附件或对话批注）——发送按钮/提交门/三发送道
   * 共用的单一谓词（防漂移）。quotes-only 亦合法：尾块组装后线上文本非空。 */
  const hasContent = () =>
    composerState().draft.trim().length > 0 ||
    readyAttachments(composerState().attachments).length > 0 ||
    selectionCommentsFor(props.sessionId).length > 0;
  // 失败的附件不算消息的一部分：既不挡发送，也不进 images
  const canSubmit = () =>
    hasContent() &&
    !!view() &&
    !modelsUnavailable() &&
    !waiting() &&
    composerState().intakeBusy === 0;
  // 模型能力门控：input 里没有 image 就不挂附件（目录没给 input 时不拦——
  // 未知不等于不支持，后端 SDK 仍会按模型归一化）。切换模型后立即生效。
  const acceptsImages = () => {
    const input = view()?.model?.input;
    return !input || input.includes("image");
  };
  // 粘贴监听只装一次：能力门控现取（同 submitRef 的闭包纪律）
  const acceptsImagesRef = useRef(acceptsImages);
  acceptsImagesRef.current = acceptsImages;
  // 一个 composer 问一次模型目录，空态才知道原因；重试是回去的路
  const asked = useSignal(false);
  useSignalEffect(() => {
    if (asked.value) return;
    asked.value = true;
    void loadSessionModels(props.sessionId);
  });
  /** 取走草稿与就绪附件（失败的留下可重试）；编辑器即时清空（本地镜像，
   * 不等 effect——发送清框是同一帧的 UX） */
  const takePayload = () => {
    const payload = takeComposerPayload(props.sessionId);
    editorRef.current?.setText("");
    return payload;
  };
  const currentEffort = () => !!(view()?.thinkingLevel ?? view()?.configOptions.find((option) => option.id === "thought_level"));
  // 扩展旁路界面请求（setStatus / setWidget）：安静一行——faint 小字，没有就不画
  const statusText = () =>
    Object.values(view()?.status ?? {})
      .filter((text) => !!text)
      .join(" · ");
  const widgetEntries = () => Object.entries(view()?.widgets ?? {});
  const widgetsAt = (placement: "aboveEditor" | "belowEditor") =>
    widgetEntries().filter(([, widget]) => (widget.placement ?? "aboveEditor") === placement);
  // 只有一块时叫 session-widget；多块带键名区分
  const widgetTestID = (key: string) => (widgetEntries().length > 1 ? `session-widget-${key}` : "session-widget");
  // 斜杠草稿的判定与执行纪律：前导 `/` 的草稿进 runSlash（本地命令直执、
  // 其余原样进 prompt）。候选名单、模糊过滤、键盘导航与 IME 组合门控全部交给
  // CM6 autocomplete 原生机制（见 composer-editor.ts）。
  const slashDraft = () => {
    const text = composerState().draft.trimStart();
    return text.startsWith("/") ? text : "";
  };
  const runDraft = () => {
    const text = slashDraft();
    if (!text) return false;
    // 斜杠草稿原样进 prompt 也是一次空闲直发（slash.runSlash 走 send）：与
    // 普通发送同样回到跟随最新；本地命令、运行中的草稿都不动视图
    const idle = !streaming();
    void runSlash(props.sessionId, text).then((outcome) => {
      if (outcome.kind === "prompt" && idle) props.onSubmitted?.();
    });
    setComposerDraft(props.sessionId, "");
    editorRef.current?.setText("");
    return true;
  };
  /** 按钮/菜单的直接发送道（取当前草稿）；空闲岔由各道函数交引擎裁决归置。 */
  const sendVia = (lane: "queue" | "steer" | "interrupt") => {
    if (runDraft()) return;
    if (composerState().intakeBusy > 0) {
      setComposerPendingSubmit(props.sessionId, lane === "interrupt" ? { mod: true, shift: true, alt: false } : lane === "steer" ? { mod: true, shift: false, alt: false } : undefined);
      return;
    }
    if (!hasContent() || !view() || modelsUnavailable()) return;
    const { text, images } = takePayload();
    // 对话批注随这条消息走：整表取走（读+清），作用域回到空
    const quotes = takeSelectionComments(props.sessionId);
    if (lane === "interrupt") interruptMessage(text, images, quotes);
    else if (lane === "steer") steerMessage(text, images, quotes);
    else queueMessage(text, images, quotes);
  };
  /**
   * 键盘 Enter 的提交道（CM6 键道回调，composer-editor 归一的 modifiers）。
   * 补全激活时 Enter 已被 completionKeymap 原生 accept 消费；落到这里的都是
   * 无激活补全的提交——斜杠草稿经 runSlash，其余按修饰键走三发送道。⌘/⇧⌘
   * 修饰道不被补全劫持（键道先于 accept 判定）。按钮不经这里：点「发送」始终
   * 是发送这个草稿（runDraft）。
   */
  const submit = (modifiers?: SubmitModifiers) => {
    if (runDraft()) return;
    // 图还在降采样：把这一下记下来，落地后自动发（草稿与附件原样留着）
    if (composerState().intakeBusy > 0) {
      setComposerPendingSubmit(props.sessionId, modifiers);
      return;
    }
    // 运行中＋空草稿＋有暂存：plain Enter 立即发队首（fast-track）
    if (streaming() && !hasContent() && !modifiers?.mod && stagingFor(props.sessionId).entries.length > 0) {
      fastTrackFirst();
      return;
    }
    if (!canSubmit()) return;
    const { text, images } = takePayload();
    // 对话批注随这条消息走：整表取走（读+清），作用域回到空
    const quotes = takeSelectionComments(props.sessionId);
    // 三态按修饰键分派：⇧⌘Enter 打断、⌘Enter 引导、Enter 排队。空闲岔由各
    // 道函数自处理——引擎裁决归置（prompt+streamingBehavior）。先取空闲快照
    // 再分派：turnCommand 乐观置 streaming，之后读视图已翻真。
    const idle = !streaming();
    if (modifiers?.mod && modifiers.shift) interruptMessage(text, images, quotes);
    else if (modifiers?.mod) steerMessage(text, images, quotes);
    else queueMessage(text, images, quotes);
    // 空闲直发回到「跟随最新」——queue/steer 是在用户阅读位置排队，不按用户
    // 要求强行跳底，所以只在空闲时跳底
    if (idle) props.onSubmitted?.();
  };
  // intake 的 finally 与 CM6 键道都在异步路径上调它：现写 ref，拿到的总是
  // 本次渲染的 submit
  submitRef.current = submit;
  return (
    <div
      data-testid="session-composer"
      className="mx-auto flex w-full max-w-[820px] flex-col gap-1.5 border-t border-line px-4 pb-3 pt-2 @lg:px-6 @2xl:px-8"
    >
      {/* 没有模型不是死 composer：输入还在，发送等着，一行点名原因带自己的重试 */}
      {modelsUnavailable() ? <NoModelRow onRetry={() => void loadSessionModels(props.sessionId, true)} /> : null}
      {waiting() ? <WaitingRow sessionId={props.sessionId} /> : null}
      {/* 图片的安静提示：模型不收、超过张数——faint 一行，4 秒自散 */}
      {composerState().notice ? <ImageNotice text={composerState().notice} /> : null}
      {/* 扩展的旁路界面请求：状态行（多键「 · 」连接） */}
      {statusText() ? <StatusLine text={statusText()} /> : null}
      {widgetsAt("aboveEditor").map(([key, widget]) => (
        <WidgetBlock key={key} testID={widgetTestID(key)} lines={widget.lines ?? []} />
      ))}
      {/* 对话批注 chip 行（挂载点独立组件，空作用域不渲染）：批注随下一条消息发送 */}
      <SelectionCommentChipRow sessionId={props.sessionId} />
      <AttachmentStrip
        entries={composerState().attachments}
        onRemove={(id) => removeComposerAttachment(props.sessionId, id)}
        onRetry={(id) => void retryComposerAttachment(props.sessionId, id, prepare)}
      />
      {/* CM6 编辑器的挂载点。testID=session-input 落在 CM 的 contentDOM 上
          （composer-editor 的 contentAttributes）；斜杠候选弹层由 CM 的
          autocomplete tooltip 承担，不是本组件 JSX 的一部分。编辑器无框是
          W5 定稿：无底色、无焦点环（composer-editor 主题），挂载点也不加。 */}
      <div ref={hostRef} data-testid="session-editor-host" />
      {/* placement 为 belowEditor 的工作指示：编辑器与页脚之间 */}
      {widgetsAt("belowEditor").map(([key, widget]) => (
        <WidgetBlock key={key} testID={widgetTestID(key)} lines={widget.lines ?? []} />
      ))}
      {/* 页脚一行：右侧依次上下文环、档位、模型、动作。空闲＝
          圆形发送；运行中＋可提交＝split 发送（默认排队）；运行中＋不可提交
          （空草稿、等待应答、降采样在途、无模型）＝圆形停止。形态判据用
          canSubmit 而非 hasContent：停止是绝对的，任何门控下都能从 UI 停。 */}
      <div className="flex items-center gap-1">
        <div className="ml-auto flex items-center gap-1">
          <ContextUsageTrigger sessionId={props.sessionId} renderProbe={props.contextRenderProbe} />
          {currentEffort() ? <EffortControl sessionId={props.sessionId} /> : null}
          <ModelPicker sessionId={props.sessionId} />
          {!streaming() ? (
            <Button
              data-testid="session-send"
              variant="default"
              size="icon-sm"
              className="rounded-full"
              aria-label={`${t(K.session.send)} (Enter)`}
              title={`${t(K.session.send)} (Enter)`}
              disabled={!canSubmit()}
              onClick={() => submit()}
            >
              <ArrowUp />
            </Button>
          ) : canSubmit() ? (
            <SendSplitButton
              onQueue={() => sendVia("queue")}
              onSteer={() => sendVia("steer")}
              onInterrupt={() => sendVia("interrupt")}
            />
          ) : (
            <Button
              data-testid="session-stop"
              variant="secondary"
              size="icon-sm"
              className="rounded-full"
              aria-label={t(K.session.stop)}
              title={t(K.session.stop)}
              onClick={() => void stop()}
            >
              <Square />
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
