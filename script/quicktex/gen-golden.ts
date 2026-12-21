/**
 * QuickTeX 金测生成：对 corpus.ts 的每个用例，用与生产完全一致的设置
 * （renderToString(tex, {output:"mathml", throwOnError:true, strict:"ignore",
 * displayMode})）求上游 KaTeX 0.19.1 的输出，写 tests/fixtures/quicktex/
 * golden.jsonl（每行一个紧凑 JSON 对象，语料序）。
 *
 * 状态隔离：KaTeX 内置宏表是进程全局的，\gdef/\global 会跨渲染泄漏，而
 * QuickTeX 无跨渲染状态。因此每个用例都在全新 vm 上下文里重新加载 UMD 构建
 * （dist/katex.js）求值——结果与求值顺序无关。
 *
 * 用法：
 *   bun script/quicktex/gen-golden.ts            重建入库 golden.jsonl
 *   bun script/quicktex/gen-golden.ts --check    再生成并与入库结果比对（漂移即非零退出）
 *   bun script/quicktex/gen-golden.ts --selftest 双顺序求值比对（验证隔离）
 */

import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { buildCorpus, type Case } from "./corpus.ts";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const goldenPath = join(repoRoot, "tests/fixtures/quicktex/golden.jsonl");
const katexBundlePath = join(repoRoot, "pi-app/node_modules/katex/dist/katex.js");

function fail(message: string): never {
  console.error(`[gen-golden] ${message}`);
  process.exit(1);
}

// dist/katex.js 只编译一次；每个用例配全新上下文，隔离宏表等全局状态
const katexSource = readFileSync(katexBundlePath, "utf8");
const katexScript = new vm.Script(katexSource, { filename: "katex.js" });

interface FreshKatex {
  renderToString: (tex: string, options: Record<string, unknown>) => string;
}

/** 全新 KaTeX 实例：新 vm 上下文 + 重跑 UMD 构建（17ms 首载，此后每例 ~2ms）。 */
function freshKatex(): FreshKatex {
  const sandbox: Record<string, unknown> = {
    console: { log() {}, error() {}, warn() {} },
  };
  const context = vm.createContext(sandbox);
  katexScript.runInContext(context);
  const katex = (sandbox as { katex?: FreshKatex }).katex;
  if (!katex) fail("dist/katex.js 未在新上下文挂载 katex 全局（UMD 形态变化？）");
  return katex;
}

export interface GoldenResult {
  ok: boolean;
  mathml?: string;
  name?: string;
  error?: string;
}

/** 单例求值：ok=true 给 mathml；失败按 thrown 值形态归类（ParseError 比消息）。 */
function evaluate(katex: FreshKatex, testCase: Case): GoldenResult {
  try {
    const mathml = katex.renderToString(testCase.tex, {
      output: "mathml",
      throwOnError: true,
      strict: "ignore",
      displayMode: testCase.display,
    });
    return { ok: true, mathml };
  } catch (thrown: unknown) {
    // vm 上下文的异常跨 realm 过来，instanceof 不可靠，按形态判 Error
    if (
      thrown !== null &&
      typeof thrown === "object" &&
      typeof (thrown as { name?: unknown }).name === "string" &&
      typeof (thrown as { message?: unknown }).message === "string"
    ) {
      const e = thrown as { name: string; message: string };
      return { ok: false, name: e.name, error: e.message };
    }
    // 上游抛非 Error 值（理论不该出现）：只要求 C++ 侧同样报错
    return { ok: false, name: "Throw", error: String(thrown) };
  }
}

function goldenLine(testCase: Case, result: GoldenResult): string {
  const base = {
    source: testCase.source,
    tex: testCase.tex,
    display: testCase.display,
    ok: result.ok,
  };
  return result.ok
    ? JSON.stringify({ ...base, mathml: result.mathml })
    : JSON.stringify({ ...base, name: result.name, error: result.error });
}

