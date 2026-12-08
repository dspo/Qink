# `docs/subapp-framework.md` 架构评审意见

| 项 | 值 |
|---|---|
| 被审文件 | `/Users/chenzhongrun/projects/dspo/Steer.app/docs/subapp-framework.md`（未跟踪，评审时 748 行） |
| 评审日期 | 2026-12-08 |
| 事实基线 | HEAD `07bf4e8`（文档自述 `f6c819b`，已落后 4 个提交） |
| 评审环境 | Qt 6.12.1（Homebrew）、项目 `.qmllint.ini`、bun |
| 路径约定 | 仓库内路径均相对 `/Users/chenzhongrun/projects/dspo/Steer.app` |
| 行号约定 | 「Lnnn」指被审文件评审时的行号；文档改动后请按章节标题定位 |

证据标签沿用 `docs/README.md` 约定：【源码】读过源码并核对行号；【实测】本机跑出；【探查】来自只读探查报告、评审者未逐行复核。除标【探查】者外，文中所有行号与事实均由评审者亲自读源码核对。实测的原始输出与复现命令见文末附录。

## 结论

**`request changes`（修订后通过，不需要推倒）**

方向是对的：四概念正交、把「宿主不解负载」升为宪法、编译期注册、依赖方向守卫，都站得住；文中【源码】引用逐条核过，绝大多数准确。问题集中在三处：

1. PR1 的 body 分派方案拿静态契约去换一条 6 行的三元链。
2. 漏了一份既有的设置权威。
3. v1 范围里混着一批没有消费方的机制，和文档自己「不过早抽象」的原则冲突。

按下列意见修订后可以直接开工。

## 必须改（P1）

### 1. §6.2：把文档自己的「退路」升为主方案，不要迁到 `parent.*` 绑定

【实测】机制本身可用：`Loader.source` 绑定加 `asynchronous: true` 时，`parent` 在 `Component.onCompleted` 时已是 Loader，绑定保持活性。问题不在能不能跑，而在代价：

- **过不了门禁。** 原样写法（`property string sheetId: parent.sheetId` 等）在本项目 `.qmllint.ini`（`MaxWarnings=0`、`MissingProperty=warning`）下报三条 `[missing-property]`，rc=255。要过门得给每个 body 的每条注入加 `as` 转型到带声明属性的宿主类型。
- **`required` 必须全拆。** `required` 加 `source` 绑定直接失败：`Required property sheetId was not initialized`，Loader 进 Error，item 为 null。7 个 body 的 `required` 契约要全部改成可写属性。
- **「夹具不受影响」不成立（L482）。** 显式赋值只保护夹具显式写了的属性。夹具式父项下 `shown` 从默认 `true` 翻成 `false`，并打出 `Unable to assign [undefined] to bool`。`ThinkingSheet` 的 4 处直接实例化（`tests/qml/tst_Wave3H.qml:270`、`script/FixaShots.qml:86`、`script/ThinkingBench.qml:320`、`script/ComposerShots.qml:206`）都没有显式写 `shown`。
- **自检探针丢失。** 宿主在 `Steer/SheetHost.qml:186` 设的 `objectName: "thinkingBody"` 是自检的 UI 探针，新模型没有通道把它送到 body。
- **动态作用域回流。** URL 加载的 body 能裸名访问宿主文件的 id 与根属性，只剩 qmllint 的 `[unqualified]` 在兜。现状的内联 `Component` 配 `pragma ComponentBehavior: Bound` 是编译期隔离。

换来的是删掉 `Steer/SheetHost.qml:106-111` 的 6 行分派。这些内联 `Component` 本身就是每个 kind 必须手写的类型化适配器，也是全仓 `Steer/` 下 191 处 `required property` 在用的 Qt 6 推荐范式（项目 Skills `qt-qml-review` DEL-1）。

**建议：** 保留内联 `Component`，只把元数据单源到 manifest，再加一条「manifest kinds ≡ 分派表 kinds」守卫。这正是文档 §6.2 的退路。manifest 的 `body` 字段随之失去消费者，可一并删除。

`Loader.setSource(url, {props})` 也测了：能保住 `required`、支持异步，但初值是一次性的，送不了活的 `shown`，不合适。

### 2. 漏了既有的 `~/.steer/settings.json`

`pi-harness/src/settings.ts:1-13` 开头写着「应用是唯一的写者，位置 `~/.steer/settings.json`」。pi-harness 每次建会话读它取 `disabledExtensions`（`pi-harness/src/settings.ts:42-55`、`registry.ts:8`、`settings.test.ts:2`），而宿主侧至今没有任何写者（`src/`、`Steer/` 无一处写这个文件）。

