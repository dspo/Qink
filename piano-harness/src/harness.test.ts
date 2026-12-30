/**
 * openPianoHarness 组装测试：注入 faux 模型（无网络、不读真实 ~/.pi/agent），
 * 验证存储落点、句柄暴露、faux 一轮与 close；以及自建模型路径（空 agentDir
 * 的 models.json 装载报告）。
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, type Models } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { DEFAULT_IMAGE_LIMITS } from "@earendil-works/pi-durable/tools";
import { afterEach, describe, expect, test } from "bun:test";
import { defaultAgentDir, dropTinyPrepared, encodedImageDims, openPianoHarness } from "./harness";
import { pianoStateRoot } from "./main";

const context = BACKGROUND_CONTEXT;
const dirs: string[] = [];
/** 1×1 PNG（与 smoke 的图片处理器探针同一张） */
const PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const VALID_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAsAAAALCAIAAAAmzuBxAAAADUlEQVR4nGNgGAX0BwABdgABng9ZqQAAAABJRU5ErkJggg==";
const TEN_PIXEL_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAoAAAALCAIAAADJDItPAAAADUlEQVR4nGNgGAVUBwABVQAB469yfgAAAABJRU5ErkJggg==";
function pixelPng(): Uint8Array {
  return new Uint8Array(Buffer.from(VALID_PNG_BASE64, "base64"));
}

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function fauxModels(): ReturnType<typeof createModels> {
  const faux = fauxProvider();
  faux.setResponses([fauxAssistantMessage("done")]);
  const models = createModels();
  models.setProvider(faux.provider);
  return models;
}

