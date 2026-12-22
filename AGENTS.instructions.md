# Steer 工程规约（AGENTS.instructions.md）

> 本文件是仓库唯一的工程规约事实源（聚合原 C++/QML 工程规约与 QML lint 豁免注记）。
> 所有 agent 编码、评审、门禁与合并前必须先遵守本文件；`AGENTS.md` 对此具有强制要求。
> 历史 QML 迁移计划与审计说明已移除，不再作为规约或验收依据。

# C++ & QML 工程规约（Strict C++23 Subset）

> 适用范围：本仓 One 级 C++ 目标（`src/backend/`、`src/thinking/`、根级测试/台架目标）与 `Steer/`、`script/` 下的 QML 源。`third_party/`、FetchContent/vcpkg 依赖等外来源码不受本规约约束（通过 CMake SYSTEM include 隔离警告）。
>
> `libs/quickmirror/` 是本仓自研的编辑器底座（原隔离 spike，完成后搬回本仓），**不是外部拷贝库**；其 Core 层移植自 CodeMirror 6 的部分按 MIT 要求在 `src/core/NOTICE` 保留出处。它是本仓代码，原则上受本规约约束，但现有代码风格（大括号换行、`const T&` 紧贴）与本仓 `.clang-format` 不同，在一次性格式化基线落地前，clang-format / clang-tidy 暂对其豁免（见 `script/lint-cpp.sh` 与 `.clang-tidy` 的 `ExcludeHeaderFilterRegex`）；修改该目录时沿用其现有风格，不混入功能 MR 做全量重排。Web 子应用（`pi-app/`、`framework/`、`subapps/` 等 TypeScript/JS 工程）按各自工程规范执行，不适用第 3.4 条 QML 约束。

本规约是目标状态；存量债务按模块迁移。凡本规约允许的例外，**必须收口在本文列出的隔离边界内**，业务代码中不得散落 `// NOLINT`、全局宏开关或个人风格豁免。

---

## 1. 自动化工具链

### 1.1 CMake 编译配置

仓库根 `CMakeLists.txt` 与 `src/thinking/CMakeLists.txt` 统一：

- 标准：**C++23**，`CMAKE_CXX_STANDARD 23`、`CMAKE_CXX_STANDARD_REQUIRED ON`、`CMAKE_CXX_EXTENSIONS OFF`。
- 导出 `CMAKE_EXPORT_COMPILE_COMMANDS ON`，供 `clang-tidy` 与编辑器使用。
- 严格警告（仅项目目标，经 `cmake/SteerStrictWarnings.cmake` 统一施加，第三方/依赖目标不施加）：
  - GCC/Clang：`-Wall -Wextra -Wpedantic -Wshadow -Wnon-virtual-dtor -Wold-style-cast -Wcast-align -Woverloaded-virtual -Wconversion -Wsign-conversion -Werror`
  - MSVC：`/W4 /permissive- /WX`
- 所有第三方头文件目录（FetchContent、vcpkg、quickjs、tree-sitter、ghostty-vt）对消费方必须标记为 `SYSTEM`，不得让第三方头文件警告污染项目门禁。
- 门禁：项目自身源码在 `-std=c++23` 下零警告（`-Werror` 已启用）。

**异常与 RTTI**：不关闭例外、不关闭 RTTI（Qt MOC/QML、vcpkg 依赖需要）。项目业务逻辑不得用 C++ 异常做控制流；优先 `qobject_cast`（Qt MOC 元数据）而非 `dynamic_cast`；`dynamic_cast` 仅允许出现在测试或第三方边界。

### 1.2 `.clang-format`

根目录 `.clang-format` 以 Google 风格为基线，结合本仓既有 Qt 风格做如下固定项：

- `IndentWidth: 4`、`ColumnLimit: 100`
- `PointerAlignment: Right`、`ReferenceAlignment: Right`（Qt 惯例：`QObject *parent`、`const QString &text`）
- `AccessModifierOffset: -4`（类成员 4 空格缩进、`public:`/`private:` 顶格，与现有头文件一致）
- `ReflowComments: false`（保留中文注释既有换行）
- `SortIncludes: CaseSensitive`
- `Standard: Latest`：当前 clang-format（21/22）不接受 `Standard: c++23` 枚举，用 `Latest` 代表最新 C++ 标准；升级工具后若支持 `c++23` 再改回。