文档的 `SettingsStore` 落在 `<stateRoot>/settings/<appId>.json`，会和它同根并存成第二权威。§10.3「不迁移清单」完全没提这份文件。

**建议：** `SettingsStore` 就做这个文件缺失的写者。各应用分区做顶层键，`disabledExtensions` 原位保留（读取方本就对未知键宽容）。首批分区改成 pi 扩展开关，消费方已经在了。

### 3. 指标采集节奏让验收条件无法成立

`pi-harness/src/mux.ts` 的 RSS 只在回收分支命中时读（`mux.ts:697-704`）：约 11 秒一拍（`mux.ts:232-235`，默认 45 s / 60 s），且仅当有活会话、没有 busy 会话。turn 在跑时永远不读，而 §11.2 的验收写的是「rss 随用随变」。

**建议：** 挂到既有的 1 秒 `activityTicker`（`mux.ts:236`），或 SDK 内一个 `unref` 的低频定时器。「不新增计时器」是省错了地方。

## 应该改（P2）

- **移出无消费方的机制**（与 §8.2、§13 自己的「无消费方的抽象不提前造」冲突）：
  - `settings.get` op 与 sidecar-sdk 的 `getSettings()`：首批设置分区（monitor、browser）没有 sidecar 读者，pi-harness 已按文件读设置。
  - `log` op：已有 stderr 尾部 200 行通道（`PiSessionLink.cpp:252-260`）。
  - JSON Schema 导出（§10.1）：QML 渲染器读的是 manifest 里 `sections/fields` 这个自定义形状，仓库里没有任何 TypeBox 转 JSON Schema 的用法。
- **capabilities 是会失真的审计面（§8.2）。** `ShellBridge` 只在 `Steer/PiSessionSheet.qml:122` 实例化，能力由 body 的接线决定，v1 没有东西从 manifest 推导接线。要么同 PR 加「声明 == 接线」断言，要么移出 v1。
- **`SheetBridgeBase` 真实重合面只有 `dark` 和 `title`。** `PiSessionBridge` 没有 `uiState`，`CodespaceBridge` 没有 `pageLoaded`/`pageUnloaded`，页面生命周期钩子是新增 API 而非重构。按 §13 否 `EngineLink` 的同一理由（仅两个实例不抽），要么收窄到真实重合面，要么明说这是行为增加。基类也不该是可创建的 `QML_ELEMENT`，项目 Skills 的表里基类用 `QML_ANONYMOUS` 或 `QML_UNCREATABLE`。
- **生成管线改到 configure 期（L214）。** 仓库已有先例（`CMakeLists.txt:574`、`647` 的 `execute_process`）。产物落二进制目录，就不需要 stamp、不入库、没有漂移，风险 4 自然消失。若坚持构建期生成 QML，Skills 的要求是 `qt_target_qml_sources` 加 `GENERATED TRUE`，文中未提。
- **`SurfaceTitlesGen.qml` 的前提不存在（L220）。** 仓库没有任何翻译管线（无 `qt_add_translations`、无 `.ts`）。改成生成一张 C++ 标题表即可，`title` 只有一份表示。
- **manifest 用 TS 而不是 JSON（L108）。** `Steer/SheetRegistry.qml:25-53` 每条 spec 的决策理由（如 subsession 的 restore never 是 User 拍板）在 JSON 里无处安放，JSON 也谈不上 typecheck。
- **框架 op 走专用路由（L369-373）。** 现在靠保留字与应用 op 共用一个命名空间。新增 op 走专用路由是纯增量，更贴合红线 1；`hello` 作为历史例外留在 `/process`。
- **`@steer/protocol` 的「零运行时依赖」与 TypeBox 冲突（L505）。** 拆子路径：根入口纯类型与纯函数，manifest 校验单独一个子路径、只给构建脚本用。钉哪个版本也要写明：仓库现为 1.3.27（`pi-harness/package.json:8`，随 pi-coding-agent），npm 最新为 1.4.8【探查】，不同版本在 bun 的 isolated 布局下是两个实例。
- **`MetricsBus` 线程归属未定义（L420-423）。** `ThinkingLink` 的 worker 线程和终端 PTY 线程都是生产者。需写明只在 GUI 线程 `report`，worker 经 queued 信号投递。
- **风险 3 实测不成立（L710）。** 子类实例上的 `WebChannel.id` 被正常解析，发布面含继承的属性与方法。PR1 可删掉这个 spike 和组合退路。
- **dev 假桥「统一」是行为决策（L566-569）。** pi-app 只在 transport 缺失时降级（`pi-app/src/store/sessions.ts:1024-1033`），codespace 在 DEV 下连接失败也降级（`codespace-app/src/bridge/connect.ts:9-19`）。统一成后者会让 pi-app 的真实连接失败被假桥吞掉。

