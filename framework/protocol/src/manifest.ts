/**
 * sub-app manifest：TypeBox schema + 校验器 + 聚合工具。
 * 形状逐字按 docs/subapp-framework.md §4.2 与 §10.1。
 *
 * 本子路径只供构建脚本消费（script/gen-app-registry.ts，configure 期）；
 * 根入口保持纯类型纯函数——页面与 sidecar 的运行时包不背 TypeBox（§7.1）。
 * TypeBox 钉 1.3.27，与 pi-harness 对齐（bun isolated 布局同版本单实例；
 * bump 须全工作区同 PR——CM6 同款纪律）。
 *
 * 静态类型经 `export type` 从根入口再导出：类型层单源（schema 即类型），
 * 运行时零依赖（type-only 导出在转译时擦除）。
 */

import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

/** sheet 内容物声明：kind 全局唯一，hosting/restore/termination 是注册元数据 */
export const SurfaceDecl = Type.Object({
  kind: Type.String(), // sheet kind，全局唯一
  hosting: Type.Union([
    // 现状只有三值；wasm 是 kind 不是 hosting
    Type.Literal("qml"),
    Type.Literal("web"),
    Type.Literal("web-app"),
  ]),
  restore: Type.Union([Type.Literal("auto"), Type.Literal("manual"), Type.Literal("never")]),
  termination: Type.Union([Type.Literal("immediate"), Type.Literal("graceful")]),
  graceMs: Type.Integer({ minimum: 0 }),
  title: Type.Optional(Type.String()), // 静态初值源串；缺省走 id 前缀兜底（wasm 现状）
  glyph: Type.Optional(Type.String()), // 缺省 "file"（ShellStore.qml:389/421 兜底语义保持）
  // 不设 singleton 字段：ensureSheet 本就按 id 幂等，固定 id 即单例（二轮复审 P3）
});
export type SurfaceDecl = Static<typeof SurfaceDecl>;

/** 运行时声明：四 archetype，数据面不统一（统一生命周期/注册/指标/设置/能力） */
export const RuntimeDecl = Type.Union([
  Type.Object({
    // sidecar：Bun 单文件子进程
    type: Type.Literal("sidecar"),
    binary: Type.String(), // 产物名 "zu"（d9edcc6 更名后）
    envOverride: Type.String(), // "STEER_PI_HARNESS"
    protocolVersion: Type.Integer(), // hello 期望版本（现 pi = 2）
    controlRoute: Type.Optional(Type.String()), // 应用控制路由，缺省 "/process"
    loginShellEnv: Type.Optional(Type.Boolean()), // 缺省 true
  }),
  Type.Object({
    // 进程内 JS 引擎（thinkingjs / quickjs-ng）
    type: Type.Literal("in-process-engine"),
    engine: Type.String(),
  }),
  Type.Object({ type: Type.Literal("native") }), // C++ 进程内服务
  Type.Object({ type: Type.Literal("webengine") }), // Chromium 宿主设施
]);
export type RuntimeDecl = Static<typeof RuntimeDecl>;

/** 指标声明：Prometheus 形数据模型，无传输层（§9.1） */
export const MetricDecl = Type.Object({
  // Prometheus 形命名：steer_ 前缀 + snake_case + 单位后缀，counter 以 _total 结尾
  name: Type.String(), // 如 "steer_tokens_total"
  kind: Type.Union([Type.Literal("gauge"), Type.Literal("counter")]),
  help: Type.String(), // HELP 文本（OpenMetrics dump 用）
  // 标签维度：键声明；values 声明则值域强制——开放词汇（如工具名含 MCP）由写入方
  // 把名册外值归入声明的 "other" 桶（二轮复审 P2）；禁止 sessionId/路径/URL/标题作标签
  labels: Type.Optional(
    Type.Array(
      Type.Object({
        key: Type.String(), // 如 "role" / "kind" / "tool"
        values: Type.Optional(Type.Array(Type.String())),
      }),
    ),
  ),
});
export type MetricDecl = Static<typeof MetricDecl>;

