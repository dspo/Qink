/**
 * `zu models`：协议过滤后的 provider×model 清单 + 凭据徽标。
 *
 * `--agent <a>` 按 AGENT_PROTOCOLS 过滤（provider 留下至少一个模型协议匹配
 * 的，模型按 effectiveApi 过滤）；缺省列全部。`--json` 一行一帧
 * `{type:"model", provider, model, api, badge, …}`；人话行 `provider/model`
 * 后缀徽标符号。凭据解析是本地读（auth.json + models.json 静态 key），
 * 解析失败按未登录呈现（`zu models` 是展示面，不报错打断）。
 */

import { join } from "node:path";
import { resolveProviderCredential } from "./auth";
import { AGENT_PROTOCOLS, type LauncherAgent } from "./inject";
import { AGENT_KEYS, credentialBadge, formatBadge, modelsForAgent, providersForAgent, type CredentialBadge } from "./picker";
import {
  enrichLauncherConfig,
  AUTH_FILE,
  effectiveApi,
  productionCatalog,
  readLauncherConfig,
  type BuiltinCatalog,
  type LauncherConfig,
  type LauncherProvider,
} from "./source";

/** 清单的一行（--json 帧与人话行共用的中间形态）。 */
export interface ModelRow {
  provider: string;
  providerName?: string;
  model: string;
  modelName?: string;
  api?: string;
  badge: CredentialBadge;
}

function isLauncherAgent(value: string): value is LauncherAgent {
  return (AGENT_KEYS as readonly string[]).includes(value);
}

/** 解析 --agent 旗标；非法值报 usage（exit 2）。 */
export function parseModelsArgv(argv: string[]): { agent?: LauncherAgent; json: boolean } | { error: string } {
  let agent: LauncherAgent | undefined;
  let json = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--agent" || arg === "-a") {
      const value = argv[index + 1];
      if (value === undefined || value === "") return { error: "option --agent needs a value" };
      if (!isLauncherAgent(value)) {
        return { error: `未知 agent「${value}」；合法值：${AGENT_KEYS.join(", ")}` };
      }
      agent = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--agent=")) {
      const value = arg.slice("--agent=".length);
      if (!isLauncherAgent(value)) {
        return { error: `未知 agent「${value}」；合法值：${AGENT_KEYS.join(", ")}` };
      }
      agent = value;
      continue;
    }
    return { error: `unknown option: ${arg}` };
  }
  return { agent, json };
}

/**
 * 纯层：config + 每个 provider 的已解析徽标 → 行清单。凭据解析不在这一步
 * 做（测试直接给 fake credentialOf）。
 */
export function buildModelRows(
  config: LauncherConfig,
  credentialOf: (provider: LauncherProvider) => CredentialBadge,
  agent?: LauncherAgent,
): ModelRow[] {
  const providers = agent !== undefined ? providersForAgent(config.providers, agent) : config.providers;
  const rows: ModelRow[] = [];
  for (const provider of providers) {
    const badge = credentialOf(provider);
    const models = agent !== undefined ? modelsForAgent(provider, agent) : provider.models;
    for (const model of models) {
      const api = effectiveApi(provider, model);
      rows.push({
        provider: provider.id,
        ...(provider.name !== undefined ? { providerName: provider.name } : {}),
        model: model.id,
        ...(model.name !== undefined ? { modelName: model.name } : {}),
        ...(api !== undefined ? { api } : {}),
        badge,
      });
    }
  }
  return rows;
}

/** 人话行：`provider/model  (api)  ✓ api-key`。 */
export function formatModelRow(row: ModelRow): string {
  const api = row.api !== undefined ? `  (${row.api})` : "";
  return `${row.provider}/${row.model}${api}  ${formatBadge(row.badge)}`;
}

export interface ModelsDeps {
  agentDir?: string;
  /** 内置目录（空 models 的 provider 由此补全）；缺省生产目录，false 关闭。 */
  catalog?: BuiltinCatalog | false;
  /** 凭据解析的注入点（测试给假状态，免建 auth.json）。 */
  credentialOf?: (provider: LauncherProvider, config: LauncherConfig) => CredentialBadge;
  out?: (line: string) => void;
  err?: (line: string) => void;
}

/** 生产凭据徽标：本地读 auth.json + models.json 静态 key；解析失败按未登录。 */
function defaultCredentialBadge(provider: LauncherProvider, agentDir: string): CredentialBadge {
  const result = resolveProviderCredential(provider, { authPath: join(agentDir, AUTH_FILE) });
  return result.ok ? credentialBadge(result.value) : "not-logged-in";
}

/** 入口：解析 → 读配置 → 清单 → 输出。永远 exit 0（除了用法错误 2）。 */
export async function runModels(argv: string[], deps: ModelsDeps = {}): Promise<number> {
  const out = deps.out ?? ((line: string) => process.stdout.write(`${line}\n`));
  const err = deps.err ?? ((line: string) => process.stderr.write(`${line}\n`));
  const parsed = parseModelsArgv(argv);
  if ("error" in parsed) {
    err(JSON.stringify({ type: "error", code: "usage", message: parsed.error }));
    return 2;
  }
  const baseConfig = readLauncherConfig(deps.agentDir);
  const config = await enrichLauncherConfig(baseConfig, {
    catalog:
      deps.catalog !== undefined
        ? deps.catalog
        : await productionCatalog(baseConfig.agentDir).catch(() => false),
  });
  const credentialOf = (provider: LauncherProvider): CredentialBadge =>
    deps.credentialOf !== undefined
      ? deps.credentialOf(provider, config)
      : defaultCredentialBadge(provider, config.agentDir);
  const rows = buildModelRows(config, credentialOf, parsed.agent);
  if (parsed.json) {
    for (const row of rows) out(JSON.stringify({ type: "model", ...row }));
    return 0;
  }
  if (rows.length === 0) {
    out("没有可注入的 provider×model（检查 models.json 与 --agent 过滤）");
    return 0;
  }
  for (const row of rows) out(formatModelRow(row));
  return 0;
}
