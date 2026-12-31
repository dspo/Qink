# 增量更新（schema 2）：已安装树差分与文件树校验

本文是自动更新协议 schema 2 的设计/实施契约。它建立在
[local-release-update.md](local-release-update.md) 描述的 schema 1 协议之上：
schema 1 继续服务尚未升级的旧客户端，schema 2 是新的自动更新协议，
**不常驻旧安装包 baseline**，以已安装的 app 树为差分旧数据源。

## 0. 名词

| 名词 | 含义 |
| --- | --- |
| 应用版本 | `v0.3.1` 等严格三段 release tag（`tag`/`version`，不是协议版本） |
| schema 1 | 现行 `steer-update.json` 的 `schemaVersion: 1`，package kind 仅 `macos/dmg`、`linux/tar-zst` |
| schema 2 | 本文定义的 `schemaVersion: 2`，package 带 `tree` 元数据，macOS `kind=zip`、Linux `kind=tar-zst`（多帧） |
| tree manifest | 发布侧生成的签名文件树清单（见 §3.3），描述目标版本的每个目录/文件/符号链接与压缩条目偏移 |
| 已安装树 | 当前已安装的 app 根：macOS `/Applications/Steer.app` 目录；Linux `~/.local/opt/Steer/current/` 指向的版本目录 |

## 1. 背景与目标

### 1.1 为什么不能继续整包下载

- 当前 macOS 自动更新资产是整张 `Steer.dmg`（约 258MB），Linux 是单流
  `tar.zst`；一次小版本更新也全量下载。
- **DMG 不能做块级差分**：实测两份真实 DMG（211MB/213MB，近乎同源构建）
  固定 1/2/4MiB blockmap 命中率为 **0%**；`zstd --patch-from` 补丁仍有
  158MB（旧包 74.6%），跨版本 213→258MB 补丁 224MB。DMG 是压缩磁盘镜像，
  文件布局/元数据变化会让压缩流整体重排。
- 现有客户端会把下载包清理掉，且旧包是 dmg/tar.zst；上一版若从旧协议整包
  安装，本地没有新格式包可以做 archive chunkmap 的 baseline。
- ZCode/electron-updater 的做法是在系统 Caches 目录静默保留约 586MB
  （实测：`update.zip` 292MiB + `pending/…zip` 292MiB，两份同内容独立文件
  + blockmap），无用户同意/清理入口。Steer 不采用这种常驻占用。

### 1.2 目标

- `N → N+1` 仍可整包平滑升级（N+1 按 schema 1 发布，旧客户端可正常安装）。
- `N+1 → N+2` 起自动更新走增量：只下载变化的**文件压缩条目**，预期十几 MB。
- **不持久化任何 250–300MB 的旧包 baseline**；差分旧数据源是已安装的 app 树，
  更新过程中的临时 staging 与现有安装流程同量级，成功后清理。
- 跳过版本也能工作：以**文件内容哈希**比对，不绑定「上一版→下一版」补丁对。
- 新协议失败关闭：文件树清单与每个文件都验签/校验哈希，最终仍以
  `SteerUpdater` 的树校验 + `codesign --verify --deep --strict`（macOS）/
  版本校验（Linux）兜底。

### 1.3 非目标

- 不引入长期双清单/双协议通道：schema 2 切换后，未升级到桥接版本（N+1）的
  旧客户端需手动下载 Release 页面的 `.dmg`（Release 仍保留 dmg 作为人工资产）。
- 不做 archive chunkmap / CDC / 逐对 zstd patch（已论证不满足“零 baseline”）。

## 2. 升级协议演进（桥接版本）

`steer-update.json` 保持原路径不变：

```text
GET <endpoint>/releases/latest/download/steer-update.json
GET <endpoint>/releases/download/<tag>/<asset>
```

schema 版本由清单顶层 `schemaVersion` 区分：

- **N+1（桥接版本）**：继续发布 `schemaVersion: 1`（dmg/tar-zst 全量）。
  N+1 二进制同时支持解析 schema 1 与 schema 2。旧客户端 N 照常整包升级到 N+1。
- **N+2 起**：`steer-update.json` 切换为 `schemaVersion: 2`。N+1 客户端用
  已安装树差分升级；N+1 之前的旧客户端因 `schemaVersion != 1` 无法自动跨版本
  更新，只能从 Release 页面手动下载 dmg（发布管线继续产出/上传 dmg 作为人工资产）。
