/**
 * 用户行的图片承载（Q40）：实时 message_end 与 get_entries 快照同一个出口
 * （transcript.ts 的 settleUserRow），图片块按线上形状原样落进行里。
 */
import { describe, expect, test } from "bun:test";
import type { RpcImageContent } from "@steer/pi-contracts";
import { emptyTranscript, imagesOfContent, mergeSnapshot, reduceEntry, reduceEvent, type SessionEntry, type UserEntry } from "./transcript";

const IMAGE: RpcImageContent = { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" };

function userSnapshot(timestamp: number, content: unknown, id = "entry-img"): SessionEntry {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: "2026-11-27T00:00:00.000Z",
    message: { role: "user", content, timestamp },
  } as unknown as SessionEntry;
}

describe("imagesOfContent", () => {
  test("只收形状完整的图片块（type/data/mimeType）", () => {
    expect(
      imagesOfContent([
        { type: "text", text: "看图" },
        IMAGE,
        { type: "image", data: "", mimeType: "image/png" },
        { type: "image", data: "AAAA", mimeType: "image/svg+xml" },
        { type: "image", data: "AAAA" },
        null,
      ]),
    ).toEqual([IMAGE]);
    expect(imagesOfContent("纯文本")).toEqual([]);
  });
});

describe("用户行的图片", () => {
  test("实时 message_end：图片随用户行落定稿行", () => {
    const state = reduceEvent(emptyTranscript(), {
      type: "message_end",
      message: { role: "user", content: [{ type: "text", text: "看图" }, IMAGE], timestamp: 100 },
    } as never);
    const row = state.entries[0] as UserEntry;
    expect(row.kind).toBe("user");
    expect(row.text).toBe("看图");
    expect(row.images).toEqual([IMAGE]);
  });

  test("只有图片没有文字：也是一条合法的用户行", () => {
    const state = reduceEvent(emptyTranscript(), {
      type: "message_end",
      message: { role: "user", content: [{ type: "text", text: "" }, IMAGE], timestamp: 101 },
    } as never);
    const row = state.entries[0] as UserEntry;
    expect(row.kind).toBe("user");
    expect(row.text).toBe("");
    expect(row.images).toEqual([IMAGE]);
  });

  test("快照路径：get_entries 的用户条目带图片，合并快照后仍在", () => {
    const live = reduceEvent(emptyTranscript(), {
      type: "message_end",
      message: { role: "user", content: [{ type: "text", text: "" }, IMAGE], timestamp: 102 },
    } as never);
    const snapshot = [userSnapshot(102, [{ type: "text", text: "" }, IMAGE])];
    // 先走条目路径：与实时行按 kind:timestamp 对上，不产生第二行
    const rebuilt = reduceEntry(emptyTranscript(), snapshot[0]!);
    const merged = mergeSnapshot(live, snapshot);
    expect(rebuilt.entries).toHaveLength(1);
    expect(merged.entries).toHaveLength(1);
    const row = merged.entries[0] as UserEntry;
    expect(row.images).toEqual([IMAGE]);
    expect(row.pi?.entryId).toBe("entry-img");
  });

  test("事件先到、快照后到的回填不抹掉图片", () => {
    const live = reduceEvent(emptyTranscript(), {
      type: "message_end",
      message: { role: "user", content: [{ type: "text", text: "看图" }, IMAGE], timestamp: 103 },
    } as never);
    // entry_appended 的幂等确认只补 entryId
    const confirmed = reduceEntry(live, userSnapshot(103, [{ type: "text", text: "看图" }, IMAGE]));
    const row = confirmed.entries[0] as UserEntry;
    expect(row.images).toEqual([IMAGE]);
    expect(row.pi?.entryId).toBe("entry-img");
  });
});
