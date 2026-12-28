/**
 * 登录流注册表：`login.start` 经 pi-ai `Models.login(provider, method, interaction)`
 * 驱动 provider 自有的登录流程；prompt / notify 原样转成契约的
 * `login.prompt` / `login.notify` 事件（§4），宿主以 `login.answer` 应答、
 * `login.cancel` 中止（AbortController 打断 interaction，provider 流程随之退场）。
 *
 * 终态事件 `login.done`：成功 `{ok:true}`；失败 `{ok:false, error:{name,message}}`。
 * 宿主发起的 cancel 不发 done（取消是宿主自己请求的）。这是契约 §4 的补充
 * （见 docs/piano-protocol.md 同节），没有它宿主无从知道流程何时终结。
 */

import type { AuthEvent, AuthPrompt, AuthType, Credential, Models } from "@earendil-works/pi-ai";

/** 推送回调：进程级事件的去处（汇的 /process emit）。 */
export type LoginPush = (event: object) => void;

interface PendingPrompt {
  readonly resolve: (value: string) => void;
  readonly reject: (error: Error) => void;
}

interface ActiveFlow {
  readonly loginId: string;
  readonly controller: AbortController;
  readonly pending: Map<string, PendingPrompt>;
  /** 宿主已取消：终态不再推送（宿主自己发起的）。 */
  cancelled: boolean;
  promptCounter: number;
}

export class LoginRegistry {
  private readonly flows = new Map<string, ActiveFlow>();
  private counter = 0;

  /** 在场的 loginId（测试用）。 */
  has(loginId: string): boolean {
    return this.flows.has(loginId);
  }

  /** 发起一次登录：立即返回 loginId，流程异步推进（prompt/notify 事件推送）。 */
  start(models: Models, provider: string, method: AuthType, push: LoginPush): string {
    const loginId = `login-${++this.counter}`;
    const controller = new AbortController();
    const flow: ActiveFlow = {
      loginId,
      controller,
      pending: new Map(),
      cancelled: false,
      promptCounter: 0,
    };
    this.flows.set(loginId, flow);

    const finish = (error: unknown): void => {
      if (this.flows.get(loginId) !== flow) return;
      this.flows.delete(loginId);
      for (const pending of flow.pending.values()) {
        pending.reject(new Error("登录流程已结束"));
      }
      flow.pending.clear();
      if (flow.cancelled) return; // 宿主发起的取消：不再推终态
      if (error === undefined) {
        push({ event: "login.done", loginId, ok: true });
        return;
      }
      push({
        event: "login.done",
        loginId,
        ok: false,
        error: { name: error instanceof Error ? error.name : "Error", message: error instanceof Error ? error.message : String(error) },
      });
    };

    const interaction = {
      signal: controller.signal,
      prompt: (prompt: AuthPrompt): Promise<string> => {
        const promptId = `p${++flow.promptCounter}`;
        // signal 是流程内部对象，不上线（契约的 prompt 形状没有它）
        const { signal: _signal, ...wirePrompt } = prompt;
        push({ event: "login.prompt", loginId, promptId, prompt: wirePrompt });
        return new Promise<string>((resolve, reject) => {
          flow.pending.set(promptId, { resolve, reject });
        });
      },
      notify: (notifyEvent: AuthEvent): void => {
        // 契据原样命名应为 event，但事件名与负载同名在 JSON 上是重复键（后者
        // 胜出，事件名丢失）——负载键改叫 notify（契约 §4 已随本次实现订正）
        push({ event: "login.notify", loginId, notify: notifyEvent });
      },
    };

    // 流程异步推进；start 立即应答 loginId。provider 抛错走 login.done(ok:false)。
    void models
      .login(provider, method, interaction)
      .then((_credential: Credential) => finish(undefined))
      .catch((error: unknown) => finish(error));
    return loginId;
  }

  /** 应答一个 prompt；loginId/promptId 不认识时返回 false。 */
  answer(loginId: string, promptId: string, value: string): boolean {
    const flow = this.flows.get(loginId);
    const pending = flow?.pending.get(promptId);
    if (flow === undefined || pending === undefined) return false;
    flow.pending.delete(promptId);
    pending.resolve(value);
    return true;
  }

  /** 中止一次登录：打断 interaction 与 provider 流程；返回是否认识该 loginId。 */
  cancel(loginId: string): boolean {
    const flow = this.flows.get(loginId);
    if (flow === undefined) return false;
    flow.cancelled = true;
    flow.controller.abort();
    for (const pending of flow.pending.values()) {
      pending.reject(new Error("登录已取消"));
    }
    flow.pending.clear();
    this.flows.delete(loginId);
    return true;
  }
}
