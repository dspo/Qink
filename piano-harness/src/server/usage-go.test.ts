/**
 * usage.go 测试（docs/piano-protocol.md §4/§12）：faux fetch、零网络。
 * 钉：200 解析三窗、403 → no-go、401 → http-401、网络失败 → unavailable、
 * 无凭据 → no-credential、2xx 形状不合 → invalid-response、op 路由带注入 fetch。
 */

import { describe, expect, test } from "bun:test";
import type { Credential } from "@earendil-works/pi-ai";
import { MemoryCredentialStore } from "../credentials";
import { handleProcessRequest, type ProcessDeps } from "./process";
import { fetchGoUsage, OPENCODE_GO_PROVIDER_ID, type FetchLike, type GoUsageReply } from "./usage-go";

/** bun 默认单测 5s；这里都是纯内存，5s 足够，但保持与服务测试同一上限口径。 */
const testWithTimeout = (name: string, fn: () => void | Promise<void>): void => {
  test(name, fn, 60_000);
};

async function storeWith(credential: Credential | undefined): Promise<MemoryCredentialStore> {
  const store = new MemoryCredentialStore();
  if (credential !== undefined) {
    await store.modify(OPENCODE_GO_PROVIDER_ID, async () => credential);
  }
  return store;
}

/** 固定应答的 faux fetch；记录收到的 Authorization（bearer 断言用）。 */
function fauxFetch(status: number, body?: unknown): { fetch: FetchLike; authHeader: () => string | undefined } {
  let seenAuthorization: string | undefined;
  const fetch: FetchLike = async (input, init) => {
    seenAuthorization = new Headers(init?.headers).get("Authorization") ?? undefined;
    expect(input).toContain("/zen/go/v1/usage");
    return new Response(body === undefined ? undefined : JSON.stringify(body), { status });
  };
  return { fetch, authHeader: () => seenAuthorization };
}

const OK_BODY = {
  usage: {
    rolling: { percent: 42.5, limited: false, resetsAt: "2026-12-29T18:00:00Z" },
    weekly: { percent: 12, limited: false, resetsAt: "2027-01-01T00:00:00Z" },
    monthly: { percent: 3, limited: true, resetsAt: "2027-01-15T00:00:00Z" },
  },
};

describe("usage.go", () => {
  testWithTimeout("200：解析 rolling/weekly/monthly，bearer 来自 api_key 凭据", async () => {
    const credentials = await storeWith({ type: "api_key", key: "oc-go-key" });
    const { fetch, authHeader } = fauxFetch(200, OK_BODY);
    const reply = await fetchGoUsage(credentials, { fetch, origin: "https://console.test" }, () => 1_700_000_000_000);
    expect(reply.available).toBe(true);
    expect(reply.reason).toBeUndefined();
    expect(reply.rolling).toEqual({ percent: 42.5, limited: false, resetsAt: "2026-12-29T18:00:00Z" });
    expect(reply.weekly?.percent).toBe(12);
    expect(reply.monthly?.limited).toBe(true);
    expect(reply.fetchedAt).toBe(1_700_000_000_000);
    expect(authHeader()).toBe("Bearer oc-go-key");
  });

  testWithTimeout("oauth 凭据取 access；缺窗的 2xx 也能 available", async () => {
    const credentials = await storeWith({ type: "oauth", refresh: "r", access: "token-abc", expires: 0 });
    const { fetch, authHeader } = fauxFetch(200, { usage: { rolling: { percent: 0, limited: false } } });
    const reply = await fetchGoUsage(credentials, { fetch, origin: "https://console.test" });
    expect(reply.available).toBe(true);
    expect(reply.rolling).toEqual({ percent: 0, limited: false });
    expect(reply.weekly).toBeUndefined();
    expect(authHeader()).toBe("Bearer token-abc");
  });

  testWithTimeout("403 → no-go（无 Go 订阅）；401 → http-401", async () => {
    const credentials = await storeWith({ type: "api_key", key: "k" });
    const forbidden = await fetchGoUsage(credentials, { fetch: fauxFetch(403).fetch, origin: "https://console.test" });
    expect(forbidden.available).toBe(false);
    expect(forbidden.reason).toBe("no-go");
    const unauthorized = await fetchGoUsage(credentials, { fetch: fauxFetch(401).fetch, origin: "https://console.test" });
    expect(unauthorized.available).toBe(false);
    expect(unauthorized.reason).toBe("http-401");
  });

  testWithTimeout("网络失败/超时 → unavailable；无凭据 → no-credential；坏形状 → invalid-response", async () => {
    const credentials = await storeWith({ type: "api_key", key: "k" });
    const broken: FetchLike = async () => {
      throw new Error("连接失败");
    };
    const unavailable = await fetchGoUsage(credentials, { fetch: broken, origin: "https://console.test" });
    expect(unavailable.available).toBe(false);
    expect(unavailable.reason).toBe("unavailable");
    const noCredential = await fetchGoUsage(await storeWith(undefined), { fetch: fauxFetch(200, OK_BODY).fetch, origin: "https://console.test" });
    expect(noCredential.available).toBe(false);
    expect(noCredential.reason).toBe("no-credential");
    const invalid = await fetchGoUsage(credentials, { fetch: fauxFetch(200, { unexpected: true }).fetch, origin: "https://console.test" });
    expect(invalid.available).toBe(false);
    expect(invalid.reason).toBe("invalid-response");
  });

  testWithTimeout("op 路由：usage.go 走 ProcessDeps.goUsage 的注入 fetch", async () => {
    const credentials = await storeWith({ type: "api_key", key: "routed" });
    const { fetch } = fauxFetch(200, OK_BODY);
    // usage.go 只碰 credentials 与 goUsage；其余依赖桩（不参与本 op）
    const deps = {
      credentials,
      goUsage: { fetch, origin: "https://console.test" },
      log: () => undefined,
    } as unknown as ProcessDeps;
    const reply = JSON.parse((await handleProcessRequest(deps, JSON.stringify({ op: "usage.go", id: 7 })))!) as Record<string, unknown>;
    expect(reply.ok).toBe(true);
    const usage = reply as unknown as GoUsageReply;
    expect(usage.available).toBe(true);
    expect(usage.rolling?.percent).toBe(42.5);
  });
});
