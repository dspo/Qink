# `docs/subapp-framework.md` 架构复审意见（第二轮）

| 项 | 值 |
|---|---|
| 被审文件 | `/Users/chenzhongrun/projects/dspo/Steer.app/docs/subapp-framework.md`（v2，未跟踪，复审时 857 行） |
| 复审日期 | 2026-12-08 |
| 事实基线 | HEAD `07bf4e8`（与文档自述一致） |
| 上一轮 | `/private/tmp/subapp-framework-review.md`（`request changes`，针对 v1） |
| 评审环境 | Qt 6.12.1（Homebrew）、项目 `.qmllint.ini`、bun |
| 路径约定 | 仓库内路径均相对 `/Users/chenzhongrun/projects/dspo/Steer.app` |
| 行号约定 | 「Lnnn」指被审文件 v2 的行号；文档改动后请按章节标题定位 |

证据标签沿用 `docs/README.md` 约定：【源码】读过源码并核对行号；【实测】本机跑出；【探查】来自只读探查报告、评审者未逐行复核。除标【探查】者外，文中行号与事实均由评审者亲自读源码核对。实测的原始输出与复现命令见文末附录。

## 结论

**`request changes`，范围已收窄**

上一轮意见全部有了回应，落得也实。剩下的问题集中在两处：

- v2 新并入的监视器部分带来 3 个 P1。
- PR1 还有三处机械性补充要写明。

PR1 不碰设置和指标。建议把那三处补进文档后直接开工，不必等监视器部分裁决。

## 复审方法

- 通读 v2 全文，逐条对照上一轮的 P1 / P2 / P3 与开放问题。
- 通读碰撞输入 `.agents/artifacts/活动监视器方案.md`，核对两份文档之间的一致性。
- 核对 v2 新增的事实性引用（行号、Qt API、既有代码语义）。
- 两个实测：按 v2 的类形态重测继承链；新做一个实验量 renderer 进程的退出时机。

评审未改动仓库任何文件。

## 上一轮意见的落实情况

| 上一轮 | 落实情况 |
|---|---|
| P1 三条 | 全部采纳。§6.2 改回类型化适配器；`SettingsStore` 做 `settings.json` 的写者；采集节奏改为宿主 OS 采样加 1 秒 `activityTicker` |
| P2 全部 | 全部处理：无消费方机制移出、`SheetBridgeBase` 收窄、configure 期生成、TS manifest、`/host` 路由、protocol 拆子路径、GUI 线程归属、风险 3 删除、dev 假桥参数化。capabilities 保留声明并加「声明 == 接线」断言，是合理裁决 |
| P3 全部 | 全部修正，行号引用已重标 |
| 开放问题四条 | 均已决（`subapps/` 命名、monitor 范围、退路升主方案、首批设置分区） |
| **落实不彻底一处** | 设置的磁盘布局只写了意图，没写规则，见 P1-1 |

## 必须改（P1，均在监视器相关的新增内容里）

### 1. 设置的磁盘布局没定死，写错位置会静默失效

§5.5（L488）同时写了两条规则：

- 「顶层键即应用分区（`pi`、`browser`…）」
- 「`disabledExtensions` 是历史顶层键，原位保留（pi 分区直接写它）」

manifest 里分区 id 是 `pi`、字段 key 是 `disabledExtensions`（L202-206、L687）。`SettingsStore` 该把它写到 `pi.disabledExtensions` 还是顶层，文中没有可执行的规则。

读者只认顶层：`pi-harness/src/settings.ts:48` 读的是 `raw["disabledExtensions"]`。读取方对未知键宽容，所以写错位置不会报错，开关只是不生效。文档用「读取方本就对未知键宽容」来支撑原位保留，但宽容恰恰意味着错位是静默的。

**建议：**

- 把映射规则写成显式的字段标记，例如字段声明 `topLevel: true` 时提升到根。
- 用同一份 golden 文件让 C++ 的 `settings_store_test` 和 pi-harness 的 `settings.test.ts` 双向锁定。§11.4 已列「disabledExtensions 原位」，需要补上读者一侧的断言。

### 2. 按 kind 聚合的累计 CPU counter 不单调

