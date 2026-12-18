// 打包管线共用的更新公钥 guard：正式包必须显式提供非仓库 dev 夹具的 Ed25519
// 公钥（Base64 raw 32-byte），缺失或仍是测试夹具公钥立即失败——绝不把公开在仓库
// 里的测试私钥对应公钥编进任何可分发包。
import { existsSync, readFileSync } from "node:fs";

export function requireUpdatePublicKey(root: string, env: Record<string, string | undefined> = process.env): string {
  const value = env.STEER_UPDATE_PUBLIC_KEY_B64?.trim() ?? "";
  if (!value) {
    throw new Error(
      "STEER_UPDATE_PUBLIC_KEY_B64 is required for packaged builds: generate a release key with "
      + "`script/local-release keygen --out <prefix>` and export its .pub.b64 value before bundling",
    );
  }
  if (!/^[A-Za-z0-9+/]{43}=$/.test(value)) {
    throw new Error("STEER_UPDATE_PUBLIC_KEY_B64 must be a base64-encoded raw 32-byte Ed25519 public key");
  }
  const devPath = `${root}/script/release-local/fixtures/dev-public-key.b64`;
  if (existsSync(devPath) && value === readFileSync(devPath, "utf8").trim()) {
    throw new Error(
      "STEER_UPDATE_PUBLIC_KEY_B64 equals the tracked dev fixture public key; "
      + "packaged builds must not trust the repository test signing key",
    );
  }
  return value;
}
