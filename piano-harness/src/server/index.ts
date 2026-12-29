/**
 * Piano 协议服务（docs/piano-protocol.md）：进程级 op（§4，`/process`）与频道
 * op（§5–§6，频道地址）的纯进程内实现——不碰 stdio。stdio 适配层（src/main.ts）
 * 把 createSidecarHost 的回调接到本对象上；单元测试直接驱动。
 *
 * 出站形状：
 *   - handleControl 返回应答行（写 /process）；`undefined` = 本服务不复答
 *     （hello 由 sidecar-sdk 编排）。
 *   - 频道应答与全部推送（view / settled / login.* / report）经 `events` 汇
 *     （地址 = 频道地址或 /process），适配层订阅后按汇序写帧。
 */

import type { CredentialStore, Models } from "@earendil-works/pi-ai";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ChannelLayer } from "./channel";
import { createEventSink, type EventSink } from "./events";
import { LoginRegistry } from "./login";
import { ConversationKeyIndex } from "./meta";
import type { EconomizerAdmin, PianoHarness } from "../harness";
import { handleProcessRequest, reportEvent, type ProcessDeps } from "./process";

/** 服务面依赖：打开的 PianoHarness（models/credentials/images 由它带出）+ 可覆盖项。 */
export interface PianoServerOptions {
  /** 事件汇；缺省内部新建（stdio 适配层与测试都直接拿 server.events）。 */
  readonly events?: EventSink;
  /** economizer 管理面；缺省取 piano.economizer。 */
  readonly economizer?: EconomizerAdmin;
  /** selfcheck op 实现；缺省应答错误（测试注入桩，main.ts 注入完整自检）。 */
  readonly selfcheck?: () => Promise<Record<string, unknown>>;
  /** 模型集合；缺省 piano.models。 */
  readonly models?: Models;
  /** 凭据存储；缺省 piano.credentials。 */
  readonly credentials?: CredentialStore;
  /** 图片处理器；缺省 piano.images。 */
  readonly images?: ImageProcessor;
  /** 日志（stderr；stdout 只写协议帧）。 */
  readonly log?: (line: string) => void;
}

export interface PianoServer {
  /** `/process` 一帧 → 应答行（宿主写回 /process）；undefined = 不归本服务答。 */
  handleControl(payload: string): Promise<string | undefined>;
  /** 频道一帧：应答与推送经 events（地址 = 频道地址）。 */
  handleChannel(address: string, payload: string): Promise<void>;
  /** /host channel.open 的应用侧：登记频道（不附着）。 */
  openChannel(address: string): void;
  /** /host channel.close 的应用侧：脱离并注销。 */
  closeChannel(address: string): Promise<void>;
  /** 推送汇（stdio 适配层订阅）。 */
  readonly events: EventSink;
  /** 关闭全部频道（停 watch）；harness 本体归 openPianoHarness 的 close 管。 */
  close(): Promise<void>;
}

export function openPianoServer(piano: PianoHarness, options: PianoServerOptions = {}): PianoServer {
  const log = options.log ?? ((line: string) => console.error(`[piano-server] ${line}`));
  const events = options.events ?? createEventSink();
  const login = new LoginRegistry();
  const keys = new ConversationKeyIndex(piano.harness);
  const processDeps: ProcessDeps = {
    harness: piano.harness,
    models: options.models ?? piano.models,
    credentials: options.credentials ?? piano.credentials,
    login,
    keys,
    userDefaults: piano.userDefaults,
    catalogReport: piano.catalogReport,
    selfcheck: options.selfcheck ?? (async () => ({ ok: false, results: [], error: "selfcheck 未配置" })),
    economizer: options.economizer ?? piano.economizer,
    push: (event) => events.emit("/process", event),
    log,
  };
  const channels = new ChannelLayer({
    harness: piano.harness,
    models: options.models ?? piano.models,
    images: options.images ?? piano.images,
    keys,
    userDefaults: piano.userDefaults,
    sink: events,
    log,
  });
  return {
    events,
    handleControl: (payload: string) => handleProcessRequest(processDeps, payload),
    handleChannel: (address: string, payload: string) => channels.handle(address, payload),
    openChannel: (address: string) => channels.open(address),
    closeChannel: (address: string) => channels.close(address),
    close: async () => {
      for (const address of channels.listAddresses()) await channels.close(address);
    },
  };
}

/** report 事件接线：openPianoHarness 的 onReport 原样转成 {event:"report"}。 */
export function reportTo(events: EventSink): (report: Parameters<typeof reportEvent>[1]) => void {
  return (report) => reportEvent((event) => events.emit("/process", event), report);
}

/** 背景上下文出口（record-mock 复用）。 */
export const SERVER_CONTEXT = BACKGROUND_CONTEXT;
