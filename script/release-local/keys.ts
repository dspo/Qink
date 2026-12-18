// 本地发布工具链的 Ed25519 密钥生成：私钥只写用户指定前缀 .pem（0600），公钥写
// .pub.b64 供打包时通过 STEER_UPDATE_PUBLIC_KEY_B64 注入应用与 SteerUpdater。
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface UpdateSigningKeyFiles {
  privateKeyPath: string;
  publicKeyPath: string;
  publicKeyBase64: string;
}

export function generateUpdateSigningKey(outPrefix: string): UpdateSigningKeyFiles {
  const privateKeyPath = `${outPrefix}.pem`;
  const publicKeyPath = `${outPrefix}.pub.b64`;
  if (existsSync(privateKeyPath) || existsSync(publicKeyPath)) {
    throw new Error(`refusing to overwrite existing signing key files at ${outPrefix}.{pem,pub.b64}`);
  }
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" }) as { x?: string };
  if (!jwk.x) throw new Error("failed to export Ed25519 public key");
  const raw = Buffer.from(jwk.x, "base64url");
  if (raw.length !== 32) throw new Error("unexpected Ed25519 public key length");
  const publicKeyBase64 = raw.toString("base64");
  mkdirSync(dirname(outPrefix), { recursive: true });
  writeFileSync(privateKeyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  writeFileSync(publicKeyPath, `${publicKeyBase64}\n`);
  return { privateKeyPath, publicKeyPath, publicKeyBase64 };
}