只对本次改动行执行格式化；全仓一次性格式化必须单独提交，不混入功能 MR。当前已完成一次性格式化基线（`src/`、`Steer/thinking/`、`script/`、`tests/` 共 248 个 C++/ObjC++ 文件，独立 style 提交），后续 MR 不得重排无关文件。

### 1.3 `.clang-tidy`

根目录 `.clang-tidy` 落实“C++23 Minus”静态检查：启用 `bugprone-*`、`cppcoreguidelines-*`、`google-*`、`modernize-*`、`performance-*`、`readability-*`，保留关键正确性与安全诊断；按下文有依据地排除纯风格偏好、Qt/FFI 结构冲突与工具误报项（含原始规约的 `easily-swappable-parameters`、`owning-memory`、`reinterpret-cast`、`magic-numbers`、`identifier-length`、`use-trailing-return-type`、`google-readability-todo`）。

相对原始规约的配置修正（属于工具正确性修正与有依据的冲突排除，不改变规则意图）：

- `HeaderFilterRegex` 改为匹配项目仓内绝对路径：`.*/(src/(backend|thinking/src|thinking/tools)|Steer/thinking|tests/support)/.*`
- 增加 `ExcludeHeaderFilterRegex: .*/(build|third_party|libs/quickmirror|node_modules|_deps|vcpkg_installed)/.*`
- 常量命名：clang-tidy 的枚举值不接受 `kCamelCase`，用组合配置实现同一语义：`ConstantCase: CamelCase` + `ConstantPrefix: k`。
- 命名规则目标状态为类/结构体 `CamelCase`、函数/变量 `camelBack`、成员 `m_` 前缀、常量 `kCamelCase`；`src/thinking/src/harness` 的存量命名迁移单独作为机械提交，迁移前不以命名诊断作为门禁（对应 `-readability-identifier-naming`，目标配置保留在 `CheckOptions`）。
- 排除项均逐条写在 `.clang-tidy`，理由归组如下：
  - 纯风格/噪声高且与既有风格冲突：`readability-braces-around-statements` / `google-readability-braces-around-statements`（单语句无括号既有风格）、`readability-implicit-bool-conversion`、`readability-uppercase-literal-suffix`、`readability-math-missing-parentheses`、`readability-named-parameter`、`readability-use-concise-preprocessor-directives`、`readability-isolate-declaration`、`readability-convert-member-functions-to-static`、`readability-avoid-nested-conditional-operator`、`modernize-use-nodiscard`、`modernize-use-designated-initializers`、`modernize-use-auto`、`modernize-use-ranges`、`modernize-return-braced-init-list`、`modernize-raw-string-literal`。
  - Qt/QML/ObjC++/低层 C 与 FFI 结构性冲突：`cppcoreguidelines-pro-bounds-*`、`cppcoreguidelines-avoid-c-arrays` / `modernize-avoid-c-arrays`、`cppcoreguidelines-pro-type-vararg`（`qDebug`/Qt C API）、`cppcoreguidelines-pro-type-union-access`、`cppcoreguidelines-special-member-functions`、`cppcoreguidelines-pro-type-static-cast-downcast`（QSGNode/QSGMaterial/QSGMaterialShader 非 QObject 场景图热路径，契约保证派生类型；规约禁止业务层 `dynamic_cast`，按 Qt 场景图惯例 `static_cast`）、`cppcoreguidelines-non-private-member-variables-in-classes`、`cppcoreguidelines-avoid-non-const-global-variables`、`cppcoreguidelines-avoid-do-while`、`performance-enum-size`、`google-default-arguments`（Qt API 默认参数）、`readability-redundant-access-specifiers`（Qt MOC 的 `public slots:` / `private Q_SLOTS:` 虽与当前访问级相同，但宏语义决定元对象槽注册，不能删）、`google-runtime-int`、`performance-unnecessary-value-param`、`bugprone-exception-escape`（Qt 回调/析构契约；异常隔离见 BND-SYS）、`modernize-deprecated-headers`（C/FFI 头文件必需）、`performance-no-int-to-ptr`（BND-FFI 整数 opaque 令牌编解码所需的 `reinterpret_cast`）。
  - 工具/测试结构冲突：`readability-inconsistent-declaration-parameter-name`（Qt MOC 为 `.cpp` 内 `Q_OBJECT` 自动生成的信号定义参数名为 `_t1`，必然误报）、`readability-function-size` / `google-readability-function-size`（selftest 分组入口按场景顺序聚合，超阈值不是正确性缺陷）、`readability-function-cognitive-complexity`（结构重构项而非清理项）。
  - 已有等价机制：`cppcoreguidelines-owning-memory`、`cppcoreguidelines-pro-type-reinterpret-cast`（由 BND-QT-OWNERSHIP / BND-FFI 守卫与隔离边界约束）。
