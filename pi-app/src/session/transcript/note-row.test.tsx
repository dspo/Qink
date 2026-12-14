/**
 * 通知行的组件测试：一行安静话；压缩摘要带来源标识（issue_10：archive
 * 图标 + 「压缩摘要」标签），普通通知 branch 图标、无标签。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { setLocale } from "@/ui/i18n";
import type { NoteEntry } from "@/store/transcript";
import { NoteRow } from "./note-row";

function entry(overrides: Partial<NoteEntry> & { text: string }): NoteEntry {
  return { kind: "note", id: `note:${overrides.id ?? "x"}`, ...overrides } as NoteEntry;
}

function row(note: NoteEntry) {
  return render(<NoteRow entry={() => note} />);
}

beforeEach(() => setLocale("zh-CN"));
afterEach(() => cleanup());

describe("普通通知", () => {
  test("一行安静话：branch 图标、无来源标识", () => {
    const page = row(entry({ text: "早先的摘要" }));
    const note = page.getByTestId("session-note");
    expect(note.textContent).toContain("早先的摘要");
    expect(note.querySelector("svg")?.classList.contains("lucide-git-branch")).toBe(true);
    expect(page.queryByTestId("note-compaction-label")).toBeNull();
  });
});

describe("压缩摘要（issue_10）", () => {
  test("archive 图标 + 「压缩摘要」标签，与通知一眼可分", () => {
    const page = row(entry({ id: "c1", text: "压缩后的摘要", source: "compaction" }));
    const note = page.getByTestId("session-note");
    expect(note.textContent).toContain("压缩后的摘要");
    expect(note.querySelector("svg")?.classList.contains("lucide-archive")).toBe(true);
    expect(page.getByTestId("note-compaction-label").textContent).toBe("压缩摘要");
  });

  test("en 文案：Compaction summary", () => {
    setLocale("en");
    const page = row(entry({ id: "c2", text: "summary", source: "compaction" }));
    expect(page.getByTestId("note-compaction-label").textContent).toBe("Compaction summary");
  });
});
