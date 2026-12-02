// read-image 工具（M16-c）：读取图片文件 → 格式/尺寸/字节预算校验 → base64 image block。
// rich content（ToolResult.content）与文本摘要（output）一起进入 tool_result；图像块在
// 持久化与 wire 重放中保持字节稳定（§20 前缀不变量：已提交图像内容不再改写）。
// 缩放/重编码不在工具内——需要原生图像库，属宿主职责（先缩放再读，或后续里程碑下沉）。
import * as fs from "engine:fs";
import { base64Encode, validateImageBudget } from "../images.js";
import { defineTool, type ToolResult } from "../tools.js";

interface ReadImageArgs {
  path: string;
}

// 错误结果（isError 由 dispatch 透传，agent loop 据此打 tool_result.is_error）。
function err(message: string): ToolResult {
  return { output: message, isError: true };
}

defineTool({
  name: "read-image",
  description:
    "Read an image file and attach it to the conversation as an image (PNG, JPEG, GIF or " +
    "WebP). Rejects unrecognized formats and oversized images (max 5MiB, max 8000px per " +
    "side). Output summarizes width x height, MIME type and byte count; the image itself is " +
    "a rich content block. Resize/convert outside the tool when the budget is exceeded.",
  input_schema: {
    type: "object",
    properties: { path: { type: "string", description: "path to the image file" } },
    required: ["path"],
  },
  isReadOnly: true,
  extractPaths: (args: ReadImageArgs) => [args.path],
  async execute(args: ReadImageArgs): Promise<ToolResult> {
    let path: string;
    try {
      path = fs.absolute_path(args.path);
    } catch (e) {
      return err("read-image: invalid path " + args.path + ": " + e);
    }
    let bytes: Uint8Array;
    try {
      bytes = fs.readBytes(path);
    } catch (e) {
      return err("read-image: cannot read " + path + ": " + e);
    }
    const verdict = validateImageBudget(bytes);
    if (!verdict.ok) return err("read-image: " + path + ": " + verdict.reason);
    const mimeType = verdict.mimeType ?? "application/octet-stream";
    const width = verdict.width ?? 0;
    const height = verdict.height ?? 0;
    return {
      output:
        "Image: " + width + "x" + height + " " + mimeType + " (" + bytes.length + " bytes)",
      content: [{ type: "image", data: base64Encode(bytes), mimeType }],
    };
  },
});
