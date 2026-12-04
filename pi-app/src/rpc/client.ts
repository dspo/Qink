/**
 * Pi RPC 客户端：桥上的一行按形状分流（docs/pi-harness-protocol.md §3.2）。
 * - type 为 "response" 的是应答：按命令 id 配对（每条需要应答的命令带字符串 id）。
 * - type 为 "extension_ui_request" 的是界面请求：select/confirm/input/editor 需要
 *   应答，notify/setStatus/setTitle/setWidget/set_editor_text 是通知，都交给上层。
 * - 其余是事件（ZuJsonAgentSessionEvent：Pi 原生事件 + message_update 的 Zu 扩展）。
 * 超时语义：Pi 的 RPC 本身没有超时，未决命令的失败来自桥的三个失败信号
 * （backendExited / openFailed / pendingDropped），由 failPending 显式传导。
 * 页面侧另有自己的超时（快照命令）：到点经 expire(id) 把未决条目摘掉，
 * 晚到的应答因找不到条目被忽略——条目不摘会一直占着 pending 表。
 */
import type {
  RpcCommand,
  RpcExtensionUIRequest,
  RpcExtensionUIResponse,
  RpcResponse,
  ZuCommand,
  ZuJsonAgentSessionEvent,
} from "@steer/pi-contracts";

export interface RpcTransport {
  send(line: string): void;
}

export interface RpcClientHooks {
  /** 应答与界面请求之外的行：事件（未知类型由上层自行忽略，不报错） */
  onEvent: (event: ZuJsonAgentSessionEvent) => void;
  /** 界面请求（含通知类，上层分辨） */
  onUiRequest: (request: RpcExtensionUIRequest) => void;
}

/** 未决命令失败的显式原因 */
export type RpcFailureKind = "backendExited" | "openFailed" | "pendingDropped" | "response";

export class RpcFailure extends Error {
  constructor(
    readonly kind: RpcFailureKind,
    message: string,
  ) {
    super(message);
  }
}

interface PendingCall {
  resolve: (response: RpcResponse) => void;
  reject: (failure: RpcFailure) => void;
}

export class RpcClient {
  private seq = 0;
  private pending = new Map<string, PendingCall>();

  constructor(
    private readonly transport: RpcTransport,
    private readonly hooks: RpcClientHooks,
  ) {}

  /** 发命令：补上配对 id，应答原样带回（docs/pi-harness-protocol.md §5）。
   * `_zu/*` 扩展命令与 Pi 信纸走同一条桥（§4.3），所以都收。 */
  request(command: RpcCommand | ZuCommand): Promise<RpcResponse> {
    const id = command.id ?? String(++this.seq);
    return new Promise<RpcResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.transport.send(JSON.stringify({ ...command, id }));
    });
  }

  /** 界面应答：按请求自带的 id 回，不占命令 id 的空间 */
  respondUi(response: RpcExtensionUIResponse): void {
    this.transport.send(JSON.stringify(response));
  }

  /** 一条从桥上收到的行；畸形行丢弃，不让管道失步 */
  handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    const type = (parsed as { type?: unknown }).type;
    if (typeof type !== "string") return; // 没有形状的行丢弃
    if (type === "response") {
      this.deliverResponse(parsed as RpcResponse);
      return;
    }
    if (type === "extension_ui_request") {
      this.hooks.onUiRequest(parsed as RpcExtensionUIRequest);
      return;
    }
    // 其余都是事件；未知的事件类型交上层忽略
    this.hooks.onEvent(parsed as ZuJsonAgentSessionEvent);
  }

  /** 桥的失败信号传导：所有未决命令显式失败 */
  failPending(kind: RpcFailureKind, message: string): void {
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const call of waiting) call.reject(new RpcFailure(kind, message));
  }

  /**
   * 页面侧超时：把一条未决命令从表里摘掉（返回是否摘到）。Promise 本身
   * 保持未决——调用方已用 race 自行结算；晚到的应答因找不到条目被忽略。
   */
  expire(id: string): boolean {
    return this.pending.delete(id);
  }

  private deliverResponse(response: RpcResponse): void {
    const id = response.id;
    if (id === undefined) return;
    const call = this.pending.get(id);
    if (!call) return;
    this.pending.delete(id);
    if (response.success) {
      call.resolve(response);
    } else {
      const error = (response as { error?: string }).error;
      call.reject(new RpcFailure("response", error || `命令失败（${response.command}）`));
    }
  }
}
