import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { inflateRawSync } from "node:zlib";
import { parseCli } from "./cli";
import { buildTarZstPack, buildZipPack } from "./pack";
import { publishArtifact } from "./publish";
import { startReleaseServer } from "./serve";
import { parseTreeManifest, serializeTreeManifest, validateTreeEntries } from "./tree";
import { verifyManifest, verifyFromSource } from "./verify";
import { treeSigningPayload, type UpdateManifest } from "./protocol";

const FIXTURE_KEY = resolve(import.meta.dir, "fixtures", "dev-signing-key.pem");
const FIXTURE_PUBLIC = resolve(import.meta.dir, "fixtures", "dev-public-key.b64");

const tempDirs: string[] = [];
function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "steer-delta-test-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function put(root: string, rel: string, content: string, mode = 0o644): string {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  chmodSync(path, mode);
  return path;
}

function seedAppTree(): string {
  const root = tempRoot();
  put(root, "Contents/Info.plist", "<plist>v0.3.2</plist>");
  put(root, "Contents/MacOS/Steer", "binary-content-".repeat(64), 0o755);
  put(root, "Contents/Resources/hello.txt", "hello delta\n");
  put(root, "Contents/Resources/empty.bin", "");
  mkdirSync(join(root, "Contents/Frameworks/QtCore.framework/Versions"), { recursive: true });
  put(root, "Contents/Frameworks/QtCore.framework/Versions/A/QtCore", "q".repeat(4096));
  symlinkSync("A", join(root, "Contents/Frameworks/QtCore.framework/Versions/Current"));
  return root;
}

describe("tree manifest", () => {
  test("parse/serialize roundtrip and rejection matrix", () => {
    const app = seedAppTree();
    const out = join(tempRoot(), "pkg.zip");
    const { entries } = buildZipPack({ rootDir: app, outPath: out, rootPrefix: "Steer.app" });
    const text = readFileSync(`${out}.tree`, "utf8");
    const parsed = parseTreeManifest(text, existsSync(out) ? readFileSync(out).length : undefined);
    expect(parsed.length).toBe(entries.length);
    expect(parsed.map((e) => e.path)).toEqual(entries.map((e) => e.path));
    const file = entries.find((e) => e.path === "Contents/MacOS/Steer")!;
    expect(file.type).toBe("file");
    expect(file.mode).toBe(0o755);
    const dir = entries.find((e) => e.path === "Contents");
    expect(dir?.type).toBe("dir");
    const link = entries.find((e) => e.path.endsWith("/Current"));
    expect(link?.type).toBe("symlink");
    expect(link?.target).toBe("A");

    const hex = (value: string) => Buffer.from(value, "utf8").toString("hex");
    const lines = text.trimEnd().split("\n");
    // 条目不按 path 字节序递增
    expect(() => parseTreeManifest(`${lines[0]}\ndir\t755\t${hex("b")}\ndir\t755\t${hex("a")}\n`))
      .toThrow(/strictly sorted/);
    // 父目录缺失
    const orphanFile = `file\t644\t1\t${"0".repeat(64)}\t0\t1\tnone\t${hex("Contents/MacOS/Steer")}`;
    expect(() => parseTreeManifest(`${lines[0]}\n${orphanFile}\n`)).toThrow(/parent directory missing/);
    // 路径穿越
    expect(() => parseTreeManifest(`${lines[0]}\ndir\t755\t${hex("../evil")}\n`)).toThrow(/unsafe tree path/);
    expect(() => parseTreeManifest("wrong-header\n")).toThrow(/header/);
    // 末尾无换行：与 C++ parser 一致接受（签名/哈希已锚定完整字节）
    const noTrailingNewline = `${lines[0]}\ndir\t755\t${hex("a")}\ndir\t755\t${hex("b")}`;
    expect(parseTreeManifest(noTrailingNewline)).toHaveLength(2);
    expect(() => parseTreeManifest(text, 10)).toThrow(/outside package/);
    // offset 越界（validateTreeEntries 也独立校验）
    expect(() => validateTreeEntries(
      entries.map((e) => e.path === "Contents/MacOS/Steer"
        ? { ...e, packOffset: 999999999, packLength: 16 } : e),
      100,
    )).toThrow(/outside package/);
    // 序列化会拒绝非法集合（父目录缺失）
    expect(() => serializeTreeManifest([
      { type: "dir", mode: 0o755, path: "a" },
      { type: "file", mode: 0o644, path: "a/b/c", size: 0, sha256: "0".repeat(64), packOffset: 0, packLength: 0, compression: "none" },
    ])).toThrow(/parent directory missing/);

    // 可选 xattr 字段（file 第 9 字段）：roundtrip 与拒绝
    const withXattr = entries.map((e) =>
      e.path === "Contents/MacOS/Steer"
        ? { ...e, xattrs: [{ name: "com.apple.cs.CodeDirectory", valueHex: "00ff10" }] }
        : e);
    const xattrText = serializeTreeManifest(withXattr);
    const parsedXattr = parseTreeManifest(xattrText, readFileSync(out).length);
    expect(parsedXattr.find((e) => e.path === "Contents/MacOS/Steer")?.xattrs).toEqual([
      { name: "com.apple.cs.CodeDirectory", valueHex: "00ff10" },
    ]);
    // 非 file 条目不允许 xattr
    expect(() => serializeTreeManifest(
      withXattr.map((e) => e.path === "Contents" ? { ...e, xattrs: [{ name: "user.x", valueHex: "00" }] } : e),
    )).toThrow(/only supported on file/);
    // xattr 必须按 name 排序
    expect(() => serializeTreeManifest(entries.map((e) =>
      e.path === "Contents/MacOS/Steer"
        ? { ...e, xattrs: [{ name: "b", valueHex: "00" }, { name: "a", valueHex: "00" }] }
        : e))).toThrow(/sorted and unique/);
    // 坏 xattr 编码（非 hex / 奇数长度）
    expect(() => parseTreeManifest(
      xattrText.replace("636f6d2e6170706c652e63732e436f64654469726563746f7279=00ff10", "636f6d2e6170706c652e63732e436f64654469726563746f7279=zz"),
      readFileSync(out).length,
    )).toThrow(/invalid xattr/);
  });
});