## 事实性小错（P3）

- 基线过期：HEAD 现为 `07bf4e8`，多处行号有小幅漂移（`PiSessionLink.h:36-40` 实为 43-46；`SheetHost.qml:107-110` 实为 106-111；`PiSessionSheet.qml:99-126` 的桥块实为 99-107 与 119-126）。
- 落盘描述符是 `{ kind, restore, titleCache, params }`，不是只有三个字段（`docs/canvas-persistence.md:7-14`）。
- `wasm` 是 kind 不是 hosting；现状 hosting 取值只有 `qml`、`web`、`web-app`（`Steer/SheetRegistry.qml:25-27`）。
- `title`/`glyph` 必填与兜底语义冲突：`wasm` 在 `kindSpecs` 里没有条目，走 id 前缀兜底（`Steer/ShellStore.qml:389`）。
- §6.2 示例把 `initialUrl` 的回退写成 `Omnibox.homeUrl`，现状是空串（`Steer/SheetHost.qml:126`），属于行为变更。
- hello 应答在 `mux.ts:317-320`，不在 `main.ts`。
- `bytesIn`/`rows` 不符合文档自己的点分命名规则（§9.1 对 §9.2）。
- bun 当前是 isolated 布局（`node_modules/.bun` 内容寻址库），不是 hoist；「同版本单实例」的结论仍成立。
- 根 `package.json` 的 test 与 typecheck 是逐包手写的链，新增包要同步【探查】。
- 「三处重复」只列出了两处（§2）。

## 开放问题的建议（§14）

1. **monitor 范围：** 认可「最新值表 + 自动刷新、无历史」。节奏按 P1-3 修正，UI 标出陈旧值。刷新间隔不必做成设置项。
2. **首个设置分区：** browser 主页可以做验证性消费方，但别选终端外观（`src/backend/terminal/TerminalFont.h:13` 已定案「无配置入口」）。真正的首个消费方建议是 pi 扩展开关。
3. **spike 结论：** 退路就是更好的 v1 终态，见 P1-1。manifest 的 `body` 字段可一并删掉。
4. **目录名：** 建议 `subapps/`，与文中核心术语一致，也不和 `pi-app/`、`codespace-app/` 这类前端包目录撞名。

## 核验无误、不必动的部分

- **`SidecarRuntime` 抽取**：切分是干净的。`PiSessionLink.cpp` 624 行里，进程监管与 pi 路由/控制语义约各 250 行。职责迁移表里的常量与行为（32 MiB、stderr 尾部 200 行、退出等 2 s 杀进程组、按程序路径拉黑、信号号）逐条属实。
- **单例纪律（§5.1）：** 在 6.12.1 上实测成立，带默认构造就不走 `create()`。
- **web-sdk 的去重目标（§7.3）：** 是实的。两份 `qwebchannel.ts` 的 `loadQWebChannelScript` 与 `connectChannel` 函数体经 diff 确认完全相同。
- **终止与句柄协议**：`docs/sheet-handle-protocol.md`、`docs/sheet-termination-protocol.md` 都不规定注入机制，所以 §6.2 的两种做法都不违约。
- **依赖方向守卫（§3.2 红线 3）：** `script/check-thinking-boundary.sh` 已接入 `make lint` 与 CI，`check-host-boundary.sh` 照搬即可。

## 术语

文档里有三处建议改：

- `wasm` 被列为 hosting 取值，实际是 kind。
- bun「hoist」应为 isolated 布局。
- 「Loader 加载项的 parentItem」：Loader 既是加载项的视觉父项，也是它的上下文对象。

## 行内批注（按被审文件行号）

