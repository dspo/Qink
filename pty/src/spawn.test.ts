import { describe, expect, test } from "bun:test";
import { libc, openPty, openSlaveFD, PtyError, reaped } from "./pty-ffi";
import {
  buildSpawnPlan,
  isTermUsable,
  posixSpawnChild,
  resolveExecutable,
  type SpawnPlan,
} from "./spawn";

describe("resolveExecutable", () => {
  test("带路径分隔符的原样放行（posix_spawn 接绝对/相对路径）", () => {
    expect(resolveExecutable("/bin/sh", () => null)).toBe("/bin/sh");
    expect(resolveExecutable("./tool", () => null)).toBe("./tool");
  });

  test("裸命令名经 PATH 解析", () => {
    expect(resolveExecutable("sh", (s) => (s === "sh" ? "/bin/sh" : null))).toBe("/bin/sh");
  });

  test("PATH 里找不到 → PtyError(exec-not-found)", () => {
    try {
      resolveExecutable("no-such-zu-tool", () => null);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(PtyError);
      expect((e as PtyError).kind).toBe("exec-not-found");
    }
  });
});

describe("isTermUsable", () => {
  test("空/未设/dumb 都非法", () => {
    expect(isTermUsable(undefined)).toBe(false);
    expect(isTermUsable("")).toBe(false);
    expect(isTermUsable("dumb")).toBe(false);
  });
  test("正常 TERM 合法", () => {
    expect(isTermUsable("xterm-256color")).toBe(true);
    expect(isTermUsable("alacritty")).toBe(true);
  });
});

describe("buildSpawnPlan（纯函数）", () => {
  const env = { TERM: "dumb", HOME: "/home/u", PATH: "/bin", LANG: "en.UTF-8" };
  const which = (s: string): string | null => (s === "sh" ? "/bin/sh" : null);

  test("TERM=dumb 改写为 xterm-256color 并标记", () => {
    const plan = buildSpawnPlan({ argv: ["sh"] }, env, which);
    expect(plan.term).toBe("xterm-256color");
    expect(plan.termRewritten).toBe(true);
    expect(plan.envParts).toContain("TERM=xterm-256color");
    expect(plan.envParts).not.toContain("TERM=dumb");
  });

  test("合法 TERM 原样透传（继承环境）", () => {
    const plan = buildSpawnPlan({ argv: ["sh"] }, { ...env, TERM: "alacritty" }, which);
    expect(plan.term).toBe("alacritty");
    expect(plan.termRewritten).toBe(false);
  });

  test("显式 env.TERM 优先于继承环境（合法值不被改写）", () => {
    const plan = buildSpawnPlan({ argv: ["sh"], env: { TERM: "alacritty" } }, env, which);
    expect(plan.term).toBe("alacritty");
    expect(plan.termRewritten).toBe(false);
    expect(plan.envParts).toContain("TERM=alacritty");
  });

  test("argv[0] 解析为绝对路径", () => {
    const plan = buildSpawnPlan({ argv: ["sh", "-c", "true"] }, env, which);
    expect(plan.argv).toEqual(["/bin/sh", "-c", "true"]);
  });

  test("envRemove 在继承阶段剔除（launch 防继承语义）", () => {
    const plan = buildSpawnPlan(
      { argv: ["sh"], env: { ANTHROPIC_API_KEY: "zk" }, envRemove: ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "LANG"] },
      { ...env, ANTHROPIC_BASE_URL: "https://leak.example", KEEP: "yes" },
      which,
    );
    const kv = new Map(
      plan.envParts.map((p) => {
        const i = p.indexOf("=");
        return [p.slice(0, i), p.slice(i + 1)] as const;
      }),
    );
    // 注入键生效；被剔除的继承键不出现；剔除表里没有注入键的照样继承
    expect(kv.get("ANTHROPIC_API_KEY")).toBe("zk");
    expect(kv.has("ANTHROPIC_BASE_URL")).toBe(false);
    expect(kv.has("LANG")).toBe(false);
    expect(kv.get("KEEP")).toBe("yes");
  });

  test("env 覆盖项优先、余项继承、键去重", () => {
    const plan = buildSpawnPlan(
      { argv: ["sh"], env: { HOME: "/elsewhere", EXTRA: "1" } },
      env,
      which,
    );
    const kv = new Map(
      plan.envParts.map((p) => {
        const i = p.indexOf("=");
        return [p.slice(0, i), p.slice(i + 1)] as const;
      }),
    );
    expect(kv.get("HOME")).toBe("/elsewhere");
    expect(kv.get("EXTRA")).toBe("1");
    expect(kv.get("PATH")).toBe("/bin");
    expect(kv.get("LANG")).toBe("en.UTF-8");
    // 键不得重复出现
    const keys = plan.envParts.map((p) => p.slice(0, p.indexOf("=")));
    expect(new Set(keys).size).toBe(keys.length);
  });

  test("空 argv 拒绝", () => {
    expect(() => buildSpawnPlan({ argv: [] }, env, which)).toThrow(PtyError);
  });
});

describe("posixSpawnChild（真实 spawn 冒烟）", () => {
  test("子进程挂 slave 且退出码可收割", async () => {
    const endpoints = openPty();
    const slave = openSlaveFD(endpoints.slavePath); // darwin master ioctl 需要 slave 先开
    try {
      const plan: SpawnPlan = buildSpawnPlan(
        { argv: ["/bin/sh", "-c", "exit 7"] },
        { TERM: "xterm-256color" },
      );
      const pid = posixSpawnChild(plan, endpoints);
      const deadline = Date.now() + 5000;
      let status = reaped(pid);
      while (!status && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
        status = reaped(pid);
      }
      expect(status).toEqual({ code: 7, sig: null });
    } finally {
      libc().close(slave);
      libc().close(endpoints.master);
    }
  });

  test("不可执行路径 → PtyError(spawn-failed)", () => {
    const endpoints = openPty();
    try {
      const plan = buildSpawnPlan({ argv: ["/no/such/binary"] }, { TERM: "xterm-256color" });
      expect(() => posixSpawnChild(plan, endpoints)).toThrow(PtyError);
    } finally {
      libc().close(endpoints.master);
    }
  });
});
