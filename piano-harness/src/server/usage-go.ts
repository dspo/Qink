/**
 * usage.go（docs/piano-protocol.md §4/§12）：用存储的 opencode-go 凭据读 Go 订阅
 * 的用量（opencode 端点 `GET {origin}/zen/go/v1/usage`，bearer 认证）。
 *
 * - 凭据：api_key 取 `key`，oauth 取 `access`（CredentialStore.read）；都没有 →
 *   `no-credential`。
 * - 403 = 无 Go 订阅 → `no-go`；其余非 2xx → `http-<status>`；网络/超时 →
 *   `unavailable`；2xx 但响应形状不合 → `invalid-response`。
 * - opencode 还带 `x-opencode-org-id` 头；我们没有 org id，先不带试（凭据元数据
 *   也无 org id 可补，不重试）。
 * - fetch 可注入（测试 faux，绝不真打网络）；origin 可经
 *   `STEER_OPENCODE_CONSOLE_ORIGIN` 覆盖（测试），缺省 https://opencode.ai。
 */

import type { CredentialStore } from "@earendil-works/pi-ai";
import { isRecord } from "./util";

/** opencode-go 凭据在 CredentialStore 里的 provider id。 */
export const OPENCODE_GO_PROVIDER_ID = "opencode-go";

const DEFAULT_CONSOLE_ORIGIN = "https://opencode.ai";

const USAGE_TIMEOUT_MS = 10_000;

/** 契约 §4 的一个用量窗。 */
export interface GoUsageWindow {
  percent: number;
  limited: boolean;
  resetsAt?: string;
}

/** 契约 §4 usage.go 的应答。 */
export interface GoUsageReply {
  available: boolean;
  reason?: string;
  rolling?: GoUsageWindow;
  weekly?: GoUsageWindow;
  monthly?: GoUsageWindow;
  fetchedAt: number;
}

/** 可注入的 fetch（测试 faux 用）。 */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** usage.go 的可注入项（ProcessDeps.goUsage；缺省真实 fetch + env origin）。 */
export interface GoUsageOptions {
  readonly fetch?: FetchLike;
  readonly origin?: string;
  readonly timeoutMs?: number;
}

/** console origin：env 覆盖优先（测试），缺省 opencode.ai。 */
export function opencodeConsoleOrigin(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.STEER_OPENCODE_CONSOLE_ORIGIN;
  return override !== undefined && override !== "" ? override : DEFAULT_CONSOLE_ORIGIN;
}

/** 从存储凭据取 bearer 令牌（api_key.key 或 oauth.access；无 → undefined）。 */
export async function goCredentialToken(credentials: CredentialStore): Promise<string | undefined> {
  const credential = await credentials.read(OPENCODE_GO_PROVIDER_ID).catch(() => undefined);
  if (credential === undefined) return undefined;
  if (credential.type === "api_key") {
    const key = credential.key;
    return typeof key === "string" && key !== "" ? key : undefined;
  }
  if (credential.type === "oauth") {
    const access = credential.access;
    return typeof access === "string" && access !== "" ? access : undefined;
  }
  return undefined;
}

/** 一个用量窗的线形状归一（形状不合 → undefined）。 */
function usageWindow(value: unknown): GoUsageWindow | undefined {
  if (!isRecord(value) || typeof value.percent !== "number") return undefined;
  return {
    percent: value.percent,
    limited: value.limited === true,
    ...(typeof value.resetsAt === "string" ? { resetsAt: value.resetsAt } : {}),
  };
}

/** usage.go 的实现（进程 op；无网络依赖注入即可测）。 */
export async function fetchGoUsage(credentials: CredentialStore, options: GoUsageOptions = {}, now: () => number = () => Date.now()): Promise<GoUsageReply> {
  const doFetch = options.fetch ?? fetch;
  const origin = (options.origin ?? opencodeConsoleOrigin()).replace(/\/+$/, "");
  const token = await goCredentialToken(credentials);
  if (token === undefined) return { available: false, reason: "no-credential", fetchedAt: now() };
  let response: Response;
  try {
    response = await doFetch(`${origin}/zen/go/v1/usage`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(options.timeoutMs ?? USAGE_TIMEOUT_MS),
    });
  } catch {
    return { available: false, reason: "unavailable", fetchedAt: now() };
  }
  if (response.status === 403) return { available: false, reason: "no-go", fetchedAt: now() };
  if (!response.ok) return { available: false, reason: `http-${response.status}`, fetchedAt: now() };
  // 2xx：解析 usage.{rolling,weekly,monthly}，每个 {percent, limited, resetsAt}
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { available: false, reason: "invalid-response", fetchedAt: now() };
  }
  const usage = isRecord(body) && isRecord(body.usage) ? body.usage : undefined;
  const rolling = usageWindow(usage?.rolling);
  const weekly = usageWindow(usage?.weekly);
  const monthly = usageWindow(usage?.monthly);
  if (rolling === undefined && weekly === undefined && monthly === undefined) {
    return { available: false, reason: "invalid-response", fetchedAt: now() };
  }
  return {
    available: true,
    ...(rolling !== undefined ? { rolling } : {}),
    ...(weekly !== undefined ? { weekly } : {}),
    ...(monthly !== undefined ? { monthly } : {}),
    fetchedAt: now(),
  };
}
