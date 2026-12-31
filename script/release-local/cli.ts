// release-local 命令行解析与入口：publish 发布安装包、verify 验签清单、serve 启动
// localhost 更新源、keygen 生成本地发布密钥对。纯解析放这里便于单测；实际副作用在
// publish/verify/serve/keys。
import { homedir } from "node:os";
import { resolve } from "node:path";
import { DEFAULT_PORT, RELEASE_BASE_PATH, validateKind, validateTag } from "./protocol";
import type { Arch, PackageKind, Platform } from "./protocol";

export interface PublishCli {
  kind: "publish";
  artifact: string;
  tag: string;
  platform: Platform;
  arch: Arch;
  packageKind: PackageKind;
  schema: 1 | 2;
  root: string;
  notes?: string;
  signingKeyPath: string;
}

export interface ServeCli {
  kind: "serve";
  root: string;
  port: number;
}

export interface KeygenCli {
  kind: "keygen";
  outPrefix: string;
}

export interface VerifyCli {
  kind: "verify";
  /** 本地清单文件路径，或 http(s) URL（GitHub latest/download 重定向亦可）。 */
  source: string;
  /** 清单 tag 必须等于此值（CI 发布后核对 latest 已切到本 tag）；null = 不核对。 */
  expectTag: string | null;
  /** 可信更新公钥（raw 32-byte Ed25519 Base64）；缺省读 STEER_UPDATE_PUBLIC_KEY_B64。 */
  publicKeyBase64: string;
  /** 只验这一条目（null = 验清单内全部条目）。 */
  platform: string | null;
  arch: string | null;
  /** --json：以 JSON 打印 {tag, finalUrl, packages}（CI 用 jq 消费），否则人读文本。 */
  json: boolean;
}

export type CliConfig = PublishCli | ServeCli | KeygenCli | VerifyCli | { kind: "help" };
export type ParseResult = { kind: "error"; message: string } | { kind: "config"; config: CliConfig };

export const DEFAULT_ROOT = `${homedir()}/SteerReleases`;
export const DEFAULT_KEYGEN_PREFIX = `${homedir()}/.steer-update-signing-key`;

export const USAGE = `Usage: script/local-release <publish|verify|serve|keygen> [options]

  verify <steer-update.json | URL> [--expect-tag vX.Y.Z] [--platform P] [--arch A]
               [--public-key B64] [--json]
      Verify the Ed25519 signature of every package entry in a steer-update.json
      (local file or http(s) URL) against the trusted update public key
      (--public-key, else STEER_UPDATE_PUBLIC_KEY_B64). --expect-tag additionally
      asserts manifest.tag (the CI release workflow uses it to confirm the latest
      route has switched to the published tag). Exits non-zero on any mismatch.

  keygen [--out DIR/PREFIX]
      Generate a release Ed25519 key pair (never overwrite existing files):
      <prefix>.pem (private, mode 0600) and <prefix>.pub.b64 (raw public key).
      Default prefix: ~/.steer-update-signing-key. The repo dev fixture key is for
      unit tests only and is rejected by packaged builds.

  publish <artifact> --tag vX.Y.Z --platform macos|linux --arch arm64|x86_64
          --kind dmg|tar-zst|zip --key FILE [--schema 1|2] [--root DIR] [--notes TEXT]
      Copy the built artifact into <root>/releases/<tag>/, compute sha256 and
      Ed25519-sign its canonical metadata, then atomically update the tag
      manifest and <root>/latest. Default root: ~/SteerReleases. Signing key
      also read from STEER_UPDATE_SIGNING_KEY when --key is omitted.
      --schema 1 (default) publishes the legacy protocol (macOS dmg / Linux
      tar-zst). --schema 2 publishes the installed-tree delta protocol (macOS
      zip / Linux multi-frame tar-zst) and requires a <artifact>.tree sidecar
      tree manifest; package and tree metadata are signed separately.

  serve [--root DIR] [--port ${DEFAULT_PORT}]
      Start the read-only localhost release service at http://127.0.0.1:${DEFAULT_PORT}
      (default root: ~/SteerReleases). Mirrors GitHub Releases paths:
        GET ${RELEASE_BASE_PATH}/releases/latest/download/steer-update.json
        GET ${RELEASE_BASE_PATH}/releases/download/<tag>/<asset>

Environment:
  STEER_UPDATE_SIGNING_KEY   default private key path for publish (PEM PKCS8 Ed25519)
  STEER_RELEASE_ROOT         default root for publish/serve (or ~/SteerReleases)
  NO_COLOR                   accepted for parity with bundle scripts`;

function takeValue(argv: string[], i: number, flag: string): { value?: string; next: number; error?: string } {
  const value = argv[i + 1];
  if (value === undefined || value.startsWith("-")) return { next: i, error: `${flag} requires a value` };
  return { value, next: i + 1 };
}

