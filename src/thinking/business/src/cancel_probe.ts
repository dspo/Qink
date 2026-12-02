// cancel 探针：for await 中途 break → 触发 iterator.return() → C++ 秒级断 TCP。
// 验证 C3（steering/cancel）：进程应快速干净退出，不挂起。
import { chat } from "engine:llm";
import { emit, exit } from "engine:runtime";

const cfg: Record<string, string | undefined> = globalThis.__config || {};
const stream = chat({
  url: (cfg.baseUrl || "") + "/v1/messages",
  headerList: ["content-type: application/json", "x-api-key: x", "anthropic-version: 2023-06-01"],
  body: JSON.stringify({ model: "m", max_tokens: 100, messages: [{ role: "user", content: "hi" }] }),
});

let n = 0;
for await (const ev of stream) {
  n++;
  if (n >= 2) break; // 中途取消
}
emit("cancelled_after", n);
exit(0);