/** 设置分区 schema：宿主统一渲染五控件，子应用不自画配置页（§10.1） */
export const SettingsSchema = Type.Object({
  sections: Type.Array(
    Type.Object({
      id: Type.String(), // 顶层键（appId）；pi 分区写历史键 disabledExtensions
      title: Type.String(),
      fields: Type.Array(
        Type.Object({
          key: Type.String(),
          // true → 字段提升到 settings.json 根键（历史键原位；读者只认顶层，
          // 错位静默失效——映射必须是显式规则，docs §5.5 / 二轮复审 P1-1）
          topLevel: Type.Optional(Type.Boolean()),
          type: Type.Union([
            Type.Literal("boolean"),
            Type.Literal("enum"),
            Type.Literal("number"),
            Type.Literal("string"),
            Type.Literal("string-set"),
          ]), // 多-select：真实消费方 disabledExtensions
          label: Type.String(),
          description: Type.Optional(Type.String()),
          default: Type.Unknown(),
          enumValues: Type.Optional(
            Type.Array(Type.Object({ value: Type.String(), label: Type.String() })),
          ), // enum / string-set 必填
          min: Type.Optional(Type.Number()),
          max: Type.Optional(Type.Number()),
        }),
      ),
    }),
  ),
});
export type SettingsSchema = Static<typeof SettingsSchema>;

/** 子应用 manifest：编译期注册，configure 期聚合（§4.3） */
export const SubAppManifest = Type.Object({
  schemaVersion: Type.Literal(1),
  id: Type.String(), // "pi" | "codespace" | ...
  version: Type.String(),
  surfaces: Type.Array(SurfaceDecl), // 可为空（mermaid）
  runtime: Type.Optional(RuntimeDecl), // 可缺省（monitor：纯消费方）
  capabilities: Type.Array(Type.String()), // §8 词汇表 + 声明==接线断言
  settings: Type.Optional(SettingsSchema), // §10，sections/fields 自定义形状
  metrics: Type.Optional(Type.Array(MetricDecl)),
});
export type SubAppManifest = Static<typeof SubAppManifest>;

/** 结构化错误：文件 / 字段 / 原因（fail-fast 定位到文件，§4.3） */
export interface ManifestIssue {
  /** 源文件（调用方传入；单对象校验缺省时省略） */
  file?: string;
  /** 出错字段路径（JSON Pointer，如 /surfaces/0/hosting；空串 = 根） */
  field: string;
  /** 人话原因 */
  reason: string;
}

export interface ManifestValidation {
  ok: boolean;
  /** 校验通过的 manifest（ok 时在场） */
  manifest?: SubAppManifest;
  issues: ManifestIssue[];
}

/**
 * 校验单份 manifest：先 TypeBox 形状校验，再语义规则——
 * §10.1 注明 enum/string-set 字段 enumValues 必填、default 须落在声明值域内。
 * 错误定位到字段（JSON Pointer）；file 由调用方传入以便聚合时定位到文件。
 */
export function validateManifest(value: unknown, file?: string): ManifestValidation {
  const located = (field: string, reason: string): ManifestIssue =>
    file === undefined ? { field, reason } : { file, field, reason };

  const errors = Value.Errors(SubAppManifest, value);
  if (errors.length > 0) {
    return {
      ok: false,
      issues: errors.map((error) => {
        // const/enum 错误附上允许值：configure 失败时开发者不必翻 schema 猜词
        const params = error.params as { allowedValue?: unknown; allowedValues?: unknown[] };
        const allowed =
          error.keyword === "const"
            ? params.allowedValue
            : error.keyword === "enum"
              ? params.allowedValues
              : undefined;
        const reason =
          allowed === undefined
            ? error.message
            : `${error.message}（允许值：${JSON.stringify(allowed)}）`;
        return located(error.instancePath, reason);
      }),
    };
  }
  const manifest = value as SubAppManifest;

  const issues: ManifestIssue[] = [];
  for (const [si, section] of (manifest.settings?.sections ?? []).entries()) {
    for (const [fi, field] of section.fields.entries()) {
      const at = `/settings/sections/${si}/fields/${fi}`;
      const enumerable = field.type === "enum" || field.type === "string-set";
      if (enumerable && field.enumValues === undefined) {
        issues.push(located(`${at}/enumValues`, `${field.type} 字段必须声明 enumValues（§10.1）`));
        continue;
      }
      if (enumerable && field.enumValues !== undefined && field.default !== undefined) {
        const domain = new Set(field.enumValues.map((entry) => entry.value));
        const candidates =
          field.type === "string-set" && Array.isArray(field.default)
            ? field.default
            : [field.default];
        for (const candidate of candidates) {
          if (typeof candidate !== "string" || !domain.has(candidate)) {
            issues.push(
              located(`${at}/default`, `默认值 ${JSON.stringify(candidate)} 不在 enumValues 值域内`),
            );
          }
        }
      }
    }
  }
  return issues.length > 0 ? { ok: false, issues } : { ok: true, manifest, issues: [] };
}