- 发布 workflow 通过仓库 variable `STEER_RELEASE_SCHEMA`（缺省 `1`）选择
  清单协议；N+2 发版前把它设为 `2`。

## 3. schema 2 协议

### 3.1 清单结构

```json
{
  "schemaVersion": 2,
  "tag": "v0.3.2",
  "version": "v0.3.2",
  "notes": "可选更新说明",
  "packages": [
    {
      "platform": "macos",
      "arch": "arm64",
      "kind": "zip",
      "file": "Steer-v0.3.2-macos-arm64.zip",
      "size": 123456789,
      "sha256": "…64 hex…",
      "signature": "…base64 Ed25519…",
      "tree": {
        "file": "Steer-v0.3.2-macos-arm64.zip.tree",
        "size": 23456,
        "sha256": "…64 hex…",
        "signature": "…base64 Ed25519…"
      }
    }
  ]
}
```

- schema 2 的 `platform/kind` 严格限定：`macos` 只接受 `zip`，`linux` 只接受
  `tar-zst`；`tree` 对象必填，字段规则同 package（合法资产名、正 size ≤4GiB、
  64 hex sha256、base64 Ed25519 签名）。
- schema 1 的解析规则保持不变（dmg/tar-zst，无 tree）。
- 同一 manifest 内 `(platform, arch, kind)` 唯一；不允许 schema 1/2 混在一个清单里。

### 3.2 签名

- **package 签名**沿用现有 `steer-update-v1` 规范载荷（8 字段，kind 参与签名）：

```text
steer-update-v1
<tag>
<platform>
<arch>
<kind>
<file>
<size>
<sha256>
```

- **tree 签名**使用新规范载荷 `steer-update-tree-v1`，把 package 与 tree 资产
  绑定在一起：

```text
steer-update-tree-v1
<tag>
<platform>
<arch>
<kind>
<package.file>
<package.size>
<package.sha256>
<tree.file>
<tree.size>
<tree.sha256>
```

- `SteerUpdater` apply job 的 package 验签仍用 `steer-update-v1`（结构不变）；
  schema 2 job 额外携带 tree 元数据，helper 用 `steer-update-tree-v1` 独立验签。

### 3.3 tree manifest 资产格式

tree manifest 是文本行格式（helper 无 JSON 解析器，且需确定性排序）：

```text
steer-tree-v1
dir\t<mode octal>\t<pathHex>
symlink\t<mode octal>\t<targetHex>\t<pathHex>
file\t<mode octal>\t<size decimal>\t<sha256 hex>\t<packOffset decimal>\t<packLength decimal>\t<compression>\t<pathHex>[\t<xattrSpec>]
```

- 文件条目可选第 9 字段 `<xattrSpec>`：`nameHex=valueHex[,nameHex=valueHex...]`，
  按 xattr name 的 UTF-8 字节序排序；用于携带 macOS code signing 写入的
  `com.apple.cs.*` 扩展属性（macOS 26 上 `Contents/Helpers` 内非 Mach-O 文件会被
  `codesign --deep` 以 xattr 形式单独签名，丢失后 `codesign --verify --deep --strict`
  会失败）。`com.apple.provenance` 等系统自动附着的 xattr 不记录。目录/符号链接条目
  不支持 xattr 字段。

- 第一行固定 `steer-tree-v1`；之后每个条目一行，字段用 `\t` 分隔。
- `<pathHex>` / `<targetHex>`：UTF-8 字节的小写十六进制；路径相对安装根，使用
  `/` 分隔，禁止前导 `/`、`..`、`.`、空段、NUL；目标路径同样校验（符号链接
  target 允许相对/绝对但必须无 NUL）。
- 条目按解码后的 path 的 **UTF-8 字节序**严格递增（无重复）。
- `<mode>`：权限位八进制（如 `755`、`644`），不含文件类型位；helper/client
  应用时按该 mode `chmod`。
- `<compression>`：`deflate`（macOS zip 的 raw deflate）、`zstd`（Linux 多帧
  `tar.zst` 的单帧帧）、`none`。
- 文件条目的 `packOffset`/`packLength` 是**发布包资产文件内**该文件压缩数据的
  字节区间（0-based，`offset+length <= package.size`）；目录/符号链接条目没有
  pack 字段。
- 校验上限：条目数 ≤ 200000，path 长度 ≤ 4096，文件 size 与 package size
  有界（≤4GiB），所有解析/字段错误 fail-closed。

tree manifest 的根：

