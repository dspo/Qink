# 画布布局与 sheet 恢复的持久化协议

## 1. 一句话

每个 SessionContainer 落盘一份 v1 = 持久化投影树（never 策略滤除 + 空组折叠）+ 该容器全部 sheet 的描述符表 + 激活态/缩放；装载时按描述符的 restore 策略裁决形态——auto 重建 body、manual 挂恢复门、never 已在保存侧滤除。**sheet = 持久化描述符 + 运行时 body**：落盘的永远是描述符，如何履约各 kind 自便。

## 2. 落盘格式（layouts/<cid>.json v1）

```json
{
  "v": 1,
  "root": { "type": "split", "nid": "n2", "axis": "h", "sizes": [0.5, 0.5],
            "children": [
              { "type": "tabs", "nid": "n1", "sheets": ["session:9a…"] },
              { "type": "tabs", "nid": "n3", "sheets": ["web:c-…-1"] } ] },
  "active": { "n1": 0, "n3": 1 },
  "zoom": "",
  "sheets": {
    "session:9a…":  { "kind": "session", "restore": "auto",   "titleCache": "重构 SheetHandle", "params": {} },
    "web:c-…-1":    { "kind": "web",     "restore": "manual", "titleCache": "Qt | Cross-platform", "params": { "url": "https://qt.io" } }
  }
}
```

- **投影树**：保存时滤除 never 策略 sheet、空组折叠、退化 split 替身（与运行时 `removeEmptyGroupIn` 同一套折叠语义，作用在投影上、不动活树）——落盘文件直接是「下次该看到的样子」，装载逻辑保持愚蠢。
- **描述符表 ≡ 树可达**：保存时按投影树收集描述符，关闭/删除的 GC 同步发生，不做独立簿记，没有僵尸条目。
- **nid 撞号**：不同容器的落盘 nid 可能撞号（nidCounter 每轮重置），装载时重铸 nid + 旧→新映射，active/zoom 跟着映射走。
- **事务性**：经 QSaveFile 临时文件写全后原子换名（`Workspaces::writeJson`），崩溃不留半截文件。

## 3. restore 策略（AppRegistry.surfaceSpec 的 kind 注册元数据）

| restore | 语义 | 例 | 保存侧 | 装载侧 |
|---|---|---|---|---|
| `auto` | 容器装载即后台重建 body | session | 照常落描述符 | body 真装载；WebAppSheet 创建即 `establish({ cwd })`（幂等的 channel.open），页签即便不在第一屏、会话 runtime 也在后台建立 |
| `manual` | 恢复为占位，用户裁决 | web / wasm | 照常落描述符 | 挂恢复门（`restoredGates`），body = RestoreGateSheet，页签标题 = titleCache；「重新打开」→ `liftGate` 换真 body（web 从 `params.url` 起航）；「关闭」→ `closeSheetById` 走产品路径 |
| `never` | 不恢复 | 集成终端 / 子代理只读页签（subsession） | 投影滤除 | 看不见它 |

- 策略是 kind 的注册元数据；描述符里的实例字段初值取自 kind 默认——将来做「这个网页我要自动恢复」的实例级覆盖零迁移（字段先占位，UI 后到）。
- 未登记 kind 兜底 manual：不认识的内容物不做 auto 决定。
- 门控是运行时态：`liftGate` 解除后本轮会话内不再挂（切容器回场不重挂）；跨启动按策略重新裁决——reload 后直接杀进程，下次仍是占位，这是策略语义的自然结果。门条目的消亡规则：sheet 被真正关闭时消亡（容器切换不销毁 body，门状态原样保留）。
- qml 承载不挂门：未实现 kind 的占位本身无需真装载，PlaceholderSheet 即终点。

## 4. 标题（titleCache）与上报协议的关系

标题权威仍在 body（运行时 last-writer-wins 不变，见 [sheet-handle-protocol.md](sheet-handle-protocol.md) §5 及其修订段）；`titleCache` 是 handle 最近值的缓存，随每次布局落盘刷新、作为恢复时 handle 的静态初值，body 就绪后照旧经协议覆盖。manual 恢复占位的页签因此带着上次的真实标题，而不是「Web 浏览器 1」。

## 5. 写点矩阵

| 触发 | 动作 |
|---|---|
| 结构 / 激活 / 缩放 / 标题上报等变更 | `schedulePersist`：250ms 尾沿合并（高频信号不至于每帧写盘） |
| 关闭、实例化、拖拽落子、切容器 | `flushPersist` 立即写——崩溃不能让已关页签复活 |
| 退出 | Main.qml `onClosing`（红绿灯 / 关窗）+ main.cpp `aboutToQuit` 直调 `flushPersist`（Cmd+Q 与程序性退出兜底） |

文件 KB 级，全部同步写（Workspaces Q_INVOKABLE，QML 不碰文件——架构约定）；QSaveFile 原子换名。

## 6. 容器与项目的写回

