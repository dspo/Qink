/**
 * 官方内置扩展的装载实证：不靠「工厂被传了」这种间接断言，而是真的用
 * `assembleServices` 建 services、再建一个真会话，读会话看到的工具与命令。
 *
 * 覆盖 `official.ts` 的三条（codemode / tool-search / mcp）。`llama.cpp` 在
 * `KNOWN_UNEXPORTED_BUILTINS` 里显式缺席，这里不假装它存在。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSessionFromServices, SessionManager } from "@earendil-works/pi-coding-agent";
import { assembleServices } from "../src/runtime";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("官方内置扩展装载", () => {
  test("codemode / tool-search / mcp 都以 builtin: 路径装载，工具与命令可见", async () => {
    const root = mkdtempSync(join(tmpdir(), "zu-official-"));
    roots.push(root);
    const agentDir = join(root, "agent");
    const cwd = join(root, "project");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });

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
      expect(paths).toContain("builtin:codemode");
      expect(paths).toContain("builtin:tool-search");
      expect(paths).toContain("builtin:mcp");

      const toolNames = created.session.getAllTools().map((tool) => tool.name);
      expect(toolNames).toContain("codemode");
      expect(toolNames).toContain("tool_search");

      const commandNames = created.session.extensionRunner.getRegisteredCommands().map((command) => command.invocationName);
      expect(commandNames).toContain("mcp");
    } finally {
      created.session.dispose();
    }
  });
});