- 现有排除的原始规约项（不做全仓机械改造）：`bugprone-easily-swappable-parameters`、`cppcoreguidelines-avoid-magic-numbers`、`modernize-use-trailing-return-type`、`google-readability-todo`、`readability-magic-numbers`、`readability-identifier-length`、`modernize-use-std-print`（Linux GCC 13 无 `<print>`，Qt 层用分类日志）。
- 根 `script/lint-cpp.sh` 对 `main...HEAD` 与工作区变更文件执行上述 clang-format/clang-tidy 门禁；一次性格式化基线与存量诊断清理已落地，后续改动不得新增诊断。
- 生成数据的 clang-tidy 例外（唯一一条，2026-12 经 User 裁定）：`src/backend/quicktex/tables/font_metrics_table.cpp` 不执行 clang-tidy，clang-format 照常校验。它是 `script/quicktex/gen-tables.ts` 对 KaTeX 0.19.1 上游源码求值的产物，数值是上游字体度量的原值；`modernize-use-std-numbers`（`DiffThreshold` 默认 0.001）会把与数学常数相差不到千分之一的数值字面量报为「应改用 `std::numbers`」（现有 49 处，如 `0.69224` 近似 `ln2`），而这些是字体设计数据，替换会破坏与上游的逐字节一致。同目录其余生成表（`symbols` / `macros` / `unicode` / `misc`）不触发该检查，照常受检。新增例外须在 `script/lint-cpp.sh` 的 `is_exempt_from_clang_tidy` 中登记并在本条写明理由，不得扩大到其他文件或放宽阈值。

### 1.4 `qmllint`

- `.qmllint.ini` 是既有确定性门禁配置（Qt 6.12.1 定档、`MaxWarnings=0`、`OnlyExplicitCategories=true`），**不得覆盖或放宽**；新增 QML 告警类别需显式评审后加入。
- `script/lint.sh` 是唯一 qmllint 入口（包含 `qmldir` 生成副本、台架 QML 扩面、host 边界守卫、surface dispatch 守卫）；CMake 暴露 `lint-qml` 自定义目标包装该脚本，不另造重复流程。
- `script/check-qml-js-hygiene.py` 是 QML/JS 卫生守卫：禁止 `Steer/` 下新增白名单外独立 `.js`，禁止改动中新增 `property var`（仅 `required property var modelData` 与注释标注 `BND-1` / `qml-var-exempt` 的已评审边界例外）、`var` 声明或超过约 10 行的内嵌 JS 函数；`make lint`、pre-commit 钩子与 CI 均执行。

### 1.5 C++ 工具链检查入口

`script/lint-cpp.sh` 面向**变更文件**执行：
- `clang-format --dry-run --Werror` 校验格式；
- `clang-tidy -p build` 校验静态分析（需要已配置的 `build/compile_commands.json`）。

工具路径自动发现 LLVM 22（Homebrew `llvm@22`、PATH、`/usr/lib/llvm-22`，`clang-format` 最后以 `xcrun` 兜底）；也可用环境变量 `CLANG_TIDY` / `CLANG_FORMAT` 覆盖。默认比较基线为 `main`（加工作区/未跟踪改动）；`LINT_CPP_BASE=<rev>` 用于 CI 推送区间或 `script/audit-main.sh <base>` 审计 main 递进。

