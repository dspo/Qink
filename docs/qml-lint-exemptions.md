# QML 确定性 lint 豁免注记（advisory 族，非门禁）

门禁口径：`script/lint.sh`（qmllint，MaxWarnings=0、OnlyExplicitCategories）恒 rc0，
覆盖 Steer/ 全子树＋script/ 全量台架 QML（含 bench-shims）。本文注记的是
qt-qml-review skill 的 **advisory Python linter**（qt_qml_lint.py）余量族——
它们不参与退出码，按六轮评审 N-10「逐条处理或注明豁免理由」在此统一核销。

## BND-1 `property var`（83 处）

豁免理由： thinking 行模型/契约面以 **JSON 快照与函数注入** 为跨 QML↔C++↔JS
边界载体（`rowSnapshot`、`items`、`quotes`、`keyHandler`、`opLink`、`railItems` 等），
qmlsc 强类型化会破坏 `QVariantList/QVariantMap` 投影与测试注入缝；逐处改 typed
property 需为每个 JSON 形状建 Q_GADGET，收益不抵契约 churn。生产面 var 均限于
快照/注入/投影三类，标量状态一律 typed（int/bool/string/real）。

## BND-2 指令式 `=`（33 处）

豁免理由： 全部为**有意状态机写点或测试注入**——`hitRing.*`（命中环几何随滚动
重定位，绑定会自激）、`chipMeasure/glyphMeasure/arrowMeasure.text`（量宽件固定
文本断绑定环，评审 I-401 根因修）、`actionsSpy.target`/`comp.opLink`/`rail.items`/`rail.activeIndex`
（测试注入缝）、`currentIndex`/`query`/`editor.text`/`clipEdit.text`/`badTexBlock.tex`
（台架/测试驱动写点）。每处写点即语义终点，无需 Qt.binding 恢复。

## ORD-1 声明序（66 处）

豁免理由（项目惯例，三轮评审已裁定）：
- attached-after-child：`Accessible.*` 尾置＝a11y-first 排法的镜像惯例（读屏面
  集中尾部便于审计）；
- assignment-after-child / after-attached：门套 delegate 的 `anchors/visible`
  组后置（D-103 间距补偿门结构）；
- id-after-assignment / declaration-after-child：`required property` 先行惯例
  （delegate 角色注入面置顶）与 helper-functions-first；
- 台架/tests 同型余量随生产惯例。
新增代码按 ORD-1 落位者已随六轮 QML 泳道清账；余量为上述惯例面，不逐处重排
（重排会打散门套/a11y 审计块，可读性净负）。

## STY-1 / PRF-3

六轮已清零：台架 `id: win` 全量改 `id: root`（含界外五台架由主会话收口）；
PRF-3 承重 Rectangle（透明底+可见描边，Item 无 border 能力）随评审注记保留。

## 复核命令

```sh
python3 .agents/skills/qt-qml-review/references/lint-scripts/qt_qml_lint.py --summary \
  $(git diff --name-only main...HEAD -- 'Steer/**/*.qml' 'script/**/*.qml' 'tests/qml/*.qml')
```

余量计数以该命令为准；任何**新增**非豁免族发现须当轮处理，不得累积进本文。
