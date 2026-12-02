// 编译型 JSON Schema 校验器（业务层，M14-a）。工具参数面从手写宽松检查升级为
// 「编译一次、反复调用」的 schema 树：compile() 递归构造闭包验证器（QuickJS 沙箱
// 禁止 eval/new Function 动态代码生成），同一工具 schema 在 defineTool 时编译一次。
//
// 支持子集（覆盖工具参数面 + 常用扩展）：
//   type（字符串或类型数组；known: object/array/string/number/integer/boolean/null）、
//   required / properties / additionalProperties（boolean 或 schema）、items（schema）、
//   enum / const、minimum / maximum / exclusiveMinimum / exclusiveMaximum、
//   minLength / maxLength、minItems / maxItems、pattern（RegExp）、nullable（OpenAPI 扩展）。
// 未列出的关键字一律忽略（向前兼容）；未知 type 名也忽略（不产生约束）。schema 为 true/{}
// 接受一切，schema 为 false 拒绝一切；非对象 schema（手写松散形状）按接受处理。
//
// 错误收集（不短路）：每条带人类可读 JSON Pointer 路径，如
//   "/city: expected string, got number"
//   "/: missing required property \"city\""
//   "/tags/1: expected string, got number"
// 类型不符时对象/数组/字符串/数值专属关键字不再适用（避免级联噪声），enum/const 仍会报告。
// 纯函数、确定性：无外部状态，无时间/随机/全局读写。

/** 校验结果（valid 恒等于 errors.length === 0）。 */
export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

/** 编译后的验证器：一次 compile，多次调用（无状态，可复用）。 */
export type Validator = (value: unknown) => ValidationResult;

// 内部验证器：路径为 JSON Pointer 段（根为 []），错误追加进共享数组（一次收集多条）。
type NodeValidator = (value: unknown, path: readonly string[], errors: string[]) => void;

// 认识的 type 词汇（其余名字忽略——向前兼容自定义/新版词汇）。
const KNOWN_TYPES = new Set([
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
]);

// JSON 值深比较（enum/const 语义）：对象键集合相同且逐键递归；深度上限防环。
const DEEP_EQUAL_MAX_DEPTH = 64;

