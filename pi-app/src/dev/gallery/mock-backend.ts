/**
 * 样板页的 mock 后端：仓库的脚本化 Pi 测试后端（script/scripted-pi-harness.mjs）
 * 在页面进程内跑一份——剧本、线上形状、启动握手与 node 进程那种用法是同一份
 * 代码。页面侧（桥、RPC、store、组件）一行不改：样板页里跑的就是产品页面。
 *
 * 线协议 v3：帧 = 地址 + 空格 + 负载，地址就是频道地址（Pi 的会话 id），不再有
 * /sessions/ 前缀；频道 op 走 /host。握手照宿主（dev/harness-server.mjs 与宿主的
 * 频道面）的次序：页面先绑定并订阅，之后才 hello（/process）→ 校验协议版本 →
 * channel.open（/host，cwd 走 params）→ loading 两阶段（channel.state 的
 * data.boot）→ open ok 放行排队的页面命令。装载进度因此是活到达的（新会话的
 * 加载屏有播报可画），与真机新开会话同形。
 *
 * 仅开发可见：createHarness 经动态 import 取，生产构建整棵摇掉。
 */
import { FakeSessionBridge } from "../../bridge/fake";
import type { BootProgress } from "../../bridge/types";

/** 脚本化后端的进程内入口（createHarness 的返回形状，见该文件末尾） */
interface ScriptedHarness {
  handleFrame(address: string, letter: string): void;
  disposeAll(): void;
}

const PROCESS_ROUTE = "/process";
const HOST_ROUTE = "/host";
/** 与 contracts/src/frame.ts 的 PROTOCOL_VERSION 一致（3 = 频道化：地址即频道地址，频道 op 走 /host） */
const PROTOCOL_VERSION = 3;

type ControlMessage = Record<string, unknown>;

/** /host 上的 channel.state 通知：装载各阶段带 data.boot，运行态带 data.live（对宿主不透明） */
interface ChannelStateMessage extends ControlMessage {
  op: "channel.state";
  address: string;
  state: "loading" | "ready" | "running" | "waiting" | "error";
  summary?: string;
  lastActiveAt?: number;
  data?: { boot?: BootProgress; live?: Record<string, unknown> };
}

/** 样板页的桥：页面发的行转给进程内的后端（其余与测试假桥同形） */
class MockSessionBridge extends FakeSessionBridge {
  /** open 就绪前页面发出的行先在这里排队（宿主的 m_outQueue 同款） */
  queue: string[] = [];
  deliver: ((line: string) => void) | null = null;

  override send(jsonLine: string): void {
    super.send(jsonLine);
    if (this.deliver) this.deliver(jsonLine);
    else this.queue.push(jsonLine);
  }
}

export interface MockBackend {
  bridge: MockSessionBridge;
  /**
   * 走启动握手。页面要先 bindBridge 再调它——进度是活到达的，早于订阅就没人
   * 收（事实流回放不到新会话的那两阶段）。可重复调：已有频道上的 open 幂等，
   * 在途一轮会按序重放
   */
  attach(): Promise<void>;
  /** 后端收尾：释放全部会话与镜像（定时器随之摘除） */
  dispose(): void;
}

export interface MockBackendOptions {
  /** 频道地址（Pi 的会话 id）：数据面按它投递，/host 的 channel.open 也按它开 */
  sessionId: string;
  cwd: string;
  /**
   * hello 与 open 之间的人为停顿（毫秒）：真机冷启动有进程拉起与目录装载，
   * 进程内后端是瞬时的——加载屏与播报要看得见，靠它放慢。缺省 0
   */
  attachDelayMs?: number;
  /**
   * 装载按定稿给（editable=false）：样板页的富转录会话是既成事实的对话，首条
   * 消息早已受理。缺省照后端语义——首条 prompt 受理才定稿（新会话是编辑态）
   */
  loadoutFinal?: boolean;
}

/** 起一个进程内的脚本化后端；握手由返回的 attach 发起（见其注释里的次序） */
export async function createMockBackend(options: MockBackendOptions): Promise<MockBackend> {
  // .mjs 没有类型声明；这里只用到 createHarness
  // @ts-expect-error -- 仓库根的脚本化后端，故意不进 pi-app 的依赖图
  const mod = (await import("../../../../script/scripted-pi-harness.mjs")) as {
    createHarness: (emit: (address: string, line: string) => void) => ScriptedHarness;
  };
  // 会话身份 = 频道地址（桥即地址）；cwd 只随 channel.open 的参数走，不随桥
  const bridge = new MockSessionBridge(options.sessionId);
  const address = options.sessionId;
  /** 控制路由 / 宿主路由最近一条应答：后端在 handleFrame 返回前同步发出 */
  let reply: ControlMessage | null = null;

  const harness = mod.createHarness((emitted, line) => {
    if (emitted === address) {
      bridge.pushLine(line);
      return;
    }
    if (emitted !== HOST_ROUTE) return;
    let message: ControlMessage;
    try {
      message = JSON.parse(line) as ControlMessage;
    } catch {
      return;
    }
    if (message.op === "channel.state") {
      // 装载各阶段照宿主同形：state "loading" 的 data.boot 就是 BootState，喂桥的
      // bootState（真桥 host.ts 也只认 loading 活态；运行态随行的保留 boot 不算新阶段，
      // 转发会让 bootPhases 重复追加）；运行态（data.live）的页面消费面这里不转发
      const state = (message as ChannelStateMessage & { state?: unknown }).state;
      const boot = state === "loading" ? (message as ChannelStateMessage).data?.boot : undefined;
      if (boot) bridge.emitBootProgress(boot);
      return;
    }
    reply = message;
  });

  /** 发一帧到控制/宿主路由并取它的应答（同步） */
  const request = (route: string, payload: ControlMessage): ControlMessage | null => {
    reply = null;
    harness.handleFrame(route, JSON.stringify(payload));
    return reply;
  };

  return {
    bridge,
    async attach() {
      const hello = request(PROCESS_ROUTE, { op: "hello" });
      if (hello?.protocolVersion !== PROTOCOL_VERSION) {
        bridge.emitOpenFailed(`协议版本不符：后端 ${String(hello?.protocolVersion)}，期望 ${PROTOCOL_VERSION}`);
        return;
      }
      if (options.attachDelayMs) await new Promise((resolve) => setTimeout(resolve, options.attachDelayMs));
      const opened = request(HOST_ROUTE, {
        op: "channel.open",
        address,
        params: { cwd: options.cwd, ...(options.loadoutFinal ? { loadoutFinal: true } : {}) },
      });
      if (opened?.ok !== true) {
        bridge.emitOpenFailed(String(opened?.error ?? "open 失败"));
        return;
      }
      // 就绪：open 之前排队的页面命令按序放行，之后来的直接投递（地址就是会话 id）
      const pending = bridge.queue;
      bridge.queue = [];
      bridge.deliver = (line) => harness.handleFrame(address, line);
      for (const entry of pending) bridge.deliver(entry);
    },
    dispose() {
      bridge.deliver = null;
      bridge.queue = [];
      harness.disposeAll();
    },
  };
}
