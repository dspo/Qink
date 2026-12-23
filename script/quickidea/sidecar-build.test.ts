// build-sidecar.sh 契约回归（临时假仓库夹具，不碰真实缓存/网络）：
// 固定版本预构建制品（PREBUILT + CHECKSUMS 双 sha256）——本地缓存校验通过直接复用、
// 缺失/版本过期/checksum 错误重新下载、许可文本按 pinned commit 拉取补齐、原子落盘。
// 文件名不叫 build-sidecar.test.ts：bunfig.toml 的 pathIgnorePatterns `**/build-*/**`
// 会把 build- 前缀的测试文件从发现阶段排除。
import { afterEach, describe, expect, test } from "bun:test";
import { accessSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const COMMIT = "521e991cbaa7539e617fc8765d4eb698074d2d43";
const ALL_LICENSES = ["LICENSE", "NOTICE", "THIRD_PARTY_LICENSES.md"];

/** 脚本按 uname 推导的平台目录名；bun 的 process 枚举与之同映射 */
function platform(): string {
  const os = process.platform === "darwin" ? "macos" : process.platform === "linux" ? "linux" : "";
  const arch = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x64" : "";
  return `${os}-${arch}`;
}

interface Fixture {
  repo: string;
  dist: string;
  prebuiltRoot: string;
  archivePath: string;
  rawRoot: string;
  checksums: string;
  run(overrides?: Record<string, string>, ...args: string[]): ReturnType<typeof Bun.spawnSync>;
}

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

/** 夹具：假仓库根 + 本地 file:// 预构建压缩包 + PREBUILT/CHECKSUMS + 许可文本源 */
function fixture(options: { archiveSha?: string; binarySha?: string; withoutPrebuilt?: boolean; licenseFiles?: string[] } = {}): Fixture {
  const tmp = mkdtempSync(join(tmpdir(), "steer-build-sidecar-"));
  roots.push(tmp);
  const repo = join(tmp, "repo");
  const script = join(repo, "script", "quickidea", "build-sidecar.sh");
  mkdirSync(dirname(script), { recursive: true });
  copyFileSync(join(scriptDir, "build-sidecar.sh"), script);

  const prebuiltRoot = join(repo, "third_party", "openidea-server");
  mkdirSync(prebuiltRoot, { recursive: true });
  const binary = Buffer.from("fake prebuilt sidecar\n");
  const archive = gzipSync(binary);
  const archivePath = join(prebuiltRoot, "openidea-server.gz");
  writeFileSync(archivePath, archive);
  const binarySha = new Bun.CryptoHasher("sha256").update(binary).digest("hex");
  const archiveSha = new Bun.CryptoHasher("sha256").update(archive).digest("hex");
  if (!options.withoutPrebuilt) {
    writeFileSync(
      join(prebuiltRoot, "PREBUILT"),
      `# fixture\n${platform()}_url=file://${archivePath}\n${platform()}_sha256=${options.archiveSha ?? archiveSha}\n`,
    );
  }
  const checksums = join(prebuiltRoot, "CHECKSUMS");
  writeFileSync(checksums, `${options.binarySha ?? binarySha}  ${platform()}/openidea-server\n`);

  const rawRoot = join(prebuiltRoot, "raw");
  const rawCommit = join(rawRoot, COMMIT);
  mkdirSync(rawCommit, { recursive: true });
  for (const license of options.licenseFiles ?? ALL_LICENSES) {
    writeFileSync(join(rawCommit, license), `${license} text\n`);
  }

  const dist = join(prebuiltRoot, platform());
  return {
    repo,
    dist,
    prebuiltRoot,
    archivePath,
    rawRoot,
    checksums,
    run: (overrides = {}, ...args) =>
      Bun.spawnSync({
        cmd: ["sh", script, ...args],
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? tmp, OPENIDEA_RAW_URL: `file://${rawRoot}`, ...overrides },
        stdout: "pipe",
        stderr: "pipe",
      }),
  };
}

const combined = (p: ReturnType<typeof Bun.spawnSync>) => `${p.stdout.toString()}${p.stderr.toString()}`;
const isExecutable = (file: string) => {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};
const licensesOf = (f: Fixture) => readdirSync(join(f.dist, "licenses")).sort();