- **L3 · [P3] 基线已过期** — HEAD 现为 `07bf4e8`。`PiSessionLink.h:36-40` 实为 43-46，`SheetHost.qml` 实为 106-111，`PiSessionSheet.qml` 实为 99-107 与 119-126。
- **L108 · [P2] JSON 无注释，现有逐条理由会丢** — `SheetRegistry.qml:25-53` 每条 spec 都带决策理由，JSON 放不下注释，也谈不上 typecheck。建议 manifest 用 TS 配 `satisfies SubAppManifest`。
- **L118-120 · [P3] hosting 取值与现状不符** — 现状 kind `wasm` 映射为 hosting `web`，实际取值只有三个。
- **L125-126 · [P3] `title`/`glyph` 必填与兜底语义冲突** — `wasm` 在 kindSpecs 没有条目。两个字段应为 Optional 才能做到逐字转录。
- **L188-190 · [P2] `process.*` 归属自相矛盾** — §9.1 说 `process.*` 保留给 runtime 级指标，这里却把 `process.rssBytes` 声明为应用推送指标，而总线会丢弃未声明键。建议宿主自采的固定在 `host.*`，应用声明的照单全收。
- **L214 · [P1] 生成管线建议改 configure 期** — 仓库已有先例（`CMakeLists.txt:574`、`647`）。不需要 stamp、不入库、没有漂移。
- **L216 · [P3] 描述符字段引用有误** — 落盘描述符是四个字段，含 `titleCache`。
- **L220 · [P2] `SurfaceTitlesGen` 的前提不存在** — 仓库没有任何翻译管线。改为生成一张 C++ 标题表。
- **L369-373 · [P2] 无消费方的控制 op** — `settings.get` 与 `log` 在 v1 没有消费者。框架新 op 建议走专用路由。
- **L379-384 · [P2] `SheetBridgeBase` 真实重合面只有 `dark` 与 `title`** — 页面生命周期钩子是新增 API 而非重构；基类不该是可创建的 `QML_ELEMENT`。
- **L420-423 · [P2] 指标线程归属未定义** — 需写明只在 GUI 线程 `report`。
- **L439 · [P1] 设置路径与既有 `settings.json` 同根并存** — 建议 `SettingsStore` 做这个文件缺失的写者。
- **L451-485 · [P1] §6.2 建议改用退路作主方案** — 见「必须改」第 1 条。
- **L475 · [P2] 示例与现状不一致** — `initialUrl` 的回退属于行为变更，与 PR1「行为保持」冲突。
- **L482 · [P2] 夹具兼容性论断不成立** — `ThinkingSheet` 的 4 处夹具都没有显式写 `shown`。
- **L505 · [P2]「纯 TS，零运行时依赖」与 TypeBox 冲突** — 拆子路径；写明钉哪个版本。
- **L522 · [P3] hoist 措辞** — bun 是 isolated 布局。根 `package.json` 的 test 与 typecheck 链要加新包。
- **L566-569 · [P2] dev 假桥「统一」是行为决策** — 统一成 codespace 的语义会让 pi-app 的真实连接失败被吞掉。
- **L589 · [P2] capabilities 可能与实际接线漂移** — 要么加「声明 == 接线」断言，要么移出 v1。
- **L602 · [P1] 指标采集节奏与验收条件矛盾** — RSS 只在全部会话空闲时读。见「必须改」第 3 条。
- **L616 · [P2] JSON Schema 导出无消费方** — 「一份定义三用」实际只有两用。
- **L653 · [P1]「唯一设置权威」不成立** — 清单漏了既有的 `settings.json`。
- **L710 · [P2] 风险 3 实测不成立** — PR1 可删掉这个 spike 与组合退路。
- **L745 · [P3] 开放问题 2 的备选与既有定案冲突** — 终端字号已定案无配置入口。monitor 刷新间隔作为首个真实消费方偏薄。

## 附录：实测记录

spike 源码在 `/private/tmp/steer-arch-review-spike/`（即 `/tmp/steer-arch-review-spike/`，在仓库之外，可随时删除）。评审未改动仓库任何文件。

### A. Loader 注入行为（`loader/`）

复现：

```sh
cd /private/tmp/steer-arch-review-spike/loader
QT_QPA_PLATFORM=offscreen QML_DISABLE_DISK_CACHE=1 qml main.qml    # 情形 A/B/C/D
QT_QPA_PLATFORM=offscreen QML_DISABLE_DISK_CACHE=1 qml main2.qml   # 夹具式父项
```

`main.qml` 关键输出（`status`：1 = Ready，2 = Loading，3 = Error）：

```
qml: SCOPE-PROBE viaBare(loaderProp)=loader-prop viaParent=loader-prop viaLoaderId=session:abc viaHostFileProperty=host-file-property
file:///.../loader/RequiredBody.qml:5:5: Required property sheetId was not initialized
qml: B-LOADER(required+source) status=3 itemNull=true
qml: C-LOADER(required+setSource) status=1 itemNull=false
qml: PARENT-BODY onCompleted parentNull=false parentIsLoader=true sheetId=session:abc seed={"url":"https://example.test/first"} shown=true initialUrl=https://example.test/first
qml: A-LOADER loaded item.parent===loader=true sheetId=session:abc seed={"url":"https://example.test/first"}
qml: FINAL A(parent-binding) seed={"url":"https://example.test/second"} shown=false seedChanges=2 shownChanges=2 parentStillLoader=true
qml: FINAL B(required+source) itemNull=true
qml: FINAL C(required+setSource) sheetId=session:mutated-after-load seed={"url":"init"}
```

