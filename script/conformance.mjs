// 终端一致性编排（docs/terminal-architecture.md §12）：下载 pin 的 esctest2、
// 跑 build/conformance_test（产品同款 Pty + TerminalSession 上的黑盒行为
// 套件）、按基线把失败切成「内核天花板 / 我们的接线」，P0 类可作硬门禁，
// 测量数字写 docs/evidence/conformance.json。
//
// 用法：
//   bun script/conformance.mjs [-- esctest|ucs|all] [--gate=p0]
//     esctest（默认）  esctest2 全套件，report-only
//     ucs              ucs-detect 宽度测量，record-only（无工具则跳过）
//     --gate=p0        P0 类测试失败即退出非 0（CI 用；esctest 模式生效）
//     -h               帮助
// 退出码：0 绿；1 用法/框架失败（缺目录、无 summary、计数对不上）；
// 2 = --gate=p0 有 P0 类失败。
//
// 日常入口 make conformance / make conformance-gate；CI 挂 macOS 腿
// （vendored ghostty-vt 切片只有 macOS，见 third_party/ghostty-vt/README.md）。

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DRIVER = join(ROOT, "build", "conformance_test");
const BASELINE = join(ROOT, "src", "backend", "terminal", "conformance", "esctest-baseline.txt");
const KNOWN_OURS = join(ROOT, "src", "backend", "terminal", "conformance", "esctest-known-ours.txt");
const EVIDENCE = join(ROOT, "docs", "evidence", "conformance.json");
const UCS_EVIDENCE = join(ROOT, "docs", "evidence", "ucs-detect.json");
const README = join(ROOT, "README.md");

const usage = () =>
  [
    "Usage: bun script/conformance.mjs [-- esctest|ucs|all] [--gate=p0]",
    "  esctest (default)  the esctest2 conformance run, report-only",
    "  ucs                ucs-detect width measurement, record-only",
    "  --gate=p0          exit non-zero when a P0-class test fails",
    "  -h                 show this help",
  ].join("\n");

const fail = (message) => {
  console.error(`conformance: ${message}`);
  process.exit(1);
};

/** The esctest2 release the conformance run pins, never vendored: the
 * download goes to the shared cache and is verified against the sha256
 * before use. When Ghostty bumps, re-check the pin its own
 * `test/esctest/build.zig.zon` carries. */
const ESCTEST2 = {
  url: "https://github.com/ThomasDickey/esctest2/archive/2798f12149a19c3295e9b4853ab2da4b2eff1b2b.tar.gz",
  sha256: "04b01a8343045a6801ea9a2a849b339e1b41179197102363a43fab13b25a2e1e",
  dir: "esctest2-2798f12149a19c3295e9b4853ab2da4b2eff1b2b",
  cache: join(homedir(), ".cache", "steer-conformance"),
};

/** The P0 classes: on the pinned kernel the upstream runner passes every
 * test in them, so a failure here is our embedding's, not the kernel's.
 * The other classes are kernel-limited and listed in the baseline file. */
const P0_CLASSES = new Set([
  "APCTests", "BSTests", "CBTTests", "CHATests", "CHTTests", "CNLTests",
  "CPLTests", "CRTests", "CUBTests", "CUDTests", "CUFTests", "CUPTests",
  "CUUTests", "DCHTests", "DCSTests", "DECALNTests", "DECBITests",
  "DECDCTests", "DECFITests", "DECICTests", "DECIDTests", "DECRCTests",
  "DECSEDTests", "DECSELTests", "DECSETTiteInhibitTests", "DECSTBMTests",
  "DECSTRTests", "DLTests", "ECHTests", "EDTests", "ELTests", "FFTests",
  "HPATests", "HPRTests", "HTSTests", "HVPTests", "ICHTests", "ILTests",
  "INDTests", "LFTests", "ManipulateSelectionDataTests", "NELTests",
  "PMTests", "REPTests", "RITests", "RMTests", "ResetColorTests",
  "S8C1TTests", "SCORCTests", "SDTests", "SMTests", "SMTitleTests",
  "SOSTests", "SUTests", "TBCTests", "VPATests", "VPRTests", "VTTests",
  "XtermSaveTests",
]);

/** Vendored kernel version this repo links (third_party/ghostty-vt/README.md
 * is the source of truth; the evidence badge labels the measured number
 * with it). */
const GHOSTTY_VT_VERSION = "1.0.2";

