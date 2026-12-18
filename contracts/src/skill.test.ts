/**
 * skill 命令文本契约的单测：命令形（parseSkillCommand，SDK 展开的输入语法）
 * 与展开形（parseSkillInvocation，SDK 展开的输出形状）的正反两面——正例逐字段
 * 还原，反例（形状任何一处不像）一律 null，宁可按普通消息显示也不误认。命令形的
 * 还原（skillCommandText）钉住呈现口径：复制与 rail 预览给出的文本再解析回同一对
 * name/args。
 */
import { describe, expect, test } from "bun:test";
import { parseSkillCommand, parseSkillInvocation, skillCommandText } from "./skill";

/** 照 Pi SDK 1.10.0 agent-session.js 的 _expandSkillCommand 原样拼一份展开文本 */
function expandLikeSdk(name: string, location: string, baseDir: string, body: string, args: string): string {
  const block = `<skill name="${name}" location="${location}">\nReferences are relative to ${baseDir}.\n\n${body}\n</skill>`;
  return args ? `${block}\n\n${args}` : block;
}

describe("parseSkillCommand", () => {
  test("命令名与参数按第一个空格切分，参数去首尾空白", () => {
    expect(parseSkillCommand("/skill:review 修复登录页")).toEqual({ name: "review", args: "修复登录页" });
    expect(parseSkillCommand("/skill:review   参数   保留内部空白  ")).toEqual({
      name: "review",
      args: "参数   保留内部空白",
    });
  });

  test("不带参数的裸命令：args 是空串", () => {
    expect(parseSkillCommand("/skill:review")).toEqual({ name: "review", args: "" });
    expect(parseSkillCommand("/skill:review ")).toEqual({ name: "review", args: "" });
  });

  test("空名（/skill: 直跟空白）不是命令：SDK 查无此技能必然原样透传", () => {
    expect(parseSkillCommand("/skill:")).toBeNull();
    expect(parseSkillCommand("/skill: x")).toBeNull();
  });

  test("不以 /skill: 开头的一律 null", () => {
    expect(parseSkillCommand("看看 /skill:review")).toBeNull();
    expect(parseSkillCommand("/skills:x")).toBeNull();
    expect(parseSkillCommand("/skillx:y")).toBeNull();
    expect(parseSkillCommand("普通消息")).toBeNull();
    expect(parseSkillCommand("")).toBeNull();
  });
});

describe("skillCommandText（呈现口径：复制与 rail 预览共用的命令文本）", () => {
  test("拼回 `/skill:<name> <args>`；裸命令只有 `/skill:<name>`，不带尾空格", () => {
    expect(skillCommandText({ name: "review", args: "列出风险点，重点是并发" })).toBe("/skill:review 列出风险点，重点是并发");
    expect(skillCommandText({ name: "review", args: "" })).toBe("/skill:review");
  });

  test("parseSkillCommand 的逆运算：还原出的文本再解析，得到同一对 name/args", () => {
    for (const text of ["/skill:review 修复登录页", "/skill:review", "/skill:my-skill  参数   保留内部空白"]) {
      const parsed = parseSkillCommand(text)!;
      expect(parseSkillCommand(skillCommandText(parsed))).toEqual(parsed);
    }
  });

  test("展开形还原的事实拼回去也是同一条命令（落盘 → 复制 → 粘回输入框，同一技能同一参数）", () => {
    const wire = expandLikeSdk("review", "/tmp/skills/review/SKILL.md", "/tmp/skills/review", "正文", "修复登录页");
    const invocation = parseSkillInvocation(wire)!;
    expect(skillCommandText(invocation)).toBe("/skill:review 修复登录页");
    expect(parseSkillCommand(skillCommandText(invocation))).toEqual({ name: "review", args: "修复登录页" });
    // 裸命令的展开形同样成立
    const bare = parseSkillInvocation(expandLikeSdk("review", "/tmp/skills/review/SKILL.md", "/tmp/skills/review", "正文", ""))!;
    expect(skillCommandText(bare)).toBe("/skill:review");
  });
});

