/**
 * 预览类型路由单测：text / image / binary / large 判定、base64 解码、
 * 大小格式化、扩展名 → 语言映射。纯函数，无 DOM。
 */
import { describe, expect, test } from "bun:test";
import type { TextOk } from "./bridge/types";
import {
  LARGE_PREVIEW_BYTES,
  classifyPreview,
  decodeRangeText,
  fileExtension,
  formatSize,
  isImagePath,
} from "./preview";
import { languageForPath } from "./highlight-lang";

const textOk: TextOk = { ok: true, size: 10, text: "hello", encoding: "utf-8" };

describe("classifyPreview", () => {
  test("图片扩展名优先走 image（即便 readText 给了文本）", () => {
    expect(classifyPreview("/r/a.png", textOk)).toBe("image");
    expect(classifyPreview("/r/photo.JPG", textOk)).toBe("image");
    expect(classifyPreview("/r/icon.svg", textOk)).toBe("image");
  });

  test("binary 标记 → binary", () => {
    expect(classifyPreview("/r/blob.bin", { ok: true, size: 4096, binary: true })).toBe("binary");
  });

  test("tooLarge 标记 → large", () => {
    expect(classifyPreview("/r/big.log", { ok: true, size: 5 * 1024 * 1024, tooLarge: true })).toBe("large");
  });

  test("其余 → text", () => {
    expect(classifyPreview("/r/main.ts", textOk)).toBe("text");
    expect(classifyPreview("/r/README", { ok: true, size: 3, text: "hi" })).toBe("text");
  });

  test("binary 优先于 tooLarge（宿主语义：先判二进制）", () => {
    expect(classifyPreview("/r/x", { ok: true, size: 1, binary: true, tooLarge: true })).toBe("binary");
  });
});

describe("isImagePath / fileExtension", () => {
  test("常见图片扩展名大小写不敏感", () => {
    expect(isImagePath("/a/b.webp")).toBe(true);
    expect(isImagePath("/a/b.JPEG")).toBe(true);
    expect(isImagePath("/a/b.ts")).toBe(false);
    expect(isImagePath("/a/noext")).toBe(false);
  });

  test("点文件不算扩展名；多级点取最后一段", () => {
    expect(fileExtension("/a/.gitignore")).toBe("");
    expect(fileExtension("/a/archive.tar.gz")).toBe("gz");
    expect(fileExtension("/a/main.test.ts")).toBe("ts");
  });
});

describe("decodeRangeText", () => {
  test("base64 → UTF-8 文本（含多字节字符）", () => {
    const source = "你好，世界\nline 2";
    const base64 = Buffer.from(source, "utf-8").toString("base64");
    expect(decodeRangeText(base64)).toBe(source);
  });

  test("截断切断的多字节字符替换为 U+FFFD，不抛错", () => {
    const bytes = new TextEncoder().encode("ab中文");
    const cut = bytes.slice(0, 4); // 切在「中」的中间
    const base64 = Buffer.from(cut).toString("base64");
    const decoded = decodeRangeText(base64);
    expect(decoded.startsWith("ab")).toBe(true);
    expect(decoded).toContain("\uFFFD");
  });

  test("超大预览窗口是 64 KiB", () => {
    expect(LARGE_PREVIEW_BYTES).toBe(65_536);
  });
});

describe("formatSize", () => {
  test("按 1024 进位", () => {
    expect(formatSize(512)).toBe("512 B");
    expect(formatSize(2048)).toBe("2.0 KiB");
    expect(formatSize(5 * 1024 * 1024)).toBe("5.0 MiB");
    expect(formatSize(-1)).toBe("未知大小");
  });
});

describe("languageForPath", () => {
  test("扩展名映射到已装 grammar", () => {
    expect(languageForPath("/r/main.ts")).toBe("typescript");
    expect(languageForPath("/r/App.tsx")).toBe("tsx");
    expect(languageForPath("/r/script.py")).toBe("python");
    expect(languageForPath("/r/CMakeLists.txt")).toBeNull();
    expect(languageForPath("/r/a.yaml")).toBe("yaml");
    expect(languageForPath("/r/a.cpp")).toBe("cpp");
    expect(languageForPath("/r/a.h")).toBe("c");
  });

  test("未知扩展名 / 无扩展名 → null（普通 <pre>）", () => {
    expect(languageForPath("/r/data.unknown")).toBeNull();
    expect(languageForPath("/r/Makefile")).toBeNull();
    expect(languageForPath("/r/.gitignore")).toBeNull();
  });

  test("shell rc 文件按名字命中 bash", () => {
    expect(languageForPath("/home/u/.zshrc")).toBe("bash");
  });
});
