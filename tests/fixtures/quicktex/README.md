# QuickTeX 金测语料

本目录是 `ctest quicktex`（差分金测）的语料事实源：

- `golden.jsonl`：上游 KaTeX 0.19.1 JS 对语料逐例求值的输出（规格）。
- `ss_data.yaml`：上游 screenshotter 语料，KaTeX tag **v0.19.1** 原件
  （`test/screenshotter/ss_data.yaml`，MIT 许可，版权 Khan Academy and other
  contributors；仅去除了 3 处行尾空白——pre-commit 禁止行尾空白，TeX 里
  无语义）。下载：
  `https://raw.githubusercontent.com/KaTeX/KaTeX/v0.19.1/test/screenshotter/ss_data.yaml`

## golden.jsonl 格式

每行一个紧凑 JSON 对象，按语料顺序排列；字段固定顺序
`source, tex, display, ok`，随后成功行给 `mathml`，失败行给 `name, error`：

```json
{"source":"curated","tex":"\\frac{a}{b}","display":false,"ok":true,"mathml":"<span class=\"katex\">…"}
{"source":"fuzz-random","tex":"} \\frac","display":false,"ok":false,"name":"ParseError","error":"KaTeX parse error: …"}
```

- `ok=true`：`mathml` 是上游
  `katex.renderToString(tex, {output:"mathml", throwOnError:true,
  strict:"ignore", displayMode})` 的逐字节输出，C++ 侧必须一致。
- `ok=false` 且 `name="ParseError"`：`error` 是上游异常 message，C++ 侧
  错误消息必须逐字节一致。
- `ok=false` 且 `name` 非 ParseError（如 TypeError/RangeError，或极端情况
  `Throw` = 上游抛了非 Error 值）：这些是上游依赖引擎行为/实现细节的路径
  （如调用栈深度、内部断言），消息不属移植契约——C++ 侧只要求同样
  「返回错误」，不比对消息（见 `quicktex_test.cpp` 的 `compareMessage`）。
  本语料生成时 3182 例错误全部为 ParseError，非 ParseError 名是防御性
  约定，未来语料变化时可能出现。

## 语料如何生成

`script/quicktex/corpus.ts` 的 `buildCorpus()` 确定性产出（固定顺序、固定
种子，无时间/环境依赖），按 (tex, display) 全局去重后保序取首例。来源：

| source | 内容 |
| --- | --- |
| `screenshotter` | ss_data.yaml 全部 128 条（restricted YAML 子集解析：同行标量、单引号标量、`\|` 块标量、跨行 plain 标量、`display: 1`） |
| `math-shots` | `Steer/thinking/math/MathShots.qml` 的 16 条项目公式 |
| `fixb-shots` / `math-visual` / `render2-shots` | 对应台架 QML 里的数学串：`tex:` 赋值点直取，正文扫 `$…$`、`$$…$$`（display）与 `data-tex="…"`（含 fixb 的坏 TeX `\frac{1}{`） |
| `curated` | LLM 在 markdown 高频产出的 ~270 条精选公式（矩阵/cases/对齐/宏定义/重音/转义等，含 `\ce`、`\unicode`、`\vspace` 等预期报错项） |
| `sweep-function` / `sweep-macro` / `sweep-symbol-*` / `sweep-env` | 上游注册表（functions/macros/symbols/environments 的键）全名单扫描：函数与宏发 `\name`、`\name{x}`、`\name{x}{y}`、`\name{x}{y}{z}`、`\name[o]{x}`、`\name{a & b \\ c & d}`，符号发裸名，每第 5 个名字加 display=true 一例；函数另对每个名字加 `\name{x}{y}` 的 display 一例；环境对每个名字发四种形态（`a & b \\ c & d`、`a`、带 `{cc}` 前导、带 `{2}` 前导）的行内与 display 各一例 |
| `fuzz-random` | mulberry32（seed 20261221）在 ~200 token 词表上的随机串，长度 1–40，1500 例 |
| `fuzz-mutation` | 同种子对精选有效式做单 token 变异（删/插/重/换/替），1000 例 |
| `robustness` | 不平衡括号、自递归宏（`\def\x{\x}\x` 等）、`\char`、嵌套 `{`×{10,100,500,1000}（更深不收：JS 栈上限是引擎行为，不属契约） |

同名输入在不同 source 下只保留最早出现的（去重）。

## 求值与状态隔离

上游 KaTeX 的内置宏表是**进程全局**的：`\gdef`、`\global\def` 等会泄漏到
同进程的后续渲染，而 QuickTeX 明确无跨渲染状态（README 移植约定）。因此
每个用例都在**全新 vm 上下文**（`node:vm` `runInNewContext` 语义）里重新
加载 UMD 构建 `pi-app/node_modules/katex/dist/katex.js` 求值——结果与求值
顺序无关。`gen-golden.ts --selftest` 用两种顺序各求值一遍并逐例比对来
验证这一点（当前 9280 例全一致）。

## 再生成

```sh
bun script/quicktex/gen-golden.ts            # 重建 golden.jsonl（打印各来源/错误名分布/耗时）
bun script/quicktex/gen-golden.ts --check    # 再生成并与入库文件逐字节比对，漂移即非零
bun script/quicktex/gen-golden.ts --selftest # 双顺序求值比对（隔离机制验证）
sh script/quicktex/check-tables.sh           # 数据表漂移守卫（tables/*_table.cpp）
```

语料生成依赖 `pi-app/node_modules/katex`（钉 0.19.1）；升级上游版本须同步
重建本目录与 `src/backend/quicktex/tables/`。
