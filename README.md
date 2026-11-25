# Steer

基于 QML / Qt Quick / Qt WebEngine 的跨端桌面应用，目标平台：macOS、Linux、Windows 11。

## 技术栈与许可

- Qt 6（LGPL v3 开源授权，动态链接使用；禁止引入 GPL v3 传染性模块，如 GPL-only 的 Qt Charts / Qt Data Visualization 等）
- Qt WebEngine 内嵌 Chromium（LGPL v3 + Chromium 各自许可），分发时需按 LGPL 要求提供许可文本与重链接说明

## 开发环境（macOS）

```sh
brew install qt ninja cmake
```

## 构建

```sh
make dev        # 增量构建并直接运行开发态应用（首次会自动 configure）
```

或手动：

```sh
cmake -B build -G Ninja
cmake --build build
```

## 运行

```sh
open build/Steer.app        # macOS bundle
# 或
./build/Steer.app/Contents/MacOS/Steer
```

## 目录结构

```
CMakeLists.txt      构建入口
src/main.cpp        应用入口（QtWebEngineQuick::initialize）
qml/Main.qml        主窗口（WebEngineView）
resources/          内嵌 Web 资源
```
