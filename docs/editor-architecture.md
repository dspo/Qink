# Composer 输入区编辑器架构（Scintilla 光栅代理）

> 本文是 `src/backend/editor/SteerScintillaEdit.h` 头注架构段的展开决策文档
> （三轮评审应修项落地），根 CMakeLists 源清单注释指向这里。只写结论和依据，
> 与 [terminal-architecture.md](terminal-architecture.md) 同风格。

## 1. 一句话

Composer 输入区 = vendored Scintilla 5.7.0 Widgets 编辑引擎 + QQuickPaintedItem
光栅代理（隐藏宿主 + 两相 polish/paint + Qt 事件全量转发），替换 QML TextEdit
家族；QML 包装面 `ScintillaInput.qml` 承担视觉纪律与键道分派，契约对齐原
TextArea 句柄，宿主（Composer / SuggestWidget）消费语义零改动。

## 2. 选型结论

| 层 | 选型 | 判定 | 依据 |
|---|---|---|---|
| 编辑引擎 | Scintilla 5.7.0 官方 Qt port（ScintillaEditBase） | ✅ | 编辑器级语义（undo 历史 / 软换行 / IME tentative / 选区剪贴板）引擎内建；HPND 式宽松许可（免费商用，§9）；官方 Qt port 自含全部平台实现（PlatQt），三平台一致 |
| QML 承载 | QQuickPaintedItem 光栅代理 | ✅ | 纯 QQuickWindow 应用（QQmlApplicationEngine 起步）没有「QWidget 嵌进 QML 场景」的官方通路——QQuickWidget 是 QWidget 子类，只能被 widget 层级收养，不能成为 QQuickItem 的视觉子件【Qt 文档】 |
| QML TextEdit / TextArea | ❌ | 行高属性不透出（原 ComposerEditFormat 经 QQuickTextDocument 逐块写 QTextBlockFormat 补涂，已随换装退役）；undo 粒度、软换行视觉行数、IME 组合态等编辑器级语义缺失或需自持 |
| QQuickWidget / 直挂 QWidget | ❌ | 无官方场景桥；widget 层级与 QML 场景双树混挂，焦点 / IME / z-order 互相穿帮 |
| 自绘文本引擎 | ❌ | 编辑器级语义（IME / 软换行 / 撤销历史）重造成本高且易错，违背「社区高度认可资产优先」偏好 |

## 3. 分层与仓库布局

```mermaid
flowchart TB
    subgraph GUI["GUI 线程"]
        Input["ScintillaInput.qml<br/>（视觉纪律 / 键道 / a11y）"]
        Proxy["SteerScintillaEdit : QQuickPaintedItem<br/>（QML_ELEMENT，事件全量转发）"]
        Host["隐藏宿主 QWidget<br/>（WA_DontShowOnScreen，RAII 收养）"]
        Engine["ScintillaEditBase<br/>（vendored 静态库 steer_scintilla）"]
        Polish["updatePolish：生产 m_raster<br/>（editor→QImage，polish 相位先于 sync）"]
    end
    subgraph RT["渲染线程"]
        Paint["paint：只贴图 m_raster<br/>（绝不触碰引擎）"]
    end
    Input --> Proxy
    Proxy --> Host
    Host --> Engine
    Proxy --> Polish
    Polish -->|"mutex 换手"| Paint
```

```
third_party/scintilla/                  vendored 官方源码 + 自写 CMake 胶水（§9）
src/backend/editor/SteerScintillaEdit.{h,cpp}   C++ 光栅代理（引擎触点唯一收口）
Steer/thinking/editor/ScintillaInput.qml        QML 包装面（FocusScope，键道分派）
src/backend/editor/steer_scintilla_edit_test.cpp      headless 回归（§10）
src/backend/editor/steer_scintilla_guiapp_test.cpp    QGuiApplication 降级守卫（§10）
```

## 4. 两相线程纪律（崩溃回归锚）

事故根因：`paint` 跑在 QSGRenderThread，而 QWidget/Scintilla 是 GUI 线程专属。
paint 里直调 `QWidget::render` 曾让 Scintilla 在渲染线程启停 caret/widen 内建
timer（`QObject::killTimer` 跨线程告警）、渲染线程 dispatcher 残留悬垂 timer
记录，最终 `activateTimers` 投递到已析构对象 → segfault（真机拖 sheet 宽度必崩）。

纪律（SCINTILLA_SPLIT_FUZZ 真窗组验证：offscreen 无 threaded render loop 恒 SKIP，
CI macOS 腿 `make selftest-fuzz` 真窗跑；本地同命令手工验）：

