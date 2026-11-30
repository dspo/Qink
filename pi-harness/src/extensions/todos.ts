/**
 * `todos` 扩展条目（搬自  的 extensions/todos.ts）：计划工具、
 * `zu-todos` 提示节与随包技能，一起挂在注册表的单一开关后面。
 *
 * 条目按会话构建（存储与引导都是 per-session），所以——照 ask 条目的范例
 * ——它由 `PiSessionRuntime.attach` 组合，而不是进静态 `ZU_EXTENSIONS`。
 * 关掉扩展会同时移除六个工具、技能（目录随 `skillDirs`）与提示节；宿主
 * 通道（`_zu/todos/*`）保留可用，因为面板编辑的是这些工具同样读写的存储，
 * 与扩展无关。
 */

import type { ZuExtension } from "../registry";
import { bundledSkillDir } from "../registry";
import { todosTools } from "../todos/tools";

/**
 * 注册表条目：一个名字（`disabledExtensions` 的键）、工厂，以及本扩展拥有
 * 的技能根。`stateDir` 是 settings.ts 的 `zuStateDir()`。
 */
export function todosExtensionEntry(sessionId: string, stateDir: string): ZuExtension {
  return {
    name: "todos",
    factory: () => todosTools({ sessionId, stateDir }),
    skillDirs: [bundledSkillDir("todos")],
  };
}
