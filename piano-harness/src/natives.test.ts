/**
 * natives 适配层：搜索根钉定、装载成功与版本戳、状态汇报。
 * 装载失败路径（缺 addon）在同一进程里会污染缓存，由 scripts/smoke-dist 与
 * 子进程测试覆盖；这里只测成功路径与纯函数。
 */

import { describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";
import {
  PI_NATIVES_VERSION,
  loadNatives,
  nativesStatus,
  pinNativesDir,
  requireNatives,
  resolveNativesDir,
} from "./natives";
import { FILE_TYPE, FS_FILE_TYPE, GREP_MODE } from "./tools/natives-enums";

describe("pinNativesDir", () => {
  test("已显式设置的 PI_NATIVES_DIR 原样尊重", () => {
    expect(pinNativesDir({ PI_NATIVES_DIR: "/custom/natives" })).toBe("/custom/natives");
  });

  test("未设置 → 钉在可执行文件同目录的 natives/", () => {
    const env: NodeJS.ProcessEnv = {};
    expect(pinNativesDir(env)).toBe(join(dirname(process.execPath), "natives"));
    expect(env.PI_NATIVES_DIR).toBe(join(dirname(process.execPath), "natives"));
  });

  test("空串视同未设置", () => {
    const env: NodeJS.ProcessEnv = { PI_NATIVES_DIR: "" };
    expect(pinNativesDir(env)).toBe(join(dirname(process.execPath), "natives"));
  });
});

describe("resolveNativesDir", () => {
  test("可执行文件旁 natives/<version> 优先（Flatpak / dist 自检布局）", () => {
    const adjacent = join("/app/Helpers", "natives");
    const exists = (path: string) => path === join(adjacent, PI_NATIVES_VERSION);
    expect(resolveNativesDir("/app/Helpers", exists)).toBe(adjacent);
  });

  test("macOS .app：Helpers 旁没有时回落 Contents/Resources/natives/<version>", () => {
    const resources = join("/app/Contents/Resources", "natives");
    const exists = (path: string) => path === join(resources, PI_NATIVES_VERSION);
    expect(resolveNativesDir("/app/Contents/Helpers", exists)).toBe(resources);
  });

  test("两处都没有 → 回落到可执行文件旁的 natives/（开发态空操作）", () => {
    expect(resolveNativesDir("/app/Helpers", () => false)).toBe(join("/app/Helpers", "natives"));
  });
});

describe("loadNatives", () => {
  test("装载成功：版本戳与锁定版一致，状态 ready，requireNatives 返回同一句柄", async () => {
    const loaded = await loadNatives();
    expect(loaded).toBeDefined();
    expect(loaded!.__piNativesBuildVersion()).toBe(PI_NATIVES_VERSION);
    const status = nativesStatus();
    expect(status.state).toBe("ready");
    if (status.state === "ready") {
      expect(status.version).toBe(PI_NATIVES_VERSION);
      // 测试可能带 PI_NATIVES_DIR 运行（避免探用户 home），与钉定规则同口径
      expect(status.nativesDir).toBe(process.env.PI_NATIVES_DIR ?? join(dirname(process.execPath), "natives"));
    }
    const required = await requireNatives();
    expect(required).toBe(loaded as typeof required);
    // 幂等：第二次装载返回同一对象（dlopen 只发生一次）
    expect(await loadNatives()).toBe(loaded as typeof required);
  });

  test("引擎在位：EditStore / Shell / grep 等关键导出可用", async () => {
    const natives = await requireNatives();
    expect(typeof natives.grep).toBe("function");
    expect(typeof natives.glob).toBe("function");
    expect(typeof natives.astGrep).toBe("function");
    expect(typeof natives.astEdit).toBe("function");
    expect(typeof natives.pdfToMarkdown).toBe("function");
    expect(typeof natives.Shell).toBe("function");
    expect(typeof natives.EditSession).toBe("function");
    expect(typeof natives.EditStore).toBe("function");
    expect(natives.hashlineFileHash("hello\n")).toMatch(/^[0-9A-F]{4}$/);
  });

  test("枚举镜像与上游一致（工具层不得静态 import pi-natives，见 tools/natives-enums.ts）", async () => {
    const natives = await requireNatives();
    expect(natives.FileType.File).toBe(FILE_TYPE.file);
    expect(natives.FileType.Dir).toBe(FILE_TYPE.dir);
    expect(natives.FileType.Symlink).toBe(FILE_TYPE.symlink);
    expect(natives.GrepOutputMode.Content).toBe(GREP_MODE.content);
    expect(natives.GrepOutputMode.FilesWithMatches).toBe(GREP_MODE.files);
    expect(natives.GrepOutputMode.Count).toBe(GREP_MODE.count);
    expect(natives.ShellFsFileType.File).toBe(FS_FILE_TYPE.file);
    expect(natives.ShellFsFileType.Dir).toBe(FS_FILE_TYPE.dir);
    expect(natives.ShellFsFileType.Symlink).toBe(FS_FILE_TYPE.symlink);
  });
});
