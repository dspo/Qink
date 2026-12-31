# zstd（schema 2 Linux 多帧 tar.zst 单帧解压）

- 许可：BSD-3-Clause（Meta Platforms / Yann Collet；允许闭源与商业分发）。
- 取料：**第 2 层优先**——`vcpkg.json` 显式声明 `zstd`，版本随
  `builtin-baseline`（当前 baseline 为 1.6.0），CMake `find_package(zstd CONFIG)`
  取 vcpkg / 系统 CMake 包。
- 兜底：flatpak 构建沙箱没有 vcpkg 清单且无网络，flatpak 管线强制
  `-DSTEER_ZSTD_FORCE_FETCHCONTENT=ON`，由 deps-fetch 在宿主拉取校验后离线
  供给 sandbox，走 FetchContent 取同一版本的官方发布工件（例外 D5，见
  `docs/dependency-management.md`）：
  - URL：`https://github.com/facebook/zstd/releases/download/v1.6.0/zstd-1.6.0.tar.gz`
  - SHA256：`2ba599ae2a257976278e7e71e998433a387bfd18aa7b78678229fd5d84f5e9b8`
- SHA256 双锚：根 `CMakeLists.txt` 的 `FetchContent_Declare(zstd ... URL_HASH ...)`
  与本文件必须同值；升级版本时两处同步改并更新 `docs/dependency-management.md` 台账。
- 仅编译静态库（不构建 programs/tests/contrib；关闭多线程与 legacy 支持），链接进
  `Steer` 与 `update_controller_test`；不新增随包动态库。
