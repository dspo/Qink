/**
 * skills 扩展测试：项目/用户两级发现、同名深胜、mtime 缓存失效、
 * 坏 frontmatter 跳过、无 skill 时省略 section、块标量解析、项目级按
 * trust.json 门控（未信任不装载、用户级不受影响）。
 * 请求路径用 faux provider + MemoryStorage 走通，断言 pi.system 里的 section。
 */

import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { Harness, MemoryStorage, SystemEntry, createRegistry, type Conversation } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { afterEach, describe, expect, test } from "bun:test";
import { createPianoSkillsExtension, parseSkillFrontmatter, skillMetaFromFrontmatter } from "./skills";

const context = BACKGROUND_CONTEXT;
const dirs: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function writeSkill(
  skillsRoot: string,
  name: string,
  frontmatter: string,
  body = "Skill body.\n",
): Promise<void> {
  await mkdir(join(skillsRoot, name), { recursive: true });
  await writeFile(join(skillsRoot, name, "SKILL.md"), `---\n${frontmatter}\n---\n\n${body}`, "utf8");
}

/**
 * 开一个带 skills 扩展的最小 harness；cwd 即工作区；跑 `rounds` 轮提交，返回 pi.system
 * 全文累加。项目级 skills 要过信任门：缺省给一个临时 agentDir 并在 trust.json 里信任 cwd；
 * `trusted=false` 时不写信任记录。
 */
async function skillsTextFor(cwd: string, userSkillsDir?: string, rounds = 1, trusted = true): Promise<string> {
  const agentDir = await tempDir("piano-sk-agent-");
  if (trusted) await writeFile(join(agentDir, "trust.json"), JSON.stringify({ [await realpath(cwd)]: true }));
  const faux = fauxProvider();
  const responses = Array.from({ length: rounds + 1 }, () => fauxAssistantMessage("ok"));
  faux.setResponses(responses);
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(createPianoSkillsExtension({
    ...(userSkillsDir !== undefined ? { userSkillsDir } : {}),
    agentDir,
  }));
  const harness = await Harness.open(new MemoryStorage(), {
    models,
    registry,
    env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? cwd }),
  }, context);
  try {
    const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" }, cwd } });
    for (let round = 0; round < rounds; round++) {
      await (await root.submit({ type: "input", content: `hi ${round}` }, context)).wait(context);
    }
    return await systemText(root);
  } finally {
    await harness.close(context);
  }
}