/** 聚合输入：一份待校验 manifest 及其源文件 */
export interface ManifestEntry {
  /** 源文件路径（错误定位用） */
  file: string;
  /** 待校验对象（subapps/<id>.ts 的 default 导出） */
  value: unknown;
}

export interface AggregateResult {
  ok: boolean;
  /** 校验通过的 manifest，按输入顺序（失败份不在其中） */
  apps: SubAppManifest[];
  issues: ManifestIssue[];
}

/**
 * 聚合校验：逐份 validateManifest + 全局唯一性检查。
 * - kind 全局唯一（§4.2）：重复 kind 由聚合器拒，定位到后声明者文件；
 * - id 全局唯一：设置分区按 appId 寻址（§10.1），重名即两应用写同一分区。
 */
export function aggregateManifests(entries: readonly ManifestEntry[]): AggregateResult {
  const issues: ManifestIssue[] = [];
  const valid: { file: string; manifest: SubAppManifest }[] = [];
  for (const entry of entries) {
    const result = validateManifest(entry.value, entry.file);
    if (result.ok && result.manifest !== undefined) {
      valid.push({ file: entry.file, manifest: result.manifest });
    } else {
      issues.push(...result.issues);
    }
  }

  const kindOwner = new Map<string, { file: string; appId: string }>();
  const idOwner = new Map<string, string>();
  // topLevel 根键全局唯一（评审 th_YAW8HD）：两应用同名 topLevel 字段会写同一
  // 根键互相覆盖、get 静默读到别家值——configure 期拒，定位到后声明者。
  const topLevelOwner = new Map<string, { file: string; appId: string }>();
  for (const { file, manifest } of valid) {
    const idFile = idOwner.get(manifest.id);
    if (idFile !== undefined) {
      issues.push({
        file,
        field: "/id",
        reason: `应用 id "${manifest.id}" 已由 ${idFile} 声明，设置分区按 appId 寻址不得重名`,
      });
    } else {
      idOwner.set(manifest.id, file);
    }
    for (const [i, surface] of manifest.surfaces.entries()) {
      const owner = kindOwner.get(surface.kind);
      if (owner !== undefined) {
        issues.push({
          file,
          field: `/surfaces/${i}/kind`,
          reason: `kind "${surface.kind}" 已由 ${owner.appId}（${owner.file}）声明，sheet kind 必须全局唯一`,
        });
      } else {
        kindOwner.set(surface.kind, { file, appId: manifest.id });
      }
    }
    for (const [si, section] of (manifest.settings?.sections ?? []).entries()) {
      for (const [fi, field] of section.fields.entries()) {
        if (field.topLevel !== true) continue;
        const owner = topLevelOwner.get(field.key);
        if (owner !== undefined) {
          issues.push({
            file,
            field: `/settings/sections/${si}/fields/${fi}/key`,
            reason: `topLevel 根键 "${field.key}" 已由 ${owner.appId}（${owner.file}）声明，根键全局唯一（撞名静默互相覆盖）`,
          });
        } else {
          topLevelOwner.set(field.key, { file, appId: manifest.id });
        }
      }
    }
  }

  return { ok: issues.length === 0, apps: valid.map((entry) => entry.manifest), issues };
}