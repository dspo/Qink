import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { resolveProjectTrust } from "./trust";

function makeDirs(): { agentDir: string; cwd: string } {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-trust-agent-"));
  const cwd = mkdtempSync(join(tmpdir(), "pi-trust-cwd-"));
  return { agentDir, cwd };
}

const cleanup = (agentDir: string, cwd: string): void => {
  rmSync(agentDir, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
};

test("cwd 有需要信任的资源、无保存决定、无询问通道 → 未信任", async () => {
  const { agentDir, cwd } = makeDirs();
  // .pi/settings.json 是需要信任判定的项目资源
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "settings.json"), "{}");
  const lines: string[] = [];
  const decision = await resolveProjectTrust({ cwd, agentDir, log: (line) => lines.push(line) });
  expect(decision).toEqual({ required: true, trusted: false, source: "no-ui" });
  // 走到「需要询问而没有界面」要有日志说明
  expect(lines.some((line) => line.includes("running untrusted"))).toBe(true);
  cleanup(agentDir, cwd);
});

test("没有需要信任的资源 → 信任", async () => {
  const { agentDir, cwd } = makeDirs();
  const decision = await resolveProjectTrust({ cwd, agentDir });
  expect(decision).toEqual({ required: false, trusted: true, source: "no-resources" });
  cleanup(agentDir, cwd);
});

test("信任库里已保存信任 → 信任", async () => {
  const { agentDir, cwd } = makeDirs();
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "settings.json"), "{}");
  new ProjectTrustStore(agentDir).set(cwd, true);
  const decision = await resolveProjectTrust({ cwd, agentDir });
  expect(decision).toEqual({ required: true, trusted: true, source: "store" });
  cleanup(agentDir, cwd);
});

test("信任库里已保存拒绝 → 未信任", async () => {
  const { agentDir, cwd } = makeDirs();
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "settings.json"), "{}");
  new ProjectTrustStore(agentDir).set(cwd, false);
  const decision = await resolveProjectTrust({ cwd, agentDir });
  expect(decision).toEqual({ required: true, trusted: false, source: "store" });
  cleanup(agentDir, cwd);
});

test("defaultProjectTrust=always 的设置 → 信任", async () => {
  const { agentDir, cwd } = makeDirs();
  mkdirSync(join(agentDir), { recursive: true });
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "settings.json"), "{}");
  const decision = await resolveProjectTrust({ cwd, agentDir });
  expect(decision).toEqual({ required: true, trusted: true, source: "default" });
  cleanup(agentDir, cwd);
});