async function systemText(conversation: Conversation): Promise<string> {
  const page = await conversation.entries({}, 50, undefined, context);
  const texts: string[] = [];
  for (const entry of page.items) {
    if (!SystemEntry.is(entry)) continue;
    for (const message of entry.model ?? []) {
      const sections = (message as { sections?: Record<string, string> }).sections;
      if (sections !== undefined) texts.push(...Object.values(sections));
    }
  }
  return texts.join("\n---\n");
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("skills section（走完整请求路径）", () => {
  test("项目两个 skill + 用户级一个 skill 都进 section，路径相对 cwd", async () => {
    const workspace = await tempDir("piano-sk-two-");
    await mkdir(join(workspace, ".git"), { recursive: true });
    const projectSkills = join(workspace, ".agents", "skills");
    const userSkills = await tempDir("piano-sk-user-");
    await writeSkill(projectSkills, "review", "name: review\ndescription: Review code changes with care.");
    await writeSkill(projectSkills, "deploy", "description: Deploy the service.\nname: deploy");
    await writeSkill(userSkills, "notebook", "description: Take structured notes.");
    const text = await skillsTextFor(workspace, userSkills);
    expect(text).toContain("Available skills");
    expect(text).toContain("- review: Review code changes with care. (.agents/skills/review/SKILL.md)");
    expect(text).toContain("- deploy: Deploy the service. (.agents/skills/deploy/SKILL.md)");
    expect(text).toContain(`- notebook: Take structured notes. (${join(userSkills, "notebook", "SKILL.md")})`);
  });

  test("同名 skill 更深的目录胜出", async () => {
    const workspace = await tempDir("piano-sk-deeper-");
    await mkdir(join(workspace, ".git"), { recursive: true });
    await writeSkill(join(workspace, ".agents", "skills"), "shared", "description: shallow wins only if nothing deeper.");
    await mkdir(join(workspace, "packages", "app"), { recursive: true });
    await writeSkill(join(workspace, "packages", "app", ".agents", "skills"), "shared", "description: deeper description.");
    const text = await skillsTextFor(join(workspace, "packages", "app"), "");
    expect(text).toContain("- shared: deeper description.");
    expect(text).not.toContain("shallow wins only if nothing deeper");
  });

  // symlink 装法的 skill 目录要被列出（用户实跑：cua-driver、surge 是 symlink，
  // 按 directory 过滤整个漏掉）；断链与指向文件的链接不列、不抛
  test("指向 skill 目录的符号链接算 skill；断链与指向文件的链接跳过", async () => {
    const workspace = await tempDir("piano-sk-link-");
    await mkdir(join(workspace, ".git"), { recursive: true });
    const skills = join(workspace, ".agents", "skills");
    await mkdir(skills, { recursive: true });
    const elsewhere = await tempDir("piano-sk-link-target-");
    await writeSkill(elsewhere, "linked", "description: Reached through a symlink.");
    await symlink(join(elsewhere, "linked"), join(skills, "cua-like"));
    await symlink(join(elsewhere, "missing-dir"), join(skills, "dangling"));
    await writeFile(join(elsewhere, "plain.txt"), "not a skill\n", "utf8");
    await symlink(join(elsewhere, "plain.txt"), join(skills, "file-link"));
    const text = await skillsTextFor(workspace, "");
    // name 缺省取链接名（与目录名同语义），路径是经链接的 SKILL.md（项目级相对 cwd）
    expect(text).toContain("- cua-like: Reached through a symlink. (.agents/skills/cua-like/SKILL.md)");
    expect((text.match(/^- /gm) ?? []).length).toBe(1);
  });

  test("description 变更 + mtime 前进后，下一轮请求渲染新描述（同一 harness，缓存失效）", async () => {
    const workspace = await tempDir("piano-sk-mtime-");
    await mkdir(join(workspace, ".git"), { recursive: true });
    const skillFile = join(workspace, ".agents", "skills", "chameleon", "SKILL.md");
    await writeSkill(join(workspace, ".agents", "skills"), "chameleon", "description: old description.");
    const faux = fauxProvider();
    faux.setResponses([fauxAssistantMessage("ok"), fauxAssistantMessage("ok"), fauxAssistantMessage("ok")]);
    const models = createModels();
    models.setProvider(faux.provider);
    const agentDir = await tempDir("piano-sk-agent-");
    await writeFile(join(agentDir, "trust.json"), JSON.stringify({ [await realpath(workspace)]: true }));
    const registry = createRegistry();
    registry.install(createPianoSkillsExtension({ userSkillsDir: "", agentDir }));
    const harness = await Harness.open(new MemoryStorage(), {
      models,
      registry,
      env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? workspace }),
    }, context);
    try {
      const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" }, cwd: workspace } });
      await (await root.submit({ type: "input", content: "round one" }, context)).wait(context);
      const first = await systemText(root);
      expect(first).toContain("old description.");

      // 改写 description 并显式推进 mtime：缓存的 mtimeMs 判定失效，重新读取
      await writeFile(skillFile, "---\ndescription: new description.\n---\n\nSkill body.\n", "utf8");
      const later = new Date(Date.now() + 5_000);
      await utimes(skillFile, later, later);
      await (await root.submit({ type: "input", content: "round two" }, context)).wait(context);
      const second = await systemText(root);
      expect(second).toContain("new description.");
    } finally {
      await harness.close(context);
    }
  });

  test("无 SKILL.md 的目录与散文件跳过；坏 frontmatter 不抛、不列出", async () => {
    const workspace = await tempDir("piano-sk-broken-");
    await mkdir(join(workspace, ".git"), { recursive: true });
    const projectSkills = join(workspace, ".agents", "skills");
    await mkdir(projectSkills, { recursive: true });
    await writeFile(join(projectSkills, "LICENSE"), "MIT", "utf8"); // 散文件
    await mkdir(join(projectSkills, "empty-dir"), { recursive: true }); // 无 SKILL.md
    await mkdir(join(projectSkills, "broken"), { recursive: true });
    await writeFile(join(projectSkills, "broken", "SKILL.md"), "no frontmatter at all\n", "utf8");
    await mkdir(join(projectSkills, "nodesc"), { recursive: true });
    await writeFile(join(projectSkills, "nodesc", "SKILL.md"), "---\nname: nodesc\n---\n\nbody\n", "utf8");
    const text = await skillsTextFor(workspace, "");
    expect(text).not.toContain("Available skills"); // 一个都列不出 → 无 section
  });

  test("没有任何 skills：无 skills section", async () => {
    const workspace = await tempDir("piano-sk-none-");
    await mkdir(join(workspace, ".git"), { recursive: true });
    const text = await skillsTextFor(workspace, "");
    expect(text).not.toContain("<skills>");
  });
});

