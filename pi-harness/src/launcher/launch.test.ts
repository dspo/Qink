/**
 * `zu launch` 的单测：argv 解析、选择三态（显式旗标 > TUI > settings 兜底）、
 * 凭据三态 × refresh 调用、子进程 env 组装、直连/pty 两条 spawn 路径的编排
 * （全部 mock，不真 spawn、不真进 TUI）。
 */

import { describe, expect, test } from "bun:test";
import type { CredentialState } from "./auth";
import type { LauncherConfig, LauncherProvider, Result } from "./source";
import {
  LaunchUsageError,
  buildChildEnv,
  parseLaunchArgv,
  resolveLaunchCredential,
  resolveLaunchSelection,
  runLaunch,
  type LaunchDeps,
} from "./launch";

function provider(id: string, models: string[] = ["m1"]): LauncherProvider {
  return { id, api: "anthropic-messages", models: models.map((m) => ({ id: m })) };
}

function config(providers: LauncherProvider[], settings: LauncherConfig["settings"] = {}): LauncherConfig {
  return { agentDir: "/tmp/launch-test-agent-dir", providers, settings, issues: [] };
}

const apiKey: CredentialState = { kind: "api-key", key: "sk-test", source: "auth-json" };

// ── parseLaunchArgv ─────────────────────────────────────────────────

describe("parseLaunchArgv", () => {
  test("旗标 + `--` 分割", () => {
    const args = parseLaunchArgv([
      "--pty",
      "--provider",
      "anthropic",
      "--model=m2",
      "--",
      "claude",
      "--continue",
    ]);
    expect(args).toMatchObject({
      pty: true,
      provider: "anthropic",
      model: "m2",
      agent: "claude",
      childArgv: ["claude", "--continue"],
    });
  });

  test("--agent 跳过 agent 选择；-S 是 --socket 别名", () => {
    expect(parseLaunchArgv(["--agent", "codex", "--pty", "-S", "/tmp/x.sock"]).agent).toBe("codex");
    expect(parseLaunchArgv(["--agent", "codex", "--pty", "-S", "/tmp/x.sock"]).socketPath).toBe("/tmp/x.sock");
  });

  test("`--` 后首元素非法 → exit 2 列合法值", () => {
    try {
      parseLaunchArgv(["--", "cursor", "--fast"]);
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(LaunchUsageError);
      expect((error as Error).message).toContain("claude, codex, copilot");
    }
  });

  test("--agent 非法值 → exit 2 列合法值", () => {
    expect(() => parseLaunchArgv(["--agent", "aider"])).toThrow(LaunchUsageError);
    expect(() => parseLaunchArgv(["--agent", "aider"])).toThrow("claude, codex, copilot");
  });

  test("--agent 与 -- <agent> 冲突 → exit 2", () => {
    expect(() => parseLaunchArgv(["--agent", "claude", "--", "codex"])).toThrow(/冲突/);
    // 一致则没问题
    expect(parseLaunchArgv(["--agent", "claude", "--", "claude", "-p"]).agent).toBe("claude");
  });

  test("--socket 不带 --pty → exit 2", () => {
    expect(() => parseLaunchArgv(["--socket", "/tmp/x.sock"])).toThrow(/--socket/);
  });

  test("未知旗标 / 缺值 / 位置参数 → exit 2", () => {
    expect(() => parseLaunchArgv(["--wat"])).toThrow(/unknown option/);
    expect(() => parseLaunchArgv(["--provider"])).toThrow(/needs a value/);
    expect(() => parseLaunchArgv(["claude"])).toThrow(/多余的位置参数/);
  });

  test("无参数：全缺省（进 TUI 或 settings 兜底）", () => {
    expect(parseLaunchArgv([])).toEqual({ pty: false, childArgv: [] });
  });
});

// ── resolveLaunchSelection（三态） ──────────────────────────────────