describe("pack builders", () => {
  test("zip pack: tree offsets point at valid raw-deflate/stored entry bytes and archive is deterministic", () => {
    const app = seedAppTree();
    const out1 = join(tempRoot(), "a.zip");
    const out2 = join(tempRoot(), "b.zip");
    const r1 = buildZipPack({ rootDir: app, outPath: out1, rootPrefix: "Steer.app" });
    const r2 = buildZipPack({ rootDir: app, outPath: out2, rootPrefix: "Steer.app" });
    expect(readFileSync(out1).equals(readFileSync(out2))).toBe(true);
    expect(readFileSync(`${out1}.tree`, "utf8")).toBe(readFileSync(`${out2}.tree`, "utf8"));
    const zip = readFileSync(out1);
    expect(zip.subarray(0, 4).toString("hex")).toBe("504b0304");
    expect(r1.entries.length).toBe(r2.entries.length);
    for (const entry of r1.entries) {
      if (entry.type !== "file") continue;
      const slice = zip.subarray(entry.packOffset!, entry.packOffset! + entry.packLength!);
      const raw = entry.compression === "deflate" ? inflateRawSync(slice) : slice;
      expect(raw.length, entry.path).toBe(entry.size!);
      expect(raw.toString("utf8"), entry.path).toBe(readFileSync(join(app, entry.path), "utf8"));
    }
  });

  test("tar.zst pack: per-file zstd frames decompress to original content", () => {
    const app = seedAppTree();
    const out = join(tempRoot(), "out.tar.zst");
    const { entries, treePath } = buildTarZstPack({ rootDir: app, outPath: out });
    expect(treePath).toBe(`${out}.tree`);
    expect(parseTreeManifest(readFileSync(treePath, "utf8")).length).toBe(entries.length);
    const pack = readFileSync(out);
    for (const entry of entries) {
      if (entry.type !== "file") continue;
      const slice = pack.subarray(entry.packOffset!, entry.packOffset! + entry.packLength!);
      expect(entry.compression).toBe("zstd");
      const raw = Buffer.from(Bun.zstdDecompressSync(slice));
      expect(raw.length, entry.path).toBe(entry.size!);
      expect(raw.toString("utf8"), entry.path).toBe(readFileSync(join(app, entry.path), "utf8"));
    }
  });
});