function deepEqual(a: unknown, b: unknown, depth = 0): boolean {
  if (a === b) return true;
  if (depth >= DEEP_EQUAL_MAX_DEPTH) return false;
  if (a === null || b === null) return false;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }
  if (typeof a === "object") {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const ak = Object.keys(ao);
    const bk = Object.keys(bo);
    if (ak.length !== bk.length) return false;
    for (const k of ak) {
      if (!Object.prototype.hasOwnProperty.call(bo, k)) return false;
      if (!deepEqual(ao[k], bo[k], depth + 1)) return false;
    }
    return true;
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// 实际值的人类可读类型（number 不细分 integer，保持消息稳定）。
function typeName(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  const t = typeof value;
  return t === "number" ? "number" : t;
}

function matchesType(want: string, value: unknown): boolean {
  switch (want) {
    case "object":
      return isRecord(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return false;
  }
}

// 类型声明归一：过滤非字符串/未知名字；无有效类型 → undefined（无类型约束）。
function normalizeTypes(raw: unknown): string[] | undefined {
  const names: string[] = [];
  if (typeof raw === "string") names.push(raw);
  else if (Array.isArray(raw)) {
    for (const n of raw) if (typeof n === "string") names.push(n);
  }
  const known = names.filter((n) => KNOWN_TYPES.has(n));
  return known.length > 0 ? known : undefined;
}

// JSON Pointer 段转义（RFC 6901）：~ → ~0，/ → ~1。
function escapeSegment(segment: string): string {
  return segment.replace(/~/g, "~0").replace(/\//g, "~1");
}

function pathText(path: readonly string[]): string {
  let out = "/";
  for (const segment of path) out += escapeSegment(segment) + "/";
  // 末段不带尾斜杠：根 = "/"，"/city" = "/city"。
  return out.length > 1 ? out.slice(0, -1) : out;
}

function fail(errors: string[], path: readonly string[], message: string): void {
  errors.push(pathText(path) + ": " + message);
}

// 错误消息里的值描述：JSON 化（不可序列化值降级为 String），永不抛。
function describeValue(value: unknown): string {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
}

// 有限数字关键字（NaN/Infinity/非数字忽略）。
function finiteNumber(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

/**
 * 编译 schema 为可复用验证器。schema 为 unknown（松散工具 schema 仍被接受）；
 * 非法 pattern 静默忽略（第三方插件 schema 不应让工具注册崩溃）。
 */
export function compile(schema: unknown): Validator {
  const node = compileNode(schema);
  return (value: unknown): ValidationResult => {
    const errors: string[] = [];
    node(value, [], errors);
    return { valid: errors.length === 0, errors };
  };
}

/** 一次性便捷入口（无需复用时）：compile(schema)(value)。 */
export function validateValue(schema: unknown, value: unknown): ValidationResult {
  return compile(schema)(value);
}

function compileNode(schema: unknown): NodeValidator {
  // 布尔 schema：true/{} 接受一切；false 拒绝一切。
  if (schema === true || schema === undefined) return () => {};
  if (schema === false) {
    return (_value, path, errors) => fail(errors, path, "no value is allowed here");
  }
  // 非对象 schema 属手写松散形状（工具注册的常态）：不施加约束。
  if (!isRecord(schema)) return () => {};

  const types = normalizeTypes(schema.type);
  const nullable = schema.nullable === true;

  const required: string[] = Array.isArray(schema.required)
    ? schema.required.filter((key): key is string => typeof key === "string")
    : [];

  const properties: [string, NodeValidator][] = isRecord(schema.properties)
    ? Object.keys(schema.properties).map((key) => {
        const child = (schema.properties as Record<string, unknown>)[key];
        return [key, compileNode(child)] as [string, NodeValidator];
      })
    : [];
  const knownProperties = new Set(properties.map(([key]) => key));

  let additionalProperties: false | NodeValidator | undefined;
  if (schema.additionalProperties === false) additionalProperties = false;
  else if (schema.additionalProperties === true) additionalProperties = undefined;
  else if (isRecord(schema.additionalProperties)) {
    additionalProperties = compileNode(schema.additionalProperties);
  }

  const items = Object.prototype.hasOwnProperty.call(schema, "items")
    ? compileNode(schema.items)
    : undefined;

  const enumValues = Array.isArray(schema.enum) ? schema.enum.slice() : undefined;
  const hasConst = Object.prototype.hasOwnProperty.call(schema, "const");
  const constValue = schema.const;

  const minimum = finiteNumber(schema.minimum);
  const maximum = finiteNumber(schema.maximum);
  const exclusiveMinimum = finiteNumber(schema.exclusiveMinimum);
  const exclusiveMaximum = finiteNumber(schema.exclusiveMaximum);

  const minLength = finiteNumber(schema.minLength);
  const maxLength = finiteNumber(schema.maxLength);
  const minItems = finiteNumber(schema.minItems);
  const maxItems = finiteNumber(schema.maxItems);

  let pattern: RegExp | undefined;
  if (typeof schema.pattern === "string") {
    try {
      pattern = new RegExp(schema.pattern);
    } catch {
      // 非法正则：忽略约束（不让插件/手写 schema 崩溃工具注册）。
    }
  }

  return (value: unknown, path: readonly string[], errors: string[]): void => {
    // nullable：null 直接放行（OpenAPI 扩展语义，其余关键字对 null 无意义）。
    if (value === null && nullable) return;

    if (types !== undefined) {
      let matched = false;
      for (const want of types) {
        if (matchesType(want, value)) {
          matched = true;
          break;
        }
      }
      if (!matched) {
        fail(errors, path, "expected " + types.join(" | ") + ", got " + typeName(value));
      }
    }

    if (enumValues !== undefined && !enumValues.some((candidate) => deepEqual(candidate, value))) {
      fail(
        errors,
        path,
        "expected one of " + describeValue(enumValues) + ", got " + describeValue(value),
      );
    }

    if (hasConst && !deepEqual(constValue, value)) {
      fail(errors, path, "expected constant " + describeValue(constValue) + ", got " + describeValue(value));
    }

    if (isRecord(value)) {
      for (const key of required) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) {
          fail(errors, path, 'missing required property "' + key + '"');
        }
      }
      for (const [key, validateChild] of properties) {
        if (Object.prototype.hasOwnProperty.call(value, key)) {
          validateChild(value[key], [...path, key], errors);
        }
      }
      if (additionalProperties !== undefined) {
        for (const key of Object.keys(value)) {
          if (knownProperties.has(key)) continue;
          if (additionalProperties === false) {
            fail(errors, [...path, key], "additional property not allowed");
          } else {
            additionalProperties(value[key], [...path, key], errors);
          }
        }
      }
    } else if (Array.isArray(value)) {
      if (minItems !== undefined && value.length < minItems) {
        fail(errors, path, "expected at least " + minItems + " items, got " + value.length);
      }
      if (maxItems !== undefined && value.length > maxItems) {
        fail(errors, path, "expected at most " + maxItems + " items, got " + value.length);
      }
      if (items !== undefined) {
        for (let i = 0; i < value.length; i++) items(value[i], [...path, String(i)], errors);
      }
    }

    if (typeof value === "string") {
      if (minLength !== undefined && value.length < minLength) {
        fail(errors, path, "expected length >= " + minLength + ", got " + value.length);
      }
      if (maxLength !== undefined && value.length > maxLength) {
        fail(errors, path, "expected length <= " + maxLength + ", got " + value.length);
      }
      if (pattern !== undefined && !pattern.test(value)) {
        fail(errors, path, "does not match pattern " + describeValue(String(pattern)));
      }
    } else if (typeof value === "number" && Number.isFinite(value)) {
      if (minimum !== undefined && value < minimum) {
        fail(errors, path, "expected >= " + minimum + ", got " + value);
      }
      if (maximum !== undefined && value > maximum) {
        fail(errors, path, "expected <= " + maximum + ", got " + value);
      }
      if (exclusiveMinimum !== undefined && value <= exclusiveMinimum) {
        fail(errors, path, "expected > " + exclusiveMinimum + ", got " + value);
      }
      if (exclusiveMaximum !== undefined && value >= exclusiveMaximum) {
        fail(errors, path, "expected < " + exclusiveMaximum + ", got " + value);
      }
    }
  };
}