describe("parseSkillInvocation", () => {
  test("SDK 展开形带参数：四样事实逐一还原", () => {
    const body = "先读 src/，再按步骤检查。\n1. 看清单\n2. 出报告";
    const wire = expandLikeSdk("review", "/home/x/.pi/skills/review/SKILL.md", "/home/x/.pi/skills/review", body, "修复登录页");
    expect(parseSkillInvocation(wire)).toEqual({
      name: "review",
      location: "/home/x/.pi/skills/review/SKILL.md",
      args: "修复登录页",
      body,
    });
  });

  test("不带参数的展开形：args 是空串", () => {
    const wire = expandLikeSdk("review", "/tmp/skills/review/SKILL.md", "/tmp/skills/review", "正文", "");
    const parsed = parseSkillInvocation(wire);
    expect(parsed?.args).toBe("");
    expect(parsed?.body).toBe("正文");
  });

  test("属性值带空格（路径含空格、名字含连字数字符）也认", () => {
    const wire = expandLikeSdk(
      "my-skill",
      "/home/user/My Skills Folder/sub/SKILL.md",
      "/home/user/My Skills Folder/sub",
      "内容",
      "",
    );
    expect(parseSkillInvocation(wire)).toEqual({
      name: "my-skill",
      location: "/home/user/My Skills Folder/sub/SKILL.md",
      args: "",
      body: "内容",
    });
  });

  test("多段参数与带换行的参数原样保留（不重切、不 trim）", () => {
    const wire = expandLikeSdk("s", "/l", "/d", "b", "第一段\n\n第二段  ");
    expect(parseSkillInvocation(wire)?.args).toBe("第一段\n\n第二段  ");
  });

  test("正文里恰好也有 </skill> 独占一行时，闭合取最后一处，正文完整还原", () => {
    const body = "格式说明：\n</skill>\n上面那行是示例，别当真。";
    const wire = expandLikeSdk("s", "/l", "/d", body, "参数");
    expect(parseSkillInvocation(wire)).toEqual({ name: "s", location: "/l", args: "参数", body });
  });

  test("空正文（SKILL.md 只有 frontmatter）也是合法展开形", () => {
    const wire = `<skill name="s" location="/l">\nReferences are relative to /d.\n\n\n</skill>`;
    const parsed = parseSkillInvocation(wire);
    expect(parsed?.body).toBe("");
    expect(parsed?.args).toBe("");
  });

  test("头三行任何一处不像都不认（null）", () => {
    const cases = [
      // 不是展开形开头（裸命令、普通文本、前导空白）
      "/skill:review 参数",
      "普通消息",
      '  <skill name="s" location="/l">\nReferences are relative to /d.\n\n正文\n</skill>',
      // 缺属性、属性换序、属性值带引号或换行
      '<skill location="/l" name="s">\nReferences are relative to /d.\n\n正文\n</skill>',
      '<skill name="s">\nReferences are relative to /d.\n\n正文\n</skill>',
      '<skill name="s" location="含"引号">\nReferences are relative to /d.\n\n正文\n</skill>',
      '<skill name="" location="/l">\nReferences are relative to /d.\n\n正文\n</skill>',
      '<skill name="s" location="">\nReferences are relative to /d.\n\n正文\n</skill>',
      // 第二行不是固定说明句（缺句点、换了措辞）
      '<skill name="s" location="/l">\nReferences are relative to /d\n\n正文\n</skill>',
      '<skill name="s" location="/l">\n相关文件都相对于 /d。\n\n正文\n</skill>',
      '<skill name="s" location="/l">\nReferences are relative to .\n\n正文\n</skill>',
      // 缺空行、开标签没换行就接正文
      '<skill name="s" location="/l">\nReferences are relative to /d.\n正文\n</skill>',
      '<skill name="s" location="/l">References are relative to /d.\n\n正文\n</skill>',
      // 闭合标签缺席或没独占一行
      '<skill name="s" location="/l">\nReferences are relative to /d.\n\n正文',
      '<skill name="s" location="/l">\nReferences are relative to /d.\n\n正文</skill>',
      '<skill name="s" location="/l">\nReferences are relative to /d.\n\n正文</skill>\n\n参数',
      // 闭合标签之后只跟一个换行（SDK 只会原样结束或接 \n\n+非空参数）
      '<skill name="s" location="/l">\nReferences are relative to /d.\n\n正文\n</skill>\n',
      '<skill name="s" location="/l">\nReferences are relative to /d.\n\n正文\n</skill>\n\n',
    ];
    for (const wire of cases) expect(parseSkillInvocation(wire)).toBeNull();
  });
});
