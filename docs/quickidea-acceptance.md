# QuickIdea 验收

逐项在真实窗口（非 offscreen）与真 sidecar 下操作并记录环境/期望/实际/结论；
自动化门禁与合成 selftest 结果记录在文末。真机目视验收清单保留给 User：
启动命令与要点见最后一节。

## 1. 入口 / 布局 / 宿主 chrome

- [ ] manifest：`id: "quickidea"`、surface `quickidea` / `qml` / `restore: "auto"` /
      `termination: "graceful"` graceMs 2000、`runtime: { type: "native" }`（`app_registry_test` 断言）。
- [ ] 新容器默认进入 QuickIdea；侧栏项目「+」、页签「+」、空容器页均有 QuickIdea 入口。
- [ ] 一项目/工作树一 Sheet，可同时多开；多个 QuickIdea Sheet 共享一个 sidecar 进程、
      各自 window 状态隔离；关闭全部 Sheet 后无残留 `openidea-server` 进程。
- [ ] Sheet 内无 QuickIdea 顶栏；Explorer 无「资源管理器」标题行；宿主 TitleBar 不出现
      QuickIdea 搜索 pill，不写 `ShellStore.quickIdeaActive`。
- [ ] Explorer 顶部仅目录名 + 分支 + worktree 胶囊；可收起为 26px rail；宽度拖拽范围
      180..min(440, mainArea*0.46)，状态随 Sheet 描述符恢复。
- [ ] 浅色/深色主题跟随宿主 `Theme.dark`；设计语言 token 一致。

## 2. 文件浏览器与文件操作

- [ ] 文件树懒加载展开/折叠，保留展开态；`FsChanged` 增量刷新。
- [ ] 类型图标按整名优先、扩展名兜底（见规格 §2.2.3）；Git 状态以颜色/淡化呈现并
      向祖先目录传播（ignored 不传播），无右侧 M/A 字母。
- [ ] 右键菜单：新建文件/目录、重命名、复制/粘贴、删除、在 Finder/Explorer 显示、
      在终端打开、查找/替换（按选中项范围）、Git 操作、比较；打开标签随文件操作同步。
- [ ] 选中文件/目录/无选择分别决定搜索与 FindBar 范围。

## 3. 编辑器工作区

- [ ] 初始单 pane 空工作区（不播种 mock 文档）；打开文件后激活并绑定 QuickMirror
      `EditorView`，文本与真实磁盘一致。
- [ ] 即时保存：编辑后 180ms 防抖自动 `doc_edit` + `doc_save` 写盘；无 dirty `*`、
      无保存按钮/例行保存弹窗；保存成功静默。
- [ ] 关闭 tab / pane / Sheet、切换 worktree、应用退出前 flush 在途保存；
      保存失败保留错误并重试，不丢数据。
- [ ] 同一文档多 pane 打开：`SharedEditorState` 同步文档/事务，选区与视口独立。
- [ ] tab 条：坍平直角、无圆角/间距；横向滚动无滚动条；中键/右键/`Cmd+W` 关闭；
      关闭最后 tab 折叠 pane，全部关闭显示空态且 Sheet 保持打开。
- [ ] tab 拖拽：阈值 4px 幽灵；tab 条排序（含 scrollX 映射）；四分之一边缘判定
      left→right→top→bottom，半屏 tint+2px 边框预览；中心并入；唯一 tab 拖自身边缘无操作；
      跨 pane 移入空 pane 折叠。
- [ ] 分屏中缝 6px 命中/1px 线，拖拽 ratio clamp 0.08..0.92，双击复位 0.5。
- [ ] 面包屑、FindBar（`Cmd+F` 打开当前文档查找/替换/匹配计数，`Esc` 关闭清理）。
- [ ] 补全/悬浮/签名/CodeAction/InlineGhost/重命名/冲突弹层不抢焦点，键盘可达，
      接受/取消/导航行为正确。
- [ ] LSP：clangd completion/hover/signature/goto/references/symbols/call/type hierarchy/
      code action/rename/format/inlay/inline completion 正常；诊断事件显示与问题面板一致。
- [ ] Markdown：`Cmd+Shift+M`（其它平台 `Ctrl+Shift+M`）并排预览；标题/段落/列表/引用/表格/代码块/图片/
      相对链接打开项目文件、http 链接交系统浏览器；非 Markdown 清空。

## 4. 搜索

- [ ] 编辑器 `Cmd+F` 不打开侧面板；Explorer 选中文件/目录/无选择时 `Cmd+F`/右键
      按 scope 启动搜索（file/directory/project）；scope 徽标正确。
