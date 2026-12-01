BUILD_DIR := build
APP_BIN   := $(BUILD_DIR)/Steer.app/Contents/MacOS/Steer

.PHONY: dev selftest selftest-all link-test lint clean openidea-fetch openidea-build openidea-smoke openidea-conformance

dev:
	@[ -f $(BUILD_DIR)/CMakeCache.txt ] || cmake -B $(BUILD_DIR) -G Ninja
	cmake --build $(BUILD_DIR)
	./$(APP_BIN)

# STEER_SELFTEST=1 跑自检（src/selftest.cpp），终端看 PASS/FAIL 输出
selftest:
	@[ -f $(BUILD_DIR)/CMakeCache.txt ] || cmake -B $(BUILD_DIR) -G Ninja
	cmake --build $(BUILD_DIR)
	STEER_SELFTEST=1 ./$(APP_BIN)

# 一条命令跑全部自检组合，任何一种退出码非 0 即失败：
#   1) 仅桩；2) 桩 + STEER_SELFTEST_QUIT_OPEN=1；3) 脚本化后端驱动真实页面；
#   4) 桩 + STEER_SELFTEST_RESTORE=1（持久化重启环）；5) 真实后端；
#   6) 真实后端 + QUIT_OPEN；
#   7) 终端 sheet 集成（STEER_SELFTEST_TERMINAL_SHEET=1，offscreen）；
#   8) 同 7 且 QT_QUICK_BACKEND=software——software 后备下 session 照常跑、
#      占位叠显随标记翻转（终端组不落 WebEngine，software 下安全）。
# T 组（STEER_SELFTEST_QUIT_OPEN=1）开着会话页走正常退出，判据除 PASS/FAIL 外
# 还包括进程退出码：引擎销毁阶段若崩溃，进程以信号退出（如 139），
# PASS 行全绿也判失败。后两种组合需要先有 pi-harness/dist/pi-harness。
# 终端两组（7/8）是纯 headless 生命周期组，恒以 offscreen 前缀跑；其余组合
# 会显示真实的窗口。不想让它弹出来（比如正在用这台机器），前面加
# QT_QPA_PLATFORM=offscreen：不显示窗口，其余照常。
# 另有 STEER_SELFTEST_SHOT_DIR=<目录>：在切页签的瞬间抓帧序存进该目录
# （QQuickWindow::grabWindow 读回渲染帧，offscreen 下也能用），用来目检
# sheet 滑动中间态与页签条几何，不需要真实屏幕。
selftest-all:
	@[ -f $(BUILD_DIR)/CMakeCache.txt ] || cmake -B $(BUILD_DIR) -G Ninja
	cmake --build $(BUILD_DIR)
	STEER_SELFTEST=1 ./$(APP_BIN)
	STEER_SELFTEST=1 STEER_SELFTEST_QUIT_OPEN=1 ./$(APP_BIN)
	STEER_SELFTEST=1 STEER_SELFTEST_SCRIPTED_HARNESS=1 ./$(APP_BIN)
	STEER_SELFTEST=1 STEER_SELFTEST_RESTORE=1 ./$(APP_BIN)
	STEER_SELFTEST=1 STEER_SELFTEST_TERMINATE=1 ./$(APP_BIN)
	QT_QPA_PLATFORM=offscreen STEER_SELFTEST=1 STEER_SELFTEST_TERMINAL_SHEET=1 ./$(APP_BIN)
	QT_QPA_PLATFORM=offscreen QT_QUICK_BACKEND=software STEER_SELFTEST=1 STEER_SELFTEST_TERMINAL_SHEET=1 ./$(APP_BIN)
	STEER_SELFTEST=1 STEER_SELFTEST_REAL_HARNESS=1 ./$(APP_BIN)
	STEER_SELFTEST=1 STEER_SELFTEST_REAL_HARNESS=1 STEER_SELFTEST_QUIT_OPEN=1 ./$(APP_BIN)

# OpenIDEA sidecar 中继层 headless 回归（评审阻塞项 B3）：线协议桩
# （script/stub-openidea-server.mjs）驱动 OpenIdeaLink/OpenIdeaBridge 路由，
# 纯 QCoreApplication 绝不开 GUI，不依赖真实 sidecar 二进制。
# 逐条 PASS/FAIL，退出码非 0 即失败
link-test:
	@[ -f $(BUILD_DIR)/CMakeCache.txt ] || cmake -B $(BUILD_DIR) -G Ninja
	cmake --build $(BUILD_DIR) --target link_test
	./$(BUILD_DIR)/link_test

lint:
	sh script/lint.sh

# ---- OpenIDEA 集成（P0）：上游按 tag fetch 构建，不 fork 不 vendor ----
# 详见 openidea/README.md。注意 clean 会连 checkout 与 cargo target 一起删。
openidea-fetch:
	bash script/fetch-openidea.sh

openidea-build:
	bash script/build-openidea.sh

openidea-smoke:
	bun script/openidea-smoke.mjs

# OpenIDEA GUI 契约一致性（6 case，每 case 独立 app 进程）：首启对齐/命令面、
# 关窗×dirty×保存成功、保存真失败、被删文件重建、双窗路由、对话框非模态。
# 缺省 offscreen 不弹窗（脚本内设），bun 优先、node 回退，无第三方依赖。
openidea-conformance:
	@if command -v bun >/dev/null 2>&1; then \
		bun script/openidea-conformance.mjs; \
	else \
		node script/openidea-conformance.mjs; \
	fi

clean:
	rm -rf $(BUILD_DIR)
