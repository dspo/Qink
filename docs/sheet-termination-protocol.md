# Sheet 终止契约与容器 drain（SheetLifecycle）

## 1. 一句话

持有运行时资源的 sheet（在跑的会话、待落盘的草稿）不该被关页签一刀切硬杀：宿主对每个常驻 sheet 发终止请求，**sheet 自己裁决**「立即退出 / 给我时间处理后事 / 得先问用户」，宿主以一个 kind-blind 的编排（drain）收齐表态、至多渲染一次批量确认、按宽限预算等后事办完，才执行归档、摘页签、退出这些不可逆动作。策略归 sheet 实现者，编排归宿主——与属性上报协议同款分工。

## 2. 架构与依赖方向

```mermaid
flowchart LR
    subgraph Bodies["实现侧：各 sheet 的 body"]
        Session["PiSessionSheet（graceful，已落地）"]
        Term["TerminalSheet（graceful，已落地）"]
        Web["WebSheet（immediate，可不实现）"]
    end
    LC["SheetLifecycle：每 sheet 一个<br/>ShellStore 铸、SheetHost 注入"]
    Drain["ContainerDrain：宿主编排<br/>只认契约信号与 kind 元数据"]
    Dialog["TerminationDialog：宿主所有<br/>批量渲染 askUser 理由"]
    Fin["消费方：归档 / 摘页签 / 放行退出"]
    Session --> LC
    Term --> LC
    Web --> LC
    LC --> Drain
    Drain --> Dialog
    Drain --> Fin
```

- 依赖单向：body → lifecycle → 编排 → 消费方。编排侧（`Steer/ContainerDrain.qml`）只认 SheetLifecycle 的契约信号与 SheetRegistry 的 termination 元数据，不按 kind 特判；连 sheet 的承载方式都不影响终止协议。
- 与 [sheet-handle-protocol.md](sheet-handle-protocol.md) 的关系：**handle 管表现，lifecycle 管控制**。所有权/注入/销毁同款惯例（ShellStore 铸、SheetHost 注入、随 `openSheetsModel` 移除销毁——移除即真关闭，容器切换不销毁、未登记 id 落共享兜底对象），但独立成对象——两个协议各自身份干净，表现读侧不掺控制语义，控制通道也不借道 title 之类的人话字段。
- 「什么算忙」的裁决数据在 sheet 的运行时里，宿主不知道也不该知道。宿主只提供两样公共品：契约对象与编排骨架（宽限、封顶、对话框、强释兜底）。

## 3. SheetLifecycle：终止契约对象

`Steer/SheetLifecycle.qml`，QtObject。信号双向，reason 词汇固定四个：`close | archive | quit | project-removal`（§6）。

| 方向 | 信号 | 语义 |
|---|---|---|
| 宿主 → sheet | `requested(reason)` | 终止请求开始，sheet 据此表态 |
| 宿主 → sheet | `proceed(graceMs)` | 裁决通过（或无人要问）：可以开始后事；graceMs 是宽限预算 |
| 宿主 → sheet | `aborted()` | 用户取消：一切照旧，尚未开始的后事不要开始 |
| sheet → 宿主 | `ready()` | 立即退出：无资源或已释放 |
| sheet → 宿主 | `needsTime()` | 给我时间处理后事：等 proceed 后开始，办完 `done()` |
| sheet → 宿主 | `askUser(reason)` | 问用户：reason 是 body 自己的人话，宿主批量渲染 |
| sheet → 宿主 | `done()` | 后事办完，资源已释放 |
| sheet 登记 | `forceHook` | `() => void`；宽限到点宿主调用，立即释放 |

实现者义务：

1. **先表态后动手**：收到 requested 先在 ready / needsTime / askUser 三选一表态，再做事。要问用户就必须在任何不可逆动作之前 askUser——proceed 之后没有反悔通道。
2. **proceed 后才开始后事**，办完发 `done()`；收到 `aborted()` 则什么都不做（尚未动手）。
3. **graceful kind 必须实现处理器并登记 forceHook**（SheetRegistry.spec 的 `termination:"graceful"`）。forceHook 是强释兜底：宽限到点宿主直接调它，不等协议走完。自检 T 组用「close 不应答」的桩验证这条兜底（§9）。
4. **immediate kind 可不实现任何处理器**：宿主按 ready 处理，立即 settled。兜底契约对象（`missingLifecycle`）信号无人接，未登记 id 因此天然按 immediate 走。
5. reason 可以进策略：session 对每个 reason 都查状态再裁决（§5）；终止只由用户发起的路径触发，视图管理（容器切换）永不终止工作。