- [ ] `search_start` 流式结果分组、include/exclude、大小写/正则/全词；取消/stale/
      limitHit；点击结果打开并定位选区。
- [ ] 替换当前文件可撤销；替换项目内全部命中并同步打开文档，失败报告明确。
- [ ] Search Everywhere：macOS `Cmd+N` / `Cmd+Shift+N` / `Cmd+E`（其它平台 `Ctrl+N` /
      `Ctrl+Shift+N` / `Ctrl+E`）文件 / 符号 / 最近文件、连按两次 Shift 总入口；结果跳转正确。

## 5. Git / worktree / Diff / 冲突

- [ ] Git 面板：变更树 / 暂存 / 取消暂存 / 丢弃；提交信息非空提交成功并刷新日志。
- [ ] 分支切换/创建/删除/合并/变基入口；日志列表多分支 lane 图；stash 列表与操作；
      错误 toast 明确。
- [ ] DiffViewer：并排/统一只读 EditorView、语法高亮、旧红/新绿行装饰、跳到变更行；
      提交详情与修订 from/to diff 可用。
- [ ] 冲突版本 BASE/OURS/THEIRS/MERGED 展示与写回，随后可暂存提交。
- [ ] 目录比较（revision vs 工作区、任意两目录）及合并保存（client 本地复制，兼容 protocol 5 移除 fs_copy_merge）。
- [ ] worktree 胶囊：列出主树 + feature；当前标记正确；切换当前 Sheet 先 flush、
      重置状态并更新标题/描述符，失败保留原根；新 Sheet 打开同一 canonical root 去重聚焦。
      不提供创建/移除 worktree 交互。

## 6. 设置 / 最近 / 持久化 / 生命周期

- [ ] SettingsStore quickidea 分区 27 字段（9 行为/外观 + 18 `binding.*`）默认值与
      渲染；修改后即时生效并持久化；字号/行高（含 1.55 小数）/行号/inlay/Git 自动刷新/
      Stash 未跟踪/搜索默认值生效；快捷键定制的冲突/保留键校验与空值禁用。
- [ ] 无旧 QSettings 旁路；旧设置不自动迁移。
- [ ] recent.json 原子写，最近项目列表正确；Sheet 描述符布局/Explorer/侧面板/根路径
      重启后恢复。
- [ ] Sheet 关闭/应用退出生命周期优雅 flush，不弹保存确认；sidecar 进程终止无残留。

## 7. 平台 / 打包 / 许可

- [ ] 构建链：CMake 默认不把 `quickidea-sidecar` 挂入 Steer/ALL（`STEER_BUILD_QUICKIDEA_SIDECAR`
      默认 OFF，脚本失败不阻断 Steer），显式 `make quickidea-sidecar`/CI 单独步骤执行；
      本地已有 `third_party/openidea-server/macos-arm64/openidea-server` 时：若旁有与当前
      源码 pin 一致的 `.source-pin` 标记则直接跳过 cargo；无标记的分发缓存按 `CHECKSUMS`
      校验后跳过；默认所有流程（本地/CI/发版）复用或下载 `PREBUILT` 固定版本预构建
      制品（压缩包 + 二进制双 sha256 校验），不跑 cargo；仅显式 `--from-source` 才用
      钉定 Rust `1.100.1` 源码构建并校验源码 pin（commit + 干净 `Cargo.lock`）；
- [ ] 仓库不提交二进制/许可：`third_party/openidea-server/` 仅跟踪 README/CHECKSUMS/
      `.gitignore`；`script/bundle-mac` 把 sidecar 随包带入
      `Contents/Resources/quickidea/`（`openidea-server` + `licenses/`，
      `.source-pin`/`.licenses-pin` 不进包）并登记进 bundle 自包含审计与 ad-hoc 签名；
      产物缺 sidecar 或 `licenses/` 缺主许可文本即打包失败；打包产物
      （`STEER_PACKAGED_BUILD`）只凭该放置位即可启动真 sidecar。
- [ ] sidecar 缺失/不可执行/协议不符/必需命令缺失 → Sheet 明确不可用提示与指引，不崩溃；
      指引按构建形态区分来源（开发构建指向脚本/开发树，打包构建指向重新打包）。
