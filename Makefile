BUILD_DIR := build
APP_BIN   := $(BUILD_DIR)/Steer.app/Contents/MacOS/Steer

.PHONY: dev selftest selftest-all quickidea-sidecar terminal-tests perf-terminal perf-terminal-render perf-terminal-e2e perf-quickidea perf-quickidea-render perf-quickidea-compare lint lint-cpp hooks audit-main conformance conformance-gate clean

dev:
	@[ -f $(BUILD_DIR)/CMakeCache.txt ] || cmake --preset macos
	cmake --build $(BUILD_DIR)
	./$(APP_BIN)

# STEER_SELFTEST=1 跑自检（src/selftest.cpp），终端看 PASS/FAIL 输出
selftest:
	@[ -f $(BUILD_DIR)/CMakeCache.txt ] || cmake --preset macos
	cmake --build $(BUILD_DIR)
	STEER_SELFTEST=1 ./$(APP_BIN)

# QuickIdea 外部 sidecar 显式构建（不随默认 build 自动 cargo；本地已有制品按
# CHECKSUMS 跳过，--force/CI 走完整构建并校验源码 pin；需要 Rust/cargo）。
quickidea-sidecar:
	@[ -f $(BUILD_DIR)/CMakeCache.txt ] || cmake --preset macos
	cmake --build $(BUILD_DIR) --target quickidea-sidecar

