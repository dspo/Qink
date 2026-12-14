/**
 * 样板页的 mock 后端：仓库的脚本化 Pi 测试后端（script/scripted-pi-harness.mjs）
 * 在页面进程内跑一份——剧本、线上形状、启动握手与 node 进程那种用法是同一份
 * 代码。页面侧（桥、RPC、store、组件）一行不改：样板页里跑的就是产品页面。
 *
 * 握手照宿主（dev/harness-server.mjs 与 PiSessionLink）的次序：页面先绑定并订阅，
 * 之后才 hello → 校验协议版本 → open → 进度两阶段 → open ok 放行排队的页面命令。
 * 附着进度因此是活到达的（新会话的加载屏有播报可画），与真机新开会话同形。
 *
 * 仅开发可见：createHarness 经动态 import 取，生产构建整棵摇掉。
 */
import { FakeSessionBridge } from "../../bridge/fake";
import type { BootState } from "../../bridge/types";

/** 脚本化后端的进程内入口（createHarness 的返回形状，见该文件末尾） */
interface ScriptedHarness {
  handleFrame(route: string, letter: string): void;
  disposeAll(): void;
}

const PROCESS_ROUTE = "/process";
const SESSION_ROUTE_PREFIX = "/sessions/";
/** 与 contracts/src/frame.ts 的 PROTOCOL_VERSION 一致（2 = 附着进度通知） */
const PROTOCOL_VERSION = 2;

type ControlMessage = Record<string, unknown>;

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
   * 收（事实流回放不到新会话的那两阶段）。可重复调：已有会话上的 open 幂等，
   * 在途一轮会按序重放
   */
  attach(): Promise<void>;
  /** 后端收尾：释放全部会话与镜像（定时器随之摘除） */
  dispose(): void;
}

export interface MockBackendOptions {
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
    createHarness: (emit: (route: string, line: string) => void) => ScriptedHarness;
  };
  const bridge = new MockSessionBridge(options.sessionId, options.cwd);
  const route = `${SESSION_ROUTE_PREFIX}${options.sessionId}`;
  /** 控制面最近一条应答：handleControl 在 handleFrame 返回前同步发出 */
  let controlReply: ControlMessage | null = null;

  const harness = mod.createHarness((emittedRoute, line) => {
    if (emittedRoute === route) {
      bridge.pushLine(line);
      return;
    }
    if (emittedRoute !== PROCESS_ROUTE) return;
    let message: ControlMessage;
    try {
      message = JSON.parse(line) as ControlMessage;
    } catch {
      return;
    }
    if (message.op === "progress") {
      // 与宿主同形：去掉 op / id，余下就是 BootState
      const { op: _op, id: _id, ...state } = message;
      bridge.emitBootProgress(state as BootState);
      return;
    }
    controlReply = message;
  });

  /** 发一条控制面帧并取它的应答（同步） */
  const control = (payload: ControlMessage): ControlMessage | null => {
    controlReply = null;
    harness.handleFrame(PROCESS_ROUTE, JSON.stringify(payload));
    return controlReply;
  };

  return {
    bridge,
    async attach() {
      const hello = control({ op: "hello" });
      if (hello?.protocolVersion !== PROTOCOL_VERSION) {
        bridge.emitOpenFailed(`协议版本不符：后端 ${String(hello?.protocolVersion)}，期望 ${PROTOCOL_VERSION}`);
        return;
      }
      if (options.attachDelayMs) await new Promise((resolve) => setTimeout(resolve, options.attachDelayMs));
      const opened = control({
        op: "open",
        id: options.sessionId,
        cwd: options.cwd,
        ...(options.loadoutFinal ? { loadoutFinal: true } : {}),
      });
      if (opened?.ok !== true) {
        bridge.emitOpenFailed(String(opened?.error ?? "open 失败"));
        return;
      }
      // 就绪：open 之前排队的页面命令按序放行，之后来的直接投递
      const pending = bridge.queue;
      bridge.queue = [];
      bridge.deliver = (line) => harness.handleFrame(route, line);
      for (const entry of pending) bridge.deliver(entry);
    },
    dispose() {
      bridge.deliver = null;
      bridge.queue = [];
      harness.disposeAll();
    },
  };
}