## 4. 两相 drain（ContainerDrain）

契约上是两相——先表态、后动手；编排实现展开为四个相。一次只有一个 drain 在跑（`start` 在 busy 时返回 false，调用方据此忽略请求或放行退出）。

| 相 | 做什么 | 超时 |
|---|---|---|
| DECLARE | 对每个 graceful sheet 发 `requested(reason)`，收 ready/needsTime/askUser；immediate kind 直接 settled | 声明窗口 2s，到点未表态 → forceHook 强释 |
| ADJUDICATE | 收齐 askUser 的理由 → 宿主渲染**一个**批量确认对话框；无人问 → 直接进 CLEANUP | 无（等用户裁决） |
| CLEANUP | 对 needsTime / askUser-继续 发 `proceed(graceMs)`，逐 sheet 宽限计时 | 每 sheet 宽限 + 全局封顶 30s，到点未 done → forceHook 强释 |
| FINALIZE | 全部 settled → 调 finalizeCb（归档置位 / 摘页签 / 放行退出），drain 复位 | — |

- **唯一可取消点 = 用户询问**。ADJUDICATE 里用户取消 → 对全部未 settled 的 sheet 发 `aborted()`，容器原样，不调 finalizeCb。其余相没有取消：后事一旦开始，要么 done、要么到点强释。
- **failure-safe：未知按 busy**。status 查询超时/失败由 sheet 侧按 running=true 上报（askUser），编排侧不静默放行——宁可多问一次，不可误杀在跑的 turn。宿主的 status 兜底超时（1.5s）必须短于声明窗口（2s），sheet 才来得及在窗口内表态，不被当未表态强释。
- **宽限预算按 reason 覆盖 kind 默认**：quit=3000，其余用 spec.graceMs（quit 要短——退出不该磨蹭）。
- 计时是单个 100ms 脉冲 Timer 扫 deadline（Timer 以属性承载，persistTimer 同款惯例），两道闸：每 sheet 的 proceed 宽限，与从 start 起算的 30s 全局封顶。
- 编排与 sheet 之间以动态 Connections 过桥（每 graceful sheet 一个，父到 drain，FINALIZE 时销毁），把无参契约信号转成带 sheetId 的编排回调；`start` 先置好 phase 再发 requested——表态回调可能同步到达，不能误判提前裁决。
- 确认对话框（`Steer/TerminationDialog.qml`）宿主所有：Main.qml 的 Loader 绑 `drain.phase === "adjudicate"` 挂载。各 body 决定要不要问并给出自己的人话理由；对话框只负责把收齐的理由列出来让用户裁决「取消 / 仍要终止」（破坏色）。内容语义分散在各 body，渲染/批量/模态集中在这里——标题上报协议同款「语义分散、卫生集中」。

## 5. 各 kind 的终止策略

策略是 kind 的注册元数据（`Steer/SheetRegistry.qml`），与 restore 同款做法——描述符/实例不另设终止字段：

| kind | termination | graceMs | 裁决与后事 |
|---|---|---|---|
| session | `graceful` | 10000 | status 查询裁决（§5.1） |
| subsession | `graceful` | 2000 | 轻量释放（§5.2）：不查 status、不问用户，needsTime → `close(镜像地址)` |
| terminal | `graceful` | 5000 | 不查前台作业不问用户：needsTime → `Pty.terminate(graceMs)`，exited 即 done（terminal-architecture.md §7.3） |
| web / wasm | `immediate` | 0 | 无运行时资源，页签摘除即终点（渲染进程随 body 销毁） |
| 未登记 kind（qml 承载） | `immediate` | 0 | 兜底 immediate：不认识的内容物不做 graceful 决定 |

### 5.1 session 的裁决（PiSessionSheet）

- **状态权威在后端**：隐藏页签的 WebEngineView 已卸载，桥缓存不可信，故走控制面 `status` 查询裁决（复用器生命周期元数据，不破盲透传，[pi-harness-protocol.md](pi-harness-protocol.md) §4.2）。
- requested → 查 `PiSessionLink.status(id)`；应答 running → `askUser(summary)`（summary 是后端拼的人话，「正在运行 turn · 子代理运行中」这类），空闲 → `needsTime()`。
- proceed → `close(id, graceMs)`：后端 abort 在途 turn、级联打断子代理、宽限内等落定再释放；close 控制应答到达即 `done()`。
- forceHook = `close(id, 0)`：立即释放（mux 直接 dispose，级联清子代理）。