# 一条命令跑全部自检组合，任何一种退出码非 0 即失败：
# **各组合一律串行**（同机也不要并行跑多份 selftest / selftest-all）：剪贴板、
# 输入焦点等 OS 级共享资源会互扰，并行跑出互不相同的假失败（issues-1209
# issue_5）。src/main.cpp 在装载 Main QML（建窗/抢焦点）之前取用户级串行锁，
# 等前一实例结束才开窗（进程崩了按 PID 判陈旧自愈）。
#   1) 仅桩；2) 桩 + STEER_SELFTEST_QUIT_OPEN=1；3) 脚本化后端驱动真实页面；
#   4) 桩 + STEER_SELFTEST_RESTORE=1（持久化重启环）；5) 真实后端；
#   6) 真实后端 + QUIT_OPEN；
#   7) 终端 sheet 集成（STEER_SELFTEST_TERMINAL_SHEET=1，offscreen）；
#   8) 占位回归（STEER_SELFTEST_PLACEHOLDER=1，offscreen）：切容器中途派生
#      updateCounts 不得回收已搁置容器的句柄；
#   8) 同 7 且 QT_QUICK_BACKEND=software——software 后备下 session 照常跑、
#      占位叠显随标记翻转（终端组不落 WebEngine，software 下安全）；
#   9) 代码空间（STEER_SELFTEST_CODESPACE=1，offscreen）；
#  10) 子代理只读页签（STEER_SELFTEST_SUBSESSION=1，offscreen）：kind 注册、
#      镜像地址开页签与幂等、只读桥面、终止不 drain captain、restore never。
#  11) 设置窗（STEER_SELFTEST_SETTINGS=1，offscreen）：齿轮入口开窗、schema
#      渲染器在场、pi disabledExtensions 经 set 落根键（topLevel）、get 回读、
#      UI 勾选往返、关窗状态位写回（docs/subapp-framework.md §6.4/§10.2）；
#      browser 主页分区：home 字段声明/渲染、set 落分区键、Omnibox.homeUrl
#      跟随与空值回落（§10.2 验证性消费方）；
#  12) Piano 子应用（STEER_SELFTEST_PIANO=1，offscreen）：真实 piano-harness
#      sidecar 端到端——空容器页真实「新建 Piano」入口、body/attach 就位、
#      PianoLink ready/目录两模型、immediate 终止（docs/piano-host.md；缺
#      piano-harness/dist/piano-harness 时如实 SKIP）。
#  13) capabilities 声明==接线（STEER_SELFTEST_CAPABILITIES=1，offscreen）：
#      逐 web-app surface 核对 manifest shell.* 声明与 body WebChannel 注册面
#      一致——声明必登记 shell（ShellBridge），未声明必不含（§8.2）。
#  14) 宿主事件/事实面（STEER_SELFTEST_EVENTS=1，offscreen）：EventBus 进程内
#      publish 往返（信封字段/time/来源分域/保留前缀校验）、SheetHandle.publishEvent
#      facade 自动填 appId，事件驱动的 AttentionRegistry 与宿主 toast 集成
#      （issues-1208 issue_7）。
#  15) 系统通知（STEER_SELFTEST_NOTIFY=1，offscreen，macOS）：SystemNotifier 探针
#      records/simulate → HostNotifier 策略（前台 toast / 后台系统通知不双弹、
#      attentionCleared 撤下、切后台补发、work* 仅后台、点击定位、内联回复经
#      steer.notificationReply 递回、终端 OSC 总是发 + 限流、来源关闭撤通知）
#      （issues-1208 issue_6）。
#  16) dock 未读 badge（STEER_SELFTEST_BADGE=1，offscreen，macOS）：DockBadge 探针
#      records → ShellStore 计数投影（AttentionRegistry 不可见条目数：后台计入 /
#      前台+来源隐藏计入 / 前台+来源可见不计 / cleared / 多来源累加 / 窗口活跃切换
#      重算 / 来源关闭不残留 / 99+ / 0 清除）（issues-1207 issue_2）。
# T 组（STEER_SELFTEST_QUIT_OPEN=1）开着会话页走正常退出，判据除 PASS/FAIL 外
# 还包括进程退出码：引擎销毁阶段若崩溃，进程以信号退出（如 139），
# PASS 行全绿也判失败。后两种组合需要先有 pi-harness/dist/zu。
# 终端两组（7/8）与代码空间、子代理只读页签、设置窗、capabilities 组是纯 headless 生命周期组，
# 恒以 offscreen 前缀跑（断言在模型/桥层，不需要真实屏幕）；其余组合
# 会显示真实的窗口。不想让它弹出来（比如正在用这台机器），前面加
# QT_QPA_PLATFORM=offscreen：不显示窗口，其余照常（CI macOS 腿即此跑法）。
# 真窗跑法要求窗口真的上屏：开在看不见的 Space、被全屏应用盖住时窗口不
# expose，页面视口是 0×0 且不出帧，SC 组会成片失败——SC 日志开头的
# [SC 环境] 行里 exposed 必须为 true，否则这次跑法不算数。
# 另有 STEER_SELFTEST_SHOT_DIR=<目录>：在切页签的瞬间抓帧序存进该目录
# （QQuickWindow::grabWindow 读回渲染帧，offscreen 下也能用），用来目检
# sheet 滑动中间态与页签条几何，不需要真实屏幕。
# 每个组合一个目标，selftest-all 按上面的顺序以前置引用它们（构建在最前）：
#   make selftest-all       第一个红的组合处停（本地门禁的既有行为）
#   make -k selftest-all    跑完全部组合再汇总失败——CI macOS 腿用这个：二十来个
#                           组合一轮揭完所有红，而不是一轮揭一层（make 退出码仍非 0）
# 组合之间不得 -j：串行纪律见上。
selftest-build:
	@[ -f $(BUILD_DIR)/CMakeCache.txt ] || cmake --preset macos
	cmake --build $(BUILD_DIR)

SELFTEST_COMBOS := selftest-stub selftest-quit-open selftest-scripted selftest-restore \
    selftest-terminate selftest-terminal-sheet selftest-terminal-sheet-software \
    selftest-placeholder selftest-codespace selftest-subsession selftest-settings \
    selftest-capabilities selftest-events selftest-notify selftest-browser-context \
    selftest-sheet-api selftest-badge selftest-quickidea selftest-piano \
    selftest-real-harness selftest-real-harness-quit-open

.PHONY: selftest-build $(SELFTEST_COMBOS)

$(SELFTEST_COMBOS): selftest-build