describe("frontmatter 解析器", () => {
  test("folded 块标量（>-）拼接多行为一行；chomp - 去掉尾换行", () => {
    const parsed = parseSkillFrontmatter(
      [
        "---",
        "name: qt-qml",
        "description: >-",
        "  Applies QML best practices when producing or working with QML source code.",
        "  Use whenever QML code is the primary subject: writing, fixing, reviewing.",
        "---",
        "",
        "body",
      ].join("\n"),
    );
    expect(parsed.name).toBe("qt-qml");
    expect(parsed.description).toBe(
      "Applies QML best practices when producing or working with QML source code. Use whenever QML code is the primary subject: writing, fixing, reviewing.",
    );
  });

  test("literal 块标量（|）保留换行；|+ 保留尾空行", () => {
    const parsed = parseSkillFrontmatter(
      "---\ndescription: |\n  line one\n  line two\n---\n",
      );
    expect(parsed.description).toBe("line one\nline two\n");
    const keep = parseSkillFrontmatter("---\ndescription: |+\n  line one\n\n\n---\n");
    expect(keep.description).toBe("line one\n\n\n");
  });

  test("引号值：双引号转义与单引号成对", () => {
    const parsed = parseSkillFrontmatter('---\ndescription: "has \\"quotes\\" inside"\nname: \'it\'\'s fine\'\n---\n');
    expect(parsed.description).toBe('has "quotes" inside');
    expect(parsed.name).toBe("it's fine");
  });

  test("列表/嵌套/结构意外一律跳过，不抛", () => {
    const parsed = parseSkillFrontmatter(
      "---\nitems: [a, b]\nmap: {x: 1}\ndescription: fine\nbroken line no colon\n: nodename\n---\n",
    );
    expect(parsed.description).toBe("fine");
    expect(parsed.items).toBeUndefined();
    expect(parsed.map).toBeUndefined();
  });

  test("skillMetaFromFrontmatter：缺 description 返回 undefined；缺 name 用目录名", () => {
    expect(skillMetaFromFrontmatter("---\nname: x\n---\n", "x", "/p")).toBeUndefined();
    const meta = skillMetaFromFrontmatter("---\ndescription:  does things  \n---\n", "dirname", "/p/SKILL.md");
    expect(meta).toEqual({ name: "dirname", description: "does things", path: "/p/SKILL.md" });
  });
});

describe("项目级 skills 的信任门（trust.json）", () => {
  test("未信任的项目：项目级不装载、用户级照常、warn 一次", async () => {
    const workspace = await tempDir("piano-sk-untrusted-");
    await mkdir(join(workspace, ".git"), { recursive: true });
    await writeSkill(join(workspace, ".agents", "skills"), "review", "description: Review code changes with care.");
    const userSkills = await tempDir("piano-sk-user2-");
    await writeSkill(userSkills, "notebook", "description: Take structured notes.");
    const warned: string[] = [];
    const original = console.warn;
    console.warn = (message: string) => { warned.push(message); };
    try {
      // 两轮：warn 只应出现一次
      const text = await skillsTextFor(workspace, userSkills, 2, false);
      expect(text).not.toContain("- review:");
      expect(text).toContain("- notebook:");
      expect(warned.filter((m) => m.includes("未受信任")).length).toBe(1);
      expect(warned[0]).toContain("trust.json");
    } finally {
      console.warn = original;
    }
  });

  test("未信任且没有项目级目录：静默（不 warn）", async () => {
    const workspace = await tempDir("piano-sk-bare-");
    await mkdir(join(workspace, ".git"), { recursive: true });
    const warned: string[] = [];
    const original = console.warn;
    console.warn = (message: string) => { warned.push(message); };
    try {
      const text = await skillsTextFor(workspace, "", 1, false);
      expect(text === "" || !text.includes("Available skills")).toBe(true);
      expect(warned).toEqual([]);
    } finally {
      console.warn = original;
    }
  });
});
