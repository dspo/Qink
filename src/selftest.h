#pragma once

class QQmlApplicationEngine;

// STEER_SELFTEST=1 时的自检入口（见 src/selftest.cpp）
namespace SteerSelfTest {
int run(QQmlApplicationEngine *engine);

// 持久化重启环夹具（STEER_SELFTEST_RESTORE=1）：在引擎装载前把 v1 布局夹具
// 播进 STEER_STATE_ROOT（registry/projects/layouts），Workspaces 随启动读入。
// 必须在 engine.load 之前调用——Workspaces 单例构造时读盘
void seedRestoreFixture();
void seedPlaceholderFixture();
}  // namespace SteerSelfTest
