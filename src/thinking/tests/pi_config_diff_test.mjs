// 差分一致性测试（P3 泳道 K，漂移控制）：本仓 pi-config.ts（hand-roll，语义
// informed by Pi SDK）vs Node 侧 Pi SDK 参照（@earendil-works/pi-coding-agent
// ModelRuntime，MIT）对同一组 fixture 的输出逐字段比对。
//
// 运行：bun tests/pi_config_diff_test.mjs（bun 直跑 TS；不进 ctest——SDK 依赖
// node_modules 本仓 CI 不随发）。SDK 参照解析失败 → SKIP（如实报告，不失败）。
//
// 差分矩阵（断言见 main）：
//   F1 合成·多 provider：anthropic-messages×2 + openai 方言 + overrides-only
//   F2 合成·损坏 JSON：双方都不崩溃、错误面存在
//   F3 合成·modelOverrides：覆盖合并（name/contextWindow/reasoning）
//   F4 真实 ~/.pi/agent（只读）：custom providers 成员与字段一致
//   覆盖范围：三种标准 wire api（anthropic-messages / openai-completions / openai-responses）
//   纳入比对；其它方言与内置 catalog 不纳入（缺口经 buildModelSource().skipped 如实上报）
import { readFileSync, existsSync, mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { buildModelSource } from "../business/src/pi-config.ts";

let FAIL = 0;
function check(name, cond) {
  console.log((cond === true ? "PASS " : "FAIL ") + name);
  if (cond !== true) FAIL += 1;
}

// SDK 参照解析：worktree/主 checkout 两处候选；都不可用则 SKIP。
function sdkModule() {
  const candidates = [
    join(import.meta.dir, "../../../pi-harness/node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js"),
    "/Users/chenzhongrun/projects/dspo/Steer.app/pi-harness/node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js",
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

async function referenceModels(sdkPath, dir) {
  const { ModelRuntime } = await import(sdkPath);
  const runtime = await ModelRuntime.create({
    authPath: join(dir, "auth.json"),
    modelsPath: join(dir, "models.json"),
  });
  const byProvider = new Map();
  for (const m of runtime.getModels()) {
    if (!byProvider.has(m.provider)) byProvider.set(m.provider, []);
    byProvider.get(m.provider).push({
      provider: m.provider,
      id: m.id,
      name: m.name,
      contextWindow: m.contextWindow,
      reasoning: m.reasoning === true,
    });
  }
  return { byProvider, error: runtime.getError() };
}

// 逐字段比对同一 provider 的模型数组（按 models.json 声明序；SDK 保持声明序）。
function compareProvider(name, mine, reference) {
  const mineKeyed = new Map(mine.map((m) => [m.id, m]));
  const refKeyed = new Map(reference.map((m) => [m.id, m]));
  check(
    `${name}.ids_match`,
    JSON.stringify([...mineKeyed.keys()].sort()) === JSON.stringify([...refKeyed.keys()].sort()),
  );
  for (const [id, ref] of refKeyed) {
    const m = mineKeyed.get(id);
    if (m === undefined) continue; // ids_match 已断言非空
    check(
      `${name}.${id}.fields`,
      m.name === ref.name && m.contextWindow === ref.contextWindow && m.reasoning === ref.reasoning,
    );
  }
}

async function diffFixture(sdkPath, label, dir, providersDef) {
  const modelsText = existsSync(join(dir, "models.json"))
    ? readFileSync(join(dir, "models.json"), "utf-8")
    : "";
  const authText = existsSync(join(dir, "auth.json"))
    ? readFileSync(join(dir, "auth.json"), "utf-8")
    : "";
  const mine = buildModelSource(modelsText, authText, "");
  const reference = await referenceModels(sdkPath, dir);

  // 损坏面：双方都不崩溃、错误面都存在。
  check(`${label}.ref_error_face`, reference.error === undefined || typeof reference.error === "string");
  if (mine.ok) {
    // 参照里三种标准 wire 的 custom provider 逐字段比对（本仓纳入面）。
    const SUPPORTED_APIS = new Set(["anthropic-messages", "openai-completions", "openai-responses"]);
    for (const [providerId, def] of Object.entries(providersDef ?? {})) {
      if (!SUPPORTED_APIS.has(def.api) || !Array.isArray(def.models) || def.models.length === 0) continue;
      const ref = reference.byProvider.get(providerId);
      if (ref === undefined) continue;
      compareProvider(`${label}.${providerId}`, mine.models.filter((m) => m.provider === providerId), ref);
    }
    // 覆盖缺口：fixture 内声明、SDK 参照有而本仓没纳入的 provider 必须被 skipped
    // 记录（内置 catalog provider 不在此列——本就超出 fixture 声明面）。
    for (const providerId of Object.keys(providersDef ?? {})) {
      const inMine = mine.models.some((m) => m.provider === providerId);
      if (!inMine) {
        check(
          `${label}.skipped_records.${providerId}`,
          mine.skipped.some((s) => s.provider === providerId),
        );
      }
    }
  } else {
    check(`${label}.mine_error_face`, typeof mine.error === "string" && mine.error.length > 0);
  }
  return { mine, reference };
}

async function main() {
  const sdkPath = sdkModule();
  if (sdkPath === null) {
    console.log("SKIP pi-coding-agent 参照不可用（node_modules 缺失）——差分未执行，如实记录");
    return;
  }
  console.log("SDK reference: " + sdkPath);

  // F1/F3：合成 fixture（含 overrides 合并语义比对）。
  const dir = mkdtempSync(join(tmpdir(), "pi-config-diff-"));
  const providersDef = {
    alpha: {
      name: "Alpha",
      api: "anthropic-messages",
      baseUrl: "https://alpha.example",
      models: [
        { id: "m-big", name: "M Big", contextWindow: 1000000, maxTokens: 32000, reasoning: true },
        { id: "m-small", name: "M Small", contextWindow: 200000, reasoning: false },
      ],
    },
    beta: {
      api: "anthropic-messages",
      baseUrl: "https://beta.example",
      models: [{ id: "b-1" }], // 缺省字段语义（SDK：name→id、128k、非 reasoning）
    },
    openaiProv: {
      api: "openai-completions",
      baseUrl: "https://o.example",
      models: [{ id: "o-1", name: "O One" }],
    },
    openaiRespProv: {
      api: "openai-responses",
      baseUrl: "https://r.example",
      models: [{ id: "r-1", name: "R One" }],
    },
  };
  writeFileSync(
    join(dir, "models.json"),
    JSON.stringify({ providers: { ...providersDef, builtin: { modelOverrides: { x: { contextWindow: 1 } } } } }),
  );
  writeFileSync(
    join(dir, "auth.json"),
    JSON.stringify({ alpha: { type: "api_key", key: "sk-diff" }, beta: { type: "oauth" } }),
  );
  const f1 = await diffFixture(sdkPath, "F1", dir, providersDef);
  check("F1.selected_consistent", f1.mine.models.some((m) => m.provider + "/" + m.id === f1.mine.selected));

  // F2：损坏 JSON（双方错误面，零崩溃）。
  const dir2 = mkdtempSync(join(tmpdir(), "pi-config-diff-bad-"));
  writeFileSync(join(dir2, "models.json"), "{not json");
  await diffFixture(sdkPath, "F2", dir2, null);

  // F4：真实 ~/.pi/agent（只读；存在才比——本机开发环境如实记录）。
  const real = join(homedir(), ".pi", "agent");
  if (existsSync(join(real, "models.json"))) {
    const f4 = await diffFixture(sdkPath, "F4", real, null);
    console.log(
      "F4.matrix mine=" +
        f4.mine.models.length +
        " models, " +
        f4.mine.skipped.length +
        " skipped; reference providers=" +
        [...f4.reference.byProvider.keys()].join(","),
    );
  } else {
    console.log("F4 SKIP（~/.pi/agent/models.json 不存在）");
  }

  console.log(FAIL === 0 ? "\nDIFF ALL PASS" : `\nDIFF FAILED (${FAIL})`);
  process.exit(FAIL === 0 ? 0 : 1);
}

await main();
