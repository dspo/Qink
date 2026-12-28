# Piano sidecar spike：pi-durable 1.12.0 装进 bun 单文件产物

> 2026-12-28，分支 `feat/pr_piano`。目的：在写 Piano 的真 sidecar 之前，证明
> `@earendil-works/pi-durable`（coding-agent harness）能在 `bun build --compile`
> 单文件二进制里跑通 SQLite/JSONL 存储、codemode（QuickJS wasm）、图片处理
> wasm，并与 sidecar-sdk 的 hello/selfcheck 线协议对接。工作台架：
> `piano-harness/`（场景 `src/smoke.ts`、sidecar 入口 `src/main.ts`、
> `scripts/smoke-dist.ts` 量数）。

## 结论

**全部退出判据通过。** 单文件产物自包含（三份 wasm 全部嵌入，无旁件依赖），
SQLite 与 JSONL 存储在产物里都全绿，codemode 的 worker 沙箱在产物里可用，
crash/resume 恢复实测成立。冷启动比 `zu` 还快一个量级（35 ms vs 244 ms）。

## 退出判据

| # | 判据 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 场景在 `bun run`（SQLite）下全过 | **PASS** | `bun run smoke`：sqlite 10/10 步，155 ms；`bun test` 42 pass（engine 接入后：credentials / context / skills / harness 各带测试，含 proper-lockfile 互操作） |
| 2 | 场景在编译产物里全过（SQLite） | **PASS** | `smoke:dist` selfcheck `ok=true`：sqlite 10/10（168 ms）、jsonl 10/10（96 ms），`node:sqlite` 在产物里原样可用，无需回落 JSONL；selfcheck 现经 `openPianoHarness` 全链打开（步数从 12 改组为 10：S1 存储 / S2.2 photon 旁测 / S2 全链打开 / S3 会话+watch / S4 四工具+终答 / S5 重开保持） |
| 3 | codemode（quickjs-wasi）在产物里执行 `tools.read` 脚本 | **PASS** | S4.4 工具结果含 `PIANO-CODEMODE-OK-string`；wasm 定位 = **embedded**（`import … with { type: "file" }`）；worker 沙箱以 `workerUrl="./codemode-worker.ts"`（第二 build entrypoint 嵌入）跑通，另有 inline 沙箱兜底 |
| 4 | 图片处理器在产物里初始化 | **PASS** | `createNodePiImages({worker:false})` 与 `createNodePhotonImages({worker:false})` 均就绪；途径 = **embedded**：把**安装包自己 resolve 的那条 specifier**（photon 是浏览器包 `@silvia-odwyer/photon/photon_rs_bg.wasm`，不是 photon-node）以 type: "file" 导入后，bun 把它注册进 `$bunfs`，包内 `createRequire().resolve(...)` 在产物里就找得到，installed 入口零改动 |
| 5 | hello 握手（产物 ↔ sidecar-sdk） | **PASS** | `{"op":"hello"}` → `{op:"hello", ok:true, pianoDurableVersion:"1.12.0", protocolVersion:1}`，换行分帧，`smoke:dist` 5/5 次握手成功 |
| 6 | 数字（本机 darwin/arm64，bun 1.4.5；engine 接入后复测） | 见下 | 体积 **90.7 MiB**（95,153,922 B；内置 provider 目录合并进产物后 +2.8 MiB）；冷启动 spawn→hello **中位 73 ms**（5 次：70/72/73/75/1123，一次冷页离群）；selfcheck 期间 RSS 峰值 **115.6 MiB**（跑两遍完整场景，不可与空闲基线比）；握手后空闲常驻 RSS 中位 33.9 MiB 为 spike 期旧测（engine 接入后未重测空闲常驻）；对照 `zu`（本机已知值）：约 244 ms / 约 81 MB 空闲 |
| 7 | 1.10.0 与 1.12.0 共存 | **PASS** | bun 隔离布局两行并存互不污染：pi-harness 用 `pi-ai/pi-codemode/pi-coding-agent/pi-agent-core/pi-schema/pi-telemetry/pi-tui/pi-mcp` 全 1.10.0；piano-harness 用 `chord/pi-ai/pi-codemode/pi-durable/pi-schema/pi-telemetry` 全 1.12.0 + `pi-images` 0.1.1（独立版本线）+ `quickjs-wasi` 3.6.2 + photon 0.3.3/photon-node 0.3.4（Apache-2.0，非 copyleft） |

### crash/resume（best effort，实测成立）