selftest-stub:
	STEER_SELFTEST=1 ./$(APP_BIN)
selftest-quit-open:
	STEER_SELFTEST=1 STEER_SELFTEST_QUIT_OPEN=1 ./$(APP_BIN)
selftest-scripted:
	STEER_SELFTEST=1 STEER_SELFTEST_SCRIPTED_HARNESS=1 ./$(APP_BIN)
selftest-restore:
	STEER_SELFTEST=1 STEER_SELFTEST_RESTORE=1 ./$(APP_BIN)
selftest-terminate:
	STEER_SELFTEST=1 STEER_SELFTEST_TERMINATE=1 ./$(APP_BIN)
selftest-terminal-sheet:
	QT_QPA_PLATFORM=offscreen STEER_SELFTEST=1 STEER_SELFTEST_TERMINAL_SHEET=1 ./$(APP_BIN)
selftest-terminal-sheet-software:
	QT_QPA_PLATFORM=offscreen QT_QUICK_BACKEND=software STEER_SELFTEST=1 STEER_SELFTEST_TERMINAL_SHEET=1 ./$(APP_BIN)
selftest-placeholder:
	QT_QPA_PLATFORM=offscreen STEER_SELFTEST=1 STEER_SELFTEST_PLACEHOLDER=1 ./$(APP_BIN)
selftest-codespace:
	QT_QPA_PLATFORM=offscreen STEER_SELFTEST=1 STEER_SELFTEST_CODESPACE=1 ./$(APP_BIN)
selftest-subsession:
	QT_QPA_PLATFORM=offscreen STEER_SELFTEST=1 STEER_SELFTEST_SUBSESSION=1 ./$(APP_BIN)
selftest-settings:
	QT_QPA_PLATFORM=offscreen STEER_SELFTEST=1 STEER_SELFTEST_SETTINGS=1 ./$(APP_BIN)
selftest-capabilities:
	QT_QPA_PLATFORM=offscreen STEER_SELFTEST=1 STEER_SELFTEST_CAPABILITIES=1 ./$(APP_BIN)
selftest-events:
	QT_QPA_PLATFORM=offscreen STEER_SELFTEST=1 STEER_SELFTEST_EVENTS=1 ./$(APP_BIN)
selftest-notify:
	QT_QPA_PLATFORM=offscreen STEER_SELFTEST=1 STEER_SELFTEST_NOTIFY=1 ./$(APP_BIN)
selftest-browser-context:
	QT_QPA_PLATFORM=offscreen STEER_SELFTEST=1 STEER_SELFTEST_BROWSER_CONTEXT=1 ./$(APP_BIN)
selftest-sheet-api:
	QT_QPA_PLATFORM=offscreen STEER_SELFTEST=1 STEER_SELFTEST_SHEET_API=1 ./$(APP_BIN)
selftest-badge:
	QT_QPA_PLATFORM=offscreen STEER_SELFTEST=1 STEER_SELFTEST_BADGE=1 ./$(APP_BIN)
selftest-quickidea:
	QT_QPA_PLATFORM=offscreen STEER_SELFTEST=1 STEER_SELFTEST_QUICKIDEA=1 ./$(APP_BIN)
selftest-piano:
	QT_QPA_PLATFORM=offscreen STEER_SELFTEST=1 STEER_SELFTEST_PIANO=1 ./$(APP_BIN)
selftest-real-harness:
	STEER_SELFTEST=1 STEER_SELFTEST_REAL_HARNESS=1 ./$(APP_BIN)
selftest-real-harness-quit-open:
	STEER_SELFTEST=1 STEER_SELFTEST_REAL_HARNESS=1 STEER_SELFTEST_QUIT_OPEN=1 ./$(APP_BIN)

selftest-all: $(SELFTEST_COMBOS)
	@echo "selftest-all: $(words $(SELFTEST_COMBOS)) 个组合全部通过"