describe("openPianoHarness", () => {
  test("sqlite 落点 <stateRoot>/sessions.sqlite；句柄齐全；faux 一轮；close 收尾", async () => {
    const stateRoot = await tempDir("piano-harness-sqlite-");
    const agentDir = await tempDir("piano-harness-agent2-");
    const harness = await openPianoHarness({
      stateRoot,
      agentDir,
      models: fauxModels(),
      userSkillsDir: "",
    });
    expect(harness.storageKind).toBe("sqlite");
    expect(harness.storagePath).toBe(join(stateRoot, "sessions.sqlite"));
    expect(harness.modelsReport).toBeUndefined();
    expect(harness.codemodeMode.startsWith("worker(")).toBe(true);
    // 注入形态的目录报告：injected 如实标注，路径仍指 agentDir
    expect(harness.userDefaults.source).toBe("none");
    expect(harness.catalogReport.injected).toBe(true);
    expect(harness.catalogReport.agentDir).toBe(agentDir);
    const root = await harness.harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
    const settled = await (await root.submit({ type: "input", content: "hi" }, context)).wait(context);
    expect(settled.status).toBe("done");
    await harness.close(context);
  });

  test("jsonl 旁路：stateRoot 即存储目录", async () => {
    const stateRoot = await tempDir("piano-harness-jsonl-");
    const agentDir = await tempDir("piano-harness-agent3-");
    const harness = await openPianoHarness({ stateRoot, agentDir, storage: "jsonl", models: fauxModels(), userSkillsDir: "" });
    expect(harness.storageKind).toBe("jsonl");
    expect(harness.storagePath).toBe(stateRoot);
    await harness.harness.root(context);
    await harness.close(context);
  });

  test("自建模型路径：空 agentDir → 报告干净（无 providers、无 error）", async () => {
    const stateRoot = await tempDir("piano-harness-bare-");
    const agentDir = await tempDir("piano-harness-agent-");
    const harness = await openPianoHarness({ stateRoot, agentDir, userSkillsDir: "" });
    expect(harness.modelsReport).toBeDefined();
    expect(harness.modelsReport?.providers).toEqual([]);
    expect(harness.modelsReport?.error).toBeUndefined();
    await harness.close(context);
  });

  test("坏 models.json → 报告 error 不抛", async () => {
    const stateRoot = await tempDir("piano-harness-badcfg-");
    const agentDir = await tempDir("piano-harness-badagent-");
    await writeFile(join(agentDir, "models.json"), "{ broken", "utf8");
    const harness = await openPianoHarness({ stateRoot, agentDir, userSkillsDir: "" });
    expect(harness.modelsReport?.error).toContain("不是合法 JSON");
    // 坏 models.json 不影响用户默认面：报告如实、无默认
    expect(harness.catalogReport.modelsJson.error).toContain("不是合法 JSON");
    expect(harness.userDefaults).toEqual({ source: "none" });
    await harness.close(context);
  });

  test("defaultAgentDir 指向 ~/.pi/agent", () => {
    expect(defaultAgentDir()).toBe(join(process.env.HOME ?? "", ".pi", "agent"));
  });

  // open 中途失败（这里让 Harness.open 在 models 上炸）：原错误原样抛出、不被收尾
  // 掩盖；已开的 storage / codemode 沙箱在 catch 里关掉——同一 stateRoot 立即可重开
  test("open 中途失败：原错误透出，已开资源收尾后同一 stateRoot 可立即重开", async () => {
    const stateRoot = await tempDir("piano-harness-fail-");
    const agentDir = await tempDir("piano-harness-agent-fail-");
    let thrown: unknown;
    try {
      await openPianoHarness({ stateRoot, agentDir, models: {} as unknown as Models, userSkillsDir: "" });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(String((thrown as Error).message)).toContain("models.getAuth");
    const harness = await openPianoHarness({ stateRoot, agentDir, models: fauxModels(), userSkillsDir: "" });
    expect(harness.storageKind).toBe("sqlite");
    await harness.close(context);
  });

  test("图片处理器：1×1 PNG 真解码（wasm 经 locateWasm 自带编译，不走 installed 入口）", async () => {
    const stateRoot = await tempDir("piano-harness-img-");
    const agentDir = await tempDir("piano-harness-agent-img-");
    const harness = await openPianoHarness({ stateRoot, agentDir, models: fauxModels(), userSkillsDir: "" });
    const prepared = await harness.images.prepare(pixelPng(), "image/png", DEFAULT_IMAGE_LIMITS);
    expect(prepared?.mimeType).toBe("image/png");
    expect(encodedImageDims(new Uint8Array(Buffer.from(prepared!.data, "base64")), "image/png")).toEqual({ width: 11, height: 11 });
    expect(await harness.images.prepare(new Uint8Array(Buffer.from(TEN_PIXEL_PNG_BASE64, "base64")), "image/png", DEFAULT_IMAGE_LIMITS)).toBeUndefined();
    expect(await harness.images.prepare(new Uint8Array(Buffer.from(PIXEL_PNG_BASE64, "base64")), "image/png", DEFAULT_IMAGE_LIMITS)).toBeUndefined();
    await harness.close(context);
  });
});

describe("图片尺寸", () => {
  test("PNG 与 JPEG 尺寸、SOF3/9、SOS 终止和无数据", () => {
    const jpeg = (marker: number, after: number[] = []) => {
      const b = new Uint8Array([0xff, 0xd8, 0xff, marker, 0, 17, 8, 0, 11, 0, 10, 0, 0, ...after].map(n => n & 255));
      return b;
    };
    expect(encodedImageDims(new Uint8Array(Buffer.from(pixelPng())), "image/png")).toEqual({ width: 11, height: 11 });
    expect(encodedImageDims(new Uint8Array(Buffer.from(TEN_PIXEL_PNG_BASE64, "base64")), "image/png")).toEqual({ width: 10, height: 11 });
    expect(encodedImageDims(jpeg(0xc0), "image/jpeg")).toEqual({ width: 10, height: 11 });
    expect(encodedImageDims(jpeg(0xc3), "image/jpeg")).toEqual({ width: 10, height: 11 });
    expect(encodedImageDims(jpeg(0xc9), "image/jpeg")).toEqual({ width: 10, height: 11 });
    expect(encodedImageDims(jpeg(0xda, [0xff,0xc0,0,17,8,0,99,0,99,0,0,0,0]), "image/jpeg")).toBeUndefined();
    expect(encodedImageDims(new Uint8Array(), "image/png")).toBeUndefined();
  });
  test("小图边界：10 丢弃、11 保留", () => {
    expect(dropTinyPrepared({mimeType:"image/png", data: TEN_PIXEL_PNG_BASE64})).toBeUndefined();
    expect(dropTinyPrepared({mimeType:"image/png", data: VALID_PNG_BASE64})?.mimeType).toBe("image/png");
    expect(dropTinyPrepared(undefined)).toBeUndefined();
  });
  test("状态根优先级：专用覆盖 → STEER_STATE_DIR/piano → home 默认", () => {
    expect(pianoStateRoot({ STEER_PIANO_STATE_DIR: "/p", STEER_STATE_DIR: "/s" })).toBe("/p");
    expect(pianoStateRoot({ STEER_STATE_DIR: "/s" })).toBe("/s/piano");
    expect(pianoStateRoot({})).toBe(join(homedir(), ".local/share/steer/piano"));
  });
});
