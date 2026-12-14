/**
 * i18n：一份键表一种语言（zh-CN 是源语言），
 * `K` 是键常量、`t(key, options)` 取文案并填 `%{name}` 参数，语言只取
 * navigator.language（zh* 即中文，其余英文），运行中允许显式覆盖。
 * Pi 界面的键放 ui/locales/；后续任务补齐其余键。
 */
import { signal } from "@preact/signals-core";
import { en } from "./locales/en";
import { zhCN } from "./locales/zh-CN";

export type Locale = "zh-CN" | "en";

const TABLES: Record<Locale, Record<string, string>> = {
  "zh-CN": zhCN,
  en,
};

/** BCP 47 标签 → 本包支持的语言：zh* 是中文，其余英文（localeToShellLocale 同规则） */
export function localeOf(tag: string): Locale {
  return tag.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

const language = signal<Locale>("zh-CN");

/** 读一次系统语言（入口调用，之后运行中不再跟随，避免话在指针下变语言） */
export function followSystemLocale(): void {
  if (typeof navigator !== "undefined" && navigator.language) language.value = localeOf(navigator.language);
}

/** 显式覆盖语言（测试或将来的切换缝） */
export function setLocale(locale: Locale): void {
  language.value = locale;
}

/** 当前语言 */
export function locale(): Locale {
  return language.value;
}

/** 填 rust-i18n 风格的 %{name} 参数；没给的参数原样留着 */
export function fill(text: string, args: Record<string, unknown>): string {
  return text.replace(/%\{(\w+)\}/g, (whole, name: string) =>
    Object.prototype.hasOwnProperty.call(args, name) ? String(args[name]) : whole,
  );
}

/** 键的文案（options.locale 覆盖语言）；缺了先英文后键本身 */
export function t(key: string, options: { locale?: string; [name: string]: unknown } = {}): string {
  const asked = options.locale;
  const target: Locale = asked === "zh-CN" || asked === "en" ? asked : asked ? localeOf(asked) : language.value;
  const text = TABLES[target][key] ?? TABLES.en[key];
  if (text === undefined) return key;
  return fill(text, options);
}

/**
 * 键常量：扁平键（app.*.*），产品代码一律经这里取键（不写字面量键）。键集是
 * 会话界面实际引用到的全集：加文案先在 zh-CN（源语言）与 en 各补一行，再来这里
 * 登记键；没有引用的键随手删——文案表靠「有键必有文案」的一致性测试兜底。
 */
export const K = {
  engine: {
    retry: "app.engine.retry",
  },
  subagents: {
    abort: "app.subagents.abort",
    /** 本仓库补的键：名册面板的关闭、手动派发表单与动作失败的安静行 */
    dispatch: "app.subagents.dispatch",
    dispatchAgent: "app.subagents.dispatchAgent",
    dispatchTask: "app.subagents.dispatchTask",
    opFailed: "app.subagents.opFailed",
    running: "app.subagents.running",
    queued: "app.subagents.queued",
    settled: "app.subagents.settled",
    failed: "app.subagents.failed",
    aborted: "app.subagents.aborted",
    interrupted: "app.subagents.interrupted",
    /** 名册的两个分区标题（User 原话「正在运行的和已停止的」）：分区按执行阶段，
     *  queued+running 进前者，四种终态进后者。中文的「运行中」与 status chip 的
     * running 同词不同键（status chip 是「这一行现在什么态」，分区是「这些行归哪堆」），
     * 所以分区标题的 testID 必定单独给（自检按 testID 断言，不按文案） */
    /** 行钮的 aria-label：直达只读页签这个动作本身 */
    /** 合并节（1207 issue_3）：↗ 镜像图标钮的 tooltip/aria（去文本化后保留文案） */
    openMirror: "app.subagents.openMirror",
    /** 节头纸飞机钮（展开委派面板）的 tooltip/aria（全文案） */
    dispatchToggle: "app.subagents.dispatchToggle",
    /** 委派面板：模型 / 思考档位两个下拉的名字与「不覆盖」那一项 */
    dispatchModel: "app.subagents.dispatchModel",
    dispatchThinking: "app.subagents.dispatchThinking",
    dispatchDefault: "app.subagents.dispatchDefault",
  },
  /** Dispatch 工具行（trace 泳道的派发卡）：行首动词按「动作 × 阶段」，正文两个小标签 */
  traceBg: {
    /** 后台 bash 命令行（background_bash 卡） */
    running: "app.trace.bg.running",
    stopped: "app.trace.bg.stopped",
    stop: "app.trace.bg.stop",
    openLog: "app.trace.bg.openLog",
    truncated: "app.trace.bg.truncated",
    outputLabel: "app.trace.bg.outputLabel",
  },
  traceDispatch: {
    spawnDispatching: "app.trace.dispatch.spawnDispatching",
    spawnDispatched: "app.trace.dispatch.spawnDispatched",
    spawnFailed: "app.trace.dispatch.spawnFailed",
    resumeDispatching: "app.trace.dispatch.resumeDispatching",
    resumeDispatched: "app.trace.dispatch.resumeDispatched",
    resumeFailed: "app.trace.dispatch.resumeFailed",
    injectDispatching: "app.trace.dispatch.injectDispatching",
    injectDispatched: "app.trace.dispatch.injectDispatched",
    injectFailed: "app.trace.dispatch.injectFailed",
    abortDispatching: "app.trace.dispatch.abortDispatching",
    abortDispatched: "app.trace.dispatch.abortDispatched",
    abortFailed: "app.trace.dispatch.abortFailed",
    /** 展开正文：「任务」全文与「结果」泳道的小标签 */
    taskLabel: "app.trace.dispatch.taskLabel",
    resultLabel: "app.trace.dispatch.resultLabel",
  },
  /** 合并节：plan bar × subagents bar 合并为按 Agent 分组的 plan 视图（1207 issue_3） */
  agentPlan: {
    /** 摘要行 aria-label（开合节） */
    banner: "app.agentPlan.banner",
    /** 节开着但计划与名册全空时的一句安静话（能力守恒） */
    empty: "app.agentPlan.empty",
    /** 主 Agent 头行的状态文字：空闲 / 全部完成（在飞复用 subagents.running）——
     *  名册的 queued「排队中」说的是子代理排队，主 Agent 的 idle 不借用那个词 */
    mainIdle: "app.agentPlan.mainIdle",
    mainDone: "app.agentPlan.mainDone",
    /** 多 Agent 态标题的两个统计 chip（取代旧聚合）：chip 文案 + tooltip/aria 全文案 */
    runStat: "app.agentPlan.runStat",
    runStatLabel: "app.agentPlan.runStatLabel",
    mainStat: "app.agentPlan.mainStat",
    mainStatLabel: "app.agentPlan.mainStatLabel",
  },
  plan: {
    addPlaceholder: "app.plan.addPlaceholder",
    /** 追加待办编辑器的提交 / 取消钮（委派面板的取消钮复用 cancel） */
    add: "app.plan.add",
    cancel: "app.plan.cancel",
    loose: "app.plan.loose",
    promote: "app.plan.promote",
    remove: "app.plan.remove",
    complete: "app.plan.complete",
    reopen: "app.plan.reopen",
    groupPending: "app.plan.groupPending",
    groupActive: "app.plan.groupActive",
    groupDone: "app.plan.groupDone",
    /** 本仓库补的键：扩展关掉时横幅的 faint 提示与写失败的安静行 */
    disabled: "app.plan.disabled",
    opFailed: "app.plan.opFailed",
    /** 本仓库补的键：面板里 user 来源条目的轻量标记 */
    byYou: "app.plan.byYou",
    /** 本仓库补的键：全部干完时折叠摘要的完成态标识（issue_6） */
    allDone: "app.plan.allDone",
    /** 合并节（1207 issue_3）：底栏 + 图标钮的 tooltip/aria（全文案，去文本化保留） */
    addItem: "app.plan.addItem",
    /** 摘要右侧聚合的 tooltip/aria（主计划进度 · 运行中子代理数） */
    aggLabel: "app.plan.aggLabel",
  },
  tool: {
    running: "app.tool.running",
    done: "app.tool.done",
    failed: "app.tool.failed",
    fullOutput: "app.tool.fullOutput",
    copyCommand: "app.tool.copyCommand",
    copyOutput: "app.tool.copyOutput",
    copyDiff: "app.tool.copyDiff",
    copyInput: "app.tool.copyInput",
    openFile: "app.tool.openFile",
    output: "app.tool.output",
  },
  session: {
    loading: "app.session.loading",
    /** 热重开的加载屏标题（无装载阶段可播：runtime 活着，只差快照与转录） */
    restoring: "app.session.restoring",
    copy: "app.session.copy",
    copied: "app.session.copied",
    thinking: "app.session.thinking",
    thinkingCollapsed: "app.session.thinkingCollapsed",
    placeholder: "app.session.placeholder",
    placeholderStreaming: "app.session.placeholderStreaming",
    stop: "app.session.stop",
    send: "app.session.send",
    queue: "app.session.queue",
    more: "app.session.more",
    steer: "app.session.steer",
    interrupt: "app.session.interrupt",
    contextUsage: "app.session.contextUsage",
    interrupted: "app.session.interrupted",
    error: "app.session.error",
    /** 压缩进行中（issue_10）：页脚进行中行；压缩摘要 note 的来源标签 */
    compacting: "app.session.compacting",
    compactionLabel: "app.session.compactionLabel",
    model: "app.session.model",
    effort: "app.session.effort",
    /** 档位菜单的搜索框占位（与模型菜单同一套浮层交互） */
    modelsLoading: "app.session.modelsLoading",
    modelsEmpty: "app.session.modelsEmpty",
    modelsError: "app.session.modelsError",
    /** 模型选择器的搜索框占位（W5 定稿：点开即聚焦搜索） */
    modelsSearch: "app.session.modelsSearch",
    startRetry: "app.session.startRetry",
    startPhaseProcess: "app.session.startPhaseProcess",
    elicitationConfirm: "app.session.elicitationConfirm",
    elicitationEditor: "app.session.elicitationEditor",
    elicitationInput: "app.session.elicitationInput",
    elicitationSelect: "app.session.elicitationSelect",
    waitingConfirmation: "app.session.waitingConfirmation",
    /** 待答计数与跳转（issue_14，本仓库补的键）：等待条的「待答 n」与「去回答」 */
    waitingCount: "app.session.waitingCount",
    waitingJump: "app.session.waitingJump",
    /** 跨 sheet 注意力 toast（issue_14，本仓库补的键） */
    attentionWaiting: "app.session.attentionWaiting",
    attentionAction: "app.session.attentionAction",
    /** 暂存停靠（运行中发送三态的客户端队列，本仓库补的键） */
    staging: "app.session.staging",
    stagingPaused: "app.session.stagingPaused",
    stagingPausedHint: "app.session.stagingPausedHint",
    stagingClear: "app.session.stagingClear",
    stagingSendNow: "app.session.stagingSendNow",
    stagingEdit: "app.session.stagingEdit",
    stagingRemove: "app.session.stagingRemove",
    stagingNext: "app.session.stagingNext",
    stagingQueued: "app.session.stagingQueued",
    /** 单条上限（本仓库补的键， 没有）：超长助手文本只渲染开头 */
    entryClipNote: "app.session.entryClipNote",
    entryShowAll: "app.session.entryShowAll",
    /** user 横幅 20 行钳制（1207 issue_4）：图标 chip 的 tooltip/aria 文案（去文本化，a11y 不回归） */
    bannerExpand: "app.session.bannerExpand",
    bannerCollapse: "app.session.bannerCollapse",
    /** skill 调用标签（设计规格 §6）：临时展开/收起 skill 全文的文案 */
    skillExpand: "app.session.skillExpand",
    skillCollapse: "app.session.skillCollapse",
    /** subagent 交付横幅的来源签（issue_7）：来源词 + 运行 id / 运行数 */
    subagentSource: "app.session.subagentSource",
    subagentSourceRuns: "app.session.subagentSourceRuns",
    /** 子代理结果暂存节：待引导结果卡的标题（count=待交付条数） */
    subagentResults: "app.session.subagentResults",
    /** 图片附件（本仓库补的键）：composer 的粘贴/拖拽与用户横幅的图片渲染 */
    imageAttachment: "app.session.imageAttachment",
    imageRemove: "app.session.imageRemove",
    imageUnsupported: "app.session.imageUnsupported",
    imagePreparing: "app.session.imagePreparing",
    imageFailed: "app.session.imageFailed",
    imageLimit: "app.session.imageLimit",
    imageDrop: "app.session.imageDrop",
    imageClose: "app.session.imageClose",
    imagePrevious: "app.session.imagePrevious",
    imageNext: "app.session.imageNext",
    /** 加载播报清单（本仓库补的键， 没有）：冷启动加载屏的附着进度（协议 §4.2） */
    bootLlms: "app.session.bootLlms",
    bootContext: "app.session.bootContext",
    bootSkills: "app.session.bootSkills",
    bootExtensions: "app.session.bootExtensions",
    bootLlmsDetail: "app.session.bootLlmsDetail",
    bootSkillsDetail: "app.session.bootSkillsDetail",
    bootExtensionsDetail: "app.session.bootExtensionsDetail",
    bootNone: "app.session.bootNone",
    bootWarnings: "app.session.bootWarnings",
    bootErrors: "app.session.bootErrors",
    bootUntrusted: "app.session.bootUntrusted",
    /** boot 三新面（issue_21）：工具/MCP/子代理的播报行 */
    bootTools: "app.session.bootTools",
    bootMcps: "app.session.bootMcps",
    bootSubagents: "app.session.bootSubagents",
    bootToolsDetail: "app.session.bootToolsDetail",
    bootMcpsDetail: "app.session.bootMcpsDetail",
    bootSubagentsDetail: "app.session.bootSubagentsDetail",
    /** 装载块（v2 §9.5，对话开头的一块内容）：标题、编辑窗口提示、空面、扩展错误、警告与错误合计、无投影的诚实空态 */
    loadoutTrigger: "app.session.loadoutTrigger",
    loadoutTitle: "app.session.loadoutTitle",
    loadoutEditableHint: "app.session.loadoutEditableHint",
    loadoutEmptyFace: "app.session.loadoutEmptyFace",
    loadoutExtensionErrors: "app.session.loadoutExtensionErrors",
    loadoutTrouble: "app.session.loadoutTrouble",
    loadoutUnavailable: "app.session.loadoutUnavailable",
    /** 初始化 loadout 面板（issue_21 阶段 B + issue_24 树/列表）：面标签/行交互/子代理配置 */
    loadout: {
      faceContext: "app.session.loadout.faceContext",
      faceSkills: "app.session.loadout.faceSkills",
      faceTools: "app.session.loadout.faceTools",
      faceMcps: "app.session.loadout.faceMcps",
      faceExtensions: "app.session.loadout.faceExtensions",
      faceSubagents: "app.session.loadout.faceSubagents",
      /** 定稿态（editable=false）分区头的锁标（issue_24 两态同 UI） */
      finalizedReadOnly: "app.session.loadout.finalizedReadOnly",
      /** 分区折叠的无障碍状态文案（分区头可折叠：编辑态默认展开/定稿态默认全折叠） */
      sectionExpanded: "app.session.loadout.sectionExpanded",
      sectionCollapsed: "app.session.loadout.sectionCollapsed",
      /** 分区头的完整 aria 模板：`%{label} · %{state}`（分隔符不硬编码中文逗号，评审 N1） */
      sectionState: "app.session.loadout.sectionState",
      remove: "app.session.loadout.remove",
      restore: "app.session.loadout.restore",
      /** 目录行批量语义（issue_24）：× = 一次 set 移除全部生效后代；含锁定项时说明跳过 */
      removeSubtree: "app.session.loadout.removeSubtree",
      removeSubtreeLocked: "app.session.loadout.removeSubtreeLocked",
      restoreSubtree: "app.session.loadout.restoreSubtree",
      /** 来源三级分组的分组行文案（面 → 作用域 → 提供方 → 条目；纯函数不落文案） */
      scopeProject: "app.session.loadout.scopeProject",
      scopeUser: "app.session.loadout.scopeUser",
      scopeBuiltin: "app.session.loadout.scopeBuiltin",
      scopeOther: "app.session.loadout.scopeOther",
      providerBuiltin: "app.session.loadout.providerBuiltin",
      providerBuiltinTools: "app.session.loadout.providerBuiltinTools",
      providerHost: "app.session.loadout.providerHost",
      /** 提供方行的小标签：Pi 包的本地来源与扩展文件（npm/git 不翻译） */
      tagLocal: "app.session.loadout.tagLocal",
      tagExtension: "app.session.loadout.tagExtension",
      locked: "app.session.loadout.locked",
      configure: "app.session.loadout.configure",
      popoverTitle: "app.session.loadout.popoverTitle",
      model: "app.session.loadout.model",
      modelFilter: "app.session.loadout.modelFilter",
      noMatch: "app.session.loadout.noMatch",
      effort: "app.session.loadout.effort",
      save: "app.session.loadout.save",
      cancel: "app.session.loadout.cancel",
      resetDefault: "app.session.loadout.resetDefault",
    },
    /** 用户消息导航 rail（本仓库补的键）：rail 名、跳转标签、预览兜底文案 */
    navLabel: "app.session.navLabel",
    navJump: "app.session.navJump",
    navUserFallback: "app.session.navUserFallback",
    navNoAssistant: "app.session.navNoAssistant",
    navRunning: "app.session.navRunning",
    navImages: "app.session.navImages",
    /** 回到底部浮标（本仓库补的键）：上滚后恢复贴底跟随 */
    backToBottom: "app.session.backToBottom",
    /** 上下文组成分解面板（本仓库补的键）：头条/粗类别/缓存命中率/两态/下钻 */
    context: {
      title: "app.session.context.title",
      messages: "app.session.context.messages",
      systemTools: "app.session.context.systemTools",
      mcpTools: "app.session.context.mcpTools",
      other: "app.session.context.other",
      skills: "app.session.context.skills",
      systemPrompt: "app.session.context.systemPrompt",
      cacheHitRate: "app.session.context.cacheHitRate",
      preview: "app.session.context.preview",
      lastRequest: "app.session.context.lastRequest",
      estimated: "app.session.context.estimated",
      unknown: "app.session.context.unknown",
      unsupported: "app.session.context.unsupported",
      showMore: "app.session.context.showMore",
    },
  },
  banner: {
    warnings: "app.banner.warnings",
  },
  ask: {
    /** 问题卡（重设计）：卡的无障碍名、分页读数、chevron 标签 */
    title: "app.ask.title",
    page: "app.ask.page",
    prev: "app.ask.prev",
    next: "app.ask.next",
    /** 「推荐」后缀小字（tooltip 是 recommendedReason 原文，不包键） */
    recommendedBadge: "app.ask.recommendedBadge",
    otherPlaceholder: "app.ask.otherPlaceholder",
    hint: "app.ask.hint",
    ignore: "app.ask.ignore",
    continue: "app.ask.continue",
    submit: "app.ask.submit",
    /** 本仓库补的键：ask_user_question 的结果卡（转录里的问答回执） */
    resultCount: "app.ask.result.count",
    resultSummary: "app.ask.result.summary",
    resultUnanswered: "app.ask.result.unanswered",
    resultDiscuss: "app.ask.result.discuss",
    resultSkipped: "app.ask.result.skipped",
    resultDisposed: "app.ask.result.disposed",
    resultSuperseded: "app.ask.result.superseded",
    resultFailed: "app.ask.result.failed",
    resultNoQuestions: "app.ask.result.noQuestions",
  },
  slash: {
    model: "app.slash.model",
    thinking: "app.slash.thinking",
    compact: "app.slash.compact",
    quit: "app.slash.quit",
    rename: "app.slash.rename",
    renameUsage: "app.slash.renameUsage",
    renameFailed: "app.slash.renameFailed",
    section: "app.slash.section",
    hint: "app.slash.hint",
    /** 斜杠参数补全（参数候选的分区标题与带参执行失败/用法的注记） */
    sectionModels: "app.slash.sectionModels",
    sectionThinking: "app.slash.sectionThinking",
    modelUsage: "app.slash.modelUsage",
    modelFailed: "app.slash.modelFailed",
    thinkingUsage: "app.slash.thinkingUsage",
  },
  dialog: {
    confirm: "app.dialog.confirm",
    cancel: "app.dialog.cancel",
  },
  elicit: {
    /** 扩展界面请求卡（对话内的确认 / 选择 / 输入 / 编辑）的操作提示 */
    selectHint: "app.elicit.selectHint",
    inputHint: "app.elicit.inputHint",
    editorHint: "app.elicit.editorHint",
  },
  visualize: {
    open: "app.visualize.open",
    openBefore: "app.visualize.openBefore",
    localScripts: "app.visualize.localScripts",
  },
  /** 对话批注（selection comment）：选区工具条、编辑卡、composer chip 行 */
  selections: {
    annotate: "app.selections.annotate",
    copy: "app.selections.copy",
    addTitle: "app.selections.addTitle",
    editTitle: "app.selections.editTitle",
    placeholder: "app.selections.placeholder",
    saveHint: "app.selections.saveHint",
    saveHintEdit: "app.selections.saveHintEdit",
    limitSingle: "app.selections.limitSingle",
    limitCount: "app.selections.limitCount",
    limitTotal: "app.selections.limitTotal",
    chipHeader: "app.selections.chipHeader",
    removeChip: "app.selections.removeChip",
    addComment: "app.selections.addComment",
    historyTitle: "app.selections.historyTitle",
    deleted: "app.selections.deleted",
    undo: "app.selections.undo",
    sentTitle: "app.selections.sentTitle",
  },
  sheet: {
    planTitle: "app.sheet.plan.title",
  },
  /** Markdown 正文（代码围栏的复制钮） */
  markdown: {
    copyCode: "app.markdown.copyCode",
  },
  /**
   * 组件层（components/ui 的 generated 件）的通用文案：关闭、复制、加载、
   * 分页钮、命令面板等缺省字面量。键只增不改——已有调用方按键消费。
   */
  ui: {
    close: "app.ui.close",
    copy: "app.ui.copy",
    copied: "app.ui.copied",
    loading: "app.ui.loading",
    commandPalette: "app.ui.commandPalette",
    searchCommand: "app.ui.searchCommand",
    /** 输出预览终端（components/ui/terminal）：加载占位、加载失败（%{error}）、回到最新的跳转钮 */
    terminalLoading: "app.ui.terminalLoading",
    terminalFailed: "app.ui.terminalFailed",
    terminalLatest: "app.ui.terminalLatest",
  },
} as const;
