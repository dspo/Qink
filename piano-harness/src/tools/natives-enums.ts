/**
 * pi-natives 字符串/数字枚举的本地镜像——**不能**从 `@oh-my-pi/pi-natives` 静态 import
 * 枚举值：那是值导入，bundler 会把该模块的顶层 `loadNative()`（dlopen + 探测搜索根）
 * 提前到进程启动，早于 natives.ts 钉 `PI_NATIVES_DIR`，loader 就会去探用户 home 下的
 * `~/.omp/natives`（编译产物实测：在 hello 之前崩）。工具层对 pi-natives 只能
 * `import type`；枚举值要么经运行时 `Natives` 句柄取，要么用这里的镜像常量。
 *
 * 镜像与上游的一致性由 natives.test.ts 的「枚举镜像」断言守着（上游改值即测试红）。
 */

import type { FileType, GrepOutputMode, ShellFsFileType } from "@oh-my-pi/pi-natives";

/** `FileType`（数字枚举）：file=1 / dir=2 / symlink=3。 */
export const FILE_TYPE = { file: 1, dir: 2, symlink: 3 } as { readonly file: FileType; readonly dir: FileType; readonly symlink: FileType };

/** `GrepOutputMode`（字符串枚举）。 */
export const GREP_MODE = {
  content: "content",
  files: "filesWithMatches",
  count: "count",
} as { readonly content: GrepOutputMode; readonly files: GrepOutputMode; readonly count: GrepOutputMode };

/** `ShellFsFileType`（字符串枚举）。 */
export const FS_FILE_TYPE = {
  file: "file",
  dir: "dir",
  symlink: "symlink",
} as { readonly file: ShellFsFileType; readonly dir: ShellFsFileType; readonly symlink: ShellFsFileType };
