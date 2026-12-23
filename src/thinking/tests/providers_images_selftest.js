// Provider wire 图片映射自测（issues-1222 #3）：三种 wire 对 user 消息 image 块的
// 形状映射 + 无图路径逐字节不变 + 纯图合法 + 预算门三 wire 同口径。
// 经 `harness run` 执行（ctest provider_wire_images）；结果以
// {"kind":"selftest","suite":"provider_wire_images",...} raw JSON 写 stdout。
import { exit, print } from "engine:runtime";
import { buildAnthropicBody } from "../business/providers/anthropic.js";
import { buildOpenAIChatRequest, buildOpenAIResponsesRequest } from "../business/providers/openai.js";
import { buildRequestForWire } from "../business/providers/wire.js";

const failures = [];
const checks = {};
function check(name, cond) {
  checks[name] = cond === true;
  if (!checks[name]) failures.push(name);
}
const J = (v) => JSON.stringify(v);

// 合法 1x1 PNG（预算门可识别格式、尺寸 1x1）与最小 JPEG 帧头（高 2 宽 3）。
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const JPEG_B64 = "/9j/4AAQSkZJRgABAQAAAAAAAAAAAP/AAAsIAAIAAwEBEQAA/9k=";
const img = (data, mimeType) => ({ type: "image", data, mimeType });
const IMG_PNG = img(PNG_B64, "image/png");
const IMG_JPG = img(JPEG_B64, "image/jpeg");
const DATA_PNG = "data:image/png;base64," + PNG_B64;
const DATA_JPG = "data:image/jpeg;base64," + JPEG_B64;

const SYSTEM = "sys";
const TOOLS = [{ name: "t", description: "d", input_schema: { type: "object" } }];
const base = { model: "m", system: SYSTEM, tools: TOOLS, maxTokens: 99 };

// 消息夹具：无图 / 文本+图 / 纯图 / 多文本段夹图 / 工具结果后接图
const plainUser = [{ role: "user", content: "hello" }];
const textThenImg = [{ role: "user", content: [{ type: "text", text: "look" }, IMG_PNG, IMG_JPG] }];
const pureImg = [{ role: "user", content: [IMG_PNG] }];
const twoTextAroundImg = [
  {
    role: "user",
    content: [{ type: "text", text: "a" }, { type: "text", text: "b" }, IMG_PNG, { type: "text", text: "c" }],
  },
];
const toolThenImg = [
  { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "t", input: {} }] },
  {
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: "c1", content: "r", is_error: false },
      { type: "text", text: "after" },
      IMG_JPG,
    ],
  },
];

const bodies = (msgs) => ({
  anthropic: buildRequestForWire({ ...base, wire: "anthropic-messages", messages: msgs }),
  chat: buildRequestForWire({ ...base, wire: "openai-completions", messages: msgs }),
  responses: buildRequestForWire({ ...base, wire: "openai-responses", messages: msgs }),
});
const at = (arr, i) => (Array.isArray(arr) ? arr[i] : undefined);
const userMsgOf = (body, wire) => {
  const list = wire === "responses" ? body.input : body.messages;
  return list.filter((m) => m.role === "user");
};
const contentOf = (body, wire) => userMsgOf(body, wire).map((m) => m.content);