- macOS：相对 `.app` bundle 根（例如 `Contents/MacOS/Steer`、`Contents/_CodeSignature/CodeResources`）；
- Linux：相对安装版本目录根（例如 `bin/Steer`、`VERSION`、`lib/…`、`Helpers/…`）。

### 3.4 包格式

- **macOS（`kind=zip`）**：确定性 zip，顶层目录 `Steer.app/`，常规文件用
  raw deflate（或 `none` 若压缩无收益），目录/符号链接保留 Unix mode 与
  symlink 语义；发布包同时保留 `.dmg` 作为人工安装资产（manifest 不引用它）。
- **Linux（`kind=tar-zst`）**：确定性 ustar 流按条目切成多个独立 zstd 帧后
  拼接（`zstd -d` / `tar --zstd -xf` 支持多帧，helper 全量解包命令不变）；
  每个常规文件的压缩帧 offset/length 记入 tree manifest。确定性地写 tar
  header（排序路径、mtime=0、uid/gid=0、固定 mode）。
- 两个平台的文件条目压缩数据偏移都记录在 tree manifest，因此客户端可用
  HTTP Range 只取变化文件条目。
- Linux ustar 头限制：路径必须能拆成 ≤155 字节 prefix + ≤100 字节 name（总长
  ≤255），符号链接 target ≤100 字节；超限在打包阶段 fail-fast（当前发布树不
  依赖 PAX 长名头）。

## 4. 客户端（UpdateController）增量流程

### 4.1 流程

对 schema 2 清单：

1. 选中 package（macOS `zip` / Linux `tar-zst`）与 tree 元数据；显示 available
   的 size 仍用 package.size（仅展示全量包大小）。
2. 点「下载更新」后先 GET tree manifest 资产，按 `tree.size` 限制流式写入
   `updates/<tag>/<tree.file>`，校验 size + sha256 + tree 签名，再解析 tree
   manifest（复用 `TreeManifest` 严格解析器）。
3. 解析已安装树根（macOS `/Applications/Steer.app`；Linux
   `~/.local/opt/Steer/current`），在后台线程（QtConcurrent）按 tree 条目比对
   常规文件：路径缺失/类型不符/大小不同/sha256 不同 → 标记为待下载；目录与
   符号链接不需要下载内容。**不保存旧包 baseline**。
4. 对每个待下载文件按 tree 的 `packOffset/packLength` 向 package 资产发单段
   `Range: bytes=start-end` 请求；要求 `206` 且 `Content-Range` 与请求一致；
   解压（macOS `deflate` 用 zlib raw inflate；Linux `zstd` 帧用 zstd 流式
   解压）后校验文件 size/sha256，写入 `updates/<tag>/overlay/<path>`。
5. 进度：`totalBytes = tree.size + Σ 待下载条目 packLength`，`receivedBytes`
   随 tree 与各 Range 响应递增；UI phase 仍为 `downloading`，文案/进度含义由
   进度属性表达（必要时后续再加明确「合并校验」阶段，不阻塞本协议）。
6. 全部下载完成后进入 `ready`；`pending.json` 记录 `schemaVersion=2`、
   package（含 tree）、`apply_mode=delta`（或 full）。重启前不把文件复制进
   安装目录。

### 4.2 Range 不可用/失败的回退

- 首个 Range 请求返回 `200`（服务端忽略 Range）、缺少/不匹配 `Content-Range`
  或 `416`：视为不支持 Range，中止 delta、清理 overlay 暂存，自动回退为**全量下载**
  package 资产（仍先保存已校验的 tree manifest，`apply_mode=full`）。
- 网络错误/超时/校验失败：按现有 `error` 状态失败，不静默吞掉。
- 取消下载：清理 tree/overlay 暂存并回到 `available`（保留已有 ready 包语义）。
- 无已安装树/根不可读：直接走全量下载路径（不需要已安装树）。

### 4.3 全量下载（schema 2 fallback）

沿用 schema 1 的流式下载/大小上限/SHA-256/Ed25519 校验，写入
`updates/<tag>/<package.file>`；`apply_mode=full`。schema 2 全量包同样需要
tree manifest 资产（已下载保存），job 中携带 tree 元数据。

### 4.4 pending 恢复

`pending.json` 保存 schemaVersion、package（含 tree）、apply_mode；恢复时校验
tree 文件存在/大小 + package 文件（full 模式）/overlay（delta 模式）存在，再
恢复 `ready`。

## 5. `SteerUpdater`（helper）schema 2

helper 新增 job schema 2（schema 1 保持兼容）：