门禁入口统一收口：
- `make lint` 依次运行边界守卫、`script/lint.sh`（qmllint）、`script/check-qml-js-hygiene.py`、`script/lint-cpp.sh`；
- `sh script/install-hooks.sh` 安装 pre-commit / pre-merge-commit 钩子（共享 `.git/hooks`），提交时对暂存 C++/QML 变更自动跑对应门禁；禁止 `--no-verify` 绕过；
- CI Linux/macOS 两腿对推送区间（`event.before` 或 PR base）运行 `script/lint-cpp.sh` 与 QML/JS 卫生守卫；`make audit-main` 用于本地复核其他 agent 合入 main 的增量，发现违规立即修复。

---

## 2. “C++23 Minus” 语言子集

把 C++23 当作 **“带命名空间、RAII、强类型、`std::expected` 和轻量泛型的 C”**。隐式、晦涩、危险的 C++ 特性禁止使用。

### 2.1 允许并鼓励

- **`std::expected<T, E>` / `std::optional<T>`**：可恢复错误与可空返回的标准表达，取代异常和输出参数错误码。
- **`std::span<T>` / `std::string_view` / `QStringView`**：非拥有、零拷贝的连续数据与字符串视图。
- **`std::format`**：类型安全的字符串格式化。`std::print` / `std::println` 仅在工具链提供 `<print>` 的纯 C++ 目标中使用（当前 Linux CI 为 GCC 13，libstdc++ 无 `<print>`；Qt 应用侧统一用 `qCDebug` / `qCWarning` 等分类日志）。
- **`std::unreachable()`**：穷尽 `enum class` 的 `switch` 默认分支使用。
- **指定初始化器**：`{ .field = value }`。

### 2.2 严格禁止（隔离边界例外见 2.4）

1. **禁止用 C++ 异常做业务控制流**：禁止 `throw`；禁止在业务逻辑内 `try/catch`。系统/标准库/第三方 API 可能抛出的边界调用统一经隔离的系统调用适配层转换为 `std::expected` 或错误返回值（见 2.4）。
2. **禁止协程**：`co_await` / `co_yield` / `co_return`。异步用 Qt 信号槽状态机、`QFuture`/线程池或既有 worker 事件循环。
3. **禁止复杂模板元编程与 `deducing this` 技巧**：禁止 SFINAE、复杂 `std::enable_if`、递归可变参数模板、CRTP 形式的 C++23 explicit object parameter、复杂 `concept` 层级。模板保持简单直接。
4. **禁止 C++20/23 Modules**：不用 `import` / `.ixx`；统一 `#include` + `#pragma once`。
5. **禁止多重实现继承**：最多继承一个具体基类（如 `QObject`）；多重继承仅允许纯抽象接口（全纯虚、零数据成员）。
6. **禁止自定义运算符重载**：除值类型比较 `==` / `<=>`、`QDebug` 日志流、以及标准库辨识的 RAII deleter/functor 外，不重载运算符。
7. **禁止 C 风格转换与 `reinterpret_cast`**：使用 `static_cast` 或 `qobject_cast`；仅允许在隔离的 FFI/字节缓冲边界使用 `reinterpret_cast`。
8. **禁止非 const 引用参数 `T&`**：输出/输入输出参数显式传指针 `T*`；只读输入按值（基本类型/视图）或 `const T&` 传递。仅 Qt 虚函数 override、第三方回调签名以及运算符等强制签名例外。
9. **禁止用预处理宏表达逻辑/常量**：用 `constexpr`、`consteval`、`enum class`、inline 函数代替 `#define`。Qt 强制宏（`Q_OBJECT`、`Q_PROPERTY`、`Q_SIGNAL`、`Q_SLOT`、`QML_ELEMENT` 等）除外。

### 2.3 内存与所有权

1. **显式所有权**：
   - 非 `QObject` 堆对象必须用 `std::unique_ptr<T>`；`std::shared_ptr` 仅在确有跨线程/异步共享生命周期且无法以所有权转移表达时使用（集中说明并收口在生命周期管理边界）。
   - `QObject` 派生类遵循 Qt 父子对象树，或无 parent 时由 `std::unique_ptr` 管理；禁止把 `std::shared_ptr` 与 `QObject` parent 所有权混用。