§9.2（L656）把 `steer_proc_cpu_seconds_total{kind}` 定为角色聚合的累计 CPU 秒；§9.1（L644）规定进程树指标只带 `kind` 标签做角色聚合；§5.4（L468）让消费方对它差分算 CPU%。

同角色的进程有生有灭，累计值求和会随进程退出下降。

【实测】Qt 6.12.1：卸载视图的那一刻 renderer 进程仍在，之后 250 ms 内退出；重新显示拿到的是新 PID。所以每切一次页签，`kind="renderer"` 的聚合值就掉一次。PTY 的瞬时命令同理。下降会被当成 counter 重置，那一拍的 CPU 全部丢掉。文档里的「rate 重置检测」只针对 sidecar 进程重启，覆盖不到这种情况。

**建议：** 由采样器对每个 PID 做差分，再把差分累加进单调 counter，或者直接发布速率 gauge。逐进程的累计值留在清单行。

### 3. PR2 的指标供给面先行，PR 内没有消费方

§11.2（L756-757）写「本 PR 交付供给面与接线骨架，消费方看板归各应用自己的序列」。这和三件事冲突：

- 文档自己 L29 新立的规矩「不造无消费方的机制」。
- AGENTS.md 的「issue 一次性完整交付」。
- §3.3 把框架定为权威抽象、应用只能适配它。供给面未经消费方验证就先合并，等于让一套没被用过的 API 先拿到权威地位。

v1 的 PR2 是带 `MonitorSheet` 的，v2 把消费方挪走后才出现这个问题。PR2 的目视验收也只剩设置面一项。监视器方案 §3.5 自己的 PR1 本来就是纵切片（Registry、SystemMonitor、MonitorSheet 一起交付），与框架 PR2 的供给面重叠。

**建议：**

- 指标库、清单、采样服务、SheetHandle 扩展随监视器的首个纵切片在同一个 PR 交付。代码仍然归宿主核心，所有权和交付顺序是两件事。
- 框架 PR2 相应收窄为设置写者加 capabilities 断言。

## 应该改（P2）

### PR1 相关，开工前写明

**1. kinds 守卫在现有三元链上做不出来。**

`session`、`subsession`、`wasm` 在 `Steer/SheetHost.qml:106-111` 里没有字面量：前两个走 web-app 的默认支，`wasm` 走 hosting 分支。守卫无从枚举，也和 L745「SheetHost 分派与各 body 零改动」不能并存。

「双向相等」是上一轮评审的措辞，当时没把机制想清楚。

**建议：** 把三元链改成显式的 kind→Component 表（行为保持的小重构），守卫读这张表。

**2. configure 期生成缺重新配置触发。**

L118 的 `execute_process` 不声明依赖。改了 `subapps/*.ts` 或 schema 不会自动重跑 configure，构建会用到旧的 `manifests.json`。「无 stamp」成立，「无漂移」还差这一句。

**建议：** `file(GLOB CONFIGURE_DEPENDS)` 加 `set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS …)`。

**3. `subapps/*.ts` 的类型检查和依赖解析没接线。**

- `satisfies` 只被 bun 擦除，并不检查。
- 仓库没有根 tsconfig，typecheck 是逐包手写的链（`contracts`、`pi-harness`、`pi-app`、`codespace-app` 各一份）。
- bun 是 isolated 布局，根 `node_modules` 只有根 devDependencies。根目录和 `subapps/` 都解析不到 `@steer/protocol`，gen 脚本运行时 import `/manifest` 子路径也会失败。

**建议：** 根 devDependency 加 `@steer/protocol: workspace:*`；让某个 tsconfig 的 include 覆盖 `subapps/`，并进 typecheck 链。

### PR2 与监视器相关

**4. 监视器方案文档已被推翻多处，却仍被当作实现细节的出处。**

`.agents/artifacts/活动监视器方案.md` 还写着「设计定稿，待实施」，里面有：

- Frozen 状态（§2.5 状态列、§5 验收第 2 条）；
- 进程指标带 sheet 标签（§4.2）；
- 信封层计数（§4.1「业务事件在信封层已全部可见」）；
- 上报 `lifecycleState`（§3.4 步骤 2）。

这些都被 v2 推翻，它的 PR 切分也与框架 PR2 重叠。v2 却把「平台采集与角色解析」等实现细节指回这份文档（L497）。该文件位于未跟踪的 `.agents/artifacts/` 下，被 L5、L636 引用。