/** 全语料求值（可换顺序；同一用例结果必须一致——顺序无关性）。 */
function evaluateAll(cases: Case[]): Map<Case, GoldenResult> {
  const results = new Map<Case, GoldenResult>();
  for (const testCase of cases) {
    results.set(testCase, evaluate(freshKatex(), testCase));
  }
  return results;
}

function renderJsonl(cases: Case[], results: Map<Case, GoldenResult>): string {
  const lines = cases.map((testCase) => goldenLine(testCase, results.get(testCase)!));
  return `${lines.join("\n")}\n`;
}

function sanityReport(
  cases: Case[],
  results: Map<Case, GoldenResult>,
  elapsedMs: number,
  bytes: number,
): void {
  const bySource = new Map<string, { total: number; ok: number }>();
  const errorNames = new Map<string, number>();
  let nonErrorThrows = 0;
  for (const testCase of cases) {
    const slot = bySource.get(testCase.source) ?? { total: 0, ok: 0 };
    slot.total += 1;
    const result = results.get(testCase)!;
    if (result.ok) slot.ok += 1;
    else {
      errorNames.set(result.name ?? "?", (errorNames.get(result.name ?? "?") ?? 0) + 1);
      if (result.name === "Throw") nonErrorThrows += 1;
    }
    bySource.set(testCase.source, slot);
  }
  console.log("[gen-golden] 各来源 ok/total：");
  for (const [source, { total, ok }] of bySource) {
    console.log(`  ${source}: ${ok}/${total}`);
  }
  const names = [...errorNames.entries()].map(([n, c]) => `${n}=${c}`).join(", ");
  console.log(`[gen-golden] 错误名分布：${names || "（无）"}`);
  if (nonErrorThrows > 0) {
    console.log(`[gen-golden] 非 Error 抛出 ${nonErrorThrows} 例（记 name=Throw，只要求 C++ 报错）`);
  }
  console.log(
    `[gen-golden] 共 ${cases.length} 例，输出 ${(bytes / 1024 / 1024).toFixed(2)} MB，` +
      `耗时 ${(elapsedMs / 1000).toFixed(1)} s`,
  );
}

function main(): void {
  const flags = new Set(process.argv.slice(2));
  const cases = buildCorpus();
  const started = Date.now();

  // --selftest：两种顺序各求值一遍，逐例比对（隔离机制的直接验证）
  if (flags.has("--selftest")) {
    const shuffled = [...cases].reverse();
    const a = evaluateAll(cases);
    const b = evaluateAll(shuffled);
    let mismatches = 0;
    for (const [testCase, result] of a) {
      const other = b.get(testCase)!;
      if (JSON.stringify(result) !== JSON.stringify(other)) {
        mismatches += 1;
        console.error(`[gen-golden] 顺序不一致：${JSON.stringify(testCase.tex.slice(0, 60))}`);
        if (mismatches > 10) fail("顺序不一致超 10 例，停");
      }
    }
    if (mismatches > 0) fail(`顺序无关性失败：${mismatches} 例`);
    console.log(`[gen-golden] --selftest 通过：${cases.length} 例双顺序一致`);
    return;
  }

  const results = evaluateAll(cases);
  const content = renderJsonl(cases, results);

  if (flags.has("--check")) {
    const committed = readFileSync(goldenPath, "utf8");
    if (committed === content) {
      console.log("[gen-golden] --check 通过：与入库 golden.jsonl 逐字节一致");
      return;
    }
    const a = committed.split("\n");
    const b = content.split("\n");
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if (a[i] !== b[i]) {
        fail(
          `--check 漂移：第 ${i + 1} 行不一致\n  入库: ${(a[i] ?? "（缺行）").slice(0, 160)}\n  再生: ${(b[i] ?? "（缺行）").slice(0, 160)}\n（重建：bun script/quicktex/gen-golden.ts）`,
        );
      }
    }
    fail("--check 漂移：行数不同");
  }

  writeFileSync(goldenPath, content);
  sanityReport(cases, results, Date.now() - started, statSync(goldenPath).size);
}

main();
