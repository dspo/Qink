/**
 * 预览会话控制器单测：加载路由、脏标记与标题、保存流程（成功更新 mtime /
 * 清 dirty）、冲突分支（conflict → 提示 → 重新加载 / force 覆盖）、外部改动
 * 脏 / 干净分流、自保存 fsChanged 对账忽略。用假桥（FakeCodespaceBridge +
 * createRpc + createFsApi），无 DOM。
 */
import { describe, expect, test } from "bun:test";
import { FakeCodespaceBridge } from "./bridge/fake";
import { createRpc } from "./bridge/rpc";
import { createFsApi } from "./fs";
import { PreviewSession } from "./preview-session";

const PATH = "/tmp/project/main.ts";

function setup(path = PATH) {
  const bridge = new FakeCodespaceBridge();
  const rpc = createRpc(bridge);
  const api = createFsApi(rpc);
  const session = new PreviewSession(api, bridge, path);
  session.start();
  return { bridge, session };
}

/** 排空微任务 + 定时器队列（rpc 的 Promise 链） */
async function flush(): Promise<void> {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** 给最近一次指定方法的请求推应答 */
function answer(bridge: FakeCodespaceBridge, method: string, result: unknown): void {
  const request = bridge.requests.findLast((entry) => entry.method === method);
  if (!request) throw new Error(`没有 ${method} 请求可应答`);
  bridge.emitResponse(request.id, result);
}

function countRequests(bridge: FakeCodespaceBridge, method: string): number {
  return bridge.requests.filter((entry) => entry.method === method).length;
}

const TEXT_OK = { ok: true, text: "hello", encoding: "utf-8", size: 5, mtime: 1000 };

/** 装载一个可编辑文本文件（baseMtime=1000） */
async function loadedSession(path = PATH) {
  const context = setup(path);
  answer(context.bridge, "readText", TEXT_OK);
  await flush();
  return context;
}

describe("加载路由", () => {
  test("文本：view 带 text/mtime 基准，标题为文件名", async () => {
    const { bridge, session } = await loadedSession();
    expect(session.getSnapshot().view).toEqual({
      status: "text",
      text: "hello",
      size: 5,
      encoding: "utf-8",
      truncated: null,
    });
    expect(session.getSnapshot().dirty).toBe(false);
    expect(bridge.titles.at(-1)).toBe("main.ts");
  });

  test("图片路径走 readImage（不发 readText）", async () => {
    const { bridge, session } = setup("/tmp/project/a.png");
    answer(bridge, "readImage", { ok: true, dataUrl: "data:image/png;base64,AA", mime: "image/png", size: 68 });
    await flush();
    expect(session.getSnapshot().view).toEqual({ status: "image", dataUrl: "data:image/png;base64,AA", size: 68 });
    expect(countRequests(bridge, "readText")).toBe(0);
  });

  test("二进制：binary 提示态", async () => {
    const { bridge, session } = setup("/tmp/project/blob.bin");
    answer(bridge, "readText", { ok: true, binary: true, size: 4096 });
    await flush();
    expect(session.getSnapshot().view).toEqual({ status: "binary", size: 4096 });
  });

  test("非 UTF-8（宿主严格校验归 binary）：不可编辑，setText/save 均 no-op（问题 1）", async () => {
    const { bridge, session } = setup("/tmp/project/legacy-gbk.txt");
    answer(bridge, "readText", { ok: true, binary: true, size: 4 });
    await flush();
    expect(session.getSnapshot().view.status).toBe("binary");
    session.setText("x");
    await session.save();
    expect(countRequests(bridge, "writeText")).toBe(0);
  });

  test("超大：readRange 截断只读态；setText/save 均 no-op", async () => {
    const { bridge, session } = setup("/tmp/project/big.log");
    answer(bridge, "readText", { ok: true, tooLarge: true, size: 5 * 1024 * 1024 });
    await flush();
    const data = Buffer.from("chunk", "utf-8").toString("base64");
    answer(bridge, "readRange", { ok: true, data, total: 5 * 1024 * 1024 });
    await flush();
    const view = session.getSnapshot().view;
    expect(view.status).toBe("text");
    if (view.status === "text") {
      expect(view.text).toBe("chunk");
      expect(view.truncated).toEqual({ shown: 65_536, total: 5 * 1024 * 1024 });
    }
    session.setText("edited");
    await session.save();
    expect(session.getSnapshot().dirty).toBe(false);
    expect(countRequests(bridge, "writeText")).toBe(0);
  });

  test("读取失败：error 态", async () => {
    const { bridge, session } = setup();
    answer(bridge, "readText", { ok: false, error: "not a file" });
    await flush();
    expect(session.getSnapshot().view).toEqual({ status: "error", error: "not a file" });
  });
});

describe("脏标记与标题", () => {
  test("编辑置脏 → 标题带 ●；改回原文 → 去标记", async () => {
    const { bridge, session } = await loadedSession();
    session.setText("hello!");
    expect(session.getSnapshot().dirty).toBe(true);
    expect(bridge.titles.at(-1)).toBe("● main.ts");
    session.setText("hello");
    expect(session.getSnapshot().dirty).toBe(false);
    expect(bridge.titles.at(-1)).toBe("main.ts");
  });

  test("标题只在变化时上报（重复同值编辑不刷屏）", async () => {
    const { bridge, session } = await loadedSession();
    session.setText("a");
    const count = bridge.titles.length;
    session.setText("ab");
    session.setText("abc");
    expect(bridge.titles.length).toBe(count);
  });
});

describe("保存流程", () => {
  test("干净时保存 no-op（不发 writeText）", async () => {
    const { bridge, session } = await loadedSession();
    await session.save();
    expect(countRequests(bridge, "writeText")).toBe(0);
  });

  test("成功：baseMtime 用读取值，成功后换新 mtime、清 dirty、去标题标记", async () => {
    const { bridge, session } = await loadedSession();
    session.setText("hello!");
    const saving = session.save();
    expect(session.getSnapshot().saving).toBe(true);
    const request = bridge.requests.findLast((entry) => entry.method === "writeText");
    expect(request?.params).toEqual({ path: PATH, text: "hello!", baseMtime: 1000, force: false });
    answer(bridge, "writeText", { ok: true, mtime: 2000, size: 6 });
    await saving;
    const snapshot = session.getSnapshot();
    expect(snapshot.dirty).toBe(false);
    expect(snapshot.saving).toBe(false);
    expect(snapshot.notice).toBeNull();
    expect(bridge.titles.at(-1)).toBe("main.ts");
    // 再编辑再保存：baseMtime 已推进到 2000
    session.setText("hello!!");
    const second = session.save();
    expect(bridge.requests.findLast((entry) => entry.method === "writeText")?.params.baseMtime).toBe(2000);
    answer(bridge, "writeText", { ok: true, mtime: 3000, size: 7 });
    await second;
    expect(session.getSnapshot().dirty).toBe(false);
  });

  test("保存期间继续打字：成功后保持脏（新改动未保存）", async () => {
    const { bridge, session } = await loadedSession();
    session.setText("v1");
    const saving = session.save();
    session.setText("v1+");
    answer(bridge, "writeText", { ok: true, mtime: 2000, size: 2 });
    await saving;
    expect(session.getSnapshot().dirty).toBe(true);
    expect(bridge.titles.at(-1)).toBe("● main.ts");
  });

  test("其他失败（write failed）→ saveError 横幅，保持脏", async () => {
    const { bridge, session } = await loadedSession();
    session.setText("v1");
    const saving = session.save();
    answer(bridge, "writeText", { ok: false, error: "write failed" });
    await saving;
    expect(session.getSnapshot().notice).toEqual({ kind: "saveError", message: "write failed" });
    expect(session.getSnapshot().dirty).toBe(true);
    session.dismissNotice();
    expect(session.getSnapshot().notice).toBeNull();
  });
});

describe("冲突分支", () => {
  test("conflict → 提示（带磁盘 mtime）；「重新加载」丢弃本地改", async () => {
    const { bridge, session } = await loadedSession();
    session.setText("mine");
    const saving = session.save();
    answer(bridge, "writeText", { ok: false, error: "conflict", mtime: 1500 });
    await saving;
    expect(session.getSnapshot().notice).toEqual({ kind: "conflict", diskMtime: 1500 });
    expect(session.getSnapshot().dirty).toBe(true);
    const before = session.getSnapshot().docToken;
    session.reload();
    answer(bridge, "readText", { ok: true, text: "disk", encoding: "utf-8", size: 4, mtime: 1500 });
    await flush();
    const snapshot = session.getSnapshot();
    expect(snapshot.notice).toBeNull();
    expect(snapshot.dirty).toBe(false);
    expect(snapshot.docToken).toBe(before + 1);
    expect(snapshot.view.status === "text" && snapshot.view.text).toBe("disk");
    // 重载后再保存：baseMtime 是磁盘现值 1500
    session.setText("disk+");
    const second = session.save();
    expect(bridge.requests.findLast((entry) => entry.method === "writeText")?.params.baseMtime).toBe(1500);
    answer(bridge, "writeText", { ok: true, mtime: 2500, size: 5 });
    await second;
  });

  test("「覆盖保存」force:true 跳过冲突门", async () => {
    const { bridge, session } = await loadedSession();
    session.setText("mine");
    const saving = session.save();
    answer(bridge, "writeText", { ok: false, error: "conflict", mtime: 1500 });
    await saving;
    session.overwrite();
    const request = bridge.requests.findLast((entry) => entry.method === "writeText");
    expect(request?.params.force).toBe(true);
    expect(request?.params.text).toBe("mine");
    answer(bridge, "writeText", { ok: true, mtime: 2000, size: 4 });
    await flush();
    expect(session.getSnapshot().notice).toBeNull();
    expect(session.getSnapshot().dirty).toBe(false);
  });
});

describe("外部改动（fsChanged）", () => {
  test("干净：自动重读刷新（docToken 递增、基准更新、无提示）", async () => {
    const { bridge, session } = await loadedSession();
    const before = session.getSnapshot().docToken;
    bridge.emitFsChanged([PATH]);
    answer(bridge, "readText", { ok: true, text: "disk", encoding: "utf-8", size: 4, mtime: 2000 });
    await flush();
    const snapshot = session.getSnapshot();
    expect(snapshot.notice).toBeNull();
    expect(snapshot.dirty).toBe(false);
    expect(snapshot.docToken).toBe(before + 1);
    expect(snapshot.view.status === "text" && snapshot.view.text).toBe("disk");
    // 刷新后保存用新基准
    session.setText("disk+");
    const saving = session.save();
    expect(bridge.requests.findLast((entry) => entry.method === "writeText")?.params.baseMtime).toBe(2000);
    answer(bridge, "writeText", { ok: true, mtime: 3000, size: 5 });
    await saving;
  });

  test("脏：提示「文件已在磁盘变更」，本地改不动；「保留我的」后可继续编辑", async () => {
    const { bridge, session } = await loadedSession();
    session.setText("mine");
    const before = session.getSnapshot().docToken;
    bridge.emitFsChanged([PATH]);
    answer(bridge, "readText", { ok: true, text: "disk", encoding: "utf-8", size: 4, mtime: 2000 });
    await flush();
    const snapshot = session.getSnapshot();
    expect(snapshot.notice).toEqual({ kind: "external" });
    expect(snapshot.dirty).toBe(true);
    expect(snapshot.docToken).toBe(before); // 未程序化替换文档
    session.keepMine();
    expect(session.getSnapshot().notice).toBeNull();
    expect(session.getSnapshot().dirty).toBe(true);
    // 继续编辑后保存：baseMtime 仍是旧基准 → 走冲突门
    session.setText("mine+");
    const saving = session.save();
    expect(bridge.requests.findLast((entry) => entry.method === "writeText")?.params.baseMtime).toBe(1000);
    answer(bridge, "writeText", { ok: false, error: "conflict", mtime: 2000 });
    await saving;
    expect(session.getSnapshot().notice).toEqual({ kind: "conflict", diskMtime: 2000 });
  });

  test("自己保存引起的 fsChanged：mtime 对账一致 → 忽略（不自刷）", async () => {
    const { bridge, session } = await loadedSession();
    session.setText("v1");
    const saving = session.save();
    answer(bridge, "writeText", { ok: true, mtime: 2000, size: 2 });
    await saving;
    const before = session.getSnapshot().docToken;
    bridge.emitFsChanged([PATH]);
    answer(bridge, "readText", { ok: true, text: "v1", encoding: "utf-8", size: 2, mtime: 2000 });
    await flush();
    expect(session.getSnapshot().docToken).toBe(before);
    expect(session.getSnapshot().notice).toBeNull();
    expect(session.getSnapshot().dirty).toBe(false);
  });

  test("父目录变更也触发对账；无关路径不触发", async () => {
    const { bridge, session } = await loadedSession();
    bridge.emitFsChanged(["/tmp/project/other.ts"]);
    await flush();
    expect(countRequests(bridge, "readText")).toBe(1); // 只有初始加载
    bridge.emitFsChanged(["/tmp/project"]);
    expect(countRequests(bridge, "readText")).toBe(2);
    answer(bridge, "readText", { ok: true, text: "hello", encoding: "utf-8", size: 5, mtime: 1000 });
    await flush();
    expect(session.getSnapshot().notice).toBeNull();
  });

  test("超大只读态的外部改动：照旧整篇重载（无对账）", async () => {
    const { bridge, session } = setup("/tmp/project/big.log");
    answer(bridge, "readText", { ok: true, tooLarge: true, size: 5 * 1024 * 1024 });
    await flush();
    answer(bridge, "readRange", { ok: true, data: Buffer.from("chunk").toString("base64"), total: 5 * 1024 * 1024 });
    await flush();
    bridge.emitFsChanged(["/tmp/project/big.log"]);
    expect(countRequests(bridge, "readText")).toBe(2); // 直接重载而非对账
    answer(bridge, "readText", { ok: true, tooLarge: true, size: 6 * 1024 * 1024 });
    await flush();
    answer(bridge, "readRange", { ok: true, data: Buffer.from("chunk2").toString("base64"), total: 6 * 1024 * 1024 });
    await flush();
    const view = session.getSnapshot().view;
    expect(view.status === "text" && view.text).toBe("chunk2");
  });

  test("保存在途的 fsChanged：跳过对账不弹外部横幅，成功后 notice 清（问题 2）", async () => {
    const { bridge, session } = await loadedSession();
    session.setText("mine");
    const saving = session.save();
    expect(session.getSnapshot().saving).toBe(true);
    // commit 后、应答落账前的 fsChanged 与对账 readText 竞速窗口 → 跳过
    bridge.emitFsChanged([PATH]);
    await flush();
    expect(session.getSnapshot().notice).toBeNull();
    expect(countRequests(bridge, "readText")).toBe(1); // 仅初始装载，未发对账 readText
    answer(bridge, "writeText", { ok: true, mtime: 2000, size: 4 });
    await saving;
    expect(session.getSnapshot().notice).toBeNull();
    expect(session.getSnapshot().dirty).toBe(false);
  });
});

describe("生命周期", () => {
  test("stop 后在途应答不落账、fsChanged 不再处理", async () => {
    const { bridge, session } = setup();
    session.stop();
    answer(bridge, "readText", TEXT_OK);
    await flush();
    expect(session.getSnapshot().view).toEqual({ status: "loading" });
    expect(bridge.fsChangedHandlers.length).toBe(0);
  });
});