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
 *
 * 严格化（评审 th_062BNQ）：所有 Type.Object 关 additionalProperties——可选键
 * 拼错（topLeve/tite）在 configure 期即拒，不静默进 manifests.json；default 按
 * type 交叉校验（与 SettingsStore::validFieldValue 同一套规则：类型 + 值域 +
 * min/max），enumValues.value 单字段内唯一、min <= max。
 */

import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

/** 关 additionalProperties 的选项：拼错键在 configure 期报出来（评审 th_062BNQ） */
const STRICT = { additionalProperties: false } as const;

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
  // 只读查看器类 surface（如子代理镜像页）：不计 unread、终止时不问用户直接
  // needsTime、页面从自己的后端读 readOnly——三条都由这一个旗标派生，sheet 侧
  // 不认具体 kind。缺省 false（可交互的会话面）
  readOnly: Type.Optional(Type.Boolean()),
  // 不设 singleton 字段：ensureSheet 本就按 id 幂等，固定 id 即单例（二轮复审 P3）
}, STRICT);
export type SurfaceDecl = Static<typeof SurfaceDecl>;

/**
 * sidecar 随包旁件声明：相对 distDir 的路径，打包脚本按声明拷贝（script/bundle/macho.ts
 * placeSidecar）。声明而非脚本写死，是为了「新增 sidecar = 加一份 manifest」——
 * 打包脚本对 pi-harness 零特判（qink-plugin-shell 简报 §5）。
 */
export const SidecarBundleDecl = Type.Object({
  // 元素非空：空串路径对两层校验都没有意义（打包按它拼路径，只会拼出目录本身）
  files: Type.Optional(Type.Array(Type.String({ minLength: 1 }))), // 单文件旁件，如 photon_rs_bg.wasm
  dirs: Type.Optional(Type.Array(Type.String({ minLength: 1 }))), // 整目录旁件（ditto），如随包技能目录 skills
}, STRICT);

/** 运行时声明：四 archetype，数据面不统一（统一生命周期/注册/指标/设置/能力） */
export const RuntimeDecl = Type.Union([
  Type.Object({
    // sidecar：Bun 单文件子进程
    type: Type.Literal("sidecar"),
    // 四个路径/键名字段非空：configure 期与运行时 fail-safe（AppRegistry / 插件声明
    // 解析按非空判）口径一致——空串过了 configure 却在运行时让整个应用消失
    binary: Type.String({ minLength: 1 }), // 产物名 "zu"（d9edcc6 更名后）
    // 开发树产物目录（相对仓库根）：宿主开发态按 STEER_SOURCE_DIR 拼路径、打包脚本按
    // 声明取件——同一字段喂两处，不再各自写死 pi-harness/dist
    distDir: Type.String({ minLength: 1 }),
    envOverride: Type.String({ minLength: 1 }), // "STEER_PI_HARNESS"
    protocolVersion: Type.Integer(), // hello 期望版本（现 pi = 3：频道化，见 frame.ts PROTOCOL_VERSION）
    controlRoute: Type.Optional(Type.String({ minLength: 1 })), // 应用控制路由，缺省 "/process"
    loginShellEnv: Type.Optional(Type.Boolean()), // 缺省 true
    // 句柄生命周期（qink-plugin-shell 简报 §0）：true = 单实例，宿主监管一个进程服务
    // 多个会话/频道（Pi 是这种）；false = 多实例，前端每次 spawn 一个。必填——两种
    // 模型的所有权与退出语义截然不同，没有安全的缺省
    singleton: Type.Boolean(),
    // 分帧方式由 sidecar 声明（线协议不绑定序列化，简报 §2）：缺省按换行；
    // length-prefix = 4 字节大端长度 + 帧体。握手帧也按此分帧
    framing: Type.Optional(Type.Union([Type.Literal("newline"), Type.Literal("length-prefix")])),
    // 仅开发态：打包脚本跳过拷贝与预检（演示 sidecar 复用宿主插件接口但不随包）
    devOnly: Type.Optional(Type.Boolean()), // 缺省 false
    bundle: Type.Optional(SidecarBundleDecl),
  }, STRICT),
  Type.Object({
    // 进程内 JS 引擎（thinkingjs / quickjs-ng）
    type: Type.Literal("in-process-engine"),
    engine: Type.String(),
  }, STRICT),
  Type.Object({ type: Type.Literal("native") }, STRICT), // C++ 进程内服务
  Type.Object({ type: Type.Literal("webengine") }, STRICT), // Chromium 宿主设施
]);
export type RuntimeDecl = Static<typeof RuntimeDecl>;
export type SidecarBundleDecl = Static<typeof SidecarBundleDecl>;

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
      }, STRICT),
    ),
  ),
}, STRICT);
export type MetricDecl = Static<typeof MetricDecl>;