export function parseCli(argv: string[], env: NodeJS.ProcessEnv = process.env): ParseResult {
  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help") {
    return { kind: "config", config: { kind: "help" } };
  }
  const command = argv[0];
  if (command === "keygen") {
    let outPrefix = env.STEER_UPDATE_KEY_PREFIX || DEFAULT_KEYGEN_PREFIX;
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i]!;
      if (arg === "-h" || arg === "--help") return { kind: "config", config: { kind: "help" } };
      if (arg === "--out") {
        const r = takeValue(argv, i, arg);
        if (r.error) return { kind: "error", message: r.error };
        outPrefix = resolve(r.value!);
        i = r.next;
      } else {
        return { kind: "error", message: `unknown option '${arg}'` };
      }
    }
    return { kind: "config", config: { kind: "keygen", outPrefix: resolve(outPrefix) } };
  }
  if (command === "serve") {
    let root = env.STEER_RELEASE_ROOT || DEFAULT_ROOT;
    let port = DEFAULT_PORT;
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i]!;
      if (arg === "-h" || arg === "--help") return { kind: "config", config: { kind: "help" } };
      if (arg === "--root") {
        const r = takeValue(argv, i, arg);
        if (r.error) return { kind: "error", message: r.error };
        root = resolve(r.value!);
        i = r.next;
      } else if (arg === "--port") {
        const r = takeValue(argv, i, arg);
        if (r.error) return { kind: "error", message: r.error };
        const parsed = Number(r.value);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
          return { kind: "error", message: "--port must be an integer between 0 and 65535" };
        }
        port = parsed;
        i = r.next;
      } else {
        return { kind: "error", message: `unknown option '${arg}'` };
      }
    }
    return { kind: "config", config: { kind: "serve", root, port } };
  }
  if (command === "publish") {
    const config: Partial<PublishCli> = {
      kind: "publish",
      schema: 1,
      root: env.STEER_RELEASE_ROOT || DEFAULT_ROOT,
      signingKeyPath: env.STEER_UPDATE_SIGNING_KEY ? resolve(env.STEER_UPDATE_SIGNING_KEY) : "",
    };
    let positional = "";
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i]!;
      if (arg === "-h" || arg === "--help") return { kind: "config", config: { kind: "help" } };
      if (arg === "--tag" || arg === "--platform" || arg === "--arch" || arg === "--kind"
        || arg === "--schema" || arg === "--root" || arg === "--notes" || arg === "--key") {
        const r = takeValue(argv, i, arg);
        if (r.error) return { kind: "error", message: r.error };
        const value = r.value!;
        if (arg === "--tag") config.tag = value;
        else if (arg === "--platform") config.platform = value as Platform;
        else if (arg === "--arch") config.arch = value as Arch;
        else if (arg === "--kind") config.packageKind = value as PackageKind;
        else if (arg === "--schema") {
          if (value !== "1" && value !== "2") return { kind: "error", message: "--schema must be 1 or 2" };
          config.schema = value === "2" ? 2 : 1;
        } else if (arg === "--root") config.root = resolve(value);
        else if (arg === "--notes") config.notes = value;
        else if (arg === "--key") config.signingKeyPath = resolve(value);
        i = r.next;
      } else if (arg.startsWith("-")) {
        return { kind: "error", message: `unknown option '${arg}'` };
      } else if (positional === "") {
        positional = resolve(arg);
      } else {
        return { kind: "error", message: `unexpected positional argument '${arg}'` };
      }
    }
    if (!positional) return { kind: "error", message: "publish requires an artifact path" };
    if (!config.tag) return { kind: "error", message: "publish requires --tag" };
    const tagError = validateTag(config.tag);
    if (tagError) return { kind: "error", message: tagError };
    if (config.platform !== "macos" && config.platform !== "linux") {
      return { kind: "error", message: "--platform must be macos or linux" };
    }
    if (config.arch !== "arm64" && config.arch !== "x86_64") {
      return { kind: "error", message: "--arch must be arm64 or x86_64" };
    }
    if (config.packageKind !== "dmg" && config.packageKind !== "tar-zst" && config.packageKind !== "zip") {
      return { kind: "error", message: "--kind must be dmg, tar-zst or zip" };
    }
    const kindError = validateKind(config.platform, config.packageKind, config.schema ?? 1);
    if (kindError) return { kind: "error", message: kindError };
    if (!config.signingKeyPath) {
      return {
        kind: "error",
        message: "publish requires --key FILE or STEER_UPDATE_SIGNING_KEY; "
          + "run `script/local-release keygen --out <prefix>` to create a release key pair",
      };
    }
    config.artifact = positional;
    return { kind: "config", config: config as PublishCli };
  }
  if (command === "verify") {
    const config: VerifyCli = {
      kind: "verify",
      source: "",
      expectTag: null,
      publicKeyBase64: env.STEER_UPDATE_PUBLIC_KEY_B64?.trim() ?? "",
      platform: null,
      arch: null,
      json: false,
    };
    let positional = "";
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i]!;
      if (arg === "-h" || arg === "--help") return { kind: "config", config: { kind: "help" } };
      if (arg === "--json") { config.json = true; continue; }
      const isFlag = arg === "--expect-tag" || arg === "--public-key" || arg === "--platform" || arg === "--arch";
      if (isFlag) {
        const r = takeValue(argv, i, arg);
        if (r.error) return { kind: "error", message: r.error };
        const value = r.value!;
        if (arg === "--expect-tag") {
          const tagError = validateTag(value);
          if (tagError) return { kind: "error", message: tagError };
          config.expectTag = value;
        } else if (arg === "--public-key") {
          config.publicKeyBase64 = value.trim();
        } else if (arg === "--platform") {
          config.platform = value;
        } else {
          config.arch = value;
        }
        i = r.next;
      } else if (arg.startsWith("-")) {
        return { kind: "error", message: `unknown option '${arg}'` };
      } else if (positional === "") {
        positional = arg;
      } else {
        return { kind: "error", message: `unexpected positional argument '${arg}'` };
      }
    }
    if (!positional) return { kind: "error", message: "verify requires a manifest path or URL" };
    // 文件路径锚定 cwd（与 publish 的 artifact 同契约）；URL 原样
    config.source = /^[a-z][a-z0-9+.-]*:\/\//i.test(positional) ? positional : resolve(positional);
    if (!config.publicKeyBase64) {
      return {
        kind: "error",
        message: "verify requires --public-key B64 or STEER_UPDATE_PUBLIC_KEY_B64",
      };
    }
    return { kind: "config", config };
  }
  return { kind: "error", message: `unknown command '${command}'` };
}
