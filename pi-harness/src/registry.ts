/**
 * 本应用随包发行的扩展注册表。
 *
 * 此前一个内置扩展只是 `PiHarnessSession.build` 里的匿名工厂：没有名字、
 * 没有开关、没有技能。后续消费者（ask、todos、visualize、artifacts）各自
 * 需要一个身份，以便：
 *
 * - `~/.steer/settings.json` 的 `disabledExtensions` 能单独关掉一个，而不
 *   波及常开的门禁与派发；
 * - 技能属于使用它的扩展：关掉扩展，它的技能也不再加载（`skillDirs` →
 *   `additionalSkillPaths`）；
 * - 重名冲突在 pi 的诊断里有主（`zu:<name>`）。
 *
 * 本文件只提供机制。静态注册表 `ZU_EXTENSIONS` 收真正静态的条目：visualize
 * 是第一个（无状态、无技能，一个纯工具）。带 per-session 状态的真实条目
 * （ask、todos）仍由会话建立时组装——一条记录、一个技能目录，装配点不用再改。
 *
 * ## 优先级（对 pi 1.5.0 实测，1.10.0 复核仍成立，不是假设）
 *
 * pi 按扩展装载顺序解析工具名：先注册者赢（`ExtensionRunner` 对同名工具
 * 保留第一个）。由此有两条结论，也正是装配点要重排的原因：
 *
 * 1. 宿主 inline 工厂之间，数组顺序就是优先级——靠前者赢；
 * 2. 资源装载器把**每个** inline 工厂都排在 `~/.pi` 与项目里找到的扩展文件
 *    之后，所以不重排的话，用户包会遮蔽宿主工具（实证：用户包里的
 *    `probeTool` 赢了 inline 工厂的，而两个 inline 工厂之间是前者赢）。
 *
 * 宿主把部分工具名绑到界面（dispatch，以及后续 A1–A4 的工具），所以
 * `assembleServices` 在会话绑定前把 inline（宿主）扩展整体前移。注册表条目
 * 命名 `zu:<name>`，让这个决定与冲突诊断保持可读。
 */

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { visualizeExtensionEntry } from "./extensions/visualize";

/** 设置里的键：也是 `disabledExtensions` 的条目名。永远稳定。 */
export interface ZuExtension {
  /** 一个裸名字，用作设置键与技能目录名。 */
  name: string;
  /** 用会话的设置构建，重载时会重新决定。 */
  factory: (settings: ZuExtensionSettings) => (pi: ExtensionAPI) => void;
  /** 本扩展拥有的技能根，绝对路径。省略 = 不带技能。 */
  skillDirs?: string[];
  /**
   * 默认关闭，除非用户启用。缺省为 true。v1 只读 `disabledExtensions`，
   * 所以这里的 `false` 目前表示「永不启用」——opt-in 列表是后续的事，
   * 不是缺分支。
   */
  defaultEnabled?: boolean;
}

/** 装配层从 `~/.steer/settings.json` 读到的内容，每个会话读一次。 */
export interface ZuExtensionSettings {
  /** 用户关掉的扩展。 */
  disabled: ReadonlySet<string>;
  /** 整个文件，留给扩展自己将来的设置键。 */
  raw: Record<string, unknown>;
}

/** `composeExtensions` 交给装配层的东西。 */
export interface ComposedExtensions {
  /** 带名字的 inline 工厂（`<inline:zu:name>`），按注册表顺序。 */
  factories: InlineExtension[];
  /** 已启用扩展的技能根，去重，按注册表顺序。 */
  skillDirs: string[];
}

/** inline 工厂的名字前缀：`zu:todos` 显示为 `<inline:zu:todos>`。 */
export const ZU_EXTENSION_PREFIX = "zu:";

/**
 * 本构建随包发行的静态条目。机制用夹具测试，而带 per-session 状态的真实
 * 条目（ask 的信箱桥、todos 按会话 id 建键的存储）在会话建立时以
 * `todosExtensionEntry(...)` 之类的辅助函数追加到组合列表里；这个数组只收
 * 真正静态的条目——visualize 是第一个，`disabledExtensions: ["visualize"]`
 * 即可关掉，常开的门禁、artifacts 守卫与派发不受影响。
 */
export const ZU_EXTENSIONS: ZuExtension[] = [visualizeExtensionEntry()];

/**
 * 旁件目录基座解析（随包技能目录 `skills/`），兼容三种布局：
 *
 * - 编译后（Flatpak 等）：可执行文件旁的 `skills/`；
 * - macOS .app：`Contents/Resources/skills/`（打包管线把 bundle.dirs 整目录旁件放
 *   Resources——Contents/Helpers 下含点子目录会被 codesign 当嵌套 bundle，整包签不过）；
 * - 源码运行：`pi-harness/src/registry.ts` → `pi-harness/skills`。
 */
export function resolveSkillsBase(
  execDir: string,
  sourceDir: string,
  exists: (path: string) => boolean = existsSync,
): string {
  const beside = join(execDir, "skills");
  if (exists(beside)) return beside;
  const resources = join(execDir, "..", "Resources", "skills");
  if (exists(resources)) return resources;
  return join(sourceDir, "skills");
}

/** 随包技能所在位置（解析规则见 resolveSkillsBase）。 */
export function skillsBase(): string {
  return resolveSkillsBase(
    dirname(process.execPath),
    join(dirname(fileURLToPath(import.meta.url)), ".."),
  );
}

/** 扩展拥有的技能根：两种布局下都是 `skills/<name>`。 */
export function bundledSkillDir(name: string): string {
  return join(skillsBase(), name);
}

/**
 * 构建已启用的扩展并收集它们的技能根。
 *
 * - 用户在设置里列了名字，或 `defaultEnabled` 为 false 时跳过（v1 没有
 *   opt-in 列表，关掉就是关掉）；
 * - 重名 `name` 直接抛：注册表是编译期常量，重名是 bug，不是用户输入；
 * - 每次调用每个工厂只构建一次；重载会重新组合，所以设置变更在下一次
 *   `session/new` 或 `session/load` 生效；
 * - `skillDirs` 保持注册表顺序并去重（两个扩展可以共享一个技能根，同一
 *   路径重复只会多出诊断）。
 */
export function composeExtensions(
  registry: readonly ZuExtension[],
  settings: ZuExtensionSettings,
): ComposedExtensions {
  const factories: InlineExtension[] = [];
  const skillDirs: string[] = [];
  const seen = new Set<string>();
  for (const extension of registry) {
    if (seen.has(extension.name)) {
      throw new Error(`duplicate Zu extension name "${extension.name}"`);
    }
    seen.add(extension.name);
    if (extension.defaultEnabled === false) continue;
    if (settings.disabled.has(extension.name)) continue;
    factories.push({
      name: `${ZU_EXTENSION_PREFIX}${extension.name}`,
      factory: extension.factory(settings),
    });
    for (const dir of extension.skillDirs ?? []) {
      if (!skillDirs.includes(dir)) skillDirs.push(dir);
    }
  }
  return { factories, skillDirs };
}