- **两相拆分**：`updatePolish`（GUI 线程，polish 相位先于 sync）生产 `m_raster`；
  `paint`（渲染线程）只贴图不碰引擎。**sync 屏障只保证同帧 polish 早于 paint，
  不保证 GUI 产下一帧时渲染线程已绘完上一帧**（threaded loop sync 后即放行
  GUI）——句柄换手由 `m_rasterMutex` 保证：GUI lock 内 move 交付、paint lock 内
  拷局部副本再贴（四轮评审纠正：旧「sync 屏障保证无并发」表述不成立）。
- **重绘总入口**：所有引擎触点（文本 / 键鼠 / IME / 几何 / 主题）一律经
  `requestRepaint()` = `polish()` + `update()` 成对——单独的 update 只会让渲染
  线程贴到旧光栅。两者皆幂等（脏标记语义），同帧多请求合并为一帧全量重绘。
- **忙环防护**：重绘请求皆脏标记语义、同帧合并（上条）；旧 `painted()` 回声
  连接与 `m_painting` 守卫已退役（painted 只在 render 内发、守卫恒真分支不可达，
  四轮评审死代码清退）。
- **可见性豁免**：不可见期间不产光栅；回场（ItemVisibleHasChanged）同帧安排
  生产，首帧不空屏。

## 5. dpr 校准

- 纹理物理密度 = 逻辑尺寸 × `contentsScale` × window `effectiveDevicePixelRatio`，
  经 `syncCanvasDensity` 显式 `setTextureSize` 钉死，不依赖 Qt 缺省口径。
- 收敛点：`geometryChange` / 挂窗（ItemSceneChange）/ `screenChanged` 观察线
  （跨屏拖动 dpr 漂移）/ `updatePolish` 渲染前幂等对账（contentsScale/dpr 变化
  没有专属事件钩，几何与挂窗路径之外在此兜底）。
- `renderRaster` 按同密度换算 widget render 目标矩形（`painter.scale(density)`）：
  字形 / 框线绘制原语按光栅原生密度光栅化——2x 画布即 2x 字形（retina 锐利），
  1x 画布缩放为 1 零开销。

## 6. IME 双守卫与候选窗定位

- **组合态真源**：`SteerScintillaEdit.composing`（preedit 非空置位，提交/取消
  复位）；`inputMethodComposing` 为 QQuickTextEdit 同口径别名（TextEdit 契约
  消费面直读，同一真源）。
- **引擎半边**：组合中 Return/Enter 不进引擎（防敲定误换行/误发，提交走
  `inputMethodEvent` 的 commitString 通路）；标准编辑快捷键组合态不映射；
  preedit/commit 克隆转发 ScintillaEditBase（TentativeStart/TentativeUndo
  通路原样工作）；`inputMethodQuery(ImEnabled)` 必须答真——否则平台输入上下文
  当编辑器不可输入，跳过 IME 装配。
- **双守卫（消费侧）**：① 发送侧——ScintillaInput 键道组合中 Enter 不发送
  （preedit 未落 text）；② suggest 侧——SuggestWidget 组合态不触发、不接受
  补全（`inputMethodComposing` 守卫）。
- **候选窗定位**：`ImCursorRectangle` 查询转发引擎，随 QML 光标矩形走。

## 7. 契约面与视觉纪律

- **UTF-16 语义**：`text` / `cursorPosition` / `insertAt(pos, …)` 对齐
  QQuickTextEdit 口径；内部 UTF-8 字节位 ↔ UTF-16 code unit 索引经
  `SCI_POSITIONRELATIVECODEUNITS` / `SCI_COUNTCODEUNITS` 换算收口在代理。
- **行数双口径**：`lineCount` 物理行数（SCI_GETLINECOUNT）；`displayLineCount`
  软换行视觉行数（逐 doc line 累加 SCI_WRAPCOUNT）——高度链消费后者（长段
  中文软换行只露一行是评审 B-3 根因）。真值点在 polish 渲染后：引擎折行宽度
  只在 WrapLines（paint/idle）刷新，几何宽/字体变更置脏交 updatePolish 重算。
- **补全锚定**：`pointFromPosition(pos)`（文档位置 → Scintilla 逻辑像素 →
  item 本地坐标）；QML 面再 `mapToItem(null)` 得场景坐标，无 widget↔QML
  折算泄漏。SuggestWidget 只出现在光标上方，高度帽不翻面。
