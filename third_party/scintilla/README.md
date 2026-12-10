# scintilla（第三方，FetchContent 路线）

Scintilla 5.7.0：Composer 输入区编辑引擎。选型实证（官方 Qt port
`ScintillaEditBase` + HPND 式宽松许可）见调研存档；源码不再 vendor 进仓库
（四层取料第 3 层，docs/dependency-management.md）：根 CMakeLists 按 URL
+SHA256 从官网拉官方 tgz 解包消费，胶水 CMake（`cmake/scintilla/`）为本
仓库自写——上游只发 qmake `.pro`，不抄上游打包脚本（ghostty-vt 同款
clean-room 惯例）。本目录只留本台账与 License.txt。

## 版本与来源

| 项 | 值 |
|---|---|
| 版本 | 5.7.0（上游 `version.txt` = 570） |
| 来源 | `https://www.scintilla.org/scintilla570.tgz` |
| SHA256 | `cc9a20bb7ce9fdd8f4ef32a7ba69fa252fcab47f80a149acaa4f5dd597ea1d01` |
| 双锚 | FetchContent `URL_HASH`（根 CMakeLists）与上行同值；手工校验命令：`curl -sL https://www.scintilla.org/scintilla570.tgz \| shasum -a 256`（2026-12 本机下载实算与台账一致）。不符即停，对照上游发布页核实，不得猜 |
| 许可 | License.txt（HPND 式：Neil Hodgson 免费使用/修改/分发，保留版权与许可声明即合规；SPDX 近似 `HPND`） |
| 接入 | 根 CMakeLists FetchContent(scintilla) + `add_subdirectory(cmake/scintilla)`，静态库 target `steer_scintilla`（别名 `Steer::scintilla`，迁出前后不变） |

License.txt 要求全文随分发保留（本文件与其相邻即满足）；Scintilla /
Neil Hodgson 署名为许可条款要求，不视为仓库痕迹。

## 解包布局与源码消费（tgz 实测）

FetchContent 解包时剔除单层顶层目录（实测：tgz 里的 `scintilla/` 这层被
剥，与本仓 tree-sitter 段同款），本 PR 消费以下子树（胶水按此接线）：

```
${scintilla_SOURCE_DIR}/
    src/                                  核心引擎（.cxx 33 个，胶水照官方 .pro SOURCES 清单选编）
    include/                              公共 API 头（Scintilla.h / ScintillaTypes.h 等）
    qt/ScintillaEditBase/                 官方 Qt port：PlatQt / ScintillaQt / ScintillaEditBase
    License.txt                           许可全文（原文，未改动）
```

其余子树（lexilla / cocoa / gtk / win32 / ScintillaEdit / doc / test 等）
解包后在场但不消费（裁剪口径见下节）。

## 未消费（刻意裁剪）

- `lexilla/`（lexer 库）与所有 lexer：Composer 纯文本输入无需语法着色，
  不链 Lexilla（对应官方 qmake 里 `QT += core5compat` 的 DBCS codec 路径
  仍保留，Qt5Compat 照常依赖）。
- `cocoa/ gtk/ win32/` 其他平台层：Qt port 自含全部平台实现（PlatQt）。
- `qt/ScintillaEdit/`（更高层 Qt 模型封装）与各 `.pro`：qmake 工程不进
  CMake 工程，`ScintillaEditBase` 三对文件（6 文件 + Notes.txt）已足够。
- `doc/ test/ scripts/` 等：文档与上游自测，与运行时无关。

## CMake 胶水（自写，cmake/scintilla/CMakeLists.txt）

- 编译定义对齐官方 `.pro`：`SCINTILLA_QT=1 MAKING_LIBRARY=1`
  （静态库下 `EXPORT_IMPORT_API` 在非 WIN32 展开为空，无导出宏问题）。
  WIN32 口径：`MAKING_LIBRARY=1` 仅 PRIVATE——WIN32 下它令
  `EXPORT_IMPORT_API` 展开 `dllexport`，只属静态库自身编译；PUBLIC 泄漏
  会让消费方翻译单元同带 dllexport，污染导出表。
- include 路径：`${scintilla_SOURCE_DIR}/` 下的 `include/`、`src/`、
  `qt/ScintillaEditBase/`（解包已剥掉顶层 `scintilla/` 这层，胶水不带该中间段）。
- 依赖：Qt6::Core / Gui / Widgets / Core5Compat（QTextCodec 在 ScintillaQt
  的 DBCS case-folding 路径）。
- 消费方只有 `Steer` 主应用与其测试（src/backend/editor/），不对外安装。

## 升级流程

1. 下载新版官方 tgz，`shasum -a 256` 与上游发布页比对（下载数据不可信，
   校验不过就停）；
2. 根 CMakeLists 的 FetchContent(scintilla) URL/URL_HASH 与本 README 台账
   同 PR 同步改（双锚）；
3. 核对上游 SOURCES 清单有无增删（胶水的源文件清单照官方 .pro 对齐），
   构建 `scintilla_edit_test` 回归。

## 消费面

`src/backend/editor/SteerScintillaEdit`（QQuickItem 光栅代理，见该目录
头注）包 `ScintillaEditBase`：Composer 输入区在纯 QQuickWindow 应用里
无法直接挂 QWidget（Qt 无 widgets-in-QML 场景桥），故走「隐藏宿主 +
QWidget::render 光栅代理 + Qt 事件全量转发」通路，IME/锚定/主题照常。