**建议：** 在它顶部加失效声明并列出作废条目；入库时与框架文档同一个 PR。

**5. 指标名没有跨出处的唯一性校验。**

L645：宿主内置表和应用 manifest 都是声明出处，共用 flat 命名空间。configure 期校验看不到 C++ 内置表，`Define` 遇到重名的行为也没定义。

**建议：** 宿主内置 MetricDef 也写成 TS（如 `subapps/_host.ts`），交给同一个 gen 脚本做全局唯一校验。

**6. `tool` 标签的值域没声明。**

L211-212 的示例是 `labels: [{ key: "tool" }]`，没有 `values`。Registry 的「值域外拒绝」无从执行，而工具名实际是开放的（含 MCP 工具）。

**建议：** 要么枚举，要么设 other 桶。

**7. 评审证据在临时目录。**

L4、L6 把评审原文与 spike 的实测依据指向 `/private/tmp` 下的仓外临时件，重启即失。

**建议：** 入库（如 `docs/reviews/`），或在文档内自足记录复现命令与关键输出。

## 小问题（P3）

- **`QML_UNCREATABLE` 的写法（L420）。** 须与 `QML_ELEMENT` 并用并带原因串。单独写时实测基类名不注册，报 `SheetBridgeBase is not a type`；子类和发布面不受影响。按 v2 配置重测，继承链加 `WebChannel.id` 仍然成立，「实测成立」的表述可以保留。
- **`singleton` 字段没有读取方（L135）。** `ensureSheet` 本就按 id 幂等（`Steer/ShellStore.qml:240-242`），任何 kind 用固定 id 都是单例。
- **pi manifest 示例（L199-213）。**
  - `settings.read` 声明了但没接线，pi-harness 读文件不经 SettingsStore。
  - `steer_sessions_active` 放在 pi 的应用 manifest 里，§9.2 却归 PiSessionLink。
  - 示例缺 `messages_total` 和 `turns_total`，按「未声明即拒绝」会被丢弃。
- **hello 由谁应答。** §5.2（L408）说留在 mux 应答，§7.2（L580）的 SDK 又有「hello 内务」，两处表述不一。
- **`renderProcessPid` 的类型（L507）。** Qt 里是 `qint64`，文中写 int。
- **`steer_renderers{state="discarded"}`（L656）。** 实测 discarded 的进程已经不存在，按进程数恒为 0。需定义成 sheet 级计数（已打开但视图已卸载的 web sheet 数），并写明由谁上报。
- **「sidecar 回收重启重置 counter」（L468、L659）。** 重置发生在进程退出重启，会话回收不重置。
- **扩展名册同步（L712）。** 现在靠「维护纪律」，可以加一条 bun 测试，断言 `subapps/pi.ts` 的枚举覆盖 pi-harness 的扩展名册。
- **sidecar 业务计数恒推（L657、L666）。** 监视器关了也每秒推，与采样器「零常驻成本」的口径不一。
- **`SidecarSpec` 的来源（L359-371）。** `bundleCandidates`、`devPath`、`argv`、`hostEnvKeys` 是编译期事实，manifest 的 runtime 块只有部分字段对得上。建议逐字段标注来源。这条上一轮评审漏提了。

## 可升级的一处标签

§6.1（L507）「隐藏即卸载视图、renderer 进程销毁」现在打的是【源码】标签。源码只能证明视图被卸载，进程退出是 Qt 内部行为。本轮已实测支持，可升级为【实测】，数据见附录 B。

## 开放问题的建议（§14）

1. **清单面 v1 范围：** 同意只做进程树加 renderer↔sheet 关联。代价是逐会话的 token 数在 v1 哪里都看不到，可以接受。
2. **typebox 何时升级：** 跟着 pi-coding-agent 的传递钉版走，它升了才升。再加一条 bun 测试，断言各工作区解析到同一个 realpath，把「同 PR」从约定变成门禁。

## 行内批注（按被审文件行号）