describe("resolveLaunchSelection", () => {
  const settings = { defaultProvider: "anthropic", defaultModel: "m1" };

  test("无显式 + TTY → tui", () => {
    expect(resolveLaunchSelection({ interactive: true, settings })).toEqual({ mode: "tui" });
  });

  test("无显式 + 非 TTY + settings 兜底 → direct（静默）", () => {
    expect(
      resolveLaunchSelection({ interactive: false, settings, agent: "claude" }),
    ).toEqual({ mode: "direct", agent: "claude", provider: "anthropic", model: "m1" });
  });

  test("无显式 + 非 TTY + 无配置 → 结构化错误（提示 TUI 或旗标）", () => {
    const result = resolveLaunchSelection({ interactive: false, settings: {}, agent: "claude" });
    expect(result).toMatchObject({ mode: "error", code: "no-default-provider" });
    expect((result as { message: string }).message).toContain("TUI");
  });

  test("非 TTY 缺 agent → agent-unspecified（settings 没有 agent 缺省键）", () => {
    expect(resolveLaunchSelection({ interactive: false, settings, provider: "anthropic" })).toMatchObject({
      mode: "error",
      code: "agent-unspecified",
    });
    expect(resolveLaunchSelection({ interactive: false, settings })).toMatchObject({
      mode: "error",
      code: "agent-unspecified",
    });
  });

  test("显式优先于 settings；TTY 下有显式也不进 TUI", () => {
    expect(
      resolveLaunchSelection({ interactive: true, settings, agent: "codex", provider: "openai", model: "gpt" }),
    ).toEqual({ mode: "direct", agent: "codex", provider: "openai", model: "gpt" });
    expect(
      resolveLaunchSelection({ interactive: true, settings: {}, agent: "codex", provider: "openai" }),
    ).toEqual({ mode: "direct", agent: "codex", provider: "openai", model: undefined });
  });
});

// ── resolveLaunchCredential（凭据三态 × refresh） ───────────────────

describe("resolveLaunchCredential", () => {
  const p = provider("anthropic");
  const opts = { authPath: "/tmp/auth.json" };

  test("api-key 直通，不触发 refresh", async () => {
    let refreshCalls = 0;
    const result = await resolveLaunchCredential(p, opts, {
      resolveCredential: () => ({ ok: true, value: apiKey }),
      refresh: async () => {
        refreshCalls += 1;
        return { ok: true, value: apiKey };
      },
    });
    expect(result).toEqual({ ok: true, value: apiKey });
    expect(refreshCalls).toBe(0);
  });

  test("oauth ready 直通", async () => {
    const ready: CredentialState = { kind: "oauth", access: "a", refresh: "r", expires: 9999999999999, status: "ready" };
    const result = await resolveLaunchCredential(p, opts, {
      resolveCredential: () => ({ ok: true, value: ready }),
      refresh: async () => {
        throw new Error("should not refresh");
      },
    });
    expect(result).toEqual({ ok: true, value: ready });
  });

  test("oauth needs-refresh → refresh 一次 → 用刷新后的状态", async () => {
    const stale: CredentialState = { kind: "oauth", access: "a", refresh: "r", expires: 1, status: "needs-refresh" };
    const fresh: CredentialState = { kind: "oauth", access: "a2", refresh: "r2", expires: 9999999999999, status: "ready" };
    let refreshCalls = 0;
    const result = await resolveLaunchCredential(p, opts, {
      resolveCredential: () => ({ ok: true, value: stale }),
      refresh: async (id) => {
        refreshCalls += 1;
        expect(id).toBe("anthropic");
        return { ok: true, value: fresh };
      },
    });
    expect(result).toEqual({ ok: true, value: fresh });
    expect(refreshCalls).toBe(1);
  });

  test("refresh 失败 → 结构化失败透传", async () => {
    const stale: CredentialState = { kind: "oauth", access: "a", refresh: "r", expires: 1, status: "needs-refresh" };
    const failure: Result<never> = { ok: false, failure: { code: "oauth-refresh-failed", message: "boom" } };
    const result = await resolveLaunchCredential(p, opts, {
      resolveCredential: () => ({ ok: true, value: stale }),
      refresh: async () => failure,
    });
    expect(result).toEqual(failure);
  });

  test("refresh 后仍 needs-refresh → oauth-needs-refresh 失败", async () => {
    const stale: CredentialState = { kind: "oauth", access: "a", refresh: "r", expires: 1, status: "needs-refresh" };
    const result = await resolveLaunchCredential(p, opts, {
      resolveCredential: () => ({ ok: true, value: stale }),
      refresh: async () => ({ ok: true, value: stale }),
    });
    expect(result).toMatchObject({ ok: false, failure: { code: "oauth-needs-refresh" } });
  });

  test("凭据解析失败（未登录等）→ 不 refresh 直接透传", async () => {
    const failure: Result<never> = { ok: false, failure: { code: "credential-missing", message: "no cred" } };
    const result = await resolveLaunchCredential(p, opts, {
      resolveCredential: () => failure,
      refresh: async () => {
        throw new Error("should not refresh");
      },
    });
    expect(result).toEqual(failure);
  });
});

