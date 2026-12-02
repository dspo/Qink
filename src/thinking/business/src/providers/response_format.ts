// 约束式采样请求参数（M21，provider 方言共用的中性形状）。
//
// OpenAI 两种 wire 均有原生映射（JSON Schema structured outputs）：
//   Chat Completions → response_format:{type:"json_schema", json_schema:{name,schema,strict?}}
//   Responses        → text.format:{type:"json_schema", name, schema, strict?}
// Anthropic Messages **没有**原生 response_format——本仓不发明不存在的 wire 字段：
// buildAnthropicBody 接受该选项但诚实忽略（见 ./anthropic.ts）；Anthropic 的结构化输出
// 请在业务层用工具 outputSchema（+ forced tool_use）达成。
//
// 该参数是请求参数，不并入 system/tools/messages 前缀：同一配置重复构造请求体字节稳定
// （前缀缓存不变量，architecture.md §20）。

/** JSON-schema 约束式采样（仅 OpenAI wire 有原生映射）。 */
export interface ResponseFormat {
  type: "json_schema";
  /** JSON Schema（原样下发，不做本层校验）。 */
  jsonSchema: unknown;
  /** OpenAI 格式名（缺省稳定的 "structured_output"；同一配置 → 请求体字节稳定）。 */
  name?: string;
  /** OpenAI strict structured outputs（缺省不下发该字段）。 */
  strict?: boolean;
}