2. **RAII 一切**：业务逻辑禁止裸 `new` / `delete`；`new ChildObject(this)` 立即挂 parent 的 QObject 场景、以及 FFI/JS opaque 所有权移交是仅有的隔离例外（见 2.4）。

### 2.4 隔离边界（唯一允许例外的地方）

所有例外必须满足：**在边界单元内集中实现、对外暴露符合规约的安全接口、业务层调用时看不出例外**。禁止在调用点用注释/NOLINT 逐个打补丁。

| 边界 ID | 隔离位置 | 允许项 | 对外形态 |
| --- | --- | --- | --- |
| BND-SYS | `src/thinking/src/harness/boundary/` 与 `src/backend/boundary/system.h`（QuickIdea 应用侧） | `try/catch` 包裹标准库/第三方可能抛异常构造（`std::thread`、`std::jthread`、`std::future::get`、simdjson 等）；`std::system_error` / `std::future_error` 转换 | 返回 `std::expected<T, E>` 或 `bool` + 错误枚举；头文件不暴露异常细节 |
| BND-FFI | 与 C/QuickJS/OS ABI 直接交接的适配器文件（如 QuickJS opaque/finalizer 封装、`reinterpret_cast` 到 C 缓冲/ghostty-vt 适配） | `reinterpret_cast`、与 FFI 生命周期绑定的裸 `new`/`delete`、`JS_SetOpaque`/finalizer 释放 | 对上层只暴露 RAII 句柄/回调/`std::expected`；文件或函数标注 `BND-FFI` 注释 |
| BND-QT-OVERRIDE | `src/backend/terminal/TerminalRenderer.cpp` 等实现 Qt 虚函数的适配类 | 非 const 引用参数（必须带 `override` 且签名由 Qt 决定） | 仅 override 签名本身；内部 helper 不用 `T&` 输出参数 |
| BND-LOG | Qt 日志适配处 | `std::print` 不在 Qt 应用代码直接使用；工具链支持 `<print>` 的纯 C++ CLI 目标可用 | Qt 层用 `qCDebug`/`qCWarning`；纯 C++ 层用 `std::format` |
| BND-QT-OWNERSHIP | `src/backend/boundary/qt_ownership.h`（`createQt<T>(args...)`） | Qt/QML 以裸所有权指针交接的创建面：QObject 父子节点、QML 单例 `create` 返回、QAccessible 工厂、QSG 场景图节点/材质/着色器/几何、QMimeData 剪贴板交接 | 业务代码只调用 `createQt<T>`；非 Qt 所有权成员一律 `std::unique_ptr` / `std::make_unique`（如 `SystemNotifier::Impl`、`SidecarProcess::m_runtime`、`TerminalFrameNode` 材质） |

BND-SYS 的落地载体是 `src/thinking/src/harness/boundary/system.{h,cpp}` 与 `src/backend/boundary/system.h`：`invokeCatching` 把异常转换为 `std::expected`（两处独立静态库各自收口同一模板），`invokeNoThrow` 用于 C/JS/Qt 回调边界，`startThread` 包装 `std::thread`/`jthread` 创建失败。

BND-FFI 当前落地载体：`src/thinking/src/harness/boundary/qjs.h`（QuickJS opaque / runtime opaque / context opaque 仅经此访问，unique_ptr/shared_ptr 所有权在边界内移交与回收）与 `src/thinking/src/harness/boundary/uv.h`（libuv handle userdata 的 unique_ptr 移交/回收、JS 整数句柄编解码与 `uv_handle_t` 转换）。pthread trampoline 等 C ABI 所有权路径同样用 `unique_ptr::release()` 配对档案回收，不在业务函数散落裸 `new/delete`。

BND-QT-OVERRIDE 当前仅收口 `src/backend/terminal/TerminalRenderer.cpp` 中 3 处 `QSGMaterialShader` 虚函数 override（均以 `// BND-QT-OVERRIDE` 注释标记）；其余生产代码已无 `T&` 参数，输出参数统一改为指针/`std::expected`/返回值，boundary 的 `startThread` 也改为返回 `std::expected<std::thread, SystemError>`。

