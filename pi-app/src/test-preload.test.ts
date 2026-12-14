/**
 * 测试预载的契约（test-preload.ts）：
 * - 次序：happy-dom 的全局先登记，其余模块登记之后才加载。@floating-ui/react-dom
 *   在求值时用 `typeof document` 定死 isClient，静态 import 会让它先于登记求值、
 *   永远按服务端走（算位置的 layout effect 成了 noop）——Base UI 的弹层测试
 *   （esc-focus、non-modal）随之全部超时。那边是症状，这里钉病因。
 * - 接线：Markdown 的宿主接到 openLink 桥、重依赖关掉，与生产入口一致。
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const PRELOAD = join(import.meta.dir, "test-preload.ts");

describe("测试预载的次序与接线", () => {
  test("静态 import 只许有登记 DOM 的那一个；其余都在 register() 之后动态加载", async () => {
    const source = await Bun.file(PRELOAD).text();
    const code = source.replace(/^\/\*[\s\S]*?\*\/\n/, "");
    const staticImports = Array.from(code.matchAll(/^import\s[^;]*?from\s+"([^"]+)";$/gm), (match) => match[1]);
    expect(staticImports).toEqual(["@happy-dom/global-registrator"]);

    const registered = code.indexOf("GlobalRegistrator.register();");
    const firstDynamic = code.indexOf("await import(");
    expect(registered).toBeGreaterThan(0);
    expect(firstDynamic).toBeGreaterThan(registered);
    // register() 之后不许再出现静态 import（写在后面的静态 import 照样先求值）
    expect(/^import\s/m.test(code.slice(registered))).toBe(false);
  });

  test("接线：Markdown 的宿主接到 openLink 桥，重依赖关掉", async () => {
    const source = await Bun.file(PRELOAD).text();
    expect(source).toContain('import("./components/markdown")');
    expect(source).toContain("setLazyLibsEnabled(false)");
    expect(source).toContain("configureMarkdownHost({ openLink })");
  });
});