- `createContainer`：C++ 铸持久 id（`c-<时间36>-<随机36>`），写 registry.json + membership；「聊天」分组（侧栏伪 id `__chats__`）落 registry 时 projectId 为空（membership 缺席即聊天）。`local:` 内存计数器退役。
- `archiveContainer`：先经终止 drain（容器内 sheet 优雅退出，docs/sheet-termination-protocol.md；在跑的会话经 status 裁决、busy 时询问用户），全部 settled 再 registry 置 archived 位；**布局文件保留**（归档可逆，取消归档原样回来）；客户端摘列表行 / 搁置画布 / 内存布局，归档的是活动容器则切到下一个或空。置位后先 `persistContainer` 落盘、再摘内存——不能丢尾沿变更。
- **自动归档**：末页签关闭（closeTab 路径）摘完树空 → 容器自动归档，空画布成瞬态；容器从侧栏活动列表消失（归档数据进 `archivedModel`，当前侧栏不渲染该分组）。
- `unarchiveContainer`：registry 清位（C++），归档数据摘行、活动列表补行并打开——布局文件归档时保留，装载走磁盘 v1 原样回来（描述符 / titleCache / 激活态，恢复门按 §3 策略重新裁决）。归档数据来自 `loadContainers` 的 `archivedContainers`（`archivedModel`）；当前侧栏不渲染「已归档」分组，数据留给未来的设置页做归档资源查看/恢复/彻底删除。
- `touchContainer`：容器开合写穿 registry 的 updatedAt 与 activeContainerId。
- `createProject` 写 projects.json（id 追加，不按名称/目录做唯一校验）。
- `deleteProject`（软删除）：先将 registry 中该项目全部容器置 archived（layout 与 membership 保留），再在 projects.json 写 `deleted: true` + `deletedAt`；写序 registry → projects，projects 写失败时回滚 registry，避免「容器已归档、项目仍在」的半截态。Sidebar 跳过 `deleted` 项目；归档数据仍可从 `archivedModel` 回溯。同名、同目录项目可再次创建（新 id，不冲突）。
- 侧栏未装载容器的行标题：`loadContainers` 读 v1 文件里首个 sheet 的 titleCache，缺省退 cwd 尾段。

## 7. 装载路径（loadLayout 四路）

1. **本轮内存快照**（layouts[cid]，切容器时存的是未投影活树）：搁置画布回场，body 与句柄常驻不重生，恢复门状态原样保留（已解除的不再挂）。容器切换不驱逐：访问过的容器 body 全部常驻，无数量上限（视图管理永不终止工作，见 sheet-termination-protocol.md §6）。
2. **磁盘 v1**：adoptLayout——nid 重铸、active/zoom 随映射、描述符补齐字段、registerSheets 按 restore 裁决。
3. **旧版扁平 panels**（Zu/ 格式 `layout.center.panels`）：单组重建 + 合成描述符（kind 从 id 前缀推、策略取 kind 默认），首次保存即升级 v1。
4. **无持久布局**：空画布。

树引用了缺失描述符（旧文件/手改）→ 当场合成兜底描述符，不崩。

## 8. body → 描述符的状态回写

`ShellStore.updateSheetParams(id, patch)`（浅合并）：web 导航时回写 `params.url`（`onUrlChanged` 单一写路径，navigate / 前进后退 / 页内跳转全覆盖）。params 形状归各 kind 自释义——第二个真实消费者（如 TUI agent 的 resume 参数）出现前不抽象通用 serializeState API（与 busy 状态通道同款纪律：不过早抽象）。

## 9. 与 pi-harness 的边界

画布持久化只存描述符，不存对话内容——会话内容权威在 pi-harness 自己的会话文件，`session:<uuid>` 是两边的对上暗号（docs/pi-harness-architecture.md §6）。关掉的 session 不在树里，自然不会 restore；「历史会话」列表从 pi-harness 文件复活是另一条路，不混进本协议。

## 10. 自检

- **主链隔离**：STEER_SELFTEST 下 main.cpp 把 STEER_STATE_ROOT 指向临时目录（自检从只读变写盘后，不能碰真实 ~/.steer）；插件在每次冷启 sidecar 前经 `steer::host::stateRoot()` 重算 `STEER_STATE_DIR`（`SidecarProcess::ensureHostEnv`），P 组拉起前 unset 的时序不受影响。
- **X 组**（STEER_SELFTEST_RESTORE=1）：引擎装载前 `seedRestoreFixture` 播夹具（活动容器分屏两组：session auto + web manual 带 titleCache/params.url；另有从未打开的容器 fixture-2），断言树与激活态还原、频道登记（后台真实装载，探针经 `SidecarProcess::findChannel`）、挂门、titleCache → 页签、占位页就位；liftGate 换真 body 且 url 种子生效；关闭立即持久化（web 摘除、分屏折叠为单组）；归档从未打开的容器磁盘布局原样保留（N1 回归）；归档活动容器置位且布局文件保留。`make selftest-all` 的组合 3。
- **Y 组**（主链内）：不驱逐 × 快照回场——7 个容器（1 会话 + 6 web）全部常驻，往返回场断言句柄持续登记（kind 不落占位）、会话频道持续登记（body 从未销毁）、未挂门的页签不误挂门。
- 夹具安全：自检状态下状态根**强制**隔离到临时目录（无视外部导出的 STEER_STATE_ROOT——RESTORE 夹具会覆盖并删除状态根）。

## 11. 定案记录

- 激活态属于布局，随树持久化。
- `titleCache` 是对 sheet-handle-protocol.md §5 的补丁：运行时权威不变，持久化另存缓存。
- 描述符现在就带实例级 restore 字段（暂无改 UI）。
- 归档保留布局文件。
- auto 恢复时机 = 进入该 SessionContainer 时（不做应用启动全容器拉起）。
- 术语：「reload」保留给 body 内运行时刷新动作（浏览器地址栏旁的按钮）；跨启动语义一律叫 restore。