function sha256(path) {
  const hash = new Bun.CryptoHasher("sha256");
  hash.update(readFileSync(path));
  return hash.digest("hex");
}

/** Makes sure the pinned esctest2 is in the cache and verified; returns
 * the directory to point STEER_ESCTEST_DIR at. Downloading again when the
 * tarball does not match the pin keeps a corrupted cache from lying. */
async function ensureEsctest2() {
  mkdirSync(ESCTEST2.cache, { recursive: true });
  const tarball = join(ESCTEST2.cache, "esctest2.tar.gz");
  if (existsSync(tarball) && sha256(tarball) !== ESCTEST2.sha256) {
    console.error("conformance: the cached esctest2.tar.gz does not match the pin, downloading again");
    rmSync(tarball);
  }
  if (!existsSync(tarball)) {
    console.log(`conformance: downloading esctest2 (${ESCTEST2.url})`);
    await Bun.write(tarball, await fetch(ESCTEST2.url));
  }
  if (sha256(tarball) !== ESCTEST2.sha256) {
    fail(`esctest2.tar.gz does not match the pin ${ESCTEST2.sha256}`);
  }
  const dir = join(ESCTEST2.cache, ESCTEST2.dir);
  if (!existsSync(join(dir, "esctest", "esctest.py"))) {
    rmSync(dir, { recursive: true, force: true });
    const unpacked = Bun.spawnSync(["tar", "-xzf", tarball, "-C", ESCTEST2.cache]);
    if (!existsSync(join(dir, "esctest", "esctest.py"))) {
      fail(`unpacking esctest2 failed: ${unpacked.stderr.toString().trim()}`);
    }
  }
  return dir;
}

/** Builds the driver (the Makefile target does this too; the script stays
 * runnable on its own). A missing build tree is a setup error, not a
 * conformance failure. */
