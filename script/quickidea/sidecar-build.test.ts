// build-sidecar.sh 契约回归（临时假仓库夹具：假 cargo + 假上游源码仓，不碰真实缓存，
// 脚本拷贝按自身位置 ../.. 推导出假仓库根）：分发目录不变式——脚本成功退出即
// 「可执行二进制 + .source-pin + licenses/ + .licenses-pin」；缓存命中不调 cargo，但许可
// 目录不完整（缺失或只落一部分）时按同一源码 pin 补齐，错 pin 的检出明确拒绝；源码缺
// 许可文本在构建前即拒（不白跑 cargo、不留半成品）；--print-dist-dir 只取位；pin 变化
// 重入 cargo；无 .source-pin 的分发缓存按 CHECKSUMS 裁决。
// 文件名不叫 build-sidecar.test.ts：bunfig.toml 的 pathIgnorePatterns `**/build-*/**`
// 会把 build- 前缀的测试文件从发现阶段排除。
import { afterEach, describe, expect, test } from "bun:test";
import { accessSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const REPO_URL = "https://example.invalid/openidea.git";
const CARGO_ARGS = "build --release --locked -p ide-host --bin openidea-server";
const ALL_LICENSES = ["LICENSE", "NOTICE", "THIRD_PARTY_LICENSES.md"];

/** 脚本按 uname 推导的平台目录名；bun 的 process 枚举与之同映射 */
function platform(): string {
  const os = process.platform === "darwin" ? "macos" : process.platform === "linux" ? "linux" : "";
  const arch = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x64" : "";
  return `${os}-${arch}`;
}

const hasShasum = Bun.spawnSync(["sh", "-c", "command -v shasum"]).exitCode === 0;

interface Fixture {
  /** 假仓库根：<root>/third_party/openidea-server/<platform>/ 即被测分发目录 */
  repo: string;
  dist: string;
  /** 假上游源码仓（OPENIDEA_SOURCE_DIR），HEAD 即 OPENIDEA_COMMIT */
  src: string;
  checksums: string;
  cargoLog: string;
  commit: string;
  env: Record<string, string>;
  run(overrides?: Record<string, string>, ...args: string[]): Bun.SyncSubprocess<"ignore", "pipe", "pipe">;
}

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function git(dir: string, ...args: string[]): string {
  const p = Bun.spawnSync({
    cmd: ["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args],
    stdout: "pipe",
    stderr: "pipe",
  });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed:\n${p.stderr.toString()}`);
  return p.stdout.toString().trim();
}

/**
 * 夹具：假上游源码仓（脚本只认 crates/ide-host、Cargo.lock、HEAD 与许可文本）+ 记录调用的
 * 假 cargo（产出假 openidea-server）+ 脚本拷贝。withoutLicense：源码树不带 LICENSE。
 */
function fixture(options: { withoutLicense?: boolean } = {}): Fixture {
  const tmp = mkdtempSync(join(tmpdir(), "steer-build-sidecar-"));
  roots.push(tmp);
  const repo = join(tmp, "repo");
  const script = join(repo, "script", "quickidea", "build-sidecar.sh");
  mkdirSync(dirname(script), { recursive: true });
  copyFileSync(join(scriptDir, "build-sidecar.sh"), script);

  const src = join(tmp, "openidea-src");
  mkdirSync(join(src, "crates", "ide-host"), { recursive: true });
  writeFileSync(join(src, "Cargo.lock"), "# fake lock\n");
  if (!options.withoutLicense) writeFileSync(join(src, "LICENSE"), "Apache-2.0\n");
  writeFileSync(join(src, "NOTICE"), "OpenIDEA\n");
  writeFileSync(join(src, "THIRD_PARTY_LICENSES.md"), "third party\n");
  git(src, "init", "-q");
  git(src, "add", "-A");
  git(src, "commit", "-q", "-m", "fake upstream");
  const commit = git(src, "rev-parse", "HEAD");

  const bin = join(tmp, "bin");
  mkdirSync(bin);
  const cargoLog = join(tmp, "cargo.log");
  writeFileSync(
    join(bin, "cargo"),
    '#!/bin/sh\n'
    + 'printf \'%s\\n\' "$*" >> "$FAKE_CARGO_LOG"\n'
    + 'mkdir -p "$CARGO_TARGET_DIR/release"\n'
    + 'printf \'fake sidecar\\n\' > "$CARGO_TARGET_DIR/release/openidea-server"\n',
  );
  chmodSync(join(bin, "cargo"), 0o755);

  const env: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    HOME: process.env.HOME ?? tmp,
    OPENIDEA_SOURCE_DIR: src,
    OPENIDEA_COMMIT: commit,
    OPENIDEA_REPO_URL: REPO_URL,
    CARGO_TARGET_DIR: join(tmp, "target"),
    FAKE_CARGO_LOG: cargoLog,
  };
  const base = join(repo, "third_party", "openidea-server");
  return {
    repo,
    dist: join(base, platform()),
    src,
    checksums: join(base, "CHECKSUMS"),
    cargoLog,
    commit,
    env,
    run: (overrides = {}, ...args) =>
      Bun.spawnSync({ cmd: ["sh", script, ...args], env: { ...env, ...overrides }, stdout: "pipe", stderr: "pipe" }),
  };
}

const combined = (p: Bun.SyncSubprocess<"ignore", "pipe", "pipe">) => `${p.stdout.toString()}${p.stderr.toString()}`;
const isExecutable = (file: string) => {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};
/** 构建一次并确认分发目录完整，后续用例在其上制造各种残缺形态 */
function builtFixture(options: { withoutLicense?: boolean } = {}): Fixture {
  const f = fixture(options);
  const p = f.run();
  if (p.exitCode !== 0) throw new Error(`fixture build failed:\n${combined(p)}`);
  return f;
}
const licensesOf = (f: Fixture) => readdirSync(join(f.dist, "licenses")).sort();
const removeLicensesMarker = (f: Fixture) => rmSync(join(f.dist, ".licenses-pin"));

/** 预构建夹具：本地 file:// 压缩包 + PREBUILT 元数据 + 远程许可文本源 */
function prebuiltFixture(options: { archiveSha?: string; binary?: Buffer } = {}): Fixture & {
  prebuiltRoot: string;
} {
  const f = fixture();
  const prebuiltRoot = join(f.repo, "third_party", "openidea-server");
  const binary = options.binary ?? Buffer.from("fake prebuilt sidecar\n");
  const archive = gzipSync(binary);
  const archivePath = join(prebuiltRoot, "openidea-server.gz");
  mkdirSync(prebuiltRoot, { recursive: true });
  writeFileSync(archivePath, archive);
  const archiveSha =
    options.archiveSha ??
    new Bun.CryptoHasher("sha256").update(archive).digest("hex");
  writeFileSync(
    join(prebuiltRoot, "PREBUILT"),
    `${platform()}_url=file://${archivePath}\n${platform()}_sha256=${archiveSha}\n`,
  );
  const binarySha = new Bun.CryptoHasher("sha256").update(binary).digest("hex");
  writeFileSync(f.checksums, `${binarySha}  ${platform()}/openidea-server\n`);
  const raw = join(prebuiltRoot, "raw");
  const rawCommit = join(raw, f.commit);
  mkdirSync(rawCommit, { recursive: true });
  for (const license of ALL_LICENSES) {
    writeFileSync(join(rawCommit, license), `${license} text\n`);
  }
  return { ...f, prebuiltRoot };
}

describe.skipIf(process.platform === "win32")("build-sidecar.sh（固定版本预构建制品）", () => {
  test("默认走预构建制品：下载校验压缩包/二进制 sha256、不调 cargo、无 .source-pin、从 pinned commit 取许可", () => {
    const f = prebuiltFixture();
    const p = f.run({ OPENIDEA_RAW_URL: `file://${join(f.prebuiltRoot, "raw")}` });
    expect(p.exitCode).toBe(0);
    expect(combined(p)).toContain("下载固定版本预构建制品");
    expect(combined(p)).toContain("固定版本预构建制品就位");
    expect(existsSync(f.cargoLog)).toBe(false);
    expect(readFileSync(join(f.dist, "openidea-server"), "utf8")).toBe("fake prebuilt sidecar\n");
    expect(existsSync(join(f.dist, ".source-pin"))).toBe(false);
    expect(licensesOf(f)).toEqual(ALL_LICENSES);
    expect(readFileSync(join(f.dist, ".licenses-pin"), "utf8")).toBe(
      `${REPO_URL}\n${f.commit}\n${ALL_LICENSES.join("\n")}\n`,
    );
  });

  test("本地缓存 checksum 错误：重新下载预构建制品修复，不调 cargo", () => {
    const f = prebuiltFixture();
    const env = { OPENIDEA_RAW_URL: `file://${join(f.prebuiltRoot, "raw")}` };
    expect(f.run(env).exitCode).toBe(0);
    writeFileSync(join(f.dist, "openidea-server"), "corrupted cache\n");
    const p = f.run(env);
    expect(p.exitCode).toBe(0);
    expect(combined(p)).toContain("重新下载固定版本预构建制品");
    expect(readFileSync(join(f.dist, "openidea-server"), "utf8")).toBe("fake prebuilt sidecar\n");
    expect(existsSync(f.cargoLog)).toBe(false);
  });

  test("压缩包 sha256 不符：明确拒绝且不落二进制", () => {
    const f = prebuiltFixture({ archiveSha: "0".repeat(64) });
    const p = f.run({ OPENIDEA_RAW_URL: `file://${join(f.prebuiltRoot, "raw")}` });
    expect(p.exitCode).toBe(1);
    expect(combined(p)).toContain("压缩包 sha256 校验失败");
    expect(existsSync(join(f.dist, "openidea-server"))).toBe(false);
    expect(existsSync(f.cargoLog)).toBe(false);
  });

  test("--from-source 忽略预构建元数据并走 cargo", () => {
    const f = prebuiltFixture();
    const p = f.run({ OPENIDEA_RAW_URL: `file://${join(f.prebuiltRoot, "raw")}` }, "--from-source");
    expect(p.exitCode).toBe(0);
    expect(combined(p)).toContain(CARGO_ARGS);
    expect(readFileSync(f.cargoLog, "utf8").trim()).toBe(CARGO_ARGS);
  });
});

describe.skipIf(process.platform === "win32")("build-sidecar.sh（分发目录不变式）", () => {
  test("全新构建：cargo 参数正确，产出可执行二进制 + .source-pin + licenses/ + .licenses-pin，无临时残留", () => {
    const f = fixture();
    const p = f.run();
    expect(p.exitCode).toBe(0);
    expect(combined(p)).toContain(CARGO_ARGS);
    expect(readFileSync(f.cargoLog, "utf8").trim()).toBe(CARGO_ARGS);
    expect(isExecutable(join(f.dist, "openidea-server"))).toBe(true);
    expect(readFileSync(join(f.dist, ".source-pin"), "utf8")).toBe(`${REPO_URL}\n${f.commit}`);
    expect(licensesOf(f)).toEqual(ALL_LICENSES);
    // 许可标记登记来源 pin 与实际落盘清单（完整性判据的事实源）
    expect(readFileSync(join(f.dist, ".licenses-pin"), "utf8")).toBe(`${REPO_URL}\n${f.commit}\n${ALL_LICENSES.join("\n")}\n`);
    expect(readdirSync(f.dist).sort()).toEqual([".licenses-pin", ".source-pin", "licenses", "openidea-server"]);
  });

  test("缓存命中（.source-pin 一致）：不再调 cargo；旧缓存缺失的 licenses/ 就地补齐", () => {
    const f = builtFixture();
    rmSync(join(f.dist, "licenses"), { recursive: true });
    removeLicensesMarker(f);
    const p = f.run();
    expect(p.exitCode).toBe(0);
    expect(combined(p)).toContain("跳过 cargo 构建");
    expect(combined(p)).toContain("补齐上游许可文本");
    // 本机构建制品有 .source-pin：构建 commit 已知，不出错配警告，但同样给出许可来源
    expect(combined(p)).not.toContain("警告：分发缓存制品");
    expect(combined(p)).toContain(`许可文本来源：commit ${f.commit}`);
    expect(readFileSync(f.cargoLog, "utf8").trim().split("\n").length).toBe(1);
    expect(licensesOf(f)).toEqual(ALL_LICENSES);
  });

  test("只丢 NOTICE/THIRD_PARTY_LICENSES.md（LICENSE 还在）：仍判不完整并补齐（Apache-2.0 §4(d)）", () => {
    const f = builtFixture();
    rmSync(join(f.dist, "licenses", "NOTICE"));
    rmSync(join(f.dist, "licenses", "THIRD_PARTY_LICENSES.md"));
    const p = f.run();
    expect(p.exitCode).toBe(0);
    expect(combined(p)).toContain("补齐上游许可文本");
    expect(readFileSync(f.cargoLog, "utf8").trim().split("\n").length).toBe(1);
    expect(licensesOf(f)).toEqual(ALL_LICENSES);
  });

  test("许可齐全（标记与登记文件都在）：不碰源码、不调 cargo（显式检出目录已消失也照常通过）", () => {
    const f = builtFixture();
    const p = f.run({ OPENIDEA_SOURCE_DIR: join(f.repo, "gone") });
    expect(p.exitCode).toBe(0);
    expect(combined(p)).toContain("跳过 cargo 构建");
    expect(combined(p)).not.toContain("补齐");
    expect(readFileSync(f.cargoLog, "utf8").trim().split("\n").length).toBe(1);
  });

  test("无标记的旧分发目录三份许可齐全：按最严口径判完整，不碰源码", () => {
    const f = builtFixture();
    removeLicensesMarker(f);
    const p = f.run({ OPENIDEA_SOURCE_DIR: join(f.repo, "gone") });
    expect(p.exitCode).toBe(0);
    expect(combined(p)).toContain("跳过 cargo 构建");
  });

  test("缓存缺许可且显式检出的 HEAD 不是 pin：明确拒绝，错 pin 的许可文本不混入分发目录", () => {
    const f = builtFixture();
    rmSync(join(f.dist, "licenses"), { recursive: true });
    removeLicensesMarker(f);
    writeFileSync(join(f.src, "NOTICE"), "someone else's notice\n");
    git(f.src, "commit", "-q", "-am", "drift");
    const p = f.run();
    expect(p.exitCode).toBe(1);
    expect(combined(p)).toContain("commit 与 pin 不一致");
    expect(existsSync(join(f.dist, "licenses"))).toBe(false);
  });

  test("缓存缺许可且源码已不可得：明确失败，不带许可的二进制不放行", () => {
    const f = builtFixture();
    rmSync(join(f.dist, "licenses"), { recursive: true });
    removeLicensesMarker(f);
    const p = f.run({ OPENIDEA_SOURCE_DIR: join(f.repo, "gone") });
    expect(p.exitCode).toBe(1);
    expect(combined(p)).toContain("OpenIDEA 源码不存在");
    expect(existsSync(join(f.dist, "licenses"))).toBe(false);
  });

  test("源码树缺许可文本：构建前即拒，不调 cargo、不落半成品", () => {
    const f = fixture({ withoutLicense: true });
    const p = f.run();
    expect(p.exitCode).toBe(1);
    expect(combined(p)).toContain("上游许可文本缺失");
    expect(existsSync(f.cargoLog)).toBe(false);
    expect(existsSync(join(f.dist, "openidea-server"))).toBe(false);
  });

  test(".source-pin 与当前 pin 不一致：重新走 cargo", () => {
    const f = builtFixture();
    writeFileSync(join(f.dist, ".source-pin"), `${REPO_URL}\n0000000000000000000000000000000000000000`);
    const p = f.run();
    expect(p.exitCode).toBe(0);
    expect(combined(p)).toContain("重新构建");
    expect(readFileSync(f.cargoLog, "utf8").trim().split("\n").length).toBe(2);
  });

  test("--print-dist-dir（任意位置、与 --force 组合）：只打印分发目录绝对路径，不构建、不落盘", () => {
    const f = fixture();
    for (const args of [["--print-dist-dir"], ["--print-dist-dir", "--force"], ["--force", "--print-dist-dir"]]) {
      const p = f.run({}, ...args);
      expect(p.exitCode).toBe(0);
      expect(p.stdout.toString()).toBe(`${f.dist}\n`);
    }
    expect(existsSync(f.cargoLog)).toBe(false);
    expect(existsSync(f.dist)).toBe(false);
    const unknown = f.run({}, "--force", "--bogus");
    expect(unknown.exitCode).toBe(2);
    expect(existsSync(f.cargoLog)).toBe(false);
  });

  test.skipIf(!hasShasum)("无 .source-pin 的分发缓存：CHECKSUMS 一致跳过 cargo 并补齐许可，不一致拒绝", () => {
    const f = builtFixture();
    rmSync(join(f.dist, ".source-pin"));
    const binary = join(f.dist, "openidea-server");
    const sha = new Bun.CryptoHasher("sha256").update(readFileSync(binary)).digest("hex");
    mkdirSync(dirname(f.checksums), { recursive: true });
    writeFileSync(f.checksums, `0000000000000000000000000000000000000000000000000000000000000000  ${platform()}/openidea-server\n`);
    const bad = f.run();
    expect(bad.exitCode).toBe(1);
    expect(combined(bad)).toContain("校验失败");

    rmSync(join(f.dist, "licenses"), { recursive: true });
    removeLicensesMarker(f);
    writeFileSync(f.checksums, `${sha}  ${platform()}/openidea-server\n`);
    const ok = f.run();
    expect(ok.exitCode).toBe(0);
    expect(combined(ok)).toContain("CHECKSUMS 校验通过，跳过 cargo 构建");
    expect(combined(ok)).toContain("补齐上游许可文本");
    // 制品的构建 commit 未知（无 .source-pin）而许可按当前 pin 取：必须点名警告与许可来源
    expect(combined(ok)).toContain("警告：分发缓存制品的构建 commit 未知");
    expect(combined(ok)).toContain(`许可文本来源：commit ${f.commit}`);
    expect(readFileSync(f.cargoLog, "utf8").trim().split("\n").length).toBe(1);
    expect(licensesOf(f)).toEqual(ALL_LICENSES);
  });
});