`--crash-probe`：一轮跑到 bash 慢命令在途时 `process.exit(9)`（无清理）；
`--resume-probe` 重开同一 SQLite 文件：`inspect` 显示 `scheduling:"paused"`
+ 挂起的 `pi.tool`（phase `execute`，`sleep 3`，restarts:1）与等待中的
`pi.generation`（phase `tools`）；`resume()` 后 `waitForIdle` 收尾，转录补全
为 user/system/assistant/tool-result/assistant——被打断的一轮原样续完。

## 踩过的坑与解法

1. **产物里 installed 入口的 wasm 解析会失败**：`createNodePhotonImages` 在产物里报
   `Cannot find module '@silvia-odwyer/photon/photon_rs_bg.wasm'`（`createRequire`
   指向 `$bunfs` 虚拟路径）。解法不是改包代码，而是把**同一条 specifier** 以
   `import … with { type: "file" }` 导入（src/wasm.ts）：bun 把嵌入资产按包路径
   注册，产物内 `require.resolve` 就能命中。pi-images（`pi-images.wasm`）同理，
   只是要注意 photon 有浏览器包/`photon-node` 两个包名，pi-durable resolve 的
   是前者。
2. **codemode worker 的默认入口在产物里解析不到**（按创建者模块 URL 找）。按
   pi-codemode 的 types 注记：产物要传 `workerUrl` 的「嵌入 build entrypoint 的
   相对 specifier」——build.mjs 以第二 entrypoint 打进 `src/codemode-worker.ts`
   （内容只有 `import "@earendil-works/pi-codemode/worker"`），运行时传
   `./codemode-worker.ts`。smoke.ts 里做了三级自适应：默认 → 嵌入 specifier →
   inline 沙箱（同线程，探针失败时兜底）。
3. **bun 的 auto-install 陷阱**：脚本不在包目录里跑时，bun 会现场装最新版
   （探针里 quickjs-wasi 解析成 3.11.0 而不是 pin 的 3.6.2）。凡是要 import 其
   文件的包都声明成直接依赖并 exact pin。
4. **`watch.value` 不随提交自动刷新**（要 `watch.start()` 才推）：crash 探针改
   为直接轮询 `root.entries()` 才等到了「在途」窗口。
5. **`Harness.close(context)` 带上下文参数**；faux 工具参数类型用
   `Parameters<typeof fauxToolCall>[1]`。
6. **pi-durable 观测面**：watch 修订里 `pi.live` 键为 `run` / `generation` /
   `tools` 三类；entry kinds 是 `pi.user` / `pi.system` / `pi.assistant` /
   `pi.tool-result`（无逐条 `entry_appended` 的对应物，视图按修订推）。

## 许可

`@earendil-works/*` 全线 MIT；`quickjs-wasi` MIT；`proper-lockfile` 4.1.2 MIT（凭据锁，pi CLI 同款同版本）；photon 两者 Apache-2.0
（许可型，无 copyleft 传染）；bun 产物静态链接 JSC（LGPL-2.1）沿用 pi-harness
坑清单既有结论：随包带第三方声明与重链接说明。无新增 GPL/LGPL 依赖。

## 建议正式 sidecar 这样落地

- **存储**：SQLite（`openNodeSqliteStorage`，node:sqlite）为唯一正式路径——
  dev 与产物行为一致、单文件便于宿主归档；JSONL 留作调试旁路。
- **wasm 打包**：全部走嵌入（`with { type: "file" }` + 把安装包 resolve 的
  specifier 照抄一份），产物零旁件；copy-wasm 的旁件拷贝可以删除或仅作观测。
- **codemode**：第二 entrypoint + `workerUrl="./codemode-worker.ts"` 固定写进
  构建与运行时；inline 沙箱只留作降级路径。
- **依赖**：exact pin 1.12.0 一行（chord/pi-ai/pi-codemode/pi-durable/
  pi-schema/pi-telemetry）+ pi-images 0.1.1 + quickjs-wasi 3.6.2；与 pi-harness
  的 1.10.0 各自独立，升级互不牵动（隔离布局结构性保证）。
- **自检**：`selfcheck` op 直接保留——宿主拉起后先跑一遍 faux 场景即可验证
  SQLite/codemode/images 全链，应答带步骤 PASS/FAIL、RSS 峰值与 wasm 定位途径。

## 未覆盖

Windows / Linux 编译目标未验证（与 pi-harness 现状一致，仅 darwin-arm64）；
宿主 C++（SidecarRuntime/插件频道）未接线，本 spike 只验了 stdio 线协议；
`zu` 对照数字引用本机既有测量，未重跑。
