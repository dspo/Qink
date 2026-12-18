/**
 * Pi SDK skill 命令的文本契约。用户敲 `/skill:<name> <args>`，pi-app 不拦截、
 * 原样进 SDK；SDK 在 AgentSession.prompt 里原地展开（1.10.0 的 agent-session.js
 * `_expandSkillCommand`）：落盘与会话文件、get_entries 回放的用户消息都是展开
 * 后的全文——转录要还原「命令与参数」就得从展开文本反解
 * （docs/pi-app-v2-design.md §6）。
 *
 * 本模块是反解的唯一定义，两个方向：
 * - parseSkillCommand：命令形（SDK 展开的输入语法），发送时乐观行用它把
 *   「参数先行」的显示提前到认领之前；
 * - parseSkillInvocation：展开形（SDK 展开的输出形状），转录归约用它从落盘
 *   文本还原 name/location/body/args。
 *
 * 呈现要把还原出的事实拼回命令文本时（user 气泡的复制、导航 rail 的预览）走
 * skillCommandText——parseSkillCommand 的逆运算，口径只此一处，两处不会各写各的。
 *
 * 展开形的识别从严：头三行（开标签两属性、固定说明行、空行）加独占一行的
 * 闭合标签必须端到端全对上，任何一处不像就判 null——模型或用户照样子写的
 * 「看起来像」的文本，只要不是 SDK 的原样产物，就不许误认（误认会把用户消息
 * 的正文当成参数吃掉）。纯函数、零依赖。
 */

/** skill 命令形：斜杠命令本身（SDK `_expandSkillCommand` 的输入语法） */
export interface SkillCommand {
  /** 技能名（`/skill:` 之后、第一个空格之前） */
  name: string;
  /** 第一个空格之后的全文去首尾空白（SDK 同款切法；裸命令是空串） */
  args: string;
}

/** skill 展开形的一次解析：SDK 拼进落盘文本的四样事实 */
export interface SkillInvocation {
  /** 技能名（`<skill name="…">` 属性原样，不转义不 trim） */
  name: string;
  /** SKILL.md 全路径（`location` 属性原样） */
  location: string;
  /** 命令参数（闭合标签之后 `\n\n` 的原文，原样保留；裸命令是空串） */
  args: string;
  /** SKILL.md 去 frontmatter trim 后的正文（SDK 的 `stripFrontmatter(content).trim()`） */
  body: string;
}

/**
 * 命令形的识别，逐字对齐 SDK 的切法：`/skill:` 前缀、名字取到第一个空格、
 * 其余 trim 成参数。空名给 null——SDK 拿空名查技能必然查不到、原样透传，
 * 命令形不成立；查到了但技能不在目录里（未知技能）SDK 同样透传，那一步
 * 不归本函数（调用方拿目录核对，见 pi-app 乐观行）。
 */
export function parseSkillCommand(text: string): SkillCommand | null {
  if (!text.startsWith("/skill:")) return null;
  const spaceIndex = text.indexOf(" ");
  const name = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
  if (!name) return null;
  const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();
  return { name, args };
}

/**
 * 命令形的还原（呈现口径，设计规格 §6）：name 与 args 拼回 `/skill:<name> <args>`；
 * 裸命令（args 空串）只有 `/skill:<name>`，不带尾空格。parseSkillCommand 的逆
 * 运算（参数已 trim，解析 → 还原 → 再解析得到同一对 name/args）。
 */
export function skillCommandText(command: Pick<SkillCommand, "name" | "args">): string {
  return command.args ? `/skill:${command.name} ${command.args}` : `/skill:${command.name}`;
}

/**
 * 展开形的头三行：开标签（name/location 两属性各占其位，属性值不含引号与
 * 换行——SDK 原样插入不做 XML 转义，值里真有引号就拼不出可辨认的形状，判
 * null）+ 固定说明行（`References are relative to <baseDir>.`，句点收尾）+ 空行。
 */
const SKILL_INVOCATION_HEAD =
  /^<skill name="([^"\n]+)" location="([^"\n]+)">\nReferences are relative to ([^\n]+)\.\n\n/;

/** 闭合标签独占一行的前缀（正文与闭合之间的换行） */
const SKILL_CLOSER = "\n</skill>";

/**
 * 解析一条消息里的 skill 展开形。识别规则（与 `_expandSkillCommand` 的拼接
 * 逐字对应）：
 * 1. 文本以开标签起头（位置 0，不 trim），头三行匹配 SKILL_INVOCATION_HEAD；
 * 2. 闭合标签独占一行，取**最后一处**——正文里可能出现同形行（技能文档讲解
 *   格式时），最后一处才是真闭合；闭合之前是正文（可以是空串：SKILL.md 只有
 *    frontmatter 时 SDK 拼出空正文）；
 * 3. 闭合之后要么全文结束（args 空串），要么 `\n\n` 加非空参数（SDK 只在
 *    参数 trim 后非空时才追加；单独的 `\n\n` 或别的尾巴都不是 SDK 的产物）。
 * 已知取舍：参数里恰好也有「\n\n</skill>\n\n」样式的文本时无从分辨（SDK 不做
 * 转义，两种拼法产出同一段文本），按最后一处闭合切分——参数并进正文，不会
 * 张冠李戴到别的技能上。
 */
export function parseSkillInvocation(text: string): SkillInvocation | null {
  const head = SKILL_INVOCATION_HEAD.exec(text);
  if (!head) return null;
  const bodyStart = head[0].length;
  const closeAt = text.lastIndexOf(SKILL_CLOSER);
  if (closeAt < bodyStart) return null;
  const tail = text.slice(closeAt + SKILL_CLOSER.length);
  let args: string;
  if (tail === "") {
    args = "";
  } else if (tail.startsWith("\n\n") && tail.length > 2) {
    args = tail.slice(2);
  } else {
    return null;
  }
  return {
    name: head[1] ?? "",
    location: head[2] ?? "",
    args,
    body: text.slice(bodyStart, closeAt),
  };
}