```text
schema=2
tag=<hex>
version=<hex>
platform=<hex>
arch=<hex>
kind=<hex>
file=<hex>
package=<hex path>
sha256=<hex of sha256 string>
size=<decimal>
signature=<hex>
tree_file=<hex asset basename>
tree_size=<decimal>
tree_sha256=<hex of sha256 string>
tree_signature=<hex>
apply_mode=<hex "full" | "delta">
install_root=<hex>
relaunch=1
old_pid=<decimal>
```

- 路径白名单：
  - tree 文件必须位于 `updates/<tag>/<tree_file>` 且为普通文件、size/sha256 匹配；
  - delta 的 overlay 固定为 `updates/<tag>/overlay/` 目录；
  - full 的 package 必须是 `updates/<tag>/<file>` 普通文件；delta 允许 package
    文件不存在（但仍校验 job 里的 package 路径字符串符合约定）。
- 验签：job package 签名（`steer-update-v1`）+ tree 签名
  （`steer-update-tree-v1`，tree asset 名为 `tree_file`）。
- 树校验（两种模式共用）：解析 tree manifest，要求 staging 树与 manifest
  条目集合完全一致（无多余文件/目录/链接）、类型/权限/符号链接 target/
  文件 size+sha256、文件 xattr（manifest 中声明的 name/value 字节精确匹配）
  全部匹配；校验使用 OpenSSL EVP 流式 SHA-256（不逐文件起 shell）。
- 物化 staging（full 解包后 / delta 复制旧树并覆盖 overlay 后）统一按 manifest
  chmod mode，并清除旧 `com.apple.cs.*` xattr 后写入 manifest 声明的 xattr，
  保证 zip 解包/增量重建后的签名与原始签名树一致，`codesign --verify --deep --strict`
  可通过。
- **full**：macOS zip 用 `ditto -x -k` 解到临时目录取 `Steer.app`；Linux
  tar.zst 用 `tar --zstd -xf` 解到 staging；再走树校验 + 版本校验 + macOS
  `codesign --verify --deep --strict`，原子替换/回滚逻辑沿用现有实现。
- **delta**：
  - macOS：`ditto` 复制当前 `/Applications/Steer.app` 到 staging；
  - Linux：复制 `~/.local/opt/Steer/current`（当前版本目录）内容到 staging；
  - 删除 staging 中不在新 tree manifest 的条目；按 manifest 创建/替换
    overlay 中已下载的常规文件、按 manifest 重建符号链接与目录并 chmod
    mode；随后做完整树校验、版本/签名校验与原子替换。
  - 失败回滚旧版本并重开旧 app；apply 成功后控制器清理旧 tag 暂存目录。
- 安全：所有 staging 操作只作用于白名单 install_root 下的 staging/backup；
  overlay/tree 路径不接受绝对路径/`..`；helper 不联网、不执行包内脚本。

## 6. 发布工具与 CI

### 6.1 `script/release-local`

- `pack.ts`：确定性打包器
  - `buildZipPack(rootDir, outPath, treePath, {rootPrefix:"Steer.app"})`：写 zip
    与 tree manifest（记录每个文件压缩数据 offset/length/method、sha256、mode）。
  - `buildTarZstPack(rootDir, outPath, treePath)`：写多帧 tar.zst 与 tree
    manifest（每文件内容独立 zstd 帧，frame offset/length 入 manifest）。
  - tree sidecar 写为 `<artifact>.tree`，内容为 §3.3 的未签名条目文件。
- `publish --schema 1|2`：缺省 `1`（保持旧行为）。schema 2 时：
  - 只接受 schema 2 合法 kind（mac `zip`、linux `tar-zst`）；
  - 要求 `<artifact>.tree` sidecar 存在并校验条目偏移/路径/排序；
  - 复制 package 为 `Steer-<tag>-<platform>-<arch>.<ext>`，复制 tree 为
    `<packageFile>.tree`；计算 size/sha256，分别签 package（v1 payload）与
    tree（tree payload）；写 schemaVersion=2 清单并合并同 tag 条目；
  - 拒绝与已存在清单的 schemaVersion 不一致的覆盖/混写。
- `verify`：支持 schema 1/2；schema 2 额外校验 tree 签名与 tree 元数据一致性
  （`--json` 输出含 tree）；可用清单 URL 校验，发布后 CI 仍核对 package 与
  tree 资产大小。