function buildDriver() {
  if (!existsSync(join(ROOT, "build", "CMakeCache.txt"))) {
    fail("no build tree — run `cmake -B build -G Ninja` (or `make dev`) first");
  }
  const built = Bun.spawnSync(["cmake", "--build", join(ROOT, "build"), "--target", "conformance_test"], {
    cwd: ROOT,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (built.exitCode !== 0) fail("building conformance_test failed — see the output above");
}

/** Runs one conformance_test mode with live echo; returns its stdout for
 * the marker parsers. Kills at 17 minutes — the driver loses first on
 * purpose so the log says why: its per-result polling gives up at 12
 * minutes and its global watchdog fires at 15 (printing which stage
 * hung); the parent's kill is only the last resort after that. */
async function runDriver(mode, env, label) {
  const proc = Bun.spawn([DRIVER, mode], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const killer = setTimeout(() => proc.kill(), 17 * 60 * 1000);
  const output = [];
  const pump = (stream) =>
    (async () => {
      const reader = stream.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        output.push(value);
        process.stdout.write(value);
      }
    })();
  const drained = Promise.all([pump(proc.stdout), pump(proc.stderr)]);
  const code = await proc.exited;
  clearTimeout(killer);
  await drained;
  if (code !== 0) fail(`the ${label} driver failed (exit ${code}) — see the output above`);
  return Buffer.concat(output).toString();
}

/** The esctest2 pass: run, score against the kernel baseline, optional P0
 * gate, evidence. Returns the measured record for the evidence writer. */
async function conformanceEsctest(gate) {
  const esctestDir = await ensureEsctest2();
  console.log("conformance: running esctest2 (a full pass takes about a minute)");
  const text = await runDriver("esctest", { STEER_ESCTEST_DIR: esctestDir }, "esctest");
  const summary = /ESCTEST-SUMMARY passed=(\d+) known=(\d+) failed=(\d+) total=(\d+)/.exec(text);
  if (!summary) fail("the driver printed no ESCTEST-SUMMARY — see the output above");
  const [passed, known, failed, total] = summary.slice(1).map(Number);
  const failing = [...text.matchAll(/^ESCTEST-FAILED (.+)$/gm)].map((match) => match[1]);
  // The driver names every failure it parsed; a shorter list means the
  // log's "Failing tests:" shape moved, and the split below would call an
  // empty set "ours: 0" and wave a failing P0 gate through.
  if (failing.length !== failed) {
    fail(
      `the driver named ${failing.length} failing tests but the summary says ${failed} — ` +
      "check failingNames() in src/backend/terminal/conformance_test.cpp against the pinned esctest2",
    );
  }

  // What the kernel also fails upstream; what is ours; and the third
  // bucket: ours-class tests with a known timing race — counted separately
  // (`known-ours`) so a ~1/5 flake doesn't repaint evidence and badges
  // orange. `#` starts a comment (the mechanism note rides beside the name).
  const baseline = existsSync(BASELINE)
    ? new Set(readFileSync(BASELINE, "utf8").split("\n").map((name) => name.trim()).filter(Boolean))
    : null;
  const knownOurs = existsSync(KNOWN_OURS)
    ? new Set(readFileSync(KNOWN_OURS, "utf8").split("\n").map((line) => line.split("#")[0].trim()).filter(Boolean))
    : new Set();
  const upstream = baseline ? failing.filter((name) => baseline.has(name)) : [];
  const knownOursHits = failing.filter((name) => !baseline.has(name) && knownOurs.has(name));
  const ours = baseline
    ? failing.filter((name) => !baseline.has(name) && !knownOurs.has(name))
    : failing.filter((name) => !knownOurs.has(name));
  const p0Failing = failing.filter((name) => P0_CLASSES.has(name.split(".")[0]));

  console.log(`\nconformance: esctest2 ${passed} passed / ${known} known bugs / ${failed} failed (${total})`);
  if (!baseline) {
    console.log(
      `conformance: no ${BASELINE} — every failure counts as ours (see the README beside it)`,
    );
  } else {
    console.log(`  kernel-limited (upstream fails them too): ${upstream.length}`);
    console.log(`  known-ours (racy, bucketed separately, never gated): ${knownOursHits.length}`);
    for (const name of knownOursHits) console.log(`    known-ours ${name}`);
    console.log(`  ours (not in the upstream baseline): ${ours.length}`);
    for (const name of ours) console.log(`    ${name}`);
  }
  console.log(`  P0 (${P0_CLASSES.size} classes): ${p0Failing.length === 0 ? "all green" : `${p0Failing.length} failing`}`);
  for (const name of p0Failing) console.log(`    P0 ${name}`);

  if (gate) {
    if (p0Failing.length > 0) fail(`--gate=p0 fails: ${p0Failing.length} P0-class test(s) failing`);
    console.log("conformance: --gate=p0 passes");
  }
  return { passed, knownBugs: known, failed, total, ours: ours.length, knownOurs: knownOursHits.length, p0Failing: p0Failing.length };
}

/** The ucs-detect pass: run, extract the report JSON, evidence.
 * Record-only — numbers are never gated. Returns the evidence record. */
async function conformanceUcs() {
  console.log("conformance: running ucs-detect (record-only, never gated)");
  const text = await runDriver("ucs", {}, "ucs");
  if (text.includes("UCS-DETECT-SKIPPED")) {
    console.log("conformance: ucs-detect skipped (not on this machine)");
    return { status: "skipped", measured: new Date().toISOString().slice(0, 10) };
  }
  const summary = /UCS-DETECT-SUMMARY (.+)/.exec(text);
  if (!summary) fail("the driver printed no UCS-DETECT-SUMMARY — see the output above");
  console.log(`conformance: ${summary[1]}`);
  const jsonMarker = text.indexOf("UCS-DETECT-JSON");
  if (jsonMarker < 0) fail("the driver printed no UCS-DETECT-JSON marker");
  const reportText = text.slice(jsonMarker + "UCS-DETECT-JSON".length).trim();
  let report;
  try {
    report = JSON.parse(reportText);
  } catch {
    fail("the UCS-DETECT-JSON block does not parse");
  }
  mkdirSync(join(ROOT, "docs", "evidence"), { recursive: true });
  writeFileSync(UCS_EVIDENCE, `${JSON.stringify(report, null, 2)}\n`);
  return {
    status: "measured",
    ucsDetectVersion: String(report.ucs_detect_version ?? report.software_version ?? "?"),
    unicodeVersion: String(report.unicode_version ?? "?"),
    ambiguousWidth: Number(report.ambiguous_width ?? 0),
    measured: new Date().toISOString().slice(0, 10),
  };
}

/** Reads the existing evidence (it carries fields this script does not
 * own, e.g. the kernel lineage note) and merges the fresh numbers in. */
function writeEvidence(esctest, ucs) {
  mkdirSync(join(ROOT, "docs", "evidence"), { recursive: true });
  let json = {};
  if (existsSync(EVIDENCE)) {
    try {
      json = JSON.parse(readFileSync(EVIDENCE, "utf8"));
    } catch {
      json = {};
    }
  }
  json.v = 1;
  json["ghostty-vt"] = { version: GHOSTTY_VT_VERSION };
  if (esctest) {
    json.esctest2 = { ...esctest, measured: new Date().toISOString().slice(0, 10), against: "bun script/conformance.mjs" };
  }
  if (ucs) {
    json["ucs-detect"] = { ...json["ucs-detect"], ...ucs, note: "record-only, never gated; full dump is local-only (gitignored docs/evidence/ucs-detect.json)" };
  }
  writeFileSync(EVIDENCE, `${JSON.stringify(json, null, 2)}\n`);
  console.log(`conformance: evidence updated in ${EVIDENCE}`);
  rewriteBadges(esctest, ucs);
}

const BADGE_START = "<!-- conformance-badges:start -->";
const BADGE_END = "<!-- conformance-badges:end -->";

/** Rewrites the README badge block from the fresh numbers: this script is
 * the evidence owner, so the badges can never rot behind the JSON. Lines
 * this run did not measure (ucs measured elsewhere, kernel pin) are kept
 * from the old block; missing markers are a no-op. */
function rewriteBadges(esctest, ucs) {
  if (!existsSync(README)) return;
  const readme = readFileSync(README, "utf8");
  const start = readme.indexOf(BADGE_START);
  const end = readme.indexOf(BADGE_END);
  if (start < 0 || end < 0 || end < start) return;
  const oldBlock = readme.slice(start + BADGE_START.length, end);
  const oldLine = (label) => oldBlock.split("\n").find((line) => line.includes(label));

  const lines = [];
  if (esctest) {
    const ours0 = esctest.ours === 0 && esctest.p0Failing === 0;
    lines.push(`[![esctest2](https://img.shields.io/badge/esctest2-${esctest.passed}%2F${esctest.total}-${ours0 ? "green" : "orange"}?style=flat-square)](docs/evidence/conformance.json)`);
    lines.push(`[![P0](https://img.shields.io/badge/P0-${esctest.p0Failing === 0 ? `${P0_CLASSES.size}%20classes%20pass` : `${esctest.p0Failing}%20failing`}-${esctest.p0Failing === 0 ? "green" : "red"}?style=flat-square)](docs/evidence/conformance.json)`);
  } else {
    // ucs-only run: esctest's own badges are not this run's to touch —
    // keep the previous lines (same treatment as ucs/ghostty below).
    const esctestLine = oldLine("esctest2");
    if (esctestLine) lines.push(esctestLine);
    const p0Line = oldLine("[![P0]");
    if (p0Line) lines.push(p0Line);
  }
  const ucsLine = ucs
    ? (ucs.status === "measured"
      ? `[![ucs-detect](https://img.shields.io/badge/ucs--detect-${encodeURIComponent(ucs.ucsDetectVersion)}%20%2F%20Unicode%20${encodeURIComponent(ucs.unicodeVersion)}-green?style=flat-square)](docs/evidence/conformance.json)`
      : oldLine("ucs-detect"))
    : oldLine("ucs-detect");
  if (ucsLine) lines.push(ucsLine);
  lines.push(oldLine("ghostty-vt") ?? `[![ghostty-vt](https://img.shields.io/badge/ghostty--vt-${encodeURIComponent(GHOSTTY_VT_VERSION)}-blue?style=flat-square)](third_party/ghostty-vt/README.md)`);

  const next = readme.slice(0, start + BADGE_START.length) + `\n${lines.join("\n")}\n` + readme.slice(end);
  if (next !== readme) {
    writeFileSync(README, next);
    console.log(`conformance: README badges updated`);
  }
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("-h") || argv.includes("--help")) {
    console.log(usage());
    return;
  }
  const gate = argv.includes("--gate=p0");
  const positional = argv.filter((arg) => !arg.startsWith("--"));
  const mode = positional.at(0) ?? "esctest";
  if (mode !== "esctest" && mode !== "ucs" && mode !== "all") fail(`unknown mode ${mode}\n${usage()}`);

  buildDriver();
  let esctest = null;
  let ucs = null;
  if (mode === "esctest" || mode === "all") esctest = await conformanceEsctest(gate);
  if (mode === "ucs" || mode === "all") ucs = await conformanceUcs();
  writeEvidence(esctest, ucs);
}

main().catch((error) => fail(error?.stack ?? String(error)));