describe("tar.zst ustar limits", () => {
  test("rejects overlong path and symlink target with clear errors", () => {
    const longApp = tempRoot();
    put(longApp, ["a".repeat(90), "b".repeat(90), "c".repeat(90)].join("/"), "x");
    expect(() => buildTarZstPack({
      rootDir: longApp, outPath: join(tempRoot(), "long.tar.zst"),
    })).toThrow(/path too long for ustar tar header/);

    const linkApp = tempRoot();
    put(linkApp, "ok.txt", "x");
    symlinkSync("t".repeat(120), join(linkApp, "long-link"));
    expect(() => buildTarZstPack({
      rootDir: linkApp, outPath: join(tempRoot(), "link.tar.zst"),
    })).toThrow(/symlink target too long for ustar/);
  });
});

describe("schema 2 publish/verify/CLI", () => {
  test("publishes zip + signed tree, verifies, rejects tree tampering and schema mixing", async () => {
    const app = seedAppTree();
    const input = tempRoot();
    const root = tempRoot();
    const zip = join(input, "mac.zip");
    buildZipPack({ rootDir: app, outPath: zip, rootPrefix: "Steer.app" });
    const published = await publishArtifact({
      artifact: zip,
      tag: "v0.3.2",
      platform: "macos",
      arch: "arm64",
      kind: "zip",
      schema: 2,
      root,
      signingKeyPath: FIXTURE_KEY,
    });
    expect(published.manifest.schemaVersion).toBe(2);
    expect(published.treeAssetPath).toBe(
      join(root, "releases", "v0.3.2", "Steer-v0.3.2-macos-arm64.zip.tree"),
    );
    const pkg = published.manifest.packages[0]!;
    expect(pkg.tree?.file).toBe("Steer-v0.3.2-macos-arm64.zip.tree");
    expect(pkg.tree?.signature.length).toBeGreaterThan(0);
    const publicKey = readFileSync(FIXTURE_PUBLIC, "utf8").trim();
    const verified = verifyManifest(published.manifest, publicKey);
    expect(verified).toHaveLength(1);
    expect(verified[0]!.tree?.file).toBe(pkg.tree?.file);

    // schema2 的 platform/kind 约束与客户端一致 fail-closed
    const wrongKind = {
      ...published.manifest,
      packages: [{ ...pkg, kind: "dmg" }],
    } as unknown as UpdateManifest;
    expect(() => verifyManifest(wrongKind, publicKey)).toThrow(/invalid platform\/kind/);

    // tree 签名篡改拒绝
    const tampered = {
      ...published.manifest,
      packages: [{ ...pkg, tree: { ...pkg.tree!, signature: Buffer.alloc(64).toString("base64") } }],
    } as UpdateManifest;
    expect(() => verifyManifest(tampered, publicKey)).toThrow(/tree signature verification failed/);
    // tree 元数据字段篡改（size 变化）package 签名不覆盖 tree，但 tree 签名覆盖
    const tamperedSize = {
      ...published.manifest,
      packages: [{ ...pkg, tree: { ...pkg.tree!, size: pkg.tree!.size + 1 } }],
    } as UpdateManifest;
    expect(() => verifyManifest(tamperedSize, publicKey)).toThrow(/tree signature verification failed/);
    // tree 载荷绑定 package sha256
    expect(treeSigningPayload("v0.3.2", pkg, pkg.tree!)).toContain("steer-update-tree-v1\nv0.3.2\nmacos\narm64\nzip\n");

    // schema 2 Linux：多帧 tar.zst + tree sidecar
    const linuxApp = seedAppTree();
    const linuxPack = join(input, "linux.tar.zst");
    buildTarZstPack({ rootDir: linuxApp, outPath: linuxPack });
    const linuxRoot = tempRoot();
    const linuxPublished = await publishArtifact({
      artifact: linuxPack,
      tag: "v0.3.2",
      platform: "linux",
      arch: "x86_64",
      kind: "tar-zst",
      schema: 2,
      root: linuxRoot,
      signingKeyPath: FIXTURE_KEY,
    });
    expect(linuxPublished.manifest.schemaVersion).toBe(2);
    expect(linuxPublished.manifest.packages[0]!.tree?.file).toBe(
      "Steer-v0.3.2-linux-x86_64.tar.zst.tree",
    );
    expect(() => verifyManifest(linuxPublished.manifest, publicKey)).not.toThrow();

    // 同一 tag 不允许 schema 混写
    const dmg = join(input, "mac.dmg");
    writeFileSync(dmg, "dmg-bytes");
    await expect(publishArtifact({
      artifact: dmg, tag: "v0.3.2", platform: "macos", arch: "arm64", kind: "dmg",
      root, signingKeyPath: FIXTURE_KEY,
    })).rejects.toThrow(/refusing to mix/);

    // verifyFromSource（本地路径）也支持 schema 2
    const fromSource = await verifyFromSource(published.manifestPath, publicKey, { expectTag: "v0.3.2" });
    expect(fromSource.packages[0]!.kind).toBe("zip");

    // CLI：schema 2 需要 zip；未带 --schema 时 zip 被拒
    const badKind = parseCli([
      "publish", zip, "--tag", "v0.3.2", "--platform", "macos", "--arch", "arm64",
      "--kind", "zip", "--key", FIXTURE_KEY,
    ]);
    expect(badKind.kind).toBe("error");
    const okCli = parseCli([
      "publish", zip, "--tag", "v0.3.2", "--platform", "macos", "--arch", "arm64",
      "--kind", "zip", "--schema", "2", "--key", FIXTURE_KEY,
    ]);
    expect(okCli.kind).toBe("config");
    if (okCli.kind === "config" && okCli.config.kind === "publish") {
      expect(okCli.config.schema).toBe(2);
      expect(okCli.config.packageKind).toBe("zip");
    }
    const badSchema = parseCli([
      "publish", zip, "--tag", "v0.3.2", "--platform", "macos", "--arch", "arm64",
      "--kind", "zip", "--schema", "3", "--key", FIXTURE_KEY,
    ]);
    expect(badSchema.kind).toBe("error");
  });
});