describe.skipIf(process.platform === "win32")("build-sidecar.sh（固定版本预构建制品）", () => {
  test("全新获取：下载校验压缩包/二进制 sha256、按 commit 拉取许可、无 .source-pin", () => {
    const f = fixture();
    const p = f.run();
    expect(p.exitCode).toBe(0);
    expect(combined(p)).toContain("下载固定版本预构建制品");
    expect(combined(p)).toContain("固定版本预构建制品就位");
    expect(isExecutable(join(f.dist, "openidea-server"))).toBe(true);
    expect(readFileSync(join(f.dist, "openidea-server"), "utf8")).toBe("fake prebuilt sidecar\n");
    expect(existsSync(join(f.dist, ".source-pin"))).toBe(false);
    expect(licensesOf(f)).toEqual(ALL_LICENSES);
    expect(readFileSync(join(f.dist, ".licenses-pin"), "utf8")).toBe(
      `https://github.com/l0ng-ai/openidea.git\n${COMMIT}\n${ALL_LICENSES.join("\n")}\n`,
    );
  });

  test("本地缓存校验通过：直接复用，不下载（即使远端压缩包已不可得）", () => {
    const f = fixture();
    expect(f.run().exitCode).toBe(0);
    rmSync(f.archivePath);
    const p = f.run();
    expect(p.exitCode).toBe(0);
    expect(combined(p)).toContain("直接复用");
    expect(combined(p)).not.toContain("下载固定版本预构建制品");
    expect(licensesOf(f)).toEqual(ALL_LICENSES);
  });

  test("本地缓存 checksum 错误：重新下载修复", () => {
    const f = fixture();
    expect(f.run().exitCode).toBe(0);
    writeFileSync(join(f.dist, "openidea-server"), "corrupted cache\n");
    const p = f.run();
    expect(p.exitCode).toBe(0);
    expect(combined(p)).toContain("重新下载固定版本预构建制品");
    expect(readFileSync(join(f.dist, "openidea-server"), "utf8")).toBe("fake prebuilt sidecar\n");
  });

  test("本地缓存许可 pin 过期/版本不符：重新下载并补齐当前 pin 许可", () => {
    const f = fixture();
    expect(f.run().exitCode).toBe(0);
    writeFileSync(join(f.dist, ".licenses-pin"), `https://github.com/l0ng-ai/openidea.git\n${"0".repeat(40)}\n${ALL_LICENSES.join("\n")}\n`);
    const p = f.run();
    expect(p.exitCode).toBe(0);
    expect(combined(p)).toContain("重新下载固定版本预构建制品");
    expect(readFileSync(join(f.dist, ".licenses-pin"), "utf8")).toContain(`${COMMIT}\n`);
  });

  test("--force 跳过本地缓存重新下载", () => {
    const f = fixture();
    expect(f.run().exitCode).toBe(0);
    const p = f.run({}, "--force");
    expect(p.exitCode).toBe(0);
    expect(combined(p)).toContain("下载固定版本预构建制品");
  });

  test("压缩包 sha256 不符：明确拒绝且不落二进制", () => {
    const f = fixture({ archiveSha: "0".repeat(64) });
    const p = f.run();
    expect(p.exitCode).toBe(1);
    expect(combined(p)).toContain("压缩包 sha256 校验失败");
    expect(existsSync(join(f.dist, "openidea-server"))).toBe(false);
  });

  test("二进制 CHECKSUMS 不符：明确拒绝且不落二进制", () => {
    const f = fixture({ binarySha: "0".repeat(64) });
    const p = f.run();
    expect(p.exitCode).toBe(1);
    expect(combined(p)).toContain("预构建 sidecar 二进制与 CHECKSUMS 不一致");
    expect(existsSync(join(f.dist, "openidea-server"))).toBe(false);
  });

  test("缺少许可文本：拒绝落盘", () => {
    const f = fixture({ licenseFiles: [] });
    const p = f.run();
    expect(p.exitCode).toBe(1);
    expect(combined(p)).toContain("拉取上游许可文本失败");
    expect(existsSync(join(f.dist, "openidea-server"))).toBe(false);
  });

  test("缺少 PREBUILT 元数据：明确失败", () => {
    const f = fixture({ withoutPrebuilt: true });
    const p = f.run();
    expect(p.exitCode).toBe(1);
    expect(combined(p)).toContain("缺少固定版本预构建元数据");
    expect(existsSync(join(f.dist, "openidea-server"))).toBe(false);
  });

  test("--print-dist-dir（任意位置、与 --force 组合）：只打印分发目录绝对路径，不下载、不落盘", () => {
    const f = fixture();
    for (const args of [["--print-dist-dir"], ["--print-dist-dir", "--force"], ["--force", "--print-dist-dir"]]) {
      const p = f.run({}, ...args);
      expect(p.exitCode).toBe(0);
      expect(p.stdout.toString()).toBe(`${f.dist}\n`);
    }
    expect(existsSync(f.dist)).toBe(false);
    const unknown = f.run({}, "--force", "--bogus");
    expect(unknown.exitCode).toBe(2);
    expect(existsSync(f.dist)).toBe(false);
  });
});
