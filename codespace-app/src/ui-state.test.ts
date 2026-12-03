/**
 * 会内 UI 态的序列化 / 恢复 / 防抖写桥器单测：往返、消毒（非法 JSON /
 * root 不符 / 沙箱越界 / selection 互斥 / commit 缺 hash / sideTab 非法）、
 * trailing debounce / flush / dispose（手动时钟，确定性）。
 */
import { describe, expect, test } from "bun:test";
import type { GitCommit } from "./bridge/types";
import { EMPTY_SELECTION, selectChange, selectCommit, selectFile, selectMerge } from "./selection";
import {
  createUiStateWriter,
  restoreUiState,
  serializeUiState,
  type WriterTimers,
} from "./ui-state";

const ROOT = "/tmp/project";
const COMMIT: GitCommit = {
  hash: "abc1234",
  author: "A",
  date: "2024-01-01T00:00:00Z",
  subject: "s",
  parents: ["def5678"],
  refs: "HEAD -> main",
};

/** 手动时钟：收集回调，测试自己决定何时到点 */
function manualTimers() {
  const pending = new Map<number, { fn: () => void; ms: number }>();
  let seq = 0;
  const timers: WriterTimers = {
    set: (fn, ms) => {
      seq += 1;
      pending.set(seq, { fn, ms });
      return seq;
    },
    clear: (handle) => {
      pending.delete(handle as number);
    },
  };
  return {
    timers,
    pending,
    fireAll: () => {
      const fns = [...pending.values()].map((one) => one.fn);
      pending.clear();
      for (const fn of fns) fn();
    },
  };
}

describe("serializeUiState / restoreUiState 往返", () => {
  test("文件选择 + 展开 + sideTab 往返一致", () => {
    const json = serializeUiState({
      root: ROOT,
      expanded: [ROOT, `${ROOT}/src`, `${ROOT}/src`],
      selection: selectFile(`${ROOT}/src/main.ts`),
      sideTab: "files",
    });
    const restored = restoreUiState(json, ROOT);
    expect(restored).not.toBeNull();
    expect(restored!.root).toBe(ROOT);
    expect(restored!.expanded).toEqual([ROOT, `${ROOT}/src`]);
    expect(restored!.selection).toEqual(selectFile(`${ROOT}/src/main.ts`));
    expect(restored!.sideTab).toBe("files");
  });

  test("变更选择 + changes 标签往返", () => {
    const json = serializeUiState({
      root: ROOT,
      expanded: [ROOT],
      selection: selectChange(`${ROOT}/a.ts`),
      sideTab: "changes",
    });
    const restored = restoreUiState(json, ROOT)!;
    expect(restored.selection).toEqual(selectChange(`${ROOT}/a.ts`));
    expect(restored.sideTab).toBe("changes");
  });

  test("提交选择（含 file 保留）+ history 标签往返", () => {
    const selection = selectCommit(`${ROOT}/a.ts`, COMMIT);
    const json = serializeUiState({ root: ROOT, expanded: [ROOT], selection, sideTab: "history" });
    const restored = restoreUiState(json, ROOT)!;
    expect(restored.selection).toEqual(selection);
    expect(restored.sideTab).toBe("history");
  });

  test("合并选择 + changes 标签往返", () => {
    const selection = selectMerge(`${ROOT}/conflict.ts`);
    const json = serializeUiState({ root: ROOT, expanded: [ROOT], selection, sideTab: "changes" });
    expect(restoreUiState(json, ROOT)!.selection).toEqual(selection);
  });

  test("search 标签往返（搜索态本身不寄存，只恢复标签）", () => {
    const json = serializeUiState({ root: ROOT, expanded: [ROOT], selection: EMPTY_SELECTION, sideTab: "search" });
    expect(restoreUiState(json, ROOT)!.sideTab).toBe("search");
  });

  test("仓库级提交（path 空串）往返", () => {
    const selection = selectCommit("", COMMIT);
    const json = serializeUiState({ root: ROOT, expanded: [ROOT], selection, sideTab: "history" });
    expect(restoreUiState(json, ROOT)!.selection).toEqual(selection);
  });

  test("空态往返", () => {
    const json = serializeUiState({ root: ROOT, expanded: [ROOT], selection: EMPTY_SELECTION, sideTab: "files" });
    expect(restoreUiState(json, ROOT)!.selection).toEqual(EMPTY_SELECTION);
  });
});