- [ ] 升级脚本 `script/quickidea/build-sidecar.sh`、`package-sidecar.sh --verify/--dry-run`
      可用；无 pin 允许时不静默改 `CHECKSUMS`；构建失败清理 `.tmp` 不污染/破坏缓存；
      `build-sidecar.sh` 构建/校验通过即分发目录完整（二进制可执行 + `.source-pin` +
      `licenses/` + `.licenses-pin` 清单）：缓存命中不调 cargo 并补齐不完整的许可目录
      （缺失或只落一部分），补齐路径校验源码 pin（错 pin 的检出拒绝），源码缺许可文本
      在构建前即拒（不调 cargo、不留半成品），参数可任意组合、`--print-dist-dir` 只取位
      不构建不落盘；
      `package-sidecar.sh` 产出的 `<os>-<arch>/` 含二进制与 `licenses/` 完整目录，缺许可
      来源明确失败；构建落盘写 `.source-pin`（repo+commit），本机构建 pin 一致时跳过
      cargo 且不比对 `CHECKSUMS`；源码/文档无本机旧仓绝对路径依赖。
- [ ] Linux/Windows 盲写编译通过；macOS Intel 不提供支持且有明确提示。
- [ ] 许可台账 `docs/dependency-management.md` 登记 OpenIDEA（Apache-2.0）、
      QuickMirror / QuickIdea；无旧仓绝对路径依赖。

## 8. 自动化结果记录

环境：macOS arm64，Qt 6.12.1（Homebrew `/opt/homebrew`），真 sidecar OpenIDEA 0.1.62-nightly.20261219（protocol 5）。
以下为本地门禁命令与实测结果（2026-12-21 更新：`feat/quickidea_full` 首轮；随包分发
行来自 `feat/bundle_quickidea_sidecar`）：

| 门禁 | 结果 |
|---|---|
| `cmake --build build -j 12` | 通过（默认不触发外部 sidecar；`make quickidea-sidecar` 本地缓存校验跳过） |
| `ctest --test-dir build --output-on-failure` | 通过（含 quickidea_editor_layout / quickidea_server / app_registry / settings_store） |
| `make lint`（边界 / qmllint / QML 卫生 / clang-format+tidy / design-lint） | 通过 |
| `QT_QPA_PLATFORM=offscreen STEER_SELFTEST=1 STEER_SELFTEST_QUICKIDEA=1 ./build/Steer.app/Contents/MacOS/Steer` | 83 项全 PASS（真 sidecar 端到端 + fake server 回归：含真 clangd format/rename `new_text`、注释/字符串重命名、docPatched 文档冲突重新加载/保留本地、切 tab 不重建 EditorView、分屏中缝几何绑定、Cmd+F 焦点作用域、doc_edit 失败重发、阻塞后继续输入再关闭标签页不挂起、cancel_request `id` 参数、Git 冲突取消不改写、目录覆盖方向） |
| `QT_QPA_PLATFORM=offscreen STEER_SELFTEST=1 STEER_SELFTEST_SETTINGS=1 ./build/Steer.app/Contents/MacOS/Steer` | 55 项全 PASS（含 number 字段 DoubleSpinBox 渲染/写回断言） |
| `bun test script/bundle script/check-surface-dispatch.test.ts script/check-extension-roster.test.ts script/theme-token-sync.test.mjs` | 114 pass |
| `bun run typecheck` | 通过 |
| `script/quickidea/build-sidecar.sh` / `package-sidecar.sh --verify` | 本地分发缓存按 CHECKSUMS 校验跳过通过；本机构建 `.source-pin` 匹配跳过、pin 变化重入构建、无标记不匹配拒绝与 `package-sidecar.sh` 许可目录/缺源失败已在临时仓库脚本夹具验证（首轮为手动夹具；其中 pin 变化重入构建与无标记分发缓存的 CHECKSUMS 裁决现由下行 `sidecar-build.test.ts` 自动化钉住） |
| `bun test ./script/quickidea/sidecar-build.test.ts`（build-sidecar.sh 分发目录不变式夹具） | 11 pass：全新构建产出可执行二进制 + `.source-pin` + `licenses/` + `.licenses-pin` 清单；缓存命中不调 cargo 并补齐缺失/只落一部分（只丢 NOTICE 也补）的许可目录；许可齐全不碰源码；无标记的旧目录三份齐全按最严口径判完整；缓存缺许可且显式检出 HEAD 非 pin 明确拒绝；源码不可得明确失败；源码缺许可文本构建前即拒（不调 cargo、不留半成品）；`.source-pin` 不一致重入 cargo；`--print-dist-dir` 任意位置、与 `--force` 组合都只取位，未知参数 exit 2；无 `.source-pin` 的分发缓存 CHECKSUMS 一致跳过并补齐（打印错配警告与许可来源 commit）、不一致拒绝 |
| `bun test script/bundle` / `bun run typecheck:bundle` | 89 pass（含 `placeExternalSidecar` 5 例：整体进包与内部标记不进包、dest 残留干净落位、不可执行/缺二进制不落文件、缺主许可文本四种形态、`LICENSE-APACHE` 也认）/ 通过 |
| `./script/bundle-mac`（worktree，工作区模式，不带 `-i`/`-o`） | 通过（评审修复后重跑 400s；app 609M / dmg 258M）：Build 阶段 sidecar 按源码 pin 缓存命中 0s；Deploy 后 `Contents/Resources/quickidea/` = `openidea-server` + `licenses/{LICENSE,NOTICE,THIRD_PARTY_LICENSES.md}`（`.source-pin`/`.licenses-pin` 不进包）；bundle 自包含审计通过；`codesign --verify --deep --strict` 通过；入口尾部兜底通过 |
| 打包产物 QuickIdea selftest（`STEER_SELFTEST=1 STEER_SELFTEST_QUICKIDEA=1`，清除 `STEER_QUICKIDEA_SIDECAR*` 环境变量） | 83 项全 PASS：`STEER_PACKAGED_BUILD` 产物只凭 `Contents/Resources/quickidea/openidea-server` 完成真 sidecar 握手/打开项目/真 clangd format/重命名/Git/生命周期无残留。产物只带 cocoa 平台插件，offscreen 运行系在临时拷贝内补入 Homebrew `libqoffscreen.dylib` 重签后执行（`dist/` 产物未改动） |
| `script/quickidea/build-sidecar.sh`（真 cargo，Rust 1.100.1） | 固定版本预构建制品下载校验（`openidea-server 0.1.62-nightly.20261219 (protocol 5)`，`PREBUILT` + `CHECKSUMS` 双 sha256）；`--from-source` 才走 cargo；旧脚本产出的缓存制品命中后不调 cargo 即补齐 `licenses/`；再次运行直接跳过 |