| 情形 | 做法 | 结果 |
|---|---|---|
| A | `source` 绑定 + 异步 + `parent.*` 绑定 | 可用。`parent` 在 `onCompleted` 已就位，绑定保持活性 |
| B | `required` + `source` 绑定 | 失败。属性未初始化，item 为 null |
| C | `required` + `setSource(url, {props})` + 异步 | 可用。初值一次性，事后改宿主值不跟随 |
| D | body 裸名引用宿主文件 id 与根属性 | 全部解析成功，动态作用域可见 |

`main2.qml` 关键输出（body 声明在普通 Item 下，同夹具写法）：

```
qml: PARENT-BODY onCompleted parentNull=false parentIsLoader=false sheetId=fixture-explicit seed=undefined shown=false initialUrl=
file:///.../loader/ParentBody.qml:8:5: Unable to assign [undefined] to bool
qml: FIXTURE-CASE shown=false (迁移前默认 true) seed=undefined sheetId=fixture-explicit initialUrl=
```

局限：用 `qml` 工具跑 `file://` 源码，body 是最简 `Item`。qrc + qmlcachegen 路径、含 `WebEngineView` 的 body 在真实重 parent 下的行为未测。

### B. `parent.*` 写法在本项目 qmllint 门禁下（`lint/`）

复现：

```sh
cd /private/tmp/steer-arch-review-spike/lint      # 内含项目 .qmllint.ini 的副本
qmllint ParentBody.qml                             # 文档原样写法
qmllint TypedHostBody.qml SheetBodyHost.qml        # 对照组
qmllint ScopeProbe.qml                             # 裸名动态作用域
```

```
Warning: ParentBody.qml:6:37: Member "sheetId" not found on type "QQuickItem" [missing-property]
Warning: ParentBody.qml:7:31: Member "seed" not found on type "QQuickItem" [missing-property]
Warning: ParentBody.qml:8:33: Member "shown" not found on type "QQuickItem" [missing-property]
rc=255
```

- 对照组 `(parent as SheetBodyHost).sheetId`：rc=0。
- `ScopeProbe.qml`：三条 `[unqualified]` 加两条 `[missing-property]`，rc=255。

局限：直接跑 `qmllint`，未经 `script/lint.sh`。

### C. C++ 继承链 + `WebChannel.id` + 单例纪律（`bridge/`）

最小同构：`QML_ELEMENT` 基类 `SheetBridgeBase`（`dark`/`title`/`uiState`、`pageLoaded`/`pageUnloaded`），`QML_ELEMENT` 子类 `SessionBridge`（`sessionId`、`send`），子类实例上设 `WebChannel.id: "piSession"`；假传输捕获宿主发给页面客户端的初始化应答。

复现：

```sh
cd /private/tmp/steer-arch-review-spike/bridge
cmake -S . -B _b -G Ninja -DCMAKE_PREFIX_PATH=/opt/homebrew
cmake --build _b
QT_QPA_PLATFORM=offscreen ./_b/bridgespike
```

关键输出：

```
DEFAULT-CTOR CALLED
META super= SheetBridgeBase inherits(SheetBridgeBase)= true
singletonInstance<Registry*>(uri, name) non-null: true probe= 42
MSG {"data":{"piSession":{"methods":[["deleteLater",3],["deleteLater()",3],["pageLoaded",7],["pageLoaded()",7],["pageUnloaded",8],["pageUnloaded()",8],["send",11],["send(QString)",11]],"properties":[[0,"objectName",[1,2],"sess"],[1,"dark",[1,4],true],[2,"title",[1,5],"T"],[3,"uiState",[1,6],"{}"],[4,"sessionId",[1,10],"s1"]],"signals":[...]},"id":1,"type":10}
VERDICT id=piSession inheritedProps(dark/title/uiState)= true ownProp(sessionId)= true inheritedMethods(pageLoaded/pageUnloaded)= true ownMethod(send)= true
RESULT PASS
```

- 风险 3 不成立：对象以 `piSession` 发布，发布面含继承的属性与方法。
- 单例纪律成立：只打印了 `DEFAULT-CTOR CALLED`，`create()` 从未被调用；`engine.singletonInstance<T*>(uri, typeName)` 取到引擎那份实例。

未追查的一个旁支：`QQmlWebChannel::qmlAttachedProperties(sess)->property("id")` 在加载刚完成时读到空串，而通道随后正确解析出 `piSession`。不影响上述结论。