BND-QT-OWNERSHIP 收口 Qt/QML 裸所有权交接口（`src/backend/boundary/qt_ownership.h` 的 `createQt<T>`），非 Qt 所有权一律 `std::unique_ptr` / `std::make_unique`；`harness/boundary/ffi.h` 的 `createCallbackState`/`destroyCallbackState` 收口 Promise/回调生命周期状态（如 `PendingPromise`）。`script/check-cpp-boundaries.py` 已禁止边界/测试之外的裸 `new`/`delete`。

后端与 Qt / ghostty-vt / QuickMirror / OS ABI 的跨界转换收口在 `src/backend/boundary/ffi.h`（字节/字符视图、布局兼容转换、C 回调/符号函数指针、Qt/JS 句柄与指针值），harness 侧 C 字节/指针令牌转换收口在 `src/thinking/src/harness/boundary/ffi.h`；业务文件不得再出现 `reinterpret_cast`。

`script/check-cpp-boundaries.py` 会扫描 `src/`、`framework/`、`script/` 与 `Steer/` 下业务 C++ 代码，阻止 `try/catch/throw`、直接 `JS_*Opaque` 访问、裸 `new/delete` 与 `reinterpret_cast` 在边界/测试之外重新出现（由 `make lint`、pre-commit 钩子与 CI 执行）。Steer 侧 C++ QML 单例（`Steer/thinking/**`）同样纳入 `.clang-tidy` 的 `HeaderFilterRegex` 与边界扫描。

---

## 3. Qt Quick / QML 与 C++ 边界

QML 保持声明式；业务逻辑、状态机、I/O 与重计算在 C++。

### 3.1 暴露 C++ 给 QML

- **禁止**：`main.cpp` 中 `qmlRegisterType`、`context->setContextProperty(...)`（生产代码）；它们破坏 `qmllint` 静态分析并引入不可追踪全局依赖。
- **要求**：声明式注册宏 `QML_ELEMENT`、`QML_SINGLETON`、`QML_NAMED_ELEMENT`，配合 CMake `qt_add_qml_module(...)`。
- 独立测试/台架进程若确实需要测试注册路径，必须限制在 `tests/`、`script/` 的独立引擎入口，并在该文件顶部注明原因与范围，不得进入生产 `Steer` 目标。

### 3.2 `Q_PROPERTY` 与响应式

- 所有暴露给 QML 的 `Q_PROPERTY` 必须有 `NOTIFY` 信号，除非标记 `CONSTANT`。
- setter 必须做等值守卫：
  ```cpp
  void setCount(int value) {
      if (m_count == value) return;
      m_count = value;
      emit countChanged();
  }
  ```
- 内部 C++ 响应状态可用 `Q_PROPERTY(... BINDABLE ...)`（`QProperty<T>`）；QML 边界用标准 getter/setter/notify 模式。

### 3.3 线程与异步边界

- **UI 线程纯净**：不在 GUI 线程执行阻塞 I/O、网络请求或重 CPU 计算。
- **跨线程通信**：worker 线程不得直接触碰 `QQuickItem` 或 QML 绑定的 `QObject` 属性；必须通过 `Qt::QueuedConnection` 信号或 `QMetaObject::invokeMethod(target, ..., Qt::QueuedConnection)` 回主线程。

### 3.4 QML 代码卫生

- **QML 内不放复杂 JS**：QML 只放 UI 布局、动画与简单属性绑定。单个 QML 内 JS 函数超过约 10 行或包含业务逻辑时，迁移到 C++ `Q_INVOKABLE` 方法或后端 controller；独立 `.js` 模块除第三方 vendor 边界外不得新增（见 `script/check-qml-js-hygiene.py`）。
- **QML 严格类型**：显式类型属性（`property int count: 0`、`required property MyBackendController controller`），不用 `property var`，以便 `qmllint` 与 `qmlsc`（QML Script Compiler）做静态校验和 AOT 编译。仅 Qt model delegate 的 `required property var modelData`、动态 JSON 契约边界可按 `.qmllint.ini` / 本文「QML 确定性 lint 豁免注记」例外评审保留（`property var` 行须带 `BND-1` / `qml-var-exempt` 注记）；其余新增 `property var` / `var` / 超长内嵌 JS / 白名单外 `.js` 由 `script/check-qml-js-hygiene.py` 在改动上直接阻断。

---

