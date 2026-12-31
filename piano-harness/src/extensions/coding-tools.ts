/**
 * Piano 的编码工具集扩展（`coding-tools`）——**替换** durable 自带的同名工具集：
 * read / write / edit / bash 不再来自 `@earendil-works/pi-durable/tools`，而是 oh-my-pi
 * 工具语义在 pi-natives 引擎上的移植（各工具文件头有说明与出处）；并新增
 * wait（后台作业）、grep / glob（检索）、ast_grep / ast_edit（结构化搜索与改写）。
 *
 * 扩展名沿用 `coding-tools`：codemode 按注册表名字调用 `tools.read / tools.bash`，
 * 宿主 ToolCard 按工具名分图标与展示，名字不变则两边零改动。Windows 不再单独注册
 * `powershell`——内嵌的 bash 兼容 shell 三端同一套工具语义。
 *
 * 装配顺序即模型看到的工具顺序：文件三件 → shell → wait → 检索 → 结构化。
 * `ShellJobTask` 随扩展注册（durable 按 name 解析任务），bash 为后台作业建任务、
 * wait 等任务。
 */

import { defineExtension, type Extension } from "@earendil-works/pi-durable";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import type { Natives } from "../natives";
import { createAstEditTool } from "../tools/ast-edit";
import { createAstGrepTool } from "../tools/ast-grep";
import { createBashTool } from "../tools/bash";
import { createEditTool } from "../tools/edit";
import { createGrepTool } from "../tools/grep";
import { createGlobTool } from "../tools/glob";
import { createReadTool } from "../tools/read";
import { createWaitTool } from "../tools/wait";
import { createWriteTool } from "../tools/write";
import { registerShellJobTasks, ShellJobTask } from "../tools/shell-job-task";
import { createShellSessionTask } from "../tools/shell-session-task";
import type { PianoToolState } from "../tools/state";

export interface PianoCodingToolsOptions {
  readonly toolState: PianoToolState;
  /** 图片处理器（read 的图片通道；pi-images）。 */
  readonly images?: ImageProcessor;
  /** 已装载的原生能力库（省略则各工具首次调用时装载）。 */
  readonly natives?: Natives;
  /** bash 的缺省截止（秒）；缺省 600。 */
  readonly bashDefaultTimeoutSeconds?: number;
}

export function createPianoCodingTools(options: PianoCodingToolsOptions): Extension {
  const common = { toolState: options.toolState, ...(options.natives === undefined ? {} : { natives: options.natives }) };
  const shellSessionTask = createShellSessionTask(options.toolState);
  registerShellJobTasks(options.toolState);
  return defineExtension({
    name: "coding-tools",
    tools: [
      createReadTool({ ...common, ...(options.images === undefined ? {} : { images: options.images }) }),
      createWriteTool(common),
      createEditTool(common),
      createBashTool({ ...common, shellSessionTask, ...(options.bashDefaultTimeoutSeconds === undefined ? {} : { defaultTimeoutSeconds: options.bashDefaultTimeoutSeconds }) }),
      createWaitTool(common),
      createGrepTool(common),
      createGlobTool(common),
      createAstGrepTool(common),
      createAstEditTool(common),
    ],
    tasks: [ShellJobTask, shellSessionTask],
  });
}