- **L4-6 · [P2] 评审证据在临时目录** — 评审原文与 spike 指向 `/private/tmp`，重启即失。建议入库或在本文内自足记录。
- **L116-118 · [P3] subapps 的类型检查与依赖解析未接线** — `satisfies` 不被检查；无根 tsconfig；isolated 布局下解析不到 `@steer/protocol`。
- **L118 · [P2] configure 期生成缺重新配置触发** — 需要 `CONFIGURE_DEPENDS`，否则改了 manifest 用的还是旧产物。
- **L135 · [P3] singleton 字段没有读取方** — `ensureSheet` 本就按 id 幂等。定义消费它的通用入口，或删字段。
- **L202-206 · [P1] 设置磁盘布局没有可执行规则** — 写到 `pi.disabledExtensions` 还是顶层未定；读者只认顶层，错位静默。见 P1-1。
- **L207-210 · [P3] 示例指标与 §9.2 不一致** — `steer_sessions_active` 归属不对；缺 `messages_total` 与 `turns_total`。
- **L211-212 · [P2] tool 标签值域未声明** — 「值域外拒绝」无从执行，工具名实际开放。
- **L359-371 · [P3] SidecarSpec 的来源仍未写明** — 逐字段标注来自 manifest 还是编译期。
- **L420 · [P3] QML_UNCREATABLE 写法不完整** — 须配 `QML_ELEMENT` 并带原因串；单独写时基类名不注册。
- **L461-462 · [P3] changed() 的通知源绑在采样 tick 上** — 采样器停了业务指标变更不再广播，与「供侧栏角标、阈值提醒」的定位冲突。
- **L468 · [P1] 按 kind 聚合的累计 CPU 不单调** — 进程退出使聚合值下降，差分按重置处理，那一拍 CPU 全丢。见 P1-2。
- **L488 · [P1] 顶层键规则自相矛盾且会静默失效** — 见 P1-1。
- **L525 · [P2] kinds 守卫在现有三元链上不可枚举** — `session`、`subsession`、`wasm` 没有字面量；与 L745「零改动」不能并存。
- **L580 · [P3] hello 由谁应答两处不一** — §5.2 说 mux，这里 SDK 又做「hello 内务」。
- **L636 · [P2] 碰撞输入文档已被推翻多处却仍是细节出处** — 仍写「设计定稿，待实施」，PR 切分重叠，且未跟踪。
- **L645 · [P2] 指标名没有跨出处唯一性校验** — 宿主内置表与应用 manifest 共用 flat 命名空间；`Define` 重名行为未定义。
- **L656 · [P3] discarded 态的 renderer 指标恒为 0** — 实测进程已退出；需定义成 sheet 级计数。
- **L756-757 · [P1] 供给面先行、PR 内无消费方** — 与 L29、AGENTS.md 冲突；§3.3 又让它先取得权威地位。见 P1-3。

## 附录：实测记录

spike 源码在 `/private/tmp/steer-arch-review-spike/`（即 `/tmp/steer-arch-review-spike/`，在仓库之外，可随时删除）：

- `bridge/`：本轮已改成 v2 的类形态。
- `renderer/`：本轮新增。
- `loader/`、`lint/`：第一轮的 spike，原样保留。

### A. 继承链 + `WebChannel.id`（按 v2 类形态重测）

最小同构：基类 `SheetBridgeBase` 只有 `dark`/`title`；子类 `SessionBridge` 有 `sessionId`、`send`、`pageLoaded`、`pageUnloaded`；子类实例上设 `WebChannel.id: "piSession"`；假传输捕获宿主发给页面客户端的初始化应答。

复现（标准写法：`QML_ELEMENT` 加 `QML_UNCREATABLE("…")`）：

```sh
cd /private/tmp/steer-arch-review-spike/bridge
cmake -S . -B _b -G Ninja -DCMAKE_PREFIX_PATH=/opt/homebrew
cmake --build _b
QT_QPA_PLATFORM=offscreen ./_b/bridgespike
```

关键输出：

```
BASE-UNCREATABLE isError= true error= <Unknown File>:3:8: sheet bridges are created through their concrete subclasses
SUBCLASS-CREATABLE isError= false created= true inherits(SheetBridgeBase)= true
VERDICT id=piSession inheritedProps(dark/title)= true uiStateAbsent= true ownProp(sessionId)= true ownMethods(pageLoaded/pageUnloaded/send)= true properties= QList(objectName, dark, title, sessionId) methods= QList(deleteLater, deleteLater(), send, send(QString), pageLoaded, pageLoaded(), pageUnloaded, pageUnloaded())
RESULT PASS channel= true creatable= true
```