/** 设置分区 schema：宿主统一渲染五控件，子应用不自画配置页（§10.1） */
export const SettingsSchema = Type.Object({
  sections: Type.Array(
    Type.Object({
      // 分区展示分组标识，写者不读：SettingsStore 按 parseManifests 注入的 appId
      // 寻址（<appId>.<key>），SettingsWindow 只读 appId/title/fields——id 不参与
      // 寻址，可不同于 appId（一应用多分区展示分组时各有其名）。评审 th_A7JFKW：
      // 旧注释「顶层键（appId）」与实现不符，澄清为展示语义，不强约束 id==appId
      //（强约束会禁掉一应用多分区，而寻址契约本就是 appId 基）。
      id: Type.String(),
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
            Type.Array(Type.Object({ value: Type.String(), label: Type.String() }, STRICT)),
          ), // enum / string-set 必填
          min: Type.Optional(Type.Number()),
          max: Type.Optional(Type.Number()),
        }, STRICT),
      ),
    }, STRICT),
  ),
}, STRICT);
export type SettingsSchema = Static<typeof SettingsSchema>;

/** web app 入口声明：hosting "web-app" 的 sheet 共用通用 WebAppSheet，差异全在 manifest */
export const WebAppDecl = Type.Object({
  // 入口 URL（如 qrc:///steer/pi-app/index.html）。不带 hash 路由——页面从频道的
  // address 知道自己是谁（桥才是地址）；非空：空串没有可加载的页面
  entry: Type.String({ minLength: 1 }),
}, STRICT);
export type WebAppDecl = Static<typeof WebAppDecl>;

/** 子应用 manifest：编译期注册，configure 期聚合（§4.3） */
export const SubAppManifest = Type.Object({
  schemaVersion: Type.Literal(1),
  id: Type.String(), // "pi" | "codespace" | ...
  version: Type.String(),
  surfaces: Type.Array(SurfaceDecl), // 可为空（mermaid）
  runtime: Type.Optional(RuntimeDecl), // 可缺省（monitor：纯消费方）
  // hosting "web-app" 的 surface 由它给入口 URL；没有 web-app surface 的应用不声明
  webApp: Type.Optional(WebAppDecl),
  capabilities: Type.Array(Type.String()), // §8 词汇表 + 声明==接线断言
  settings: Type.Optional(SettingsSchema), // §10，sections/fields 自定义形状
  metrics: Type.Optional(Type.Array(MetricDecl)),
}, STRICT);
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

