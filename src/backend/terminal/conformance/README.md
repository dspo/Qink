# esctest-baseline.txt

The esctest2 tests the vendored libghostty-vt kernel
（`third_party/ghostty-vt/`，vt-1.4.0）also fails when Ghostty's own
esctest runner drives it: the kernel's ceiling, not our embedding's. A
conformance failure on this list is kernel-limited (improves only with
the next Ghostty bump); one outside this list is ours — except tests
bucketed in `esctest-known-ours.txt` (known-racy ours-class, counted
separately as `known-ours`, never gated; see below).

## 本清单的来历（vt-1.4.0 口径）

1.4.0 清单由 Ghostty 官方 runner（Ghostty 源码 `test/esctest/`，pin commit
`83fb95624b0439ee660c2679b43b38c8b63769cd`，Zig 0.17.1，ReleaseFast）在本机
重新测量：391 passed / 42 known bugs / 134 failed（567）。在 1.0.2 的 114 项
之上新增 20 项——内核 1.4.0 仍未实现 DECBI/DECDC/DECFI/DECIC
（`ESC 6`/`ESC 9`、`CSI Ps ' }`/`CSI Pn ' ~`），因此这 4 类从 P0 类
（`script/conformance.mjs`）移出、归入内核基线。本项目嵌入式终端实测的
全部失败集合与该 134 项逐项一致（ours = 0）。

升级 vendored vt 版本时：

1. 跑 `make conformance`，若「ours」清单非空，先逐项核实是否真是
   我们的接线问题；
2. 用 Ghostty 自带 runner 在新内核上重新测量本清单（下节程序），
   差异行写进本次 bump 的 PR 描述。

## 内核基线的再生成（本机重测，需要 Ghostty checkout + Zig 0.17）

```sh
cd <ghostty-checkout>/test/esctest && rm -rf .zig-cache zig-out
# main.zig 的 std.c.T.IOCSWINSZ 是 Linux 常量；macOS 上该 ioctl 行
# 改为 @bitCast(@as(u32, 0x80087467))——跑完还原。
<zig> build run > upstream.log
git checkout src/main.zig
awk '/tests passed/{f=1;next} f && /^Failing tests:/{next} f && NF' upstream.log \
  > <repo>/src/backend/terminal/conformance/esctest-baseline.txt
```

清单项数随内核 pin 移动；项数与本文件头段的口径描述必须同步更新。

## 已知非 P0 抖动（不拦门禁）

`DECSETTests.test_DECSET_DECAWM_NoLineWrapOnTabWithLeftRightMargin` 偶发失败
（约 1/5 次全量）：该测试发 `CSI 8 t` 改网格后立即设 DECSLRM 边距再敲 TAB。
程序化 resize 走「回调暂存 → 喂食块落定应用」（inline resize 是对 vt_write
未文档化的重入，不采用）；当边距字节与 `CSI 8 t` 合流进同一 PTY 块时，边距
在旧网格上设置、块尾应用 reflow 再把它清掉，TAB 落到无右边距的普通制表位
（x=25 而非 20）。纯 PTY 合流时序竞态，同一字节流重跑即绿；测试属
DECSETTests（不在 P0 类，gate 不受影响）。该竞态是「回调暂存→延迟应用」
设计的固有代价——块落定应用与 drain 落定应用对它同一量级（窗口大小不同），
不是某次改动新引入的 regression。若未来 esctest2 调整该测试的查询节奏或
内核提供流序同步的 resize 契约，此处可重新收紧。

命中时的落账：该测试列在 `esctest-known-ours.txt`（第三桶），计入
`known-ours` 单独计数——**不进 ours、不影响 evidence 的 ours 与徽章颜色**
（判绿口径 `ours === 0 && p0Failing === 0`）；桶内文件 `#` 后为注释。
桶内条目随内核 pin 移动时逐条复核。