# 终端测试一条命令（ctest 注册组 + render_test DPR 双腿 + 真窗 sheet 自检）：
#   1) ctest 终端注册组：GPU-free 回归（pty/ptysize/session/env/experience/
#      title/osc_wiring/input/item + render_test 帧逻辑组）。与 CI 两条腿的
#      ctest 步骤同源；各测试自带 ENVIRONMENT（QT_QPA_PLATFORM=offscreen），
#      会覆写本 make 的同名环境变量，所以 CI macOS 腿的 job 级 offscreen
#      也不影响这组的行为；
#   2) render_test --dpr 1：像素组（QQuickRenderControl + GL 离屏 FBO）钉在
#      有效 DPR 恰为 1 的腿上。像素组必须真平台：offscreen 平台建不了 GL
#      上下文（OpenGL 读回路径起不来），测不到自定义 QSGMaterial；cocoa 的
#      隐藏窗口从不 show()，不弹窗；
#   3) render_test --dpr 2：同 2 的 2× 腿。两腿各自定标 QT_SCALE_FACTOR（不
#      够就 re-exec 自身）、打印实跑 DPR 并断言，宿主显示器是 1× 还是 2×
#      都跑得出同一结论；
#   4) 真窗终端 sheet 自检：threaded render loop 只在真窗存在（offscreen 是
#      basic 循环，全在 GUI 线程），帧管线的线程纪律、狐獴着色像素只有真窗
#      才验得到（offscreen 下场景图落 software 后备）。本地跑会短暂弹真窗
#      （约 1 分钟）；不想弹就 QT_QPA_PLATFORM=offscreen 前缀——但那等于没跑 4。
# 2/3/4 显式覆写 QT_QPA_PLATFORM=cocoa，环境里 export 什么都不影响。
# BUILD_DIR 可覆写（目录须已 configure——preset 固定配置 build/）：
#   make terminal-tests BUILD_DIR=build-tests。
# 兜底 configure 与其余目标同走 preset（vcpkg 工具链 + QT_ROOT_DIR）：裸
# cmake -B 会被根 CMakeLists 的工具链门禁 FATAL_ERROR 挡下。
terminal-tests:
	@[ -f $(BUILD_DIR)/CMakeCache.txt ] || cmake --preset macos
	cmake --build $(BUILD_DIR)
	@echo "== [1/4] ctest 终端注册组（offscreen）"
	ctest --test-dir $(BUILD_DIR) --output-on-failure -R '^(pty|ptysize|session|env|experience|title|osc_wiring|input|item|render|terminal_core|terminal_ui)_test$$|^terminal_bench_gate$$'
	@echo "== [2/4] render_test --dpr 1（cocoa 隐藏窗，DPR 1 腿）"
	QT_QPA_PLATFORM=cocoa $(BUILD_DIR)/render_test --dpr 1
	@echo "== [3/4] render_test --dpr 2（cocoa 隐藏窗，DPR 2 腿）"
	QT_QPA_PLATFORM=cocoa $(BUILD_DIR)/render_test --dpr 2
	@echo "== [4/4] 真窗终端 sheet 自检（短暂弹窗）"
	QT_QPA_PLATFORM=cocoa STEER_SELFTEST=1 STEER_SELFTEST_TERMINAL_SHEET=1 ./$(APP_BIN)

# QuickMirror / QuickIdea 每键与可见行基线（report-only 计时；JSON 落 build/；
# 口径与基线数据见 docs/quickidea-perf-baseline.md）
perf-quickidea:
	@[ -f $(BUILD_DIR)/CMakeCache.txt ] || cmake --preset macos
	cmake --build $(BUILD_DIR) --target quickmirror_bench quickidea_bench
	QT_QPA_PLATFORM=offscreen ./$(BUILD_DIR)/quickmirror_bench --json $(BUILD_DIR)/quickmirror-bench.json
	QT_QPA_PLATFORM=offscreen ./$(BUILD_DIR)/quickidea_bench --json $(BUILD_DIR)/quickidea-bench.json