describe("restoreUiState 消毒", () => {
  test("空串 / 非法 JSON / 非对象 → null（fresh）", () => {
    expect(restoreUiState("", ROOT)).toBeNull();
    expect(restoreUiState("{oops", ROOT)).toBeNull();
    expect(restoreUiState("42", ROOT)).toBeNull();
    expect(restoreUiState("[]", ROOT)).toBeNull();
    expect(restoreUiState("null", ROOT)).toBeNull();
  });

  test("root 不符 → null（root 切换 / 跨重启 fresh）", () => {
    const json = serializeUiState({ root: ROOT, expanded: [ROOT], selection: EMPTY_SELECTION, sideTab: "files" });
    expect(restoreUiState(json, "/other/root")).toBeNull();
  });

  test("expanded 过滤沙箱越界 / 非字符串并去重，恒含 root", () => {
    const json = JSON.stringify({
      root: ROOT,
      expanded: [`${ROOT}/src`, `${ROOT}/src`, "/etc", `${ROOT}x/evil`, 42, null, ROOT],
      selection: null,
      sideTab: "files",
    });
    const restored = restoreUiState(json, ROOT)!;
    expect(new Set(restored.expanded)).toEqual(new Set([ROOT, `${ROOT}/src`]));
  });

  test("selection 四态互斥：非法混合按 merge > commit > change > file 取一", () => {
    const mixed = JSON.stringify({
      root: ROOT,
      expanded: [ROOT],
      selection: {
        file: `${ROOT}/a.ts`,
        change: `${ROOT}/b.ts`,
        commit: { path: `${ROOT}/a.ts`, commit: COMMIT },
        merge: `${ROOT}/m.ts`,
      },
      sideTab: "changes",
    });
    expect(restoreUiState(mixed, ROOT)!.selection).toEqual(selectMerge(`${ROOT}/m.ts`));
    // merge 越界 → 丢弃，回落 commit
    const outside = JSON.stringify({
      root: ROOT,
      expanded: [ROOT],
      selection: { file: null, change: null, commit: { path: `${ROOT}/a.ts`, commit: COMMIT }, merge: "/etc/x" },
      sideTab: "changes",
    });
    expect(restoreUiState(outside, ROOT)!.selection).toEqual(selectCommit(`${ROOT}/a.ts`, COMMIT));
  });

  test("selection 混合（无 merge）按 commit > change > file 取一", () => {
    const json = JSON.stringify({
      root: ROOT,
      expanded: [ROOT],
      selection: {
        file: `${ROOT}/a.ts`,
        change: `${ROOT}/b.ts`,
        commit: { path: `${ROOT}/a.ts`, commit: COMMIT },
      },
      sideTab: "files",
    });
    expect(restoreUiState(json, ROOT)!.selection).toEqual(selectCommit(`${ROOT}/a.ts`, COMMIT));
  });

  test("commit 缺 hash → 丢弃 commit，回落 change/file", () => {
    const base = { root: ROOT, expanded: [ROOT], sideTab: "files" };
    const noHash = JSON.stringify({
      ...base,
      selection: { file: `${ROOT}/a.ts`, change: null, commit: { path: "", commit: { ...COMMIT, hash: "" } } },
    });
    expect(restoreUiState(noHash, ROOT)!.selection).toEqual(selectFile(`${ROOT}/a.ts`));
    const missing = JSON.stringify({
      ...base,
      selection: { file: null, change: `${ROOT}/b.ts`, commit: { path: "", commit: {} } },
    });
    expect(restoreUiState(missing, ROOT)!.selection).toEqual(selectChange(`${ROOT}/b.ts`));
  });

  test("selection 路径越界 / 类型不对 → 空态", () => {
    const json = JSON.stringify({
      root: ROOT,
      expanded: [ROOT],
      selection: { file: "/etc/passwd", change: 7, commit: null },
      sideTab: "files",
    });
    expect(restoreUiState(json, ROOT)!.selection).toEqual(EMPTY_SELECTION);
  });

  test("commit 字段缺省归一化（parents/refs/author 等）", () => {
    const json = JSON.stringify({
      root: ROOT,
      expanded: [ROOT],
      selection: { file: null, change: null, commit: { path: "", commit: { hash: "abc" } } },
      sideTab: "history",
    });
    expect(restoreUiState(json, ROOT)!.selection).toEqual(
      selectCommit("", { hash: "abc", author: "", date: "", subject: "", parents: [], refs: "" }),
    );
  });

  test("sideTab 非法回 files", () => {
    const json = JSON.stringify({ root: ROOT, expanded: [ROOT], selection: null, sideTab: "bogus" });
    expect(restoreUiState(json, ROOT)!.sideTab).toBe("files");
  });
});

describe("createUiStateWriter 防抖", () => {
  test("trailing debounce：连续写只落最后一笔（250ms）", () => {
    const clock = manualTimers();
    const writes: string[] = [];
    const writer = createUiStateWriter((json) => writes.push(json), 250, clock.timers);
    writer.write("a");
    writer.write("b");
    writer.write("c");
    expect(writes).toEqual([]);
    expect(clock.pending.size).toBe(1);
    expect([...clock.pending.values()][0]!.ms).toBe(250);
    clock.fireAll();
    expect(writes).toEqual(["c"]);
  });

  test("flush 立即落地待写值并撤定时器；无待写 no-op", () => {
    const clock = manualTimers();
    const writes: string[] = [];
    const writer = createUiStateWriter((json) => writes.push(json), 250, clock.timers);
    writer.flush();
    expect(writes).toEqual([]);
    writer.write("pending");
    writer.flush();
    expect(writes).toEqual(["pending"]);
    expect(clock.pending.size).toBe(0);
    clock.fireAll();
    expect(writes).toEqual(["pending"]);
    writer.flush();
    expect(writes).toEqual(["pending"]);
  });

  test("dispose 弃待写值不落地；此后 write 仍可复用", () => {
    const clock = manualTimers();
    const writes: string[] = [];
    const writer = createUiStateWriter((json) => writes.push(json), 250, clock.timers);
    writer.write("dropped");
    writer.dispose();
    clock.fireAll();
    expect(writes).toEqual([]);
    writer.write("next");
    clock.fireAll();
    expect(writes).toEqual(["next"]);
  });

  test("到点落地后再写：重新计时", () => {
    const clock = manualTimers();
    const writes: string[] = [];
    const writer = createUiStateWriter((json) => writes.push(json), 250, clock.timers);
    writer.write("first");
    clock.fireAll();
    writer.write("second");
    expect(writes).toEqual(["first"]);
    clock.fireAll();
    expect(writes).toEqual(["first", "second"]);
  });
});