### 5.2 subsession 的裁决（同一 body 的只读页签）

子代理只读页签（kind `subsession`，地址 `subsession:<captainId>/<runId>`，决策记录 Q46）持有的是后端一条镜像表项 + 一个事件订阅，**不是**一个在跑的 turn：

- requested → **不查 status 也不问用户**，直接 `needsTime()`。释放一个查看器没有可打断的工作；status 问的是会话的在途活动，拿它裁决会把「关一个查看器」拖成「去问主会话忙不忙」（还白等一次 1.5s 超时）。
- proceed → `close(镜像地址, graceMs)` → 应答即 `done()`；forceHook = `close(镜像地址, 0)`。
- **释放绝不等于 drain captain**：后端对镜像的 close 只摸镜像自己的订阅，不碰主会话、不动那条 run（Q46「不级联」「不牵连」）。自检 SUBSESSION 组钉的就是「假后端只收到 `close subsession:…`、从未收到 captain 的 close」。
- 该 kind 的状态通道里 `unread` 不适用（PiSessionSheet 的 `reportUnread()` 对只读页短路），见 sheet-handle-protocol.md §9。

## 6. 消费方与 reason 矩阵

四条消费路径共用同一个 drain 实例（ShellStore 持有）：

| reason | 触发 | finalizeCb（全部 settled 后） | 宽限 |
|---|---|---|---|
| `close` | 页签关闭（closeTab / 关闭其他 / 恢复门「关闭」，经 closeSheetById） | 按稳定 id 摘页签；摘完树空 → 自动归档（§7） | spec.graceMs |
| `archive` | 侧栏归档操作；末页签关闭触发的自动归档 | finalizeArchive：registry 置位、摘列表行、切容器（§7） | spec.graceMs |
| `quit` | 退出：关窗红绿灯走 Main.qml `onClosing`，Cmd+Q 与程序性退出由 main.cpp `aboutToQuit` 兜底落盘 | flushPersist + 放行关窗 | 3000 |
| `project-removal` | 项目头右键「移除项目…」，用户经通用确认框确认后 | 逐容器 persistContainer → `Workspaces.deleteProject`（registry 归档 + projects deleted）→ 本地摘行/归档数据补行/恢复门清算/活动容器切换 | spec.graceMs |

- **busy 让路**：drain 在跑时，新的关闭/归档请求被忽略（不是排队）——一次只有一个终止在跑，避免两套裁决互相踩。退出例外：`prepareQuit` 在 drain busy 时直接放行关窗，不阻塞退出。
- quit 的对象是**全部常驻 sheet**：活动容器 + 全部被搁置画布的 sheet，按 id 去重。
- **视图管理永不终止工作（定案）**：容器切换/页签激活只改投影与可见性，不产生任何终止——没有逐出，`syncOpenSheets` 的移出分支只回收**已被 drain 优雅释放过**的 sheet（页签关闭/容器归档/项目移除）。body 常驻无数量上限。内存事实分两层，主语不能混：
  - **harness 进程**：runtime 按空闲休眠（45s）与 512MB 回收兜底收敛（mux.ts）——这只管 harness 自己的 JS 堆，管不到 WebEngine 渲染进程。
  - **渲染进程**：session/codespace 的视图按可见性装载（`Loader.active: shown`，隐藏即卸载渲染进程）；**web sheet 没有这层门控**（WebSheet 无 shown，页面随 body 常驻保活），搁置的 web 页签各保活一个渲染进程——这是不驱逐当前**已接受的代价**，没有收敛机制（保住页面状态不丢，换内存）。终端进程同理保活（用户自有进程）。
  未来若出现真实内存压力，引入的也是「压力驱动、busy 豁免、只丢视图不丢工作」的回收（session/codespace 的重载恢复已就位：open 幂等重放在途 turn 事件行 + 重发未决界面请求，见 pi-harness-protocol.md §4.2；web 需先接受页面状态丢失），不是数量上限。

## 7. 空容器自动归档与 unarchive