// ---- (a) 有图：三 wire 形状正确、文本块顺序正确（text 在前、图按原序） ----
{
  const b = bodies(textThenImg);
  // Anthropic：image source base64（既有 M16-c 形状不变）
  const a = contentOf(b.anthropic, "anthropic")[0];
  check("img.anthropic_block_array", Array.isArray(a) && a.length === 3);
  check(
    "img.anthropic_text_first",
    Array.isArray(a) && a[0].type === "text" && a[0].text === "look",
  );
  check(
    "img.anthropic_image_source_shape",
    Array.isArray(a) &&
      at(a, 1)?.type === "image" &&
      at(a, 1)?.source?.type === "base64" &&
      at(a, 1)?.source?.media_type === "image/png" &&
      at(a, 1)?.source?.data === PNG_B64 &&
      at(a, 2)?.source?.media_type === "image/jpeg",
  );
  // Chat Completions：image_url 块，url 为 data URL
  const c = contentOf(b.chat, "chat")[0];
  check("img.chat_block_array", Array.isArray(c) && c.length === 3);
  check("img.chat_text_first", Array.isArray(c) && c[0].type === "text" && c[0].text === "look");
  check(
    "img.chat_image_url_shape",
    Array.isArray(c) &&
      at(c, 1)?.type === "image_url" &&
      at(c, 1)?.image_url?.url === DATA_PNG &&
      at(c, 2)?.type === "image_url" &&
      at(c, 2)?.image_url?.url === DATA_JPG,
  );
  // Responses：input_image，image_url 直接为 data URL 字符串
  const r = contentOf(b.responses, "responses")[0];
  check("img.responses_block_array", Array.isArray(r) && r.length === 3);
  check("img.responses_text_first", Array.isArray(r) && r[0].type === "input_text" && r[0].text === "look");
  check(
    "img.responses_input_image_shape",
    Array.isArray(r) && at(r, 1)?.type === "input_image" && at(r, 1)?.image_url === DATA_PNG && at(r, 2)?.image_url === DATA_JPG,
  );
  // 其余请求字段不受图片影响（system/tools/max_tokens 等与无图同形）
  const p = bodies(plainUser);
  check(
    "img.chat_non_content_fields_unchanged",
    J({ ...b.chat, messages: null }) === J({ ...p.chat, messages: null }),
  );
  check(
    "img.responses_non_content_fields_unchanged",
    J({ ...b.responses, input: null }) === J({ ...p.responses, input: null }),
  );
  check(
    "img.anthropic_non_message_fields_unchanged",
    J({ ...b.anthropic, messages: null }) === J({ ...p.anthropic, messages: null }),
  );
}

// ---- (b) 无图：buildRequestForWire 与直接 builder 逐字节一致，content 仍为 string ----
{
  const msgs = plainUser;
  check(
    "plain.anthropic_byte_identical_to_direct",
    J(buildRequestForWire({ ...base, wire: "anthropic-messages", messages: msgs })) ===
      J(buildAnthropicBody({ ...base, messages: msgs })),
  );
  check(
    "plain.chat_byte_identical_to_direct",
    J(buildRequestForWire({ ...base, wire: "openai-completions", messages: msgs })) ===
      J(buildOpenAIChatRequest({ ...base, messages: msgs })),
  );
  check(
    "plain.responses_byte_identical_to_direct",
    J(buildRequestForWire({ ...base, wire: "openai-responses", messages: msgs })) ===
      J(buildOpenAIResponsesRequest({ ...base, messages: msgs })),
  );
  const b = bodies(msgs);
  check("plain.chat_content_is_string", contentOf(b.chat, "chat")[0] === "hello");
  check(
    "plain.responses_text_blocks_unchanged",
    J(contentOf(b.responses, "responses")[0]) === J([{ type: "input_text", text: "hello" }]),
  );
  // 多段纯文本（无图）：Chat 仍合并为单 string；Responses 仍每块一条 input_text（既有形状）
  const two = [{ role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }];
  const tb = bodies(two);
  check("plain.chat_two_text_merged_string", contentOf(tb.chat, "chat")[0] === "ab");
  check(
    "plain.responses_two_text_two_blocks",
    J(contentOf(tb.responses, "responses")[0]) ===
      J([{ type: "input_text", text: "a" }, { type: "input_text", text: "b" }]),
  );
}

// ---- (c) 纯图消息：三 wire 产出合法 body（无空 text 块） ----
{
  const b = bodies(pureImg);
  const a = contentOf(b.anthropic, "anthropic")[0];
  check("pure.anthropic_only_image_block", Array.isArray(a) && a.length === 1 && at(a, 0)?.type === "image");
  const c = contentOf(b.chat, "chat")[0];
  check(
    "pure.chat_only_image_url",
    Array.isArray(c) && c.length === 1 && at(c, 0)?.type === "image_url" && at(c, 0)?.image_url?.url === DATA_PNG,
  );
  const r = contentOf(b.responses, "responses")[0];
  check(
    "pure.responses_only_input_image",
    Array.isArray(r) && r.length === 1 && at(r, 0)?.type === "input_image" && at(r, 0)?.image_url === DATA_PNG,
  );
  // 两张纯图：顺序保持
  const two = bodies([{ role: "user", content: [IMG_JPG, IMG_PNG] }]);
  check(
    "pure.chat_two_images_in_order",
    J((contentOf(two.chat, "chat")[0] ?? []).map((x) => x?.image_url?.url)) === J([DATA_JPG, DATA_PNG]),
  );
  check(
    "pure.responses_two_images_in_order",
    J((contentOf(two.responses, "responses")[0] ?? []).map((x) => x?.image_url)) === J([DATA_JPG, DATA_PNG]),
  );
}

