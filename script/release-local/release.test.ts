import { createPrivateKey, createPublicKey, verify } from "node:crypto";
import {
  existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "bun:test";
import { parseCli, DEFAULT_ROOT } from "./cli";
import { generateUpdateSigningKey } from "./keys";
import { publishArtifact } from "./publish";
import { verifyManifest, verifyFromSource, ed25519PublicKeyFromBase64 } from "./verify";
import type { UpdateManifest, UpdatePackage } from "./protocol";
import {
  MANIFEST_ASSET, assetFileName, compareTags, manifestPath, signingPayload, validateAssetName, validateTag,
} from "./protocol";
import { startReleaseServer } from "./serve";

const ROOT = resolve(import.meta.dir, "..", "..");
const FIXTURE_KEY = resolve(import.meta.dir, "fixtures", "dev-signing-key.pem");
const FIXTURE_PUBLIC = resolve(import.meta.dir, "fixtures", "dev-public-key.b64");

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), "steer-release-local-"));
}

function seedArtifact(dir: string, name: string, content: string): string {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}

describe("release protocol", () => {
  test("strict tags and version ordering", () => {
    expect(validateTag("v0.1.9")).toBeNull();
    expect(validateTag("v0.1.9-dirty")).not.toBeNull();
    expect(validateTag("0.1.9")).not.toBeNull();
    expect(validateTag("v0.1.x")).not.toBeNull();
    expect(compareTags("v0.1.10", "v0.1.9")).toBeGreaterThan(0);
    expect(compareTags("v0.1.9", "v0.1.9")).toBe(0);
    expect(compareTags("v0.2.0", "v0.1.10")).toBeGreaterThan(0);
  });

  test("asset names are platform versioned and reject traversal", () => {
    expect(assetFileName("v0.1.9", "macos", "arm64", "dmg")).toBe("Steer-v0.1.9-macos-arm64.dmg");
    expect(assetFileName("v0.1.9", "linux", "x86_64", "tar-zst")).toBe("Steer-v0.1.9-linux-x86_64.tar.zst");
    expect(validateAssetName("../evil.dmg")).not.toBeNull();
    expect(validateAssetName(MANIFEST_ASSET)).not.toBeNull();
    expect(validateAssetName("Steer-v0.1.9-macos-arm64.dmg")).toBeNull();
  });
});

