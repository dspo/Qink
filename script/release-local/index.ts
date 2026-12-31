// release-local 可执行入口：解析 CLI、调用 publish / verify / serve / keygen，并给出明确
// 错误与非零退出。
import { parseCli, USAGE } from "./cli";
import { generateUpdateSigningKey } from "./keys";
import { publishArtifact } from "./publish";
import { startReleaseServer } from "./serve";
import { verifyFromSource } from "./verify";

async function main(): Promise<number> {
  const parsed = parseCli(process.argv.slice(2));
  if (parsed.kind === "error") {
    process.stderr.write(`release-local: ${parsed.message}\n\n${USAGE}\n`);
    return 2;
  }
  const cfg = parsed.config;
  if (cfg.kind === "help") {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (cfg.kind === "keygen") {
    const result = generateUpdateSigningKey(cfg.outPrefix);
    process.stdout.write(
      `generated update signing key pair\n`
      + `  private: ${result.privateKeyPath} (mode 0600; keep out of git)\n`
      + `  public:  ${result.publicKeyPath}\n`
      + `  build with: STEER_UPDATE_PUBLIC_KEY_B64=${result.publicKeyBase64}\n`,
    );
    return 0;
  }
  if (cfg.kind === "verify") {
    const { manifest, finalUrl, packages } = await verifyFromSource(cfg.source, cfg.publicKeyBase64, {
      platform: cfg.platform ?? undefined,
      arch: cfg.arch ?? undefined,
      expectTag: cfg.expectTag,
    });
    if (cfg.json) {
      process.stdout.write(`${JSON.stringify({ tag: manifest.tag, finalUrl, packages }, null, 2)}\n`);
    } else {
      process.stdout.write(
        `verified ${manifest.tag} (${finalUrl})\n`
        + packages.map((p) => `  ${p.platform}/${p.arch}/${p.kind} ${p.file} size=${p.size} sha256=${p.sha256}`).join("\n")
        + "\n",
      );
    }
    return 0;
  }
  if (cfg.kind === "publish") {
    const result = await publishArtifact({
      artifact: cfg.artifact,
      tag: cfg.tag,
      platform: cfg.platform,
      arch: cfg.arch,
      kind: cfg.packageKind,
      schema: cfg.schema,
      root: cfg.root,
      notes: cfg.notes,
      signingKeyPath: cfg.signingKeyPath,
    });
    process.stdout.write(
      `published ${result.manifest.tag} ${cfg.platform}/${cfg.arch}/${cfg.packageKind} (schema ${result.manifest.schemaVersion})\n`
      + `  asset:    ${result.assetPath}\n`
      + (result.treeAssetPath ? `  tree:     ${result.treeAssetPath}\n` : "")
      + `  manifest: ${result.manifestPath}\n`
      + `  latest:   ${result.latestTag}\n`,
    );
    return 0;
  }
  try {
    const server = startReleaseServer({ root: cfg.root, port: cfg.port });
    process.stdout.write(
      `serving ${cfg.root}\n`
      + `  endpoint: ${server.url}/dspo/Qink\n`
      + `  manifest: ${server.url}/dspo/Qink/releases/latest/download/steer-update.json\n`,
    );
    const stop = () => {
      server.stop();
      process.exit(0);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    await new Promise<void>(() => {});
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`release-local: server failed: ${message}\n`);
    return 1;
  }
}

main().then((code) => {
  process.exit(code);
}).catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`release-local: ${message}\n`);
  process.exit(1);
});
