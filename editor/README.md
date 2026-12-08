# @steer/editor

**CM6 依赖闸门与命名空间收口**——本包只做两件事：`@codemirror/*` 全仓唯一
声明点（exact pin），与子路径直通导出（与原包名 1:1 映射：`@steer/editor/state`
⇔ `@codemirror/state`……）。**不提供任何编辑器抽象**；app 源码用到的仍是
原始 CM6 API，只是 import 换了命名空间。

## 为什么存在

历史上 pi-app 与 codespace-app 各自声明 CM6 依赖，bun hoist 单实例下任一端
单独 bump 会造出双实例——`EditorView` 等类身份/类型冲突，直接打崩另一包的
typecheck 与测试，靠「bump 须两端同 PR 同步」的人工纪律维持。收口后双实例
从结构上不可能：CM6 八件只落在本包的 node_modules，任何 workspace 源码绕过包
直连 `@codemirror/…` 解析即失败；`src/alignment.test.ts` 把「exact pin + 全仓
workspace package.json 零 CM6 声明」（递归扫描，排除本包与
node_modules/dist/build）机械化成门禁（AGENTS.md 红线条目同口径）。

## 子路径

| 子路径 | 透传自 |
|---|---|
| `@steer/editor/state` | @codemirror/state |
| `@steer/editor/view` | @codemirror/view |
| `@steer/editor/commands` | @codemirror/commands |
| `@steer/editor/autocomplete` | @codemirror/autocomplete |
| `@steer/editor/language` | @codemirror/language |
| `@steer/editor/search` | @codemirror/search |
| `@steer/editor/language-data` | @codemirror/language-data |
| `@steer/editor/theme-one-dark` | @codemirror/theme-one-dark |

## bump 纪律

只动本包一个 package.json（exact pin 对齐），一个 PR；`bun test`（alignment
守卫）+ 两 app 的 typecheck/test 全绿即可。升级 CM6 新包（如 language 系新
成员）时同步扩子路径与本台账。

## 成员依赖台账（许可审计事实面）

| 依赖 | 版本（exact pin） | 许可 | 用途 |
|---|---|---|---|
| @codemirror/state | 6.7.6 | MIT | EditorState / Compartment / Prec |
| @codemirror/view | 6.43.14 | MIT | EditorView / theme / keymap / placeholder |
| @codemirror/commands | 6.11.1 | MIT | defaultKeymap / history / indentWithTab |
| @codemirror/autocomplete | 6.20.3 | MIT | composer 补全（suggest widget、键盘道） |
| @codemirror/language | 6.13.1 | MIT | 语法高亮基座 / indentUnit / bracketMatching |
| @codemirror/search | 6.7.3 | MIT | 搜索面板 / highlightSelectionMatches |
| @codemirror/language-data | 6.5.2 | MIT | 语言描述表（懒加载 grammar） |
| @codemirror/theme-one-dark | 6.1.3 | MIT | oneDark 主题（codespace 暗色） |

消费方：pi-app（composer 内核，autocomplete 组合）、codespace-app（文件编辑
器，language/search 组合）。