describe("publish", () => {
  test("publishes, signs, merges platforms and updates latest", async () => {
    const root = tempRoot();
    const input = tempRoot();
    try {
      const mac = seedArtifact(input, "mac.dmg", "mac-bytes-v0.1.9");
      const linux = seedArtifact(input, "linux.tar.zst", "linux-bytes-v0.1.9");
      const first = await publishArtifact({
        artifact: mac,
        tag: "v0.1.9",
        platform: "macos",
        arch: "arm64",
        kind: "dmg",
        root,
        notes: "release notes",
        signingKeyPath: FIXTURE_KEY,
      });
      expect(first.latestTag).toBe("v0.1.9");
      expect(readFileSync(join(root, "latest"), "utf8").trim()).toBe("v0.1.9");
      const manifestText = readFileSync(first.manifestPath, "utf8");
      expect(JSON.parse(manifestText).tag).toBe("v0.1.9");
      expect(JSON.parse(manifestText).notes).toBe("release notes");

      const second = await publishArtifact({
        artifact: linux,
        tag: "v0.1.9",
        platform: "linux",
        arch: "x86_64",
        kind: "tar-zst",
        root,
        signingKeyPath: FIXTURE_KEY,
      });
      expect(second.manifest.packages.map((p) => p.platform).sort()).toEqual(["linux", "macos"]);
      expect(second.manifest.notes).toBe("release notes");

      // 命令行默认 notes 为空串时不得覆盖已有 release notes。
      const reissued = await publishArtifact({
        artifact: linux,
        tag: "v0.1.9",
        platform: "linux",
        arch: "x86_64",
        kind: "tar-zst",
        root,
        notes: "",
        signingKeyPath: FIXTURE_KEY,
      });
      expect(reissued.manifest.notes).toBe("release notes");

      const signed = second.manifest.packages[0]!;
      const verified = verify(
        null,
        Buffer.from(signingPayload(second.manifest.tag, signed), "utf8"),
        createPublicKey(createPrivateKey(readFileSync(FIXTURE_KEY, "utf8"))),
        Buffer.from(signed.signature, "base64"),
      );
      expect(verified).toBe(true);
      expect(readFileSync(FIXTURE_PUBLIC, "utf8").trim()).toMatch(/^[A-Za-z0-9+/]+=*$/);

      // 更高版本推进 latest。
      const newer = seedArtifact(input, "mac2.dmg", "mac-bytes-v0.2.0");
      const third = await publishArtifact({
        artifact: newer,
        tag: "v0.2.0",
        platform: "macos",
        arch: "arm64",
        kind: "dmg",
        root,
        signingKeyPath: FIXTURE_KEY,
      });
      expect(third.latestTag).toBe("v0.2.0");
      expect(readFileSync(join(root, "latest"), "utf8").trim()).toBe("v0.2.0");

      // 旧版本不倒退 latest。
      const older = seedArtifact(input, "mac-old.dmg", "mac-bytes-v0.1.8");
      const fourth = await publishArtifact({
        artifact: older,
        tag: "v0.1.8",
        platform: "macos",
        arch: "arm64",
        kind: "dmg",
        root,
        signingKeyPath: FIXTURE_KEY,
      });
      expect(fourth.latestTag).toBe("v0.2.0");
      expect(readFileSync(join(root, "latest"), "utf8").trim()).toBe("v0.2.0");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(input, { recursive: true, force: true });
    }
  });

  test("rejects dirty tags, kind mismatches and conflicting overwrite", async () => {
    const root = tempRoot();
    const input = tempRoot();
    try {
      const dmg = seedArtifact(input, "mac.dmg", "first");
      await expect(publishArtifact({
        artifact: dmg, tag: "v0.1.9-dirty", platform: "macos", arch: "arm64", kind: "dmg",
        root, signingKeyPath: FIXTURE_KEY,
      })).rejects.toThrow(/strict release tag/);
      await expect(publishArtifact({
        artifact: dmg, tag: "v0.1.9", platform: "linux", arch: "x86_64", kind: "dmg",
        root, signingKeyPath: FIXTURE_KEY,
      })).rejects.toThrow(/linux package kind/);
      await publishArtifact({
        artifact: dmg, tag: "v0.1.9", platform: "macos", arch: "arm64", kind: "dmg",
        root, signingKeyPath: FIXTURE_KEY,
      });
      const changed = seedArtifact(input, "mac-changed.dmg", "different bytes");
      await expect(publishArtifact({
        artifact: changed, tag: "v0.1.9", platform: "macos", arch: "arm64", kind: "dmg",
        root, signingKeyPath: FIXTURE_KEY,
      })).rejects.toThrow(/refusing to overwrite/);
      expect(existsSync(join(root, "releases", "v0.1.9", "steer-update.json"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(input, { recursive: true, force: true });
    }
  });
});

describe("serve", () => {
  test("redirects latest, serves versioned asset, supports HEAD and rejects bad requests", async () => {
    const root = tempRoot();
    const input = tempRoot();
    const server = startReleaseServer({ root, port: 0 });
    try {
      const empty = await fetch(`${server.url}/dspo/Qink/releases/latest/download/${MANIFEST_ASSET}`, { redirect: "manual" });
      expect(empty.status).toBe(404);

      const artifact = seedArtifact(input, "mac.dmg", "dmg-content");
      await publishArtifact({
        artifact, tag: "v0.1.9", platform: "macos", arch: "arm64", kind: "dmg",
        root, signingKeyPath: FIXTURE_KEY,
      });

      const latest = await fetch(`${server.url}/dspo/Qink/releases/latest/download/${MANIFEST_ASSET}`, { redirect: "manual" });
      expect(latest.status).toBe(302);
      expect(latest.headers.get("location")).toBe("/dspo/Qink/releases/download/v0.1.9/steer-update.json");
      const manifest = await (await fetch(`${server.url}/dspo/Qink/releases/latest/download/${MANIFEST_ASSET}`)).text();
      expect(JSON.parse(manifest).packages[0].file).toBe("Steer-v0.1.9-macos-arm64.dmg");

      const assetUrl = `${server.url}/dspo/Qink/releases/download/v0.1.9/Steer-v0.1.9-macos-arm64.dmg`;
      const head = await fetch(assetUrl, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-length")).toBe(String("dmg-content".length));
      const body = await (await fetch(assetUrl)).text();
      expect(body).toBe("dmg-content");

      expect((await fetch(assetUrl, { method: "POST" })).status).toBe(405);
      expect((await fetch(`${server.url}/dspo/Qink/releases/download/v9.9.9/nope`)).status).toBe(404);
      expect((await fetch(`${server.url}/dspo/Qink/releases/download/v0.1.9/..%2Flatest`)).status).toBe(404);
      expect((await fetch(`${server.url}/other/releases/latest/download/${MANIFEST_ASSET}`)).status).toBe(404);
    } finally {
      server.stop();
      rmSync(root, { recursive: true, force: true });
      rmSync(input, { recursive: true, force: true });
    }
  });
});

describe("keys", () => {
  test("keygen writes a fresh Ed25519 key pair and refuses overwrite", () => {
    const dir = tempRoot();
    try {
      const prefix = join(dir, "release-key");
      const result = generateUpdateSigningKey(prefix);
      expect(readFileSync(result.privateKeyPath, "utf8")).toContain("PRIVATE KEY");
      expect(readFileSync(result.publicKeyPath, "utf8").trim()).toBe(result.publicKeyBase64);
      expect(result.publicKeyBase64).toMatch(/^[A-Za-z0-9+/]{43}=$/);
      expect(statSync(result.privateKeyPath).mode & 0o077).toBe(0);
      expect(() => generateUpdateSigningKey(prefix)).toThrow(/refusing to overwrite/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cli", () => {
  test("parses publish and serve with defaults", () => {
    const p = parseCli([
      "publish", "/tmp/Steer.dmg", "--tag", "v0.1.9", "--platform", "macos",
      "--arch", "arm64", "--kind", "dmg", "--key", "/tmp/release.pem",
    ]);
    expect(p.kind).toBe("config");
    if (p.kind === "config" && p.config.kind === "publish") {
      expect(p.config.root).toBe(DEFAULT_ROOT);
      expect(p.config.artifact).toBe("/tmp/Steer.dmg");
      expect(p.config.packageKind).toBe("dmg");
      expect(p.config.notes).toBeUndefined();
      expect(p.config.signingKeyPath).toBe("/tmp/release.pem");
    }
    const noKey = parseCli([
      "publish", "/tmp/Steer.dmg", "--tag", "v0.1.9", "--platform", "macos",
      "--arch", "arm64", "--kind", "dmg",
    ], {});
    expect(noKey.kind).toBe("error");
    const s = parseCli(["serve"]);
    expect(s.kind).toBe("config");
    if (s.kind === "config" && s.config.kind === "serve") {
      expect(s.config.port).toBe(3314);
      expect(s.config.root).toBe(DEFAULT_ROOT);
    }
    const k = parseCli(["keygen", "--out", "/tmp/release-key"]);
    expect(k.kind).toBe("config");
    if (k.kind === "config" && k.config.kind === "keygen") {
      expect(k.config.outPrefix).toBe("/tmp/release-key");
    }
    expect(parseCli(["publish", "/tmp/a.dmg", "--tag", "bad", "--key", "/tmp/k"]).kind).toBe("error");
    expect(parseCli(["serve", "--port", "70000"]).kind).toBe("error");
    expect(parseCli(["serve", "--root"]).kind).toBe("error");
    expect(typeof ROOT).toBe("string");
  });
});

describe("verify", () => {
  const PUBLIC = readFileSync(FIXTURE_PUBLIC, "utf8").trim();

  async function signedManifest(): Promise<{ manifest: UpdateManifest; root: string; input: string }> {
    const root = tempRoot();
    const input = tempRoot();
    const dmg = seedArtifact(input, "mac.dmg", "mac-bytes-v0.1.9");
    const { manifest } = await publishArtifact({
      artifact: dmg, tag: "v0.1.9", platform: "macos", arch: "arm64", kind: "dmg",
      root, signingKeyPath: FIXTURE_KEY,
    });
    return { manifest, root, input };
  }

  test("raw base64 public key verifies a publish-signed manifest", async () => {
    const { manifest, root, input } = await signedManifest();
    try {
      const pkgs = verifyManifest(manifest, PUBLIC);
      expect(pkgs).toHaveLength(1);
      expect(pkgs[0]!.file).toBe("Steer-v0.1.9-macos-arm64.dmg");
      // 过滤谓词命中空集要报错，而不是静默通过
      expect(() => verifyManifest(manifest, PUBLIC, { platform: "linux" })).toThrow(/no package/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(input, { recursive: true, force: true });
    }
  });

  test("tampered size / sha256 / signature / wrong key are rejected", async () => {
    const { manifest, root, input } = await signedManifest();
    try {
      const base = manifest.packages[0]!;
      const patched = (patch: Partial<UpdatePackage>): UpdateManifest => ({
        ...manifest, packages: [{ ...base, ...patch }],
      });
      expect(() => verifyManifest(patched({ size: base.size + 1 }), PUBLIC)).toThrow(/signature verification failed/);
      expect(() => verifyManifest(patched({ sha256: "0".repeat(64) }), PUBLIC)).toThrow(/signature verification failed/);
      expect(() => verifyManifest(patched({ signature: Buffer.alloc(64).toString("base64") }), PUBLIC)).toThrow(/signature verification failed/);
      // 另一把公钥（与 publish 的私钥不配对）
      const other = generateUpdateSigningKey(join(input, "other"));
      expect(() => verifyManifest(manifest, other.publicKeyBase64)).toThrow(/signature verification failed/);
      // 非 32 字节公钥直接拒绝
      expect(() => ed25519PublicKeyFromBase64(Buffer.from("short").toString("base64"))).toThrow(/32-byte/);
      // 非严格 tag 的清单拒绝
      expect(() => verifyManifest({ ...manifest, tag: "v0.1.9-rc1" }, PUBLIC)).toThrow(/strict release tag/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(input, { recursive: true, force: true });
    }
  });

  test("verifyFromSource reads a file and enforces --expect-tag", async () => {
    const { manifest, root, input } = await signedManifest();
    try {
      const path = manifestPath(root, "v0.1.9");
      const ok = await verifyFromSource(path, PUBLIC, { expectTag: "v0.1.9" });
      expect(ok.packages).toHaveLength(1);
      await expect(verifyFromSource(path, PUBLIC, { expectTag: "v0.2.0" })).rejects.toThrow(/does not match expected/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(input, { recursive: true, force: true });
    }
  });
});