- `serve`：为 GET/HEAD 增加单段 HTTP Range 支持：`Accept-Ranges: bytes`、
  `206 Partial Content` + `Content-Range`、`416`（越界/非法）；无 Range 时
  仍返回完整 200。

### 6.2 bundle / flatpak 管线

- `script/bundle/pipeline.ts`（macOS）：在签名完成后、dmg 打包同阶段额外产出
  `Steer.zip` 与 `Steer.zip.tree`（来自已签名的 `Steer.app`；zip 顶层
  `Steer.app/`）；dmg 继续按原逻辑产出。
- `script/bundle/flatpak/pipeline.ts`（Linux）：把当前 `tar --zstd` 命令替换为
  `buildTarZstPack` 生成 `Steer-<version>-linux-x86_64.tar.zst` 与 sidecar
  `.tree`（在 `qt.conf`/`VERSION` 写入后打包）。
- 发布 workflow：
  - bundle job 上传 dmg + zip + zip.tree；
  - publish job 读取 `vars.STEER_RELEASE_SCHEMA`（缺省 `1`）：`1` 走原 dmg 发布；
    `2` 走 zip + tree + `--schema 2`；
  - 无论 schema，dmg 仍上传为 Release 人工资产；
  - Verify 步骤按清单 kind 检查 package 与 tree 资产可下载且字节数一致。

## 7. 版本迁移与发布步骤

1. 合入本实现的第一个 Release = **N+1（桥接版）**：发布配置保持
   `STEER_RELEASE_SCHEMA=1`，dmg 全量发布；旧客户端 N 可平滑整包升级到 N+1。
2. 下一个 Release = **N+2**：发版前把仓库 variable `STEER_RELEASE_SCHEMA` 设为
   `2`；产出的 `steer-update.json` 为 schema 2，macOS 自动更新包为 zip，
   Linux 为多帧 tar.zst + tree。
   - N+1 用户：无本地 baseline → 直接按已安装树做文件级差分（只下变化文件）；
   - N（未升 N+1）用户：无法解析 schema 2，需从 Release 页面手动下载 dmg。
3. 之后每个 Release 都维持 schema 2；dmg 作为人工安装资产继续发布。

## 8. 安全与失败关闭清单

- manifest schema 2 字段/kind/tree 全部严格校验；tree 签名绑定 package 大小与
  sha256。
- tree manifest 路径/排序/偏移/大小/哈希全部校验；任何非法条目拒绝。
- 每个下载文件解压后校验 size + sha256；最终 staging 整树按 tree manifest
  逐文件重验（含无多余条目）+ 版本 + codesign（macOS）。
- Range 响应必须 206 且 Content-Range 精确匹配；否则回退全量（不把错误字节写包）。
- 所有 HTTP 资产走现有 `NoLessSafeRedirectPolicy`；loopback 无鉴权仅开发用途。
- 不持久化旧安装包 baseline；更新完成后清理 overlay/tree 暂存。

## 9. 测试与验收

- `update_protocol_test`：schema 2 manifest/tree 字段校验与拒绝矩阵、tree
  签名规范载荷、schema 1/2 kind 区分、tree manifest 解析/拒绝矩阵。
- `update_controller_test`：本地 HTTP 夹具（支持 Range 与 302）覆盖 schema 2 delta
  （已安装树比对、Range 解压、overlay 写入、进度/ready/job schema2）、302 重定向
  保留 Range、Range 不支持回退全量、delta 取消清理 tree/overlay 暂存、篡改/缺
  tree、pending 恢复；schema 1 用例保持全绿。
- `updater_tree_test`：SteerUpdater 的 tree 物化/校验/SHA-256/xattr（overlay 与
  无 overlay、只读目录末位 chmod、额外条目清理、manifest cs xattr 重写、macOS
  `com.apple.cs.*` 前缀清理与非 cs xattr 保留）。
- `bun test script/bundle script/release-local`：pack 构建/确定性/条目偏移、
  ustar 超限清晰报错、tree sidecar 生成、publish/verify schema2 与签名篡改拒绝
  （含 platform/kind fail-closed）、serve Range 206/416/HEAD、CLI schema 参数；
  bundle/flatpak 管线冒烟（若本机可跑）。
- 构建 `Steer`、`steer-updater`、测试目标；`make lint`；`bun run typecheck`。
- 真机端到端（macOS 可本地做）：旧版安装 → 走 schema 2 本地发布服务 → 升级
  一次全量/一次增量 → 检查下载字节数、tree 校验、`codesign` 与重启结果。
