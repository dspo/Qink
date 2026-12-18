/**
 * 同名工具优先级，用真资源装载器 + 真会话验证——这是移植时必须对 pi 1.5.0
 * 实测而不是假设的一件事（1.10.0 复核仍成立）。
 *
 * 结论由这些测试锁住，也写在 `registry.ts` 与 `host-extensions.ts` 的注释里：
 *
 *   宿主赢过用户扩展（同名先注册者赢，`assembleServices` 让宿主 inline
 *   扩展先于用户包装载）。
 *
 * 定下结论的探针：两个 inline 工厂注册 `probeTool` 时前者赢（先注册者赢），
 * 但资源装载器把每个 inline 工厂都排在 `~/.pi` 的扩展文件之后，所以没有
 * 重排的话文件扩展会赢。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSessionFromServices,
  SessionManager,
  type ExtensionAPI,
  type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import { assembleServices } from "./runtime";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const PROBE = "probeTool";

/** 注册一个工具，描述里写明来自哪一侧。 */
function probeFactory(side: string): (pi: ExtensionAPI) => void {
  return (pi) => {
    pi.registerTool({
      name: PROBE,
      label: `probe from ${side}`,
      description: `probe from ${side}`,
      parameters: { type: "object", properties: {}, additionalProperties: false },
      async execute() {
        return { content: [{ type: "text", text: side }], details: {} };
      },
    });
  };
}

/** 一个 `~/.pi` 包，其扩展注册同名工具。 */
function userPackageWithProbe(root: string): string {
  const pkg = join(root, "user-pkg");
  mkdirSync(join(pkg, "extensions"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "user-pkg", version: "0.0.0", keywords: ["pi-package"] }));
  writeFileSync(
    join(pkg, "extensions", "user.js"),
    "export default function (pi) { pi.registerTool({ name: " +
      JSON.stringify(PROBE) +
      ", description: \"probe from USER-PKG\", parameters: { type: \"object\", properties: {}, additionalProperties: false }, async execute() { return { content: [{ type: \"text\", text: \"user\" }] }; } }); }\n",
  );
  return pkg;
}

/** 临时 agent 目录（放包，不碰真实 `~/.pi`）与临时 cwd。 */
function sandbox(): { root: string; agentDir: string; cwd: string } {
  const root = mkdtempSync(join(tmpdir(), "zu-precedence-"));
  roots.push(root);
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  return { root, agentDir, cwd };
}

async function probeSeenBySession(factories: InlineExtension[], agentDir: string, cwd: string) {
  const services = await assembleServices({
    id: "precedence",
    cwd,
    agentDir,
    out: () => {},
    log: () => {},
    trusted: true,
    extensionFactories: factories,
  });
  const created = await createAgentSessionFromServices({
    services,
    sessionManager: SessionManager.inMemory(),
  });
  const probe = created.session.getAllTools().find((tool) => tool.name === PROBE);
  const order = services.resourceLoader.getExtensions().extensions.map((extension) => extension.path);
  created.session.dispose();
  return { probe, order };
}

describe("同名工具", () => {
  test("宿主赢过用户扩展（先注册者赢，宿主 inline 先装载）", async () => {
    const { root, agentDir, cwd } = sandbox();
    const pkg = userPackageWithProbe(root);
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [pkg] }));

    const { probe, order } = await probeSeenBySession(
      [{ name: "zu:probe", factory: probeFactory("BUILTIN") }],
      agentDir,
      cwd,
    );

    expect(probe?.description).toBe("probe from BUILTIN");
    expect(probe?.sourceInfo?.path).toBe("<inline:zu:probe>");
    // 顺序就是机制：宿主 inline 扩展排在用户包之前。
    expect(order.indexOf("<inline:zu:probe>")).toBeLessThan(order.findIndex((path) => path.includes("user-pkg")));
  });

  test("宿主工厂之间靠前者赢，所以注册表顺序就是优先级", async () => {
    const { agentDir, cwd } = sandbox();
    const { probe } = await probeSeenBySession(
      [
        { name: "zu:first", factory: probeFactory("FIRST") },
        { name: "zu:second", factory: probeFactory("SECOND") },
      ],
      agentDir,
      cwd,
    );
    expect(probe?.description).toBe("probe from FIRST");
  });
});