/** 指标名命名约定（§9.1）：steer_ 前缀 + snake_case（小写字母数字下划线，无首尾/连续下划线） */
const METRIC_NAME_PATTERN = /^steer_[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
/** 高基数标签键禁区（§9.1 基数纪律）：归一化后含这些词根即拒（sessionId/路径/URL/标题及其变体） */
const FORBIDDEN_LABEL_KEY_PARTS = ["sessionid", "path", "url", "uri", "title"] as const;

/**
 * 校验单份 manifest：先 TypeBox 形状校验（含 additionalProperties 严格化），再语义规则——
 * §10.1 enum/string-set 字段 enumValues 必填、default 须落在声明值域内；
 * default 按 type 交叉校验（与 SettingsStore::validFieldValue 同规则，评审 th_062BNQ）；
 * enumValues.value 单字段内唯一、min <= max；指标命名/标签基数纪律（§9.1，评审 th_A7JFKW）；
 * hosting "web-app" 的 surface 须声明 webApp.entry（通用 WebAppSheet 的入口）。
 * 错误定位到字段（JSON Pointer）；file 由调用方传入以便聚合时定位到文件。
 */
export function validateManifest(value: unknown, file?: string): ManifestValidation {
  const located = (field: string, reason: string): ManifestIssue =>
    file === undefined ? { field, reason } : { file, field, reason };

  const errors = Value.Errors(SubAppManifest, value);
  if (errors.length > 0) {
    const issues: ManifestIssue[] = [];
    for (const error of errors) {
      // additionalProperties:false 会伴随一条 propertyNames 的 "schema is false"
      // 布尔错误（指向拼错键本身），与 additionalProperties 错误重复——抑制噪声，
      // 只留命名了未声明键的那条（定位到对象路径）。
      if (error.keyword === "boolean" && error.message === "schema is false") {
        continue;
      }
      // const/enum 错误附上允许值：configure 失败时开发者不必翻 schema 猜词
      const params = error.params as {
        allowedValue?: unknown;
        allowedValues?: unknown[];
        additionalProperties?: string[];
      };
      let reason: string;
      if (error.keyword === "additionalProperties") {
        reason = `对象含未声明的键 ${JSON.stringify(params.additionalProperties ?? [])}（可选键拼错会静默失效，严格化拒）`;
      } else if (error.keyword === "const") {
        reason = `${error.message}（允许值：${JSON.stringify(params.allowedValue)}）`;
      } else if (error.keyword === "enum") {
        reason = `${error.message}（允许值：${JSON.stringify(params.allowedValues)}）`;
      } else {
        reason = error.message;
      }
      issues.push(located(error.instancePath, reason));
    }
    return { ok: false, issues };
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
      // enumValues.value 单字段内唯一（重复会让 ComboBox valueRole 歧义，评审 th_062BNQ）
      if (field.enumValues !== undefined) {
        const seen = new Set<string>();
        for (const [vi, entry] of field.enumValues.entries()) {
          if (seen.has(entry.value)) {
            issues.push(
              located(`${at}/enumValues/${vi}/value`, `enumValues 值 "${entry.value}" 重复（valueRole 歧义）`),
            );
          } else {
            seen.add(entry.value);
          }
        }
      }
      // min <= max（越界声明拒，评审 th_062BNQ）
      if (field.min !== undefined && field.max !== undefined && field.min > field.max) {
        issues.push(located(`${at}/min`, `min ${field.min} 大于 max ${field.max}（值域声明非法）`));
      }
      // default 按 type 交叉校验（与 SettingsStore::validFieldValue 同一套规则）
      const def = field.default;
      if (def === undefined) {
        continue; // 无默认值可校（Unknown 允许 undefined；真实 manifest 均声明具体默认）
      }
      if (field.type === "boolean") {
        if (typeof def !== "boolean") {
          issues.push(located(`${at}/default`, `boolean 字段默认值须为布尔，得到 ${JSON.stringify(def)}`));
        }
      } else if (field.type === "string") {
        if (typeof def !== "string") {
          issues.push(located(`${at}/default`, `string 字段默认值须为字符串，得到 ${JSON.stringify(def)}`));
        }
      } else if (field.type === "number") {
        if (typeof def !== "number" || !Number.isFinite(def)) {
          issues.push(located(`${at}/default`, `number 字段默认值须为有限数值，得到 ${JSON.stringify(def)}`));
        } else {
          if (field.min !== undefined && def < field.min) {
            issues.push(located(`${at}/default`, `number 默认值 ${def} 越界（min ${field.min}）`));
          }
          if (field.max !== undefined && def > field.max) {
            issues.push(located(`${at}/default`, `number 默认值 ${def} 越界（max ${field.max}）`));
          }
        }
      } else if (enumerable && field.enumValues !== undefined) {
        const domain = new Set(field.enumValues.map((entry) => entry.value));
        if (field.type === "string-set") {
          if (!Array.isArray(def)) {
            issues.push(
              located(`${at}/default`, `string-set 字段默认值须为数组，得到 ${JSON.stringify(def)}`),
            );
          } else {
            for (const candidate of def) {
              if (typeof candidate !== "string" || !domain.has(candidate)) {
                issues.push(
                  located(`${at}/default`, `默认值元素 ${JSON.stringify(candidate)} 不在 enumValues 值域内`),
                );
              }
            }
          }
        } else if (typeof def !== "string" || !domain.has(def)) {
          // enum
          issues.push(located(`${at}/default`, `默认值 ${JSON.stringify(def)} 不在 enumValues 值域内`));
        }
      }
    }
  }

  // hosting "web-app" 的 surface 必须有入口：通用 WebAppSheet 按 webApp.entry 取
  // url，缺了就是一张空白页——configure 期拒，不让它进 manifests.json
  for (const [si, surface] of manifest.surfaces.entries()) {
    if (surface.hosting === "web-app" && manifest.webApp?.entry === undefined) {
      issues.push(
        located(`/surfaces/${si}/hosting`, `hosting "web-app" 的 surface 须声明 webApp.entry（通用 WebAppSheet 的入口）`),
      );
    }
  }

  // 指标命名约定 + 标签基数纪律（§9.1，评审 th_A7JFKW）：schema 是这些规则唯一执行点
  for (const [mi, metric] of (manifest.metrics ?? []).entries()) {
    const at = `/metrics/${mi}`;
    if (!METRIC_NAME_PATTERN.test(metric.name)) {
      issues.push(
        located(`${at}/name`, `指标名 "${metric.name}" 不合命名约定（steer_ 前缀 + snake_case，§9.1）`),
      );
    }
    if (metric.kind === "counter" && !metric.name.endsWith("_total")) {
      issues.push(located(`${at}/name`, `counter 指标 "${metric.name}" 须以 _total 结尾（§9.1）`));
    }
    for (const [li, label] of (metric.labels ?? []).entries()) {
      const normalized = label.key.toLowerCase().replace(/[^a-z0-9]/g, "");
      const hit = FORBIDDEN_LABEL_KEY_PARTS.find((part) => normalized.includes(part));
      if (hit !== undefined) {
        issues.push(
          located(
            `${at}/labels/${li}/key`,
            `标签键 "${label.key}" 含高基数维度 "${hit}"（禁 sessionId/路径/URL/标题作标签，§9.1 基数纪律）`,
          ),
        );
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
 * - id 全局唯一：设置分区按 appId 寻址（§10.1），重名即两应用写同一分区；
 * - topLevel 根键全局唯一（评审 th_YAW8HD）+ 不得与任何应用 id 同名（评审 th_A7JFKW）：
 *   根键 <appId> 本身是那个应用的分区对象，topLevel 写入会整个盖掉它，静默互相覆盖；
 * - 单应用内字段 key 唯一（含 topLevel 与非 topLevel 同名，评审 th_A7JFKW）：
 *   SettingsStore get/set 按 <appId>.<key> 扁平寻址，重名后者覆盖前者（声明序决定生效）；
 * - 指标名跨应用全局唯一（§9.1，评审 th_A7JFKW）：重名 configure 失败，Registry Define
 *   重名行为由此不存在（命名/标签规则在 validateManifest 逐份执行）。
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
  const metricOwner = new Map<string, { file: string; appId: string }>();
  // topLevel 声明收集：循环后与全部应用 id 对账（根键 <appId> 是分区对象）
  const topLevelDecls: { file: string; field: string; key: string }[] = [];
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
    // 单应用内字段 key 唯一（跨分区，含 topLevel 与非 topLevel 同名）：
    // SettingsStore 按 <appId>.<key> 扁平寻址，重名后者覆盖前者（评审 th_A7JFKW）。
    const fieldKeyOwner = new Map<string, string>();
    for (const [si, section] of (manifest.settings?.sections ?? []).entries()) {
      for (const [fi, field] of section.fields.entries()) {
        const fieldPath = `/settings/sections/${si}/fields/${fi}/key`;
        const first = fieldKeyOwner.get(field.key);
        if (first !== undefined) {
          issues.push({
            file,
            field: fieldPath,
            reason: `应用 "${manifest.id}" 内字段键 "${field.key}" 重复（先见于 ${first}）——按 <appId>.<key> 寻址，重名后者覆盖前者`,
          });
        } else {
          fieldKeyOwner.set(field.key, fieldPath);
        }
        if (field.topLevel !== true) continue;
        const owner = topLevelOwner.get(field.key);
        if (owner !== undefined) {
          issues.push({
            file,
            field: fieldPath,
            reason: `topLevel 根键 "${field.key}" 已由 ${owner.appId}（${owner.file}）声明，根键全局唯一（撞名静默互相覆盖）`,
          });
        } else {
          topLevelOwner.set(field.key, { file, appId: manifest.id });
        }
        topLevelDecls.push({ file, field: fieldPath, key: field.key });
      }
    }
    // 指标名跨应用全局唯一（§9.1，评审 th_A7JFKW）
    for (const [mi, metric] of (manifest.metrics ?? []).entries()) {
      const owner = metricOwner.get(metric.name);
      if (owner !== undefined) {
        issues.push({
          file,
          field: `/metrics/${mi}/name`,
          reason: `指标名 "${metric.name}" 已由 ${owner.appId}（${owner.file}）声明，指标名跨应用全局唯一（§9.1）`,
        });
      } else {
        metricOwner.set(metric.name, { file, appId: manifest.id });
      }
    }
  }

  // topLevel 根键不得与任何应用 id 同名（含自身 id）：根键 <appId> 是该应用的
  // 分区对象，topLevel 写入会把它整个盖掉，对方 get 读到默认值、下次 set 又插回
  // 分区对象盖掉 topLevel 值——两边静默互相覆盖（评审 th_A7JFKW）。
  for (const decl of topLevelDecls) {
    const idFile = idOwner.get(decl.key);
    if (idFile !== undefined) {
      issues.push({
        file: decl.file,
        field: decl.field,
        reason: `topLevel 根键 "${decl.key}" 与应用 id 同名（${idFile}）——根键 <appId> 是该应用分区对象，topLevel 写入会整个盖掉它（静默互相覆盖）`,
      });
    }
  }

  return { ok: issues.length === 0, apps: valid.map((entry) => entry.manifest), issues };
}