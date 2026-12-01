/**
 * 官方内置扩展的装载实证：不靠「工厂被传了」这种间接断言，而是真的用
 * `assembleServices` 建 services、再建一个真会话，读会话看到的工具与命令。
 *
 * 覆盖 `official.ts` 的两条（tool-search / mcp）。`llama.cpp` 在
 * `KNOWN_UNEXPORTED_BUILTINS` 里、`codemode` 在 `KNOWN_UNPACKAGED_BUILTINS`
 * 里显式缺席，这里不假装它们存在。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSessionFromServices, SessionManager } from "@earendil-works/pi-coding-agent";
import { assembleServices } from "../src/runtime";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** 隔离的 agent 目录与项目目录；根目录统一回收 */
function makeFixture(prefix: string): { agentDir: string; cwd: string } {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  return { agentDir, cwd };
}

describe("官方内置扩展装载", () => {
  test("tool-search / mcp 以 builtin: 路径装载，codemode 不装载", async () => {
    const { agentDir, cwd } = makeFixture("zu-official-");

    const services = await assembleServices({
      id: "official",
      cwd,
      agentDir,
      out: () => {},
      log: () => {},
      trusted: true,
    });
    const created = await createAgentSessionFromServices({
      services,
      sessionManager: SessionManager.inMemory(),
    });
    try {
      const paths = services.resourceLoader.getExtensions().extensions.map((extension) => extension.path);
      expect(paths).toContain("builtin:tool-search");
      expect(paths).toContain("builtin:mcp");
      expect(paths).not.toContain("builtin:codemode");

      const toolNames = created.session.getAllTools().map((tool) => tool.name);
      expect(toolNames).toContain("tool_search");
      expect(toolNames).not.toContain("codemode");

      const commandNames = created.session.extensionRunner.getRegisteredCommands().map((command) => command.invocationName);
      expect(commandNames).toContain("mcp");
    } finally {
      created.session.dispose();
    }
  });

  test("用户 defaultTools 写 +codemode 时安全忽略：会话可建，模型看不到它", async () => {
    const { agentDir, cwd } = makeFixture("zu-official-codemode-");
    // 真实用户配置的形状：全局 settings.json 的 defaultTools 追加一个未支持的内置
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["+codemode"] }));

    const services = await assembleServices({
      id: "official-codemode",
      cwd,
      agentDir,
      out: () => {},
      log: () => {},
      trusted: true,
    });
    // 先证明配置真的被读到了：否则下面对「被忽略」的断言没有意义
    expect(services.settingsManager.getDefaultTools()).toContain("codemode");

    const created = await createAgentSessionFromServices({
      services,
      sessionManager: SessionManager.inMemory(),
    });
    try {
      // getActiveToolNames 就是声明给模型的工具集合；未知名字在装载时被丢弃
      const active = created.session.getActiveToolNames();
      expect(active).not.toContain("codemode");
      expect(active).toContain("read");
      // 注册表里也没有：既不可激活，也不会出现在工具清单
      expect(created.session.getAllTools().map((tool) => tool.name)).not.toContain("codemode");
      // 模型看到的工具声明区（<tools>）里不能出现 codemode；SDK 的 docs
      // 指针另有一处 "codemode scripts" 说明，那不是在声明工具
      const toolsSection = created.session.systemPrompt.match(/<tools>([\s\S]*?)<\/tools>/)?.[1] ?? "";
      expect(toolsSection.length).toBeGreaterThan(0);
      expect(toolsSection).not.toContain("codemode");
    } finally {
      created.session.dispose();
    }
  });
});