- **末页签关闭 → 容器自动归档**：`removeSheetById` 摘除后树空（`layout === null`）且容器活动 → 原地发起 archiveContainer（reason=archive，同款询问裁决）。空画布因此是瞬态：容器从侧栏活动列表消失（归档数据进 `archivedModel`，当前侧栏不渲染），画布清空。只有 closeTab 路径触发（拖走最后一个页签不触发——落子有明确的去向，归档是武断的）。
- **归档可逆**：finalizeArchive 里 registry 置 `archived` 位（C++ 写回），**布局文件保留**；先 `persistContainer` 落盘再摘内存——取消归档要原样回来，不能丢尾沿变更。归档的是活动容器则切到下一个或空。
- **unarchive**：registry 清位（C++）→ 归档数据摘行、活动列表补行 → `openContainer` 从磁盘 v1 原样重建（描述符、titleCache、激活态都在，恢复门按策略重新挂）。归档数据来自 `loadContainers(wantArchived=true)`（stateReady 的 `archivedContainers`，落在 `archivedModel`）；当前侧栏不渲染「已归档」分组，数据留给未来的设置页。
- 被归档容器的恢复门条目显式清算：容器已归档，其 sheet 的门没有未来。

## 8. 范式对标（clean-room，只取范式）

- **K8s Pod termination**：kubelet 不看容器里跑的是什么，只跑「宽限计时 + 到点 SIGKILL」的骨架；容器用 preStop 钩子自陈怎么收尾。对应：drain 是 kind-blind 骨架，sheet 用契约信号自陈策略，forceHook 是 SIGKILL 位。
- **OS logind inhibitor 锁**：应用持锁自陈「我在做不能打断的事」，桌面只负责把理由渲染成对话框，用户可以 override（仍要关机）。对应：sheet askUser 自陈人话理由，宿主批量渲染，用户「仍要终止」override——询问是唯一可取消点，也只有一个取消点。
- ** 的 dispose**：优雅停止要把运行时带到**静止**而非仅请求静止——abort 在途 turn、级联打断子代理、有界等待落定，会话文件正常收尾以便之后续聊。对应 gracefulDispose：宽限内 Promise.race 落定与超时，到点 dispose 兜底强释；宿主侧的强释兜底（forceHook）是同一原则在 QML 侧的镜像。

以上只取范式与术语，实现全部自研，未参考任何一家的代码。

## 9. 自检

T 组（`STEER_SELFTEST_TERMINATE=1`，`make selftest-all` 的组合 5）：脚本化桩后端按 sheet id 前缀注入行为（`busy-` 在跑、`nostatus-` status 不应答、`neverclose-` close 不应答），覆盖六个用例——空闲会话归档（无询问、registry 置位、桥注销）、在跑会话归档进询问相、继续后优雅关闭并归档、取消后容器原样、unarchive 原布局回来、status 超时按 busy 询问（failure-safe）、close 无应答宽限到点强释后仍归档。

终端的同类覆盖在 TERMINAL_SHEET 组（`STEER_SELFTEST_TERMINAL_SHEET=1`，offscreen，组合 7/8）：入口探针、注册语义、graceful close 闭环、forceHook 兜底（trap 脚本吞 SIGHUP/TERM）、不驱逐（切换容器终端进程存活）、restore never 滤除——见 terminal-architecture.md §12。

子代理只读页签在 SUBSESSION 组（`STEER_SELFTEST_SUBSESSION=1`，offscreen，组合 9）：kind 注册逐字段与 forceHook 义务、镜像地址开页签与 focus-or-create 幂等、非法入参零登记、只读桥面（`readOnly` / WebChannel / 路由形状 / 写命令拒的文案）、终止走 needsTime→close 应答→done 且**不查 status、不问用户、后端从未收到 captain 的 close**、restore never 落盘滤除。

## 10. 定案记录

- 终止是独立协议对象，不挂在 SheetHandle 上：表现与控制分家，各有兜底对象（missingHandle / missingLifecycle）。
- 编排 kind-blind：策略（要不要问、怎么收尾）全部在 sheet 侧；宿主只有骨架与兜底。
- 唯一可取消点是用户询问；DECLARE 窗口到点未表态按强释处理，不静默放行。
- status 超时按 busy 上报（failure-safe）：宁可错问，不可误杀。
- reason 词汇固定四个：close / archive / quit / project-removal；宽限按 reason 覆盖 kind 默认（quit=3000）。
- 视图管理永不终止工作：没有逐出，容器切换不产生终止；`syncOpenSheets` 移出分支只回收已被 drain 释放的 sheet。body 常驻无上限；harness 堆靠 runtime 空闲休眠收敛，session/codespace 渲染靠可见性装载收敛，web 页面与终端进程保活是已接受的代价（§6；历史教训：旧 LRU 逐出捷径在切换时 close 在途会话，用户多开容器即互相杀工作）。
- 末页签关闭触发自动归档，仅 closeTab 路径；拖拽摘空不触发。
- 归档保留布局文件，先落盘再摘内存；unarchive 原样回来。