// ---- 相邻文本合并 / 图前后文本各一块；tool_result 邻接图的切分仍正确 ----
{
  const tb = bodies(twoTextAroundImg);
  const c = contentOf(tb.chat, "chat")[0];
  check(
    "mix.chat_text_merged_before_image_split_after",
    J(c) ===
      J([
        { type: "text", text: "ab" },
        { type: "image_url", image_url: { url: DATA_PNG } },
        { type: "text", text: "c" },
      ]),
  );
  const r = contentOf(tb.responses, "responses")[0];
  check(
    "mix.responses_text_merged_before_image_split_after",
    J(r) ===
      J([
        { type: "input_text", text: "ab" },
        { type: "input_image", image_url: DATA_PNG },
        { type: "input_text", text: "c" },
      ]),
  );
  const xb = bodies(toolThenImg);
  // Chat：tool 消息在前，随后 user 消息 text+image_url
  const chatList = xb.chat.messages;
  check(
    "mix.chat_tool_result_then_user_image",
    at(chatList, 2)?.role === "tool" &&
      at(chatList, 3)?.role === "user" &&
      J(at(chatList, 3)?.content) ===
        J([
          { type: "text", text: "after" },
          { type: "image_url", image_url: { url: DATA_JPG } },
        ]),
  );
  const respList = xb.responses.input;
  check(
    "mix.responses_function_output_then_user_image",
    at(respList, 2)?.type === "function_call_output" &&
      at(respList, 3)?.role === "user" &&
      J(at(respList, 3)?.content) ===
        J([
          { type: "input_text", text: "after" },
          { type: "input_image", image_url: DATA_JPG },
        ]),
  );
}

// ---- (d) 预算门三 wire 同口径：超限 / 不可识别格式 → 抛 image_budget_exceeded ----
{
  // IHDR 声明 9000x9000（> 8000px 维度上限）的最小 PNG 头：字节极小，靠尺寸触发预算门
  const OVERSIZE_PNG = "iVBORw0KGgoAAAARSUhEUgAAIygAACMoCAIAAADit+Xt";
  const oversize = { role: "user", content: [{ type: "text", text: "x" }, img(OVERSIZE_PNG, "image/png")] };
  let threw = 0;
  for (const wire of ["anthropic-messages", "openai-completions", "openai-responses"]) {
    try {
      buildRequestForWire({ ...base, wire, messages: [oversize] });
    } catch (e) {
      if (String(e).startsWith("Error: image_budget_exceeded:")) threw++;
    }
  }
  check("budget.oversize_rejected_all_wires", threw === 3);
  const unrecognized = { role: "user", content: [img("aGVsbG8=", "image/png")] }; // "hello" 非 PNG
  threw = 0;
  for (const wire of ["anthropic-messages", "openai-completions", "openai-responses"]) {
    try {
      buildRequestForWire({ ...base, wire, messages: [unrecognized] });
    } catch (e) {
      if (String(e).startsWith("Error: image_budget_exceeded:")) threw++;
    }
  }
  check("budget.unrecognized_rejected_all_wires", threw === 3);
  // 合法图不触发预算门（上面 (a)(c) 已隐含）；无图消息零影响
  let okAll = true;
  for (const wire of ["anthropic-messages", "openai-completions", "openai-responses"]) {
    try {
      buildRequestForWire({ ...base, wire, messages: plainUser });
    } catch {
      okAll = false;
    }
  }
  check("budget.plain_unaffected", okAll);
}

const ok = failures.length === 0;
print(JSON.stringify({ kind: "selftest", suite: "provider_wire_images", ok, checks, failures }));
if (!ok) throw new Error("providers_images_selftest failed: " + JSON.stringify(failures));
exit(0);