// ── buildChildEnv ───────────────────────────────────────────────────

describe("buildChildEnv", () => {
  test("envRemove 先清继承，plan.env 再覆盖", () => {
    const env = buildChildEnv(
      { env: { ANTHROPIC_API_KEY: "sk", TERM: "xterm" }, envRemove: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_MAX_CONTEXT_TOKENS"] },
      { HOME: "/h", ANTHROPIC_API_KEY: "stale", CLAUDE_CODE_MAX_CONTEXT_TOKENS: "1", PATH: "/bin", TERM: "dumb" },
    );
    expect(env).toEqual({ HOME: "/h", PATH: "/bin", TERM: "xterm", ANTHROPIC_API_KEY: "sk" });
  });
});

// ── runLaunch 编排（全 mock） ───────────────────────────────────────

describe("runLaunch 编排", () => {
  const cfg = config([provider("anthropic", ["m1", "m2"])], { defaultProvider: "anthropic", defaultModel: "m1" });

  function baseDeps(): LaunchDeps {
    return {
      interactive: false,
      readConfig: () => cfg,
      credential: { resolveCredential: () => ({ ok: true, value: apiKey }) },
      which: () => "/usr/bin/fake",
    };
  }

  test("显式选择 → 直连 spawn：argv/env/cwd 透传、exit 码透传", async () => {
    const spawned: Array<{ argv: string[]; env: Record<string, string>; cwd: string | undefined }> = [];
    const code = await runLaunch(["--agent", "claude", "--provider", "anthropic", "--model", "m2", "--cwd", "/tmp", "--", "claude", "-p"], {
      ...baseDeps(),
      resolvePlan: (agent, p, m, credential) => {
        expect(agent).toBe("claude");
        expect(p.id).toBe("anthropic");
        expect(m.id).toBe("m2");
        expect(credential).toEqual(apiKey);
        return {
          ok: true,
          value: {
            program: "claude",
            args: ["--model", "m2"],
            env: { ANTHROPIC_API_KEY: "sk" },
            envRemove: ["ANTHROPIC_API_KEY"],
            summary: "claude ← anthropic/m2",
          },
        };
      },
      spawnDirect: async (argv, env, cwd) => {
        spawned.push({ argv, env, cwd });
        return 7;
      },
    });
    expect(code).toBe(7);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.argv).toEqual(["claude", "--model", "m2", "-p"]); // `--` 余部接在注入 argv 后
    expect(spawned[0]!.env["ANTHROPIC_API_KEY"]).toBe("sk");
    expect(spawned[0]!.cwd).toBe("/tmp");
  });

  test("settings 兜底（非 TTY 无显式 provider）→ resolveProviderModel 按缺省解析", async () => {
    let askedModel = "";
    const code = await runLaunch(["--agent", "claude"], {
      ...baseDeps(),
      resolvePlan: (_agent, _p, m) => {
        askedModel = m.id;
        return { ok: true, value: { program: "claude", args: [], env: {}, envRemove: [], summary: "s" } };
      },
      spawnDirect: async () => 0,
    });
    expect(code).toBe(0);
    expect(askedModel).toBe("m1");
  });

  test("凭据/注入失败 → 结构化错误 exit 2", async () => {
    const errors: string[] = [];
    const err = (line: string): void => {
      errors.push(line);
    };
    let code = await runLaunch(["--agent", "claude"], {
      ...baseDeps(),
      credential: { resolveCredential: () => ({ ok: false, failure: { code: "credential-missing", message: "没凭据" } }) },
      err,
    });
    expect(code).toBe(2);
    expect(errors[0]).toContain('"code":"credential-missing"');

    code = await runLaunch(["--agent", "claude"], {
      ...baseDeps(),
      resolvePlan: () => ({ ok: false, failure: { code: "api-unsupported", message: "协议不支持" } }),
      err,
    });
    expect(code).toBe(2);
    expect(errors[1]).toContain('"code":"api-unsupported"');
  });

  test("preSpawn 失败 → exit 2 且不 spawn", async () => {
    let spawned = 0;
    const code = await runLaunch(["--agent", "claude"], {
      ...baseDeps(),
      resolvePlan: () => ({
        ok: true,
        value: {
          program: "claude",
          args: [],
          env: {},
          envRemove: [],
          summary: "s",
          preSpawn: () => ({ ok: false, failure: { code: "codex-home-error", message: "落盘失败" } }),
        },
      }),
      spawnDirect: async () => {
        spawned += 1;
        return 0;
      },
    });
    expect(code).toBe(2);
    expect(spawned).toBe(0);
  });

  test("--pty：runPty 收 plan.env/envRemove；sig 死 → 128+sig；socket 服务端随 onReady 绑定、会话结束 close", async () => {
    const captured: Array<{ argv: string[]; env?: Record<string, string>; envRemove?: string[] }> = [];
    const servers: Array<{ socketPath: string; closed: number }> = [];
    const code = await runLaunch(["--agent", "claude", "--pty"], {
      ...baseDeps(),
      resolvePlan: () => ({
        ok: true,
        value: { program: "claude", args: [], env: { ANTHROPIC_API_KEY: "sk" }, envRemove: ["ANTHROPIC_API_KEY"], summary: "s" },
      }),
      runPty: async (spec) => {
        captured.push({ argv: spec.argv, env: spec.env, envRemove: spec.envRemove });
        spec.onReady?.({ pid: 1, masterFd: 0, slavePath: "/dev/tty", inject: () => {} });
        return { code: null, sig: 15 };
      },
      startServer: (options) => {
        const server = { socketPath: options.socketPath, closed: 0, close(): void { server.closed += 1; } };
        servers.push(server);
        return server;
      },
    });
    expect(code).toBe(143); // 128 + SIGTERM(15)
    expect(captured[0]!.argv).toEqual(["claude"]);
    expect(captured[0]!.env).toEqual({ ANTHROPIC_API_KEY: "sk" });
    expect(captured[0]!.envRemove).toEqual(["ANTHROPIC_API_KEY"]);
    expect(servers).toHaveLength(1);
    // 默认 socket 路径：<stateDir>/sessions/<agent>-<8hex>.sock
    expect(servers[0]!.socketPath).toMatch(/\/sessions\/claude-[0-9a-f]{8}\.sock$/);
    expect(servers[0]!.closed).toBe(1);
  });

  test("--socket 自定义 bind 点传给服务端", async () => {
    let boundPath = "";
    const code = await runLaunch(["--agent", "codex", "--pty", "--socket", "/tmp/custom.sock"], {
      ...baseDeps(),
      resolvePlan: () => ({ ok: true, value: { program: "codex", args: [], env: {}, envRemove: [], summary: "s" } }),
      runPty: async (spec) => {
        spec.onReady?.({ pid: 1, masterFd: 0, slavePath: "/dev/tty", inject: () => {} });
        return { code: 0, sig: null };
      },
      startServer: (options) => {
        boundPath = options.socketPath;
        return { socketPath: options.socketPath, close(): void {} };
      },
    });
    expect(code).toBe(0);
    expect(boundPath).toBe("/tmp/custom.sock");
  });

  test("TUI 路径（interactive）：三步 picker 顺序 agent→provider→model；取消 → exit 0 静默", async () => {
    const cfgSingle = config([provider("anthropic", ["m1", "m2"])]);
    const titles: string[] = [];
    const picks = ["claude", "anthropic", "m2"];
    const code = await runLaunch([], {
      interactive: true,
      readConfig: () => cfgSingle,
      credential: { resolveCredential: () => ({ ok: true, value: apiKey }) },
      picker: {
        step: async (title, items, preferred) => {
          titles.push(title);
          expect(items.length).toBeGreaterThan(0);
          void preferred;
          const value = picks.shift();
          return items.find((item) => item.value === value);
        },
      },
      resolvePlan: () => ({ ok: true, value: { program: "claude", args: [], env: {}, envRemove: [], summary: "s" } }),
      spawnDirect: async () => 0,
    });
    expect(code).toBe(0);
    expect(titles).toHaveLength(3);
    expect(titles[0]).toContain("agent");
    expect(titles[1]).toContain("provider");
    expect(titles[2]).toContain("模型");

    // Esc/取消：任一步 undefined → exit 0 静默，不 spawn
    let spawned = 0;
    const cancelled = await runLaunch([], {
      interactive: true,
      readConfig: () => cfgSingle,
      credential: { resolveCredential: () => ({ ok: true, value: apiKey }) },
      picker: { step: async () => undefined },
      spawnDirect: async () => {
        spawned += 1;
        return 0;
      },
    });
    expect(cancelled).toBe(0);
    expect(spawned).toBe(0);
  });

  test("TUI 路径：单模型 provider 跳过 model 步；provider 未登录置底且选不中", async () => {
    const providers = [provider("unauth", ["m1"]), provider("ok", ["only-model"])];
    const cfgTwo = config(providers, {});
    const titles: string[] = [];
    const code = await runLaunch([], {
      interactive: true,
      readConfig: () => cfgTwo,
      credential: {
        resolveCredential: (p) =>
          p.id === "unauth" ? { ok: true, value: { kind: "not-logged-in" } } : { ok: true, value: apiKey },
      },
      picker: {
        step: async (title, items) => {
          titles.push(title);
          // provider 步：unauth 置底
          if (title.includes("provider")) {
            expect(items[items.length - 1]!.value).toBe("unauth");
            expect(items[items.length - 1]!.disabled).toBe(true);
          }
          return items[0]!;
        },
      },
      resolvePlan: () => ({ ok: true, value: { program: "claude", args: [], env: {}, envRemove: [], summary: "s" } }),
      spawnDirect: async () => 0,
    });
    expect(code).toBe(0);
    // agent 步 + provider 步；model 步被单模型跳过
    expect(titles).toHaveLength(2);
  });

  test("TTY 下有显式旗标不进 TUI（直接走配置解析），picker 不被构造", async () => {
    const titles: string[] = [];
    const code = await runLaunch(["--agent", "claude"], {
      interactive: true,
      readConfig: () => config([provider("anthropic", ["m1", "m2"])], { defaultProvider: "anthropic", defaultModel: "m1" }),
      credential: { resolveCredential: () => ({ ok: true, value: apiKey }) },
      picker: {
        step: async (title, items) => {
          titles.push(title);
          return items[0]!;
        },
      },
      resolvePlan: () => ({ ok: true, value: { program: "claude", args: [], env: {}, envRemove: [], summary: "s" } }),
      spawnDirect: async () => 0,
    });
    expect(code).toBe(0);
    expect(titles).toHaveLength(0); // 显式旗标 → 不进 TUI
  });

  test("--cwd 不是目录 → exit 2", async () => {
    const code = await runLaunch(["--agent", "claude", "--cwd", "/tmp/launch-test-no-such-dir-xyz"], baseDeps());
    expect(code).toBe(2);
  });
});

