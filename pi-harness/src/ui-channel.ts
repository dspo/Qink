/**
 * 对话类界面请求的通道（docs/pi-harness-protocol.md §3.5）。
 *
 * 单独成文件只为一件事：项目信任的判定发生在 `assembleServices` 期间、会话
 * 对象建立之前，却要经 `ui.confirm` 问用户。通道因此与会话实例解耦——
 * `attach` 一开始就建它并登记，复用器在附着期间把 `extension_ui_response`
 * 直接投进来（`deliverAttachUIResponse`，mux.ts 调用），附着完成后同一个
 * 通道交给 runtime 继续用。否则 attach 等应答、应答在复用器的排队表里等
 * attach，互锁。
 *
 * 线上形状一个字段不改：请求 `{ type:"extension_ui_request", id, method, … }`，
 * 应答 `{ type:"extension_ui_response", id, value|confirmed|cancelled }`。
 */

interface PendingDialog {
  request: Record<string, unknown>;
  resolve: (response: Record<string, unknown>) => void;
  timer?: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

export interface UIDialogOptions {
  timeout?: number;
  signal?: AbortSignal;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export class UIDialogChannel {
  private readonly pending = new Map<string, PendingDialog>();
  private seq = 0;

  constructor(
    private readonly out: (line: string) => void,
    private readonly log: (line: string) => void,
    private readonly label = "runtime",
  ) {}

  /** 未决请求数（休眠判定用：有未决请求时不休眠）。 */
  get pendingCount(): number {
    return this.pending.size;
  }

  /** 未决的对话类请求（open 幂等时重发，页面重载后找回）。 */
  pendingRequests(): unknown[] {
    return [...this.pending.values()].map((pending) => pending.request);
  }

  /**
   * 发一条需要应答的请求并等应答；timeout/signal 到点按取消结算。
   * 调用方传了 timeout 就写进请求（与 Pi 自带 RPC 模式一致）：页面重载后
   * 靠它知道这枚请求还剩多长寿命；没传就不带。
   */
  dialog(method: string, params: Record<string, unknown>, opts?: UIDialogOptions): Promise<Record<string, unknown>> {
    return new Promise((resolve) => {
      const id = `ui-${++this.seq}`;
      const request = {
        type: "extension_ui_request",
        id,
        method,
        ...params,
        ...(opts?.timeout !== undefined ? { timeout: opts.timeout } : {}),
      };
      const pending: PendingDialog = { request, resolve, ...(opts?.signal ? { signal: opts.signal } : {}) };
      const cancel = () => this.settle(id, { type: "extension_ui_response", id, cancelled: true });
      if (opts?.timeout !== undefined && opts.timeout > 0) {
        pending.timer = setTimeout(cancel, opts.timeout);
      }
      if (opts?.signal) {
        if (opts.signal.aborted) {
          resolve({ type: "extension_ui_response", id, cancelled: true });
          return;
        }
        pending.onAbort = cancel;
        opts.signal.addEventListener("abort", cancel, { once: true });
      }
      this.pending.set(id, pending);
      this.out(JSON.stringify(request));
    });
  }

  /** 通知类请求：不需要应答，但线上类型要求带 id。 */
  notify(method: string, params: Record<string, unknown>): void {
    const id = `ui-${++this.seq}`;
    this.out(JSON.stringify({ type: "extension_ui_request", id, method, ...params }));
  }

  /**
   * 按 id 结算一条应答。返回 false 表示 id 不认识（晚到、已结算，或属于别的
   * 通道）；调用方据此决定要不要记日志，不重复结算。
   */
  settle(id: string, response: Record<string, unknown>): boolean {
    const pending = this.pending.get(id);
    if (!pending) return false;
    if (pending.timer) clearTimeout(pending.timer);
    if (pending.signal && pending.onAbort) {
      pending.signal.removeEventListener("abort", pending.onAbort);
    }
    this.pending.delete(id);
    pending.resolve(response);
    return true;
  }

  /** 释放：不留挂着的定时器与中止监听（挂起的 Promise 随会话一起作废）。 */
  dispose(): void {
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      if (pending.signal && pending.onAbort) {
        pending.signal.removeEventListener("abort", pending.onAbort);
      }
    }
    this.pending.clear();
  }

  /** 解析一条入站行并按 id 结算；不是本通道可识别的应答时返回 false。 */
  handleResponse(letter: string): boolean {
    let response: unknown;
    try {
      response = JSON.parse(letter);
    } catch {
      this.log(`[${this.label}] extension_ui_response 不是合法 JSON`);
      return false;
    }
    if (!isRecord(response) || response.type !== "extension_ui_response") return false;
    const id = typeof response.id === "string" ? response.id : undefined;
    if (!id) {
      this.log(`[${this.label}] extension_ui_response 缺少 id`);
      return false;
    }
    return this.settle(id, response);
  }
}

/** 附着期间登记中的通道：会话 id → 通道。 */
const attachingChannels = new Map<string, UIDialogChannel>();

/**
 * 登记附着期间的通道；返回注销函数。同一会话重复登记时后者覆盖——复用器
 * 对同一会话的 attach 已去重，这里只防并发重入。
 */
export function registerAttachChannel(sessionId: string, channel: UIDialogChannel): () => void {
  attachingChannels.set(sessionId, channel);
  return () => {
    if (attachingChannels.get(sessionId) === channel) attachingChannels.delete(sessionId);
  };
}

/**
 * 复用器在附着期间收到应答时先试这里：只吞 `extension_ui_response`（且 id
 * 属于登记中的通道），其余信纸返回 false 继续排队。没有这一步，信任询问
 * 的应答永远送不到 attach 里的等待者。
 */
export function deliverAttachUIResponse(sessionId: string, letter: string): boolean {
  const channel = attachingChannels.get(sessionId);
  if (!channel) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(letter);
  } catch {
    return false;
  }
  if (!isRecord(parsed) || parsed.type !== "extension_ui_response") return false;
  return channel.handleResponse(letter);
}
