# QuickTeX

KaTeX 0.19.1「TeX → MathML」路径的 C++ 实现，Qt 无关的静态库
（CMake 目标 `steer-quicktex`，公开头 `quicktex/QuickTex.h`）。

它取代原生公式管线里的 vendored `katex-qml.js`：调用面与上游
`katex.renderToString(tex, {output: "mathml", throwOnError: true,
strict: "ignore", displayMode})` 一一对应，输出逐字节一致，由差分金测
（ctest `quicktex`）把关。HTML 布局器（`buildHTML`、`buildCommon`、
`domTree`、`svg`、`delimiter` 等）不在移植范围；`stretchy.ts` 只移植其
MathML 侧（`src/Stretchy.*`）。

## 来源与许可

- 移植自 [KaTeX](https://github.com/KaTeX/KaTeX) v0.19.1（`src/*.ts`），
  上游以 MIT 许可发布，版权 Khan Academy and other contributors。
- QuickTeX 是上游的衍生作品：MIT 许可文本与版权声明原样保留在本目录
  `LICENSE`，随源码与分发走。
- 数据表（`tables/*_table.cpp`）与金测语料由脚本对上游源码求值生成，
  参考实现取 `pi-app/node_modules/katex`（钉 0.19.1，开发期使用，不进原生产物）。

## 目录

```
QuickTex.h               公开 API：Options / ParseError / MathmlElement /
                         renderToTree / renderToMarkup
tables/Tables.h          内置数据表契约；*_table.cpp 为生成物，禁止手改
                         （misc_table.cpp 收 unicodeScripts 的 scriptBlocks、
                         unicodeSupOrSub 的 subsAndSups、stretchy 的
                         stretchyCodePoint）
src/                     解析内核（见下）；函数在 src/functions/，环境在
                         src/environments/
tests/                   quicktex_test.cpp 为差分金测 + 单元测试，其余
                         *_test.cpp 为内核各模块的单元测试
CMakeLists.txt           库与测试目标；源文件按模块显式登记
```

仓库根下的配套件：

```
script/quicktex/         生成器与采集脚本（gen-tables.ts / corpus.ts /
                         gen-golden.ts / check-tables.sh / capture-math-shots.sh）
tests/fixtures/quicktex/ 金测语料 golden.jsonl 与上游 ss_data.yaml
```

内核源文件与上游模块的对应关系：

| 本目录 | 上游（katex/src） |
| --- | --- |
| `src/Text.*` | 无（UTF-8↔UTF-16、JS `Number` 语义与字符串原语、`utils.escape`） |
| `src/Utils.*` | `utils.ts` 的 `getBaseElem` / `isCharacterBox`（字符串原语在 `src/Text.*`） |
| `src/Types.h`、`src/Options.*` | `types/*`、`Style.ts`、`Settings.ts`（MathML 路径所需子集） |
| `src/ParseError.*`、`src/SourceLocation.*`、`src/Token.*`、`src/Lexer.*` | 同名 |
| `src/Units.*`、`src/Unicode.*` | `units.ts`、`unicodeScripts.ts`、`unicodeSupOrSub.ts`、`atoms.ts` |
| `src/Symbols.*`、`src/FontMetrics.*` | `symbols.ts` 查找、`fontMetrics.ts` |
| `src/Stretchy.*` | `stretchy.ts`（MathML 侧；`stretchySvg` / `katexImagesData` / `stretchyEnclose` 不移植） |
| `src/Nodes.*` | `types/nodes.ts`（文件尾部另收 `parseNode.ts` 的节点辅助） |
| `src/Function.*` | `defineFunction.ts`、`defineEnvironment.ts` |
| `src/Macro.*`、`src/Namespace.*`、`src/MacroExpander.*`、`src/CodeMacros.cpp` | `defineMacro.ts`、`Namespace.ts`、`MacroExpander.ts`、`macros.ts` 的函数体宏 |
| `src/Parser.*` | `Parser.ts`、`parseTree.ts`、`strict.ts` |
| `src/mathml/MathMLTree.*`、`src/mathml/BuildMathML.*` | `mathMLTree.ts`、`tree.ts`、`buildMathML.ts`、`buildTree.ts`（mathml 分支） |
| `src/functions/*`、`src/environments/*` | `functions/*.ts`、`environments/*.ts` 的 handler 与 mathmlBuilder |
| `src/QuickTex.cpp` | `katex.ts` 的 renderToString |

每个源文件头部注明对应的上游文件。

## 移植约定

所有内核代码遵守本节；改动约定时同步更新本节。

### 跨文件共享辅助（唯一落点）

曾被多个函数文件各带私有副本的辅助，现各只有一个定义，新增用法直接复用：

- `src/Utils.*`：上游 `utils.ts` 的 `getBaseElem` / `isCharacterBox`。
- `src/Nodes.*` 尾部：上游 `parseNode.ts` 的 `checkSymbolNodeType` /
  `assertCharacterGroup` / `expectedTypeError` / `expectedSymbolTypeError`，
  另有 `kindNameAsText`（`nodeKindName` 的 UTF-16 视图，移植侧便利件）。
- `src/ParseError.*`：`makeError` 的 `const Node &` 重载（上游 ParseError
  构造直接收 ParseNode 的形态，按 `node.loc` 生成位置上下文）。
- `src/Text.*`：JS 字符串原语——`isJsWhitespace` / `jsTrim` /
  `jsNumberToText`、三种互不相同的数字解析 `jsStringToNumber`
  （ECMAScript `Number(string)`）/ `jsParseFloat`（`parseFloat`）/
  `parseDecimal`（`Number(十进制字面量)`，from_chars），以及 ASCII 码元
  判定 `isAsciiLetter` / `isAsciiLower` / `isAsciiDigit`。
- `src/Types.h`：`settingsIsTrusted`（上游 `Settings.prototype.isTrusted`，
  trust 固定 false 恒返回 false）。
- `src/Units.h`：`asciiToText`（`jsNumberToString` 的 ASCII 输出并进
  UTF-16 Text）。

单文件使用的辅助保持文件局部（如 delimsizing 的 `sizeToMaxHeight`、
phantom 的 `buildOrdargument`、char 的 `jsParseInt10`）。

### 语言与规约

- 遵守 `AGENTS.instructions.md` 的 C++23 Minus 子集与 `.clang-tidy` 命名
  （类 CamelCase、函数/变量 camelBack、成员 `m_`、常量 `kCamelCase`）。
  本目录在根 CMake 的严格警告之后加入，`-Wall -Wextra -Wpedantic -Wshadow
  -Wconversion -Wsign-conversion -Werror` 全开。
- 不抛异常、不捕获异常：一切失败经 `std::expected<T, ParseError>` 返回，
  调用方显式判断 `if (!r) return std::unexpected(r.error());`。上游的
  `throw new ParseError(msg, token)` 对应 `return std::unexpected(makeError(msg, token))`。
- 不用 RTTI、`dynamic_cast`、预处理宏表达逻辑。节点类型判断走 `NodeKind`
  标签与 `nodeAs<T>()`。
- 无进程级可变状态：内置注册表与数据表查找结构构建一次后只读；渲染期状态
  全部住在 `Parser` / `MacroExpander` / `Options` 对象里。因此库可重入、
  可在任意线程调用。上游把 `\gdef` 等全局定义泄漏到后续渲染，这里只影响
  当次渲染，是有意的修正。
- TeX 输入不可信（来自模型输出）：保留上游 `maxExpand`（默认 1000）等
  限制；另有嵌套深度硬上限 `kMaxNestingDepth`（1024），超限返回错误而不是
  栈溢出。上游在 JS 里靠 RangeError 兜底，C++ 必须显式防护。

### 文本

- API 边界 UTF-8（`std::string` / `std::string_view`），孤代理项按 WTF-8
  编解码（JS 字符串是任意 UTF-16 码元序列；错误上下文窗口按码元截断输入，
  会把 astral 字符的代理对切成两半，所以确实会出现）；内核一律 UTF-16：
  `using Text = std::u16string; using TextView = std::u16string_view;`，
  字面量 `u"…"`。这样长度、切片、位置、代理对语义与上游 JS 字符串逐一致。
- 需要按码点判断时用 `src/Text.h` 的辅助函数（取码点、UTF-16↔UTF-8）。
- 上游正则逐处改写为显式的码元扫描，不引入正则引擎。写法以「与上游逐字符
  等价」为准，不简化语义。
- 上游 `Number` 转字符串（MathML 属性里的尺寸数值）必须走
  `jsNumberToString(double)`（ECMAScript `Number.prototype.toString` 语义），
  不得用 `std::to_string` / `std::format`。
- 上游 `utils.escape` 对应 `escapeMarkup(TextView)`：`& < > " '` →
  `&amp; &lt; &gt; &quot; &#x27;`。

### 错误与位置

- `ParseError`（见 `QuickTex.h`）是唯一的错误类型。`makeError(TextView rawMessage)`
  与 `makeError(TextView rawMessage, const Token&)` 按上游 `ParseError.ts`
  生成 `message`（含 `"KaTeX parse error: "` 前缀与位置上下文）以及
  `position` / `length`。
- `SourceLocation { std::shared_ptr<const Text> input; int start; int end; }`
  持有输入文本的共享所有权：上游的 loc 引用 lexer 对象，而宏体展开用的是
  临时 lexer，在 JS 里靠 GC 存活。`Token` 持 `std::optional<SourceLocation>`，
  另有 `noexpand` / `treatAsRelax` 标志与 `range()`。
- 上游 `handleStrict` 在 `strict: "ignore"` 下无副作用，一律不移植其告警。

### 解析器（src/Parser.*）

- 可抛错方法全部返回 `std::expected<…, ParseError>`；`AnyParseNode | null`
  对应可空 `NodePtr`（空指针即上游 null，非错误）。`fetch()` 返回 lookahead
  token 的拷贝（上游返回对象引用、consume 后靠 GC 保活；拷贝等价且免除悬垂）。
  失败传播写作 `return propagate(result);`——与
  `return std::unexpected(result.error());` 等价，经 sret 转发避免未优化
  构建下每个调用点的临时对象堆进递归帧。
- `parseRegexGroup(regex, modeName)` 以谓词取代正则对象：谓词作用于「累积
  文本 + 下一 token」整体，语义同 `regex.test`；颜色/尺寸/URL 的上游正则在
  `Parser.cpp` 内逐一改写为显式码元扫描（含 6 位十六进制补 `#`、URL 的
  `\x → x` 限定集换义）。
- 嵌套深度硬上限 `kMaxNestingDepth`（1024）按**同时活跃的受护递归帧总数**
  共享计数，入口为 parseGroup 的 `{`/`\begingroup` 分支、parseFunction、
  parseArgumentGroup、subparse 与 parseAtomScript。限值触及深度随链形而异：
  纯花括号嵌套 1024 层可用（金测 1000 层用例通过），`x^{` 混合链每层耗 2 个
  受护帧、约 512 层触及限值——后者是栈安全的有意截断（上游靠 JS 引擎
  RangeError 兜底，C++ 会栈溢出；金测最深 `^{` 链仅 12 层）。
- 为把逐层栈开销压进限值（未优化构建的实测值：花括号链 ≈3.1 KB/层、
  `x^{` 链 ≈4.8 KB/层，限值内最坏总占用 ≈3.2 MB < 4 MB；在递归链的帧上加
  局部变量时须复测这份预算），parseAtom 的脚本轮次
  （`parseAtomScript`）、花括号组体（`parseBracedGroup`）、非花括号路径
  （`parseNucleusOrFunction`）与 parseGroupOfType 的重分支
  （`parseHboxArg` / `parseRawArg` / `parsePrimitiveArg`）独立成帧，递归链
  上只保留窄帧；拆分是纯代码移动，行为与上游逐行对应。
- `formLigatures(NodeList *)` 按工程规约（禁非 const 引用参数）传指针原位
  修改；合并产生的 textord 一律 text 模式、loc 为合并区间，与上游一致。
- parseTree 不移植上游对 `macros.current` 的三处 `delete`（`\df@tag` /
  `\current@color` / `\color`）：QuickTeX 的 Namespace 每渲染新建且 current
  初始为空（`Settings.macros` 不移植），delete 是无操作；`\df@tag` 的 tag
  包装按上游保留。

### 基础类型

- `enum class Mode { Math, Text }`；`enum class ArgType { Color, Size, Url, Math,
  Text, Hbox, Raw, Primitive, Original }`（`Original` 即上游的 `undefined`）；
  `enum class AtomFamily { Bin, Rel, Open, Close, Punct, Inner }`；
  `enum class MathClass { Ord, Bin, Op, Rel, Open, Close, Punct, Inner }`。
- `struct Measurement { double number; Text unit; }`。
- `Settings` 固化为现用值（`displayMode` 由入口 `quicktex::Options` 传入；
  `maxExpand = 1000`、`maxSize = Infinity`、`trust = false`、
  `colorIsTextColor = false`、`globalGroup = false`），字段名随上游。
- **Style**：上游 `Style.ts` 是 8 个实例（4 size × cramped）的类，`cramp()`/
  `sup()` 等返回另一实例且 cramped 变体参与恒等比较，压不成 4 值枚举。
  这里是 8 值枚举 `enum class Style { Display, DisplayCramped, Text,
  TextCramped, Script, ScriptCramped, ScriptScript, ScriptScriptCramped }`，
  换级方法移植为常量自由函数 `styleSup/styleSub/styleFracNum/styleFracDen/
  styleCramp/styleText/styleIsTight` 与 `styleId/styleSize/styleCramped`，
  另有 `kDisplayStyle` 等四个上游导出实例常量。
- **TexOptions**（上游 `Options.ts`）：因公开头 `quicktex/QuickTex.h` 的
  `quicktex::Options`（渲染入参 `displayMode`）占用了 `Options` 之名，内核
  排版选项类改名 `TexOptions`，成员与 `havingStyle`/`havingSize` 等 helper
  名一律随上游；`strict` 固定 ignore 不设字段；`fontMetrics()` 返回按字号级
  的只读共享 `FontMetricsData`（`getGlobalMetrics` 对应 `globalMetrics(size)`）。
- 入口 `quicktex::Options` 与内核 `TexOptions` 的换算随上游 `buildTree` 的
  `optionsFromSettings`：`TexOptions::fromSettings(displayMode, maxSize,
  minRuleThickness)`。

### 解析节点

- `Nodes.h`：`struct Node { NodeKind kind; Mode mode; std::optional<SourceLocation>
  loc; }` 是唯一具体基类；每个节点类型一个派生结构体，带
  `static constexpr NodeKind kKind`，字段名随上游（camelCase）。
  `NodeKind` 的枚举名是上游 `type` 字符串的 PascalCase 形式
  （`"genfrac"` → `Genfrac`、`"leftright-right"` → `LeftrightRight`、
  `"xArrow"` → `XArrow`），`nodeKindName(NodeKind)` 返回上游字符串。
- `using NodePtr = std::unique_ptr<Node>; using NodeList = std::vector<NodePtr>;`。
  上游的 `AnyParseNode | null` 对应可空的 `NodePtr`。
- `template <class T> T* nodeAs(Node* n)` 与 `const` 版本：`kind` 不符返回
  `nullptr`（上游 `assertNodeType` 的调用点在语义上保证类型，直接解引用）；
  `isNode<T>(const Node*)` 对应 `node.type === "…"` 判断。
- 符号类节点共用基类 `SymbolNode : Node { Text text; }`，派生
  `MathOrdNode`（`mathord`）、`TextOrdNode`（`textord`）、`SpacingNode`
  （`spacing`）、`AccentTokenNode`（`accent-token`）、`OperatorTokenNode`
  （`op-token`）、`AtomNode`（`atom`，另有 `AtomFamily family`）。

### 注册表

- 上游靠模块 import 的副作用做全局注册；这里改为显式装配：
  每个 `src/functions/*.cpp`（及 `src/environments/*.cpp`）暴露
  `void registerXxx(Registry&)`，内容就是上游该文件的 `defineFunction` /
  `defineFunctionBuilders` / `defineEnvironment` 调用，逐项照搬参数。
  `src/functions/Registers.h` 按 `functions.ts` 的 import 顺序声明全部
  register 函数（`environments/cd.ts` 按其 import 位置在列），`environments.ts`
  的 import（`array.ts`）在其后；`builtinRegistry()` 按同一顺序调用（后定义
  覆盖先定义的语义随顺序保留）。
- `Registry`：`const FunctionSpec* function(TextView name) const`、
  `const MathmlBuilder* mathmlBuilder(NodeKind) const`、
  `const EnvironmentSpec* environment(TextView name) const`。
- `Handler = std::function<std::expected<NodePtr, ParseError>(FunctionContext&,
  NodeList& args, std::vector<NodePtr>& optArgs)>`；`optArgs` 的缺省项是空
  `NodePtr`。`MathmlBuilder = std::function<std::expected<MathmlChild,
  ParseError>(const Node&, const TexOptions&)>`——上游 mathmlBuilder 在不变量
  被破坏时抛 ParseError（如 `"Got group of unknown type"`），这里经 expected
  返回，调用方必须检查（上游 htmlBuilder 不移植，HTML 路径不在范围）。
- `normalizeArgument`、`ordargument`（`defineFunction.ts`）在 `Function.h`。

### 宏系统

- `src/Macro.*` 对应上游 `defineMacro.ts`：`MacroDefinition` 是 `Text`
  （字符串体）/ `MacroExpansion` / `MacroFunction` 的 variant；函数体宏签名
  `std::expected<MacroFunctionResult, ParseError>(MacroExpander &)`（返回
  字符串体或已展开体）。`builtinMacros()` 合成 `tables::stringMacros()` 与
  函数体宏（移植在 `src/CodeMacros.cpp`，经 `findCodeMacro` 查表，共 20 个，
  即 `tables::codeMacroNames()`）为内置宏总表，构建一次后只读。
- `src/Namespace.*` 对应 `Namespace.ts`：撤销栈式分组作用域。偏离：上游
  `Settings.macros`（跨渲染全局宏层）不移植——每个 Namespace 的 current 层
  初始为空，`\gdef` 等全局 set 只写本渲染的 Namespace 对象（见「语言与
  规约」的无进程级状态约束）。`get` 返回值拷贝：上游值引用在后续 set 覆盖
  槽位时会变值，拷贝才与其取值语义一致。
- `src/MacroExpander.*` 对应 `MacroExpander.ts`，方法逐一对应；上游可抛
  ParseError 的路径改为 `std::expected`：`expandOnce` 的 number|false 对应
  `std::optional<int>`（nullopt = false），`scanArgument` 的 Token|null 对应
  `std::optional<Token>`，`expandMacro`/`expandMacroAsText` 的 …|undefined
  对应 `std::optional<…>`；`endGroup`/`consumeSpaces`/`countExpansion` 等
  返回 `std::expected<void, ParseError>`。上游 `_getExpansion` 私有化为
  `getExpansion`：字符串体在此用临时 `Lexer` 词出（numArgs 由剥 `"##"` 后的
  `"#1…#n"` 推导、token 逆序），token 的 loc 经 shared_ptr 保活宏体文本
  （见「错误与位置」）。上游 `implicitCommands` 暴露为
  `isImplicitCommand(name)`。
- 函数体宏的有意偏离（对齐 0.19.1 实测行为）：
  - `\message` / `\show` 上游走 console.log，`\errmessage` 走 console.error
    （0.19.1 并不抛错）；C++ 内核无日志器（Qt 无关），三者只消费参数、
    展开为空、不产生输出。
  - 宏体占位符 `#k` 越过 numArgs 时，上游因 `args[k] === undefined` 抛
    TypeError（非 ParseError）；这里归一为
    `ParseError("Not a valid argument number")`。
- 宏系统单元测试：`tests/macro_test.cpp`（ctest `quicktex_macro`，Qt 无关）。

### MathML 树

- 上游 `MathDomNode` 多态基类（`MathNode`/`TextNode`/`SpaceNode`/
  `DocumentFragment`）在这里用**值语义递归 variant** 承载：
  `MathmlChild = std::variant<MathNode, TextNode, SpaceNode, DocumentFragment>`
  （`MathDomNode` 为其别名）。SpaceNode 与 DocumentFragment 是上游
  mathmlBuilder 的实际返回型（`\kern`、`\operatorname`、`makeFragment` 等），
  必须入列；递归经 `vector<未完成类型>` 成员实现（标准允许，
  `MathmlChild` 在四型之后补全，依赖该处的成员/方法定义次序）。
- `MathNode`：`MathNodeType type`、有序属性（`setAttribute` 原位替换）、
  `classes`（`addClass`）、`std::vector<MathmlChild> children`；
  `TextNode`：`Text text`；`SpaceNode`：宽度可映射 Unicode 空格时带
  `character`；`DocumentFragment`：仅 children。
- 序列化严格照 `mathMLTree.ts` 的 `toMarkup()`：属性名与值都过
  `escapeMarkup`，属性顺序即插入顺序，`class` 属性写作 ` class ="…"`
  （等号前空格是上游原样），`createClass` 过滤空 class；
  `SpaceNode` 带 character 时输出 `<mtext>…</mtext>`（character 不转义），
  否则 `<mspace width="…"/>`（经 `makeEm`）。
- `toMathmlElement(const MathNode&)` 转公开 UTF-8 结构树：DocumentFragment
  子节点上提（与 toMarkup 拼接一致）；classes 折叠为最后一个 `"class"`
  属性；文本子节点保留原文（不转义）。

### MathML 构建（buildMathML.ts 的移植）

- 上游导出逐函数对应：`makeText`（options? 以可空指针表达）、`makeRow`、
  `getVariant`（返回 `std::optional<Text>`，nullopt 即上游 null）、
  `buildExpression` / `buildExpressionRow` / `buildGroup`；`buildMathML`
  返回 `std::expected<MathNode, ParseError>`（上游经 throw 冒泡到
  renderToString，这里走错误通道）。返回值是 `<math>` 元素本体；上游外层
  `<span class="katex|katex-mathml">` 由 QuickTex.cpp 胶水按
  `isMathMLOnly` 组装，本函数不消费该参数。
- `buildGroup` / `buildExpression` / `buildExpressionRow` 各有两个重载：
  显式 `Registry` 参数的主形态（根组装与测试装配用）与经
  `builtinRegistry()` 转发的便捷重载——函数文件 mathmlBuilder 里的递归
  调用走便捷重载，对应上游的全局 `_mathmlGroupBuilders` 查找。未注册的
  节点类型报上游的 `Got group of unknown type: '…'`。
- mathord / textord / atom / spacing / ordgroup 的 mathmlBuilder 在
  `src/functions/symbolsOrd.cpp` / `symbolsOp.cpp` / `symbolsSpacing.cpp` /
  `ordgroup.cpp`（上游同名文件只登记 builders、无 handler；htmlBuilder
  不移植）。

## 构建与测试

```sh
cmake --build build --target steer-quicktex quicktex_test quicktex_macro_test \
  quicktex_parser_test quicktex_build_test -j 8
ctest --test-dir build -R quicktex --output-on-failure
```

## 再生成

升级上游版本或发现表漂移时：

```sh
bun script/quicktex/gen-tables.ts            # 重建 tables/*_table.cpp
sh script/quicktex/check-tables.sh           # 再生成并与入库结果比对，零 diff
bun script/quicktex/gen-golden.ts            # 重建金测 golden.jsonl
bun script/quicktex/gen-golden.ts --check    # 再生成并与入库结果比对
```

## 截图采集

`sh script/quicktex/capture-math-shots.sh build <输出目录>` 在当前仓库树的
构建产物上跑数学台架并汇总 PNG，供改动前后逐字节比对。