describe("github-copilot OAuth → claude（内置目录富化端到端）", () => {
  test("富化 → 目录端点 + AUTH_TOKEN 注入 spawnDirect（彩蛋全链路）", async () => {
    const ghConfig: LauncherConfig = {
      agentDir: "/tmp/unused-zu-launch-gh",
      providers: [{ id: "github-copilot", models: [] }],
      settings: {},
      issues: [],
    };
    const spawned: Array<{ argv: string[]; env: Record<string, string> }> = [];
    const code = await runLaunch(["--agent", "claude", "--provider", "github-copilot", "--", "claude"], {
      interactive: false,
      readConfig: () => ghConfig,
      catalog: {
        models: (pid) =>
          pid === "github-copilot"
            ? [
                {
                  id: "claude-fable-5.1",
                  api: "anthropic-messages",
                  baseUrl: "https://api.individual.githubcopilot.com",
                  headers: { "Editor-Version": "vscode/1.107.0" },
                  contextWindow: 1000000,
                },
              ]
            : [],
      },
      credential: {
        resolveCredential: () => ({
          ok: true,
          value: { kind: "oauth", access: "gho-x", refresh: "r", expires: 9e15, status: "ready" as const },
        }),
      },
      spawnDirect: async (argv, env) => {
        spawned.push({ argv, env });
        return 0;
      },
      which: () => "/usr/bin/fake",
    });
    expect(code).toBe(0);
    expect(spawned).toHaveLength(1);
    const env = spawned[0]!.env;
    expect(env["ANTHROPIC_AUTH_TOKEN"]).toBe("gho-x");
    expect(env["ANTHROPIC_BASE_URL"]).toBe("https://api.individual.githubcopilot.com");
    expect(env["ANTHROPIC_CUSTOM_HEADERS"]).toBe("Editor-Version: vscode/1.107.0");
    expect(env["ANTHROPIC_MODEL"]).toBe("claude-fable-5.1");
    expect(env["CLAUDE_CODE_MAX_CONTEXT_TOKENS"]).toBe("1000000");
    // `-- claude` 的余部透传
    expect(spawned[0]!.argv).toEqual(["claude", "--model", "claude-fable-5.1"]);
  });

  test("settings.defaultThinkingLevel 接线到注入计划（th_WG74KD）", async () => {
    const cfgThinking: LauncherConfig = {
      agentDir: "/tmp/unused-zu-launch-tl",
      providers: [{ id: "responses", api: "openai-responses", baseUrl: "https://r.example", models: [{ id: "m", thinkingLevelMap: { low: "minimal" } }] }],
      settings: { defaultProvider: "responses", defaultThinkingLevel: "low" },
      issues: [],
    };
    let seenThinking: string | undefined;
    const code = await runLaunch(["--agent", "codex"], {
      interactive: false,
      readConfig: () => cfgThinking,
      catalog: false,
      credential: { resolveCredential: () => ({ ok: true, value: { kind: "api-key", key: "sk", source: "auth-json" } }) },
      resolvePlan: (_agent, _p, _m, _c, options) => {
        seenThinking = options?.thinkingLevel;
        return { ok: false, failure: { code: "provider-api-unset", message: "short-circuit" } };
      },
      err: () => undefined,
    });
    expect(seenThinking).toBe("low");
    expect(code).toBe(2); // short-circuit 失败折 usage 语义
  });
});