- **视觉**：行号 margin 全关；Theme.monoFont 14px 行高 1.5
  （SCI_STYLESETSIZEFRACTIONAL px×75 千分磅 + SCI_SETEXTRAASCENT/DESCENT
  差值平分上下，QFontMetrics 与 PlatQt 绘制同源）；caret 即焦点指示，无焦点
  描边（描边属 QML 包装面）；主题浅深 applyTheme 全量重发，不渐变不插值。
- **降级守卫（评审 M-2）**：纯 QGuiApplication 进程（qml 工具直跑台架 /
  qmltestrunner）经 `qobject_cast<QApplication*>` 判空真降级——构造不崩、
  引擎面全空、编辑操作全空转，视觉由 QML 包装面兜底。QApplication::instance()
  只是 qApp 窄化 cast 不验型，旧判空守卫在此穿帮后 new QWidget 直接 abort。

## 8. a11y 文本接口

隐藏宿主的 QWidget a11y 树不进 QML 场景——读屏接口由 QML 包装面的 Accessible
附加属性承担：ScintillaInput 内引擎件 `Accessible.role: EditableText`、
`Accessible.name: 消息输入框`、`Accessible.editable: true`；Composer 外层包装
同挂 EditableText role + name。工具条按钮（访问模式 / 发送模式 / 推理力度 /
模型 / 发送）各挂 `Accessible.role: Button` + name + onPressAction，读屏可达
可操作。

## 9. 许可与 vendored 口径（红线）

- **来源实证**：Scintilla 5.7.0 官方源码 vendored（版本 / 来源 / SHA256 见
  `third_party/scintilla/README.md`）。许可 HPND 式（Neil Hodgson 免费使用 /
  修改 / 分发，保留版权与许可声明即合规，SPDX 近似 HPND）——免费商用，
  无 GPL 传染。
- **胶水自写**：上游只发 qmake `.pro`，CMake 胶水为本仓自写，不抄上游打包
  脚本（ghostty-vt 同款 clean-room 惯例）。编译定义对齐官方 `.pro`：
  `SCINTILLA_QT=1` PUBLIC（Platform.h 平台选择，消费面可见）；
  `MAKING_LIBRARY=1` **PRIVATE**——WIN32 下它令 `EXPORT_IMPORT_API` 展开
  `dllexport`，只属静态库自身编译；PUBLIC 泄漏会让消费方翻译单元同带
  dllexport，污染导出表（非 WIN32 展开为空）。
- **刻意裁剪**：Lexilla 与全部 lexer（纯文本输入无需语法着色；QTextCodec 的
  DBCS case-folding 路径仍保留，Core5Compat 照常依赖）、cocoa/gtk/win32
  平台层（Qt port 自含）、qt/ScintillaEdit 高层封装、doc/test/scripts。
- **分发义务（三轮评审阻断项 1 收口）**：HPND 要求 copyright notice 出现在
  所有副本、许可声明出现在 supporting documentation。License.txt 照字体
  OFL 现成模式随二进制分发：macOS 进 bundle `Resources/licenses/`（根
  CMakeLists 许可段 target_sources + MACOSX_PACKAGE_LOCATION，cmake --install
  BUNDLE 与 script/bundle-mac 的 ditto 全量拷贝随之携带）；Unix 安装落
  `doc/steer/licenses/`。bundle-mac 尾部 test -f 校验产物内在场，缺文件即
  打包失败。ghostty-vt LICENSE（MIT）同款义务同段随包。

## 10. 测试锚点

| 锚点 | 覆盖面 |
|---|---|
| `ctest -R scintilla_edit`（scintilla_edit_test） | headless：UTF-16 口径 / insertAt / undo-redo / IME 引擎半边（composePreedit/commitPreedit → composing 翻转、组合态 Return 不动文本）/ 锚定 helper / readOnly / 主题重发 |
| `ctest -R scintilla_edit_guiapp` | 纯 QGuiApplication 进程降级守卫（评审 M-2） |
| `STEER_SELFTEST_SCINTILLA_SPLIT_FUZZ=1` | 两相线程纪律崩溃回归：sheet 宽度拖拽 fuzz（offscreen 的 paint 恒在 GUI 线程，本组须真窗口，offscreen 跳过） |
| `ime_guards_qmltest` | IME 组合态守卫注入级回归（合成 QInputMethodEvent 走同一处理路径） |
| `sh script/run-qml-tests.sh` | ScintillaInput 包装面键道/契约（引擎件以 bench shim 替身，真引擎覆盖归 scintilla_edit） |
| `sh script/editor-shots.sh` | 视觉验收截图台架（offscreen 不弹窗，产物 build/shots/editor/） |