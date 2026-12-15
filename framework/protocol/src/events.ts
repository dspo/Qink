/**
 * 宿主事件/事实面契约（issues-1208 issue_7，设计 §3/§4）。
 *
 * 与 channel.state（电平快照）正交：事件是边沿事实（发生了一件事，不归属
 * 存活 sheet/页面）。宿主只消费封闭的框架词汇；`steer.` 为保留前缀，其余
 * 名称是应用自定义事件（宿主忽略）。
 *
 * 事实分类：
 * - attention 系列 = 可对账边沿（level-edge）：对应持久电平（Pi: waiting）
 *   的进入/离开，成对；
 * - work 系列 = 一次性发生事实（occurrence）：一轮工作落定，无持久电平可
 *   重建（at-most-once）。
 */

/** 框架级事件名（封闭集）。宿主只消费这些名字；`steer.` 为保留前缀。 */
export const FRAMEWORK_EVENTS = [
  "steer.attention", // 可对账边沿：来源现在需要用户注意
  "steer.attentionCleared", // 可对账边沿：注意解除
  "steer.workCompleted", // 一次性事实：一件工作正常落定
  "steer.workFailed", // 一次性事实：一件工作以失败落定
] as const;

export type FrameworkEventName = (typeof FRAMEWORK_EVENTS)[number];

/**
 * 总线里的信封（time 由宿主入口盖戳，不上线）。
 * 来源分域、至多一个在场：sheetId（进程内子应用）/ address（sidecar 频道地址）。
 */
export interface FrameworkEvent {
  /** FrameworkEventName 或应用自定义事件名（非 steer. 前缀） */
  name: string;
  /** 来源应用 manifest id（宿主断言） */
  appId: string;
  /** 来源 sheet（进程内） */
  sheetId?: string;
  /** 来源频道地址（sidecar） */
  address?: string;
  /** 可缺省人话（框架级字段：宿主只展示不解释） */
  summary?: string;
  /** 宿主入口盖戳 epoch ms */
  time: number;
  /** 不透明 */
  data?: Record<string, unknown>;
}

/** sidecar → 宿主：/host event op（键序 op, address, name, summary, data；只带在场键）。 */
export interface EventOpOptions {
  address?: string;
  summary?: string;
  data?: Record<string, unknown>;
}

export interface EventOp {
  op: "event";
  address?: string;
  name: string;
  summary?: string;
  data?: Record<string, unknown>;
}

/**
 * `/host` event op 的构造：键序即线协议键序（op, address, name, summary,
 * data），只带在场的键。口径照 `channelStateOp`：address 缺省或空串不带；
 * summary 仅 defined 带；data defined 且非空对象才带（空对象视同不在场）。
 * time 不上线：宿主入口盖戳。
 */
export function eventOp(name: string, opts: EventOpOptions = {}): EventOp {
  const op: EventOp = {
    op: "event",
    ...(opts.address !== undefined && opts.address !== "" ? { address: opts.address } : {}),
    name,
  };
  if (opts.summary !== undefined) op.summary = opts.summary;
  if (opts.data !== undefined && Object.keys(opts.data).length > 0) op.data = opts.data;
  return op;
}