## 4. Agent 执行清单

生成或重构 C++23 / QML 代码时逐条自检：

1. 代码能否在 `-std=c++23` 下零警告编译？
2. 可恢复错误是否用 `std::expected` / `std::optional`（或 Qt 错误信号）处理，而不是业务层 `try/catch`？
3. 是否避免协程、`deducing this` 技巧、C++ modules、多重继承、非 const 引用参数（除 BND 表所列隔离例外）？
4. 暴露给 QML 的 C++ 类型是否都经 `QML_ELEMENT` / `QML_SINGLETON` 在 `qt_add_qml_module` 内注册（生产代码无 `setContextProperty`）？
5. 修改的文件是否已通过 `make lint`（含 `script/lint-cpp.sh` clang-format/clang-tidy、`script/lint.sh` qmllint、`script/check-qml-js-hygiene.py`）？相关 ctest/台架是否通过？
6. 是否已安装 `script/install-hooks.sh` 钩子且未用 `--no-verify` 绕过？`main` 有新合并时是否用 `make audit-main` 审计并及时修复不合规增量？

---

# QML 确定性 lint 豁免注记（advisory 族，非门禁）

门禁口径：`script/lint.sh`（qmllint，MaxWarnings=0、OnlyExplicitCategories）恒 rc0，
覆盖 Steer/ 全子树＋script/ 全量台架 QML（含 bench-shims）。本注记的是
qt-qml-review skill 的 **advisory Python linter**（qt_qml_lint.py）余量族——
它们不参与退出码，按六轮评审 N-10「逐条处理或注明豁免理由」在此统一核销。

## BND-1 `property var`（83 处）

豁免理由： thinking 行模型/契约面以 **JSON 快照与函数注入** 为跨 QML↔C++↔JS
边界载体（`rowSnapshot`、`items`、`quotes`、`keyHandler`、`opLink`、`railItems` 等），
qmlsc 强类型化会破坏 `QVariantList/QVariantMap` 投影与测试注入缝；逐处改 typed
property 需为每个 JSON 形状建 Q_GADGET，收益不抵契约 churn。生产面 var 均限于
快照/注入/投影三类，标量状态一律 typed（int/bool/string/real）。

## BND-2 指令式 `=`（33 处）

豁免理由： 全部为**有意状态机写点或测试注入**——`hitRing.*`（命中环几何随滚动
重定位，绑定会自激）、`chipMeasure/glyphMeasure/arrowMeasure.text`（量宽件固定
文本断绑定环，评审 I-401 根因修）、`actionsSpy.target`/`comp.opLink`/`rail.items`/`rail.activeIndex`
（测试注入缝）、`currentIndex`/`query`/`editor.text`/`clipEdit.text`/`badTexBlock.tex`
（台架/测试驱动写点）。每处写点即语义终点，无需 Qt.binding 恢复。

## ORD-1 声明序（66 处）

豁免理由（项目惯例，三轮评审已裁定）：
- attached-after-child：`Accessible.*` 尾置＝a11y-first 排法的镜像惯例（读屏面
  集中尾部便于审计）；
- assignment-after-child / after-attached：门套 delegate 的 `anchors/visible`
  组后置（D-103 间距补偿门结构）；
- id-after-assignment / declaration-after-child：`required property` 先行惯例
  （delegate 角色注入面置顶）与 helper-functions-first；
- 台架/tests 同型余量随生产惯例。
新增代码按 ORD-1 落位者已随六轮 QML 泳道清账；余量为上述惯例面，不逐处重排
（重排会打散门套/a11y 审计块，可读性净负）。

## STY-1 / PRF-3

六轮已清零：台架 `id: win` 全量改 `id: root`（含界外五台架由主会话收口）；
PRF-3 承重 Rectangle（透明底+可见描边，Item 无 border 能力）随评审注记保留。

## 复核命令

```sh
python3 .agents/skills/qt-qml-review/references/lint-scripts/qt_qml_lint.py --summary \
  $(git diff --name-only main...HEAD -- 'Steer/**/*.qml' 'script/**/*.qml' 'tests/qml/*.qml')
```

余量计数以该命令为准；任何**新增**非豁免族发现须当轮处理，不得累积进本文。
