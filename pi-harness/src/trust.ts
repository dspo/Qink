/**
 * 项目信任判定，照搬我们自己的 /pi-harness/src/pi/trust.ts，去掉
 * elicitation 一支（本阶段没有向用户提问的通道）。
 *
 * 判定顺序（CLI dist/core/project-trust.js 的公开输入复刻）：
 *   1. 没有需要信任的项目资源 → 信任库里已保存的决定，否则信任
 *   2. 扩展的 project_trust 处理器（第一个明确 yes/no 的生效）
 *   3. ~/.pi/agent/trust.json 里已保存的决定
 *   4. defaultProjectTrust：always / never
 *   5. 需要询问而没有界面 → 未信任（headless 行为）
 */

import {
  hasTrustRequiringProjectResources,
  ProjectTrustStore,
  SettingsManager,
  type LoadExtensionsResult,
  type ProjectTrustContext,
  type ProjectTrustEvent,
  type ProjectTrustEventResult,
  type ProjectTrustHandler,
} from "@earendil-works/pi-coding-agent";

export type TrustSource = "no-resources" | "extension" | "store" | "default" | "no-ui";

export interface TrustDecision {
  /** 项目里有需要信任判定的 `.pi`/`.agents` 资源 */
  required: boolean;
  trusted: boolean;
  source: TrustSource;
}

export interface ResolveTrustOptions {
  cwd: string;
  agentDir: string;
  /** 装载器的预信任扩展集；project_trust 处理器优先决定 */
  extensionsResult?: LoadExtensionsResult;
  log?: (line: string) => void;
}

/**
 * 复刻 CLI 的 emitProjectTrustEvent：第一个返回 yes/no 的处理器生效；
 * undecided 落到下一层；处理器出错记日志跳过。
 */
async function extensionTrustDecision(options: ResolveTrustOptions): Promise<ProjectTrustEventResult | undefined> {
  const extensionsResult = options.extensionsResult;
  if (!extensionsResult) return undefined;
  const event: ProjectTrustEvent = { type: "project_trust", cwd: options.cwd };
  const context: ProjectTrustContext = {
    cwd: options.cwd,
    mode: "rpc",
    hasUI: false,
    // headless：处理器可以编程决定，但这里没有给用户看的界面
    ui: {
      select: async () => undefined,
      confirm: async () => false,
      input: async () => undefined,
      notify: (message: string) => options.log?.(`extension trust: ${message}`),
    },
  } as ProjectTrustContext;
  for (const extension of extensionsResult.extensions) {
    const handlers = extension.handlers.get("project_trust") as ProjectTrustHandler[] | undefined;
    for (const handler of handlers ?? []) {
      try {
        const result = await handler(event, context);
        if (result.trusted !== "undecided") return result;
      } catch (failure) {
        options.log?.(`extension ${extension.path} project_trust failed: ${String(failure)}`);
      }
    }
  }
  return undefined;
}

/**
 * 决定 cwd 的项目资源能否加载。判定走到「需要询问而没有界面」时按未信任
 * 处理（本阶段无询问通道），由调用方向 stderr 说明。
 */
export async function resolveProjectTrust(options: ResolveTrustOptions): Promise<TrustDecision> {
  const { cwd, agentDir, log } = options;
  const store = new ProjectTrustStore(agentDir);
  const required = hasTrustRequiringProjectResources(cwd);
  const saved = store.get(cwd);

  // 1. 没有需要信任的资源：用已保存的决定，没有就信任
  if (!required) {
    return { required: false, trusted: saved ?? true, source: saved === null ? "no-resources" : "store" };
  }
  // 2. 扩展的 project_trust 处理器
  const decision = await extensionTrustDecision(options);
  if (decision) {
    const trusted = decision.trusted === "yes";
    if (decision.remember === true) store.set(cwd, trusted);
    return { required: true, trusted, source: "extension" };
  }
  // 3. 信任库里已保存的决定
  if (saved !== null) {
    return { required: true, trusted: saved, source: "store" };
  }
  // 4. defaultProjectTrust 的 always / never
  const bootstrap = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
  const defaultTrust = bootstrap.getDefaultProjectTrust();
  if (defaultTrust === "always") return { required: true, trusted: true, source: "default" };
  if (defaultTrust === "never") return { required: true, trusted: false, source: "default" };
  // 5. 需要询问而没有界面：未信任（headless 行为）
  log?.(`project ${cwd} needs trust; no client UI is attached, running untrusted`);
  return { required: true, trusted: false, source: "no-ui" };
}