describe("serve Range", () => {
  test("206 single range, suffix range, HEAD, 416 and Accept-Ranges", async () => {
    const root = tempRoot();
    const input = tempRoot();
    const artifact = join(input, "a.dmg");
    writeFileSync(artifact, "0123456789abcdef");
    await publishArtifact({
      artifact, tag: "v0.1.9", platform: "macos", arch: "arm64", kind: "dmg",
      root, signingKeyPath: FIXTURE_KEY,
    });
    const server = startReleaseServer({ root, port: 0 });
    try {
      const url = `${server.url}/dspo/Qink/releases/download/v0.1.9/Steer-v0.1.9-macos-arm64.dmg`;
      const full = await fetch(url);
      expect(full.status).toBe(200);
      expect(full.headers.get("accept-ranges")).toBe("bytes");
      expect(await full.text()).toBe("0123456789abcdef");

      const part = await fetch(url, { headers: { Range: "bytes=2-5" } });
      expect(part.status).toBe(206);
      expect(part.headers.get("content-range")).toBe("bytes 2-5/16");
      expect(part.headers.get("content-length")).toBe("4");
      expect(await part.text()).toBe("2345");

      const suffix = await fetch(url, { headers: { Range: "bytes=-3" } });
      expect(suffix.status).toBe(206);
      expect(suffix.headers.get("content-range")).toBe("bytes 13-15/16");
      expect(await suffix.text()).toBe("def");

      const clamped = await fetch(url, { headers: { Range: "bytes=10-999" } });
      expect(clamped.status).toBe(206);
      expect(clamped.headers.get("content-range")).toBe("bytes 10-15/16");

      const headRange = await fetch(url, { method: "HEAD", headers: { Range: "bytes=0-1" } });
      expect(headRange.status).toBe(206);
      expect(headRange.headers.get("content-length")).toBe("2");

      for (const bad of ["bytes=99-", "bytes=5-2", "bytes=abc", "bytes=0-1,3-4", "items=0-1"]) {
        const res = await fetch(url, { headers: { Range: bad } });
        expect(res.status, bad).toBe(416);
        expect(res.headers.get("content-range"), bad).toBe("bytes */16");
      }
    } finally {
      server.stop();
    }
  });
});
