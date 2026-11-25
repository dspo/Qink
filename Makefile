BUILD_DIR := build
APP_BIN   := $(BUILD_DIR)/Steer.app/Contents/MacOS/Steer

.PHONY: dev clean

dev:
	@[ -f $(BUILD_DIR)/CMakeCache.txt ] || cmake -B $(BUILD_DIR) -G Ninja
	cmake --build $(BUILD_DIR)
	./$(APP_BIN)

lint:
	sh script/lint.sh

clean:
	rm -rf $(BUILD_DIR)
