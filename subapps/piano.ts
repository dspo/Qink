// piano 子应用 manifest。Piano 取代 thinking sheet（subapps/thinking.ts 已随
// ThinkingSheet 退役删除）：会话侧从进程内 QuickJS harness（thinkingjs）迁到
// Bun 单文件 sidecar（piano-harness），宿主侧 C++ 装配层 PianoLink /
// PianoConversation 已就位（docs/piano-host.md），body 是 Steer/piano/PianoSheet.qml。
import type { SubAppManifest } from "@steer/protocol";

export default {
  schemaVersion: 1,
  id: "piano",
  version: "0.1.0",
  surfaces: [
    // piano 会话：qml 承载（PianoSheet body）；restore auto——会话身份是宿主
    // sheet id（"piano:<containerId>-<n>"），服务端落 piano.meta.key（协议 §5），
    // 恢复描述符重放同一 sheet id 即同 key 附着续跑；termination immediate、
    // graceMs 0——**关闭 sheet = 脱离**（协议 §9 语义备忘）：sheet 只是视图，
    // 运行在 sidecar 服务端继续，PianoConversation 由 PianoLink 按会话键持有到
    // 进程生命周期结束，重开 sheet 读到的是活状态；显式停止才 conversation.
    // abort()。所以 close 无后事、不问用户，宿主编排按 immediate 直接完成。
    {
      kind: "piano",
      hosting: "qml",
      restore: "auto",
      termination: "immediate",
      graceMs: 0,
      title: "Piano",
      glyph: "pulse",
    },
  ],
  // Bun 单文件子进程（piano-harness 的 bun compile 产物，piano-harness/dist/ 内）。
  // 声明字段与 zu 同构（fields、命名），差异只有产物名与 dist 目录：开发态程序
  // 路径由宿主按 STEER_SOURCE_DIR/distDir/binary 推导（SidecarRuntime devPath
  // 候选），打包按 distDir/binary 取件（script/bundle 管线按声明枚举）。
  runtime: {
    type: "sidecar",
    binary: "piano-harness", // bun compile 产物名（dist/ 内）
    distDir: "piano-harness/dist", // 开发树产物目录（相对仓库根）
    envOverride: "STEER_PIANO_HARNESS",
    // v3 = 频道化信封（@steer/protocol PROTOCOL_VERSION，与 zu 同版）
    protocolVersion: 3,
    // 单实例：一个 piano 进程服务全部会话（会话库 SQLite 单写者，协议 §8），
    // 宿主监管（PianoLink 持有唯一 SidecarProcess）
    singleton: true,
    // framing 缺省 newline（换行分帧，协议 §2），不另声明；
    // wasm 资产经 bun `import with { type: "file" }` 动态导入（变量 specifier）：
    // 编译产物不会真正内嵌，运行期仍按「cwd node_modules → 可执行文件同目录旁件」
    // 解析——随包必须带上这 3 个 wasm（bundle.files → Helpers），其中 photon 改名
    // piano-photon_rs_bg.wasm 以避免与 pi 的同名旁件冲突（src/wasm.ts 单源）。
    // 唯一的整目录旁件是 @oh-my-pi/pi-natives 的原生 addon：
    // 其 loader 用 process.dlopen 按磁盘路径加载（不走 bun 的 .node 内嵌），
    // copy-natives 落 dist/natives/<version>/，运行时 PI_NATIVES_DIR 钉在
    // dirname(execPath)/natives（macOS .app 为 Contents/Resources/natives；
    // src/natives.ts），整目录旁件随包进 Contents/Resources/natives（Helpers
    // 下含点子目录会被 codesign 当嵌套 bundle，整包签不过）
    bundle: {
      files: ["piano-photon_rs_bg.wasm", "pi-images.wasm", "quickjs.wasm"],
      dirs: ["natives"],
    },
  },
  capabilities: [],
} satisfies SubAppManifest;