# QuickMirror 完整帧渲染 / 输入→帧延迟基准（QQuickRenderControl + OpenGL 离屏；
# 需真实 GL 平台，不弹窗；macOS 程序内默认 cocoa，其它平台沿用默认 QPA）
perf-quickidea-render:
	@[ -f $(BUILD_DIR)/CMakeCache.txt ] || cmake --preset macos
	cmake --build $(BUILD_DIR) --target quickmirror_render_bench
	./$(BUILD_DIR)/quickmirror_render_bench --json $(BUILD_DIR)/quickmirror-render-bench.json

# 基线对比：make perf-quickidea-compare BASE=.perf-runs/before.json CAND=build/quickmirror-bench.json
perf-quickidea-compare:
	@[ -n "$(BASE)" ] && [ -n "$(CAND)" ] || { echo "usage: make perf-quickidea-compare BASE=<baseline.json> CAND=<candidate.json>"; exit 2; }
	python3 script/perf-compare.py "$(BASE)" "$(CAND)"

# 终端渲染 CPU/结构基准（report-only 计时；--gate 结构门禁，同时已注册 ctest）
perf-terminal:
	@[ -f $(BUILD_DIR)/CMakeCache.txt ] || cmake --preset macos
	cmake --build $(BUILD_DIR) --target terminal_bench
	./$(BUILD_DIR)/terminal_bench --gate

# GPU 渲染帧时间基准（report-only/nightly；需真实平台 OpenGL，不弹窗）
perf-terminal-render:
	@[ -f $(BUILD_DIR)/CMakeCache.txt ] || cmake --preset macos
	cmake --build $(BUILD_DIR) --target render_test
	QT_QPA_PLATFORM=cocoa $(BUILD_DIR)/render_test --dpr 2 --bench --json $(BUILD_DIR)/render-bench.json

# 端到端 PTY 基准（report-only/nightly；offscreen 无窗，真实 PTY + shell 夹具）
perf-terminal-e2e:
	@[ -f $(BUILD_DIR)/CMakeCache.txt ] || cmake --preset macos
	cmake --build $(BUILD_DIR) --target terminal_e2e_bench
	QT_QPA_PLATFORM=offscreen $(BUILD_DIR)/terminal_e2e_bench --json $(BUILD_DIR)/e2e-bench.json

lint:
	python3 script/check-cpp-boundaries.py
	sh script/lint.sh
	python3 script/check-qml-js-hygiene.py
	sh script/lint-cpp.sh

# C++ 规约门禁（clang-format + clang-tidy，变更文件；见 AGENTS.instructions.md）
lint-cpp:
	sh script/lint-cpp.sh

# 安装本地提交门禁钩子（pre-commit / pre-merge-commit，所有 worktree 共享）
hooks:
	sh script/install-hooks.sh

# 审计 main 递进（默认 origin/main..HEAD，可传 base-ref；只检查不改文件）
audit-main:
	sh script/audit-main.sh $(BASE)

# 终端一致性（esctest2 黑盒行为套件跑在产品同款 Pty+TerminalSession 上，
# conformance/README.md 口径）：默认 report-only；conformance-gate 加
# --gate=p0（P0 类失败即红，CI macOS 腿同命令）。需要 python3 与网络
# （首次下载 esctest2 到 ~/.cache/steer-conformance，与 nsh-pi 共享缓存）；
# 全量约 1 分钟。vendored ghostty-vt 切片只有 macOS，本组仅 macOS 可跑。
conformance:
	@[ -f $(BUILD_DIR)/CMakeCache.txt ] || cmake --preset macos
	cmake --build $(BUILD_DIR) --target conformance_test
	bun script/conformance.mjs esctest

conformance-gate:
	@[ -f $(BUILD_DIR)/CMakeCache.txt ] || cmake --preset macos
	cmake --build $(BUILD_DIR) --target conformance_test
	bun script/conformance.mjs esctest --gate=p0

clean:
	rm -rf $(BUILD_DIR)
