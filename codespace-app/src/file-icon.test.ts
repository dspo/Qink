/**
 * 文件类型图标纯映射单测：多段扩展名 / 特殊整名优先 / 大小写不敏感 /
 * 目录恒 folder / 符号链接按名取型 / 未知回默认（color null = currentColor）。
 */
import { describe, expect, test } from "bun:test";
import { fileIconFor } from "./file-icon";

describe("fileIconFor 扩展名映射", () => {
  test("扩展名取最后一段：tsconfig.base.json → json", () => {
    expect(fileIconFor("tsconfig.base.json", "file")).toEqual({ key: "braces", color: "#cbcb41" });
    expect(fileIconFor("main.test.ts", "file")).toEqual({ key: "code", color: "#3178c6" });
    expect(fileIconFor("archive.tar.gz", "file")).toEqual({ key: "file", color: null });
  });

  test("conventional 定值配色", () => {
    expect(fileIconFor("a.ts", "file").color).toBe("#3178c6");
    expect(fileIconFor("a.js", "file").color).toBe("#cbcb41");
    expect(fileIconFor("a.json", "file").color).toBe("#cbcb41");
    expect(fileIconFor("Main.qml", "file")).toEqual({ key: "qml", color: "#43a047" });
    expect(fileIconFor("bridge.cpp", "file").color).toBe("#5c6bc0");
    expect(fileIconFor("lib.rs", "file").color).toBe("#ff7043");
    expect(fileIconFor("main.go", "file").color).toBe("#00add8");
    expect(fileIconFor("app.css", "file").key).toBe("hash");
    expect(fileIconFor("theme.scss", "file").key).toBe("hash");
    expect(fileIconFor("ci.yaml", "file")).toEqual({ key: "yaml", color: "#ef5350" });
    expect(fileIconFor("run.sh", "file").key).toBe("terminal");
    expect(fileIconFor("pixel.png", "file").key).toBe("image");
    expect(fileIconFor("vite.config.toml", "file").key).toBe("config");
    expect(fileIconFor("server.pem", "file").key).toBe("lock");
    expect(fileIconFor("index.html", "file").key).toBe("markup");
    expect(fileIconFor("README.md", "file").key).toBe("text");
  });

  test("大小写不敏感", () => {
    expect(fileIconFor("MAIN.TS", "file")).toEqual(fileIconFor("main.ts", "file"));
    expect(fileIconFor("App.QmL", "file")).toEqual(fileIconFor("app.qml", "file"));
  });
});

describe("fileIconFor 特殊整名优先", () => {
  test(".gitignore / CMakeLists.txt / package-lock.json / bun.lock", () => {
    expect(fileIconFor(".gitignore", "file")).toEqual({ key: "git", color: "#f05133" });
    expect(fileIconFor("CMakeLists.txt", "file")).toEqual({ key: "config", color: "#6d8086" });
    expect(fileIconFor("cmakelists.TXT", "file")).toEqual(fileIconFor("CMakeLists.txt", "file"));
    // 整名优先于扩展名：package-lock.json 不走 json 的花括号
    expect(fileIconFor("package-lock.json", "file")).toEqual({ key: "lock", color: "#cbcb41" });
    expect(fileIconFor("bun.lock", "file")).toEqual({ key: "lock", color: "#cbcb41" });
    expect(fileIconFor("Makefile", "file").key).toBe("config");
    expect(fileIconFor("Dockerfile", "file").key).toBe("config");
  });
});

describe("fileIconFor 目录 / 符号链接 / 未知", () => {
  test("目录恒 folder（名字带扩展名也一样）", () => {
    expect(fileIconFor("src", "dir")).toEqual({ key: "folder", color: null });
    expect(fileIconFor("assets.png", "dir")).toEqual({ key: "folder", color: null });
  });

  test("符号链接按名取型", () => {
    expect(fileIconFor("link.ts", "symlink")).toEqual(fileIconFor("link.ts", "file"));
    expect(fileIconFor(".gitignore", "symlink")).toEqual(fileIconFor(".gitignore", "file"));
  });

  test("未知扩展名 / 无扩展名 / 空名 → 默认（color null = currentColor）", () => {
    expect(fileIconFor("data.unknownext", "file")).toEqual({ key: "file", color: null });
    expect(fileIconFor("Makefile2", "file")).toEqual({ key: "file", color: null });
    expect(fileIconFor("", "file")).toEqual({ key: "file", color: null });
    expect(fileIconFor("trailing.", "file")).toEqual({ key: "file", color: null });
  });
});