说明：offscreen selftest 覆盖了真 sidecar 握手、文件树加载、打开/编辑/自动保存、
真 clangd format、多 pane 共享文档、切 tab 保持 EditorView、FindBar、三类搜索 scope、
Search Everywhere、Git/Diff、worktree 列表/切换/新 Sheet 去重、设置默认值、最近项目、
Markdown 预览与关闭清理、Cmd+F 焦点内/外快捷键作用域、注释/字符串重命名与真 clangd
`new_text`、worktree 切换信任/LSP 就绪、fake server docPatched 冲突保留本地/重新加载、
Git 冲突取消不改写、目录覆盖方向与 `cancel_request {id}` 等；sidecar 构建链默认 opt-in、
本地本机构建按 `.source-pin` 跳过、无标记分发缓存按 `CHECKSUMS` 跳过、CI 显式钉定 Rust
并校验源码 pin 完整构建（实测制品不比对 sha256），二进制与许可不入仓、随
`script/bundle-mac` 进包；纯视觉/鼠标拖拽细节
（tab 四向预览、中缝手感的目视、真窗主题）仍需按上面 §1–§7 在真窗中逐项勾选确认。

## 9. 真机目视验收入口

在 worktree 根构建后启动：

```sh
QT_ROOT_DIR=/opt/homebrew cmake --preset macos
cmake --build build --target Steer -j 12
./build/Steer.app/Contents/MacOS/Steer
```

验收要点：新建容器默认进入 QuickIdea（或无残留 Sheet 时从入口打开 QuickIdea）；
确认无顶栏/无 Explorer 标题行/宿主 titlebar 未变；打开 `third_party/openidea-server/README.md`
或仓库内 C++ 文件编辑后直接看磁盘一致；`Cmd+F` 只开编辑器 FindBar；Explorer 选中文件/
目录后搜索 scope 徽标变化；拖 tab 到四边预览分屏与中缝拖拽；右键 worktree 胶囊切分支与
新 Sheet 去重；设置窗口修改字号/行高/快捷键后重启保持；关闭全部 QuickIdea Sheet 后
`pgrep -f openidea-server` 无残留。

随包验收（打包产物）：`./script/bundle-mac -i -o`（首次会在 Build 阶段 cargo 构建
sidecar，约 10 分钟；之后按 `.source-pin` 缓存跳过），打开 QuickIdea Sheet 不再出现
「QuickIdea 后端不可用」；`ls /Applications/Steer.app/Contents/Resources/quickidea`
应见 `openidea-server` 与 `licenses/`。

> 旧参考仓 quickidea 与 quickmirror 的删除属破坏性操作，留待 User 确认后执行；
> Steer.app 构建/测试/开发已不依赖它们。