v2 原样写法（`QML_UNCREATABLE` 单独写、不带原因串；把 `bridges.h` 基类里的 `QML_ELEMENT` 与原因串去掉即可复现）：

```
BASE-UNCREATABLE isError= true error= <Unknown File>:3:8: SheetBridgeBase is not a type
VERDICT id=piSession inheritedProps(dark/title)= true uiStateAbsent= true ownProp(sessionId)= true ownMethods(pageLoaded/pageUnloaded/send)= true
RESULT PASS channel= true creatable= true
```

- 标准写法下基类注册为不可创建，子类可创建并以 `piSession` 发布，发布面含继承的 `dark`、`title`。
- 原样写法下基类名根本没有注册；子类创建与发布面不受影响。
- Qt 文档原文：`QML_UNCREATABLE(reason)`「takes effect if the type is available in QML, by having a QML_ELEMENT or QML_NAMED_ELEMENT() macro」。
- 该次运行日志里有一行 `inherits(SheetBridgeBase)= false`，是探针取错了对象（查的是组件根 Item 而非子对象），后续运行已修正，不影响上述结论。

### B. renderer 进程的退出时机（新增）

最小同构：WebEngineView 放在内层 `Loader`，`active` 绑一个可切换的布尔值，同 `Steer/PiSessionSheet.qml:158-163`。页面为 data URL。用 `::kill(pid, 0)` 探测进程存活，每 250 ms 一次。

复现：

```sh
cd /private/tmp/steer-arch-review-spike/renderer
cmake -S . -B _b -G Ninja -DCMAKE_PREFIX_PATH=/opt/homebrew
cmake --build _b
QT_QPA_PLATFORM=offscreen ./_b/bin/rendererspike
```

关键输出（`t` 为进程启动后的毫秒数；`alive1` 是首个 renderer PID 是否存活）：

```
qml: VIEW renderProcessPid=49737
POLL t=500 shown=1 view=1 pid=49737 alive1=1 helpers=49737(renderer)
POLL t=1000 shown=1 view=1 pid=49737 alive1=1 helpers=49737(renderer)
HIDE viewLoader.active=false（视图卸载）
POLL t=1250 shown=0 view=0 pid=0 alive1=1 helpers=
POLL t=1500 shown=0 view=0 pid=0 alive1=0 helpers=
POLL t=1750 shown=0 view=0 pid=0 alive1=0 helpers=
SHOW viewLoader.active=true（视图重建）
qml: VIEW renderProcessPid=49813
POLL t=11250 shown=1 view=1 pid=49813 alive1=0 helpers=49813(renderer)
FINAL pid1=49737 alive1=0 pid2=49813 samePid=0 helpers=49813(renderer)
```

- 卸载发生在 `t≈1250`：该拍视图已销毁（`view=0`），进程仍在（`alive1=1`）。
- 下一拍 `t=1500` 进程已退出。即卸载后 250 ms 内退出。
- 重新显示后拿到新 PID（49813 ≠ 49737），旧进程没有复生。
- helper 进程的命令行带 `--type=renderer`，与监视器方案「角色从 `--type=` 解析」一致。

局限：offscreen 平台、单个视图、data URL 页面，采到 250 ms 粒度。真实应用里多视图共用 profile 时的进程复用情况未测。

**更正说明：** 复审对话里我把时机写成「卸载后 250 ms 时还在、500 ms 时已退出」，那是把相对启动时刻的读数（1250、1500）当成了相对卸载时刻。准确的说法是：卸载那一刻仍在，250 ms 内退出。结论不变。

### C. 其他核对

- `WebEngineView.renderProcessPid`：Qt 文档为 `qint64`，只读，since QtWebEngine 1.11；无渲染进程时返回 0。
- `lifecycleState` 在 `Steer/`、`src/`、`tests/`、`script/` 下零使用。
- `src/backend/ThinkingChannel.h` 头注确认「Qt 无关核心，供 headless 测试直驱」。
- 仓库 Makefile 的 `STEER_SELFTEST_CODESPACE` 与 `STEER_SELFTEST_SUBSESSION` 自检以 `QT_QPA_PLATFORM=offscreen` 运行，是 WebEngine 离屏的既有先例。
