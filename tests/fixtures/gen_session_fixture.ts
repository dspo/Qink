// 真实业务 JSONL 测试资产生成器（评审 M-1 §6 覆盖缺口）：直调 business
// session.appendMessage / appendCustomEntry（真实业务函数，禁手写扁平 JSON），
// 产出 pi v3 嵌套形状会话 tests/fixtures/session_v3.jsonl（≥300 条记录），
// 供 tst_Wave3H.qml 的回放归约用例（rowCount ≥ 300 且 user/assistant 齐全）。
//
// 跑法（worktree 根）：bun tests/fixtures/gen_session_fixture.ts
// engine:* 模块由下方 Bun plugin 以 node:fs 桩替换（business session.ts 只用
// jsonl 原语；树/迁移逻辑全部在被测业务源码内）。
import { plugin } from "bun";
import * as fs from "node:fs";
import * as path from "node:path";

plugin({
  name: "engine-stubs",
  setup(build) {
    const jsonlStub = `
      import * as fs from "node:fs";
      import * as path from "node:path";
      export function append(p, line) { fs.appendFileSync(p, line + "\\n"); }
      export function read(p) {
        return fs.existsSync(p)
          ? fs.readFileSync(p, "utf8").split("\\n").filter((l) => l !== "")
          : [];
      }
      export function exists(p) { return fs.existsSync(p); }
      export function writeAtomic(p, content) {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, content);
      }
    `;
    const fsStub = `
      import * as fs from "node:fs";
      export function readdir(p) {
        return fs.existsSync(p)
          ? fs.readdirSync(p, { withFileTypes: true }).map((d) => ({ name: d.name, isDir: d.isDirectory() }))
          : [];
      }
    `;
    build.module("engine:jsonl", () => ({ contents: jsonlStub, loader: "js" }));
    build.module("engine:fs", () => ({ contents: fsStub, loader: "js" }));
  },
});

const { appendMessage, appendCustomEntry } = await import(
  "../../src/thinking/business/src/session.ts"
);

const out = new URL(import.meta.url).pathname.replace(/[^/]+$/, "") + "session_v3.jsonl";
fs.rmSync(out, { force: true });

const turns = 150; // 每轮 user + assistant 两条 → 300 条消息记录
for (let i = 1; i <= turns; i++) {
  appendMessage(out, { role: "user", content: `第 ${i} 问：帮我检查模块 ${i} 的边界条件` });
  appendMessage(out, {
    role: "assistant",
    content: [
      { type: "text", text: `第 ${i} 答：模块 ${i} 边界检查完成，未发现越界。` },
    ],
    model: "claude-test",
    stopReason: "end_turn",
  });
  if (i % 50 === 0) {
    // 遗留 customType:"todo"（M24 已移除）：刻意保留，覆盖旧会话回放时惰性 custom entry 不产行
    appendCustomEntry(out, {
      customType: "todo",
      data: {
        items: [
          { content: `阶段 ${i / 50}：核对引用点`, status: "completed" },
          { content: `阶段 ${i / 50}：收尾清单`, status: "pending" },
        ],
      },
    });
  }
}

const lines = fs.readFileSync(out, "utf8").split("\n").filter((l) => l !== "");
// qmltest 的 XMLHttpRequest 默认禁 local file 读（QML_XHR_ALLOW_FILE_READ 才开，
// runner 脚本不在泳道边界内）——同源记录再产一份 QML 可 import 的 .js 资产模块，
// 真源恒为本脚本 + jsonl 规范资产。
const jsOut = out.replace(/\.jsonl$/, "_asset.js");
const body = lines.map((l) => JSON.stringify(l)).join(",\n");
fs.writeFileSync(
  jsOut,
  "// 自动生成（bun tests/fixtures/gen_session_fixture.ts），勿手改：\n"
  + "// 真实业务 session.appendMessage/appendCustomEntry 产出的 pi v3 JSONL 记录（规范资产同目录 session_v3.jsonl）。\n"
  + "var LINES = [\n" + body + "\n];\n"
  + "function lines() { return LINES; }\n",
);
console.log(`generated ${out}: ${lines.length} records`);
console.log(`generated ${jsOut}`);
if (lines.length < 300) throw new Error("fixture must have >= 300 records